export type SyncCredentials = {
  deviceId: string;
  token: string;
  baseUrl: string;
  fingerprintSha256: string;
  usbBaseUrl?: string;
  lanBaseUrl?: string;
  activeBaseUrl?: string;
  activeChannel?: 'usb' | 'lan' | 'single';
};

export type OutboxChange = {
  change_id: string;
  device_id: string;
  entity_type: string;
  entity_id: string;
  base_revision: number;
  snapshot: Record<string, unknown> | null;
  deleted: boolean;
};

export type SyncClient = {
  request<T>(path: string, options?: {
    method?: 'GET' | 'POST';
    body?: unknown;
    signal?: AbortSignal;
  }): Promise<T>;
};

export type SyncRepository = {
  isBootstrapped(): Promise<boolean>;
  applyBootstrapSnapshot(snapshot: { entities: unknown[]; cursor: number }): Promise<void>;
  getCursor(): Promise<number>;
  listOutbox(): Promise<OutboxChange[]>;
  acknowledgeChange(changeId: string, revision: number): Promise<void>;
  savePushConflict(change: OutboxChange, result: Record<string, unknown>): Promise<void>;
  applyRemotePage(changes: unknown[], nextCursor: number, deviceId: string): Promise<void>;
  resetSending?(): Promise<void>;
  recoverSending?(): Promise<void>;
};

type PushResult = {
  status: 'applied' | 'conflict';
  change_id: string;
  revision?: number;
  conflict_id?: string;
};

type PullPage = {
  changes: unknown[];
  next_cursor: number;
  has_more: boolean;
};

export type SyncSummary = {
  pushed: number;
  pulled: number;
  conflicts: number;
  cursor: number;
};

export class SyncHttpError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'SyncHttpError';
    this.status = status;
    this.details = details;
  }
}

export type RetryOptions = {
  signal?: AbortSignal;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};

export async function requestWithRetry<T>(
  client: SyncClient,
  path: string,
  requestOptions: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
  retryOptions: RetryOptions = {},
): Promise<T> {
  const wait = retryOptions.wait ?? cancellableWait;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (retryOptions.signal?.aborted || requestOptions.signal?.aborted) {
      throw new Error('同步已取消。');
    }
    try {
      const result = await client.request<T>(path, requestOptions);
      if (retryOptions.signal?.aborted || requestOptions.signal?.aborted) {
        throw new Error('同步已取消。');
      }
      return result;
    } catch (error) {
      if (retryOptions.signal?.aborted || requestOptions.signal?.aborted) {
        throw new Error('同步已取消。');
      }
      if (!isTransient(error) || attempt === 2) throw error;
      await wait(400 * (2 ** attempt), retryOptions.signal ?? requestOptions.signal);
    }
  }
  throw new Error('同步暂时不可用。');
}

function isTransient(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = Number((error as { status: unknown }).status);
    return status === 408 || status === 429 || status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /sockettimeoutexception|connectexception|econnrefused|network unreachable|failed to connect|connection reset|timed? ?out/i.test(message);
}

function cancellableWait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('同步已取消。'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, milliseconds);
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reject(new Error('同步已取消。'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function entityKey(change: Pick<OutboxChange, 'entity_type' | 'entity_id'>): string {
  return `${change.entity_type}:${change.entity_id}`;
}

export async function synchronize(
  repository: SyncRepository,
  client: SyncClient,
  credentials: SyncCredentials,
  retryOptions: RetryOptions = {},
): Promise<SyncSummary> {
  try {
    await repository.recoverSending?.();
    if (!await repository.isBootstrapped()) {
      const snapshot = await requestWithRetry<{ entities: unknown[]; cursor: number }>(client,
        '/sync/snapshot', {}, retryOptions,
      );
      await repository.applyBootstrapSnapshot(snapshot);
    }

    const blockedEntities = new Set<string>();
    let pushed = 0;
    let conflicts = 0;
    const pendingChanges = await repository.listOutbox();

    for (const change of pendingChanges) {
      const key = entityKey(change);
      if (blockedEntities.has(key)) continue;

      const response = await requestWithRetry<{ results: PushResult[] }>(client, '/sync/push', {
        method: 'POST',
        body: { changes: [change] },
      }, retryOptions);
      const result = response.results?.[0];
      if (!result || result.change_id !== change.change_id) {
        throw new Error('电脑端返回了无法识别的同步确认。');
      }
      if (result.status === 'applied' && Number.isInteger(result.revision)) {
        await repository.acknowledgeChange(change.change_id, result.revision!);
        pushed += 1;
      } else if (result.status === 'conflict' && result.conflict_id) {
        await repository.savePushConflict(change, result as unknown as Record<string, unknown>);
        blockedEntities.add(key);
        conflicts += 1;
      } else {
        throw new Error('电脑端返回了无法识别的同步结果。');
      }
    }

    let cursor = await repository.getCursor();
    let pulled = 0;
    while (true) {
      const page = await requestWithRetry<PullPage>(client,
        `/sync/pull?cursor=${cursor}&limit=100`, {}, retryOptions,
      );
      if (!Array.isArray(page.changes) || !Number.isInteger(page.next_cursor)
          || page.next_cursor < cursor || typeof page.has_more !== 'boolean') {
        throw new Error('电脑端返回了无效的同步变更页。');
      }
      await repository.applyRemotePage(page.changes, page.next_cursor, credentials.deviceId);
      pulled += page.changes.length;
      if (!page.has_more || page.next_cursor === cursor) break;
      cursor = page.next_cursor;
    }

    return {
      pushed,
      pulled,
      conflicts,
      cursor: await repository.getCursor(),
    };
  } catch (error) {
    await repository.resetSending?.();
    throw error;
  }
}
