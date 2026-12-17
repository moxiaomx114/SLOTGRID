import * as SecureStore from 'expo-secure-store';
import { pinnedRequest } from 'lan-pinned-fetch';
import type { SyncV2AuthorizationState, SyncV2DeviceAppliedRevision, SyncV2Envelope, SyncV2ProposalReceipt } from '../domain/contracts.ts';
import type { SyncClient, SyncCredentials } from './sync-engine';
import { requestWithRetry, SyncHttpError } from './sync-engine';

const CREDENTIALS_KEY = 'lan-sync-credentials-v1';
// Never infer consent from saved endpoints or the last successful channel.
let lanSyncAllowed = false;
export function setLanSyncAllowed(enabled: boolean) {
  lanSyncAllowed = enabled === true;
}

const validFingerprint = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

type PairingPayload = { base_url: string; usb_base_url?: string; code: string; fingerprint_sha256: string };
export type SyncV2Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type SyncV2PushRequest = {
  schemaVersion: 2;
  conflictStrategy?: 'lww' | 'manual';
  authorization?: Pick<SyncV2AuthorizationState, 'allowL2Samples' | 'allowL3Memory'> & { expectedRevision: number };
  changes?: SyncV2Envelope[]; ackCursor?: number; deviceAppliedRevision?: SyncV2DeviceAppliedRevision[];
  proposalReceipts?: SyncV2ProposalReceipt[];
};
type ResponseData = { status: number; body: unknown };
type RequestOptions = { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown; signal?: AbortSignal };

export class PinnedSyncClient implements SyncClient {
  private readonly credentials: SyncCredentials;

  constructor(credentials: SyncCredentials) {
    this.credentials = credentials;
  }
  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    validatePath(path);
    const response = await requestWithFailover(this.credentials, path, options.method ?? 'GET', options.body, undefined, options.signal);
    if (response.status < 200 || response.status >= 300) {
      const raw = asRecord(response.body);
      const message = typeof raw.detail === 'string' ? raw.detail : response.status === 401
        ? '设备配对已失效，请重新配对电脑。' : `电脑端请求失败（${response.status}）。`;
      if (response.status === 401) throw new Error(message);
      throw new SyncHttpError(message, response.status);
    }
    return response.body as T;
  }
}

export async function fetchHealthCapabilities(credentials: SyncCredentials, fetchImpl?: SyncV2Fetch, signal?: AbortSignal) {
  return v2Request<Record<string, unknown>>(credentials, '/health', 'GET', undefined, fetchImpl, signal);
}
export async function pullSyncV2(credentials: SyncCredentials, options: { cursor?: number; limit?: number; fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {}) {
  const query = options.cursor === undefined ? '' : `?cursor=${encodeURIComponent(String(options.cursor))}&limit=${encodeURIComponent(String(options.limit ?? 200))}`;
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/sync${query}`, 'GET', undefined, options.fetchImpl, options.signal);
}
export async function pushSyncV2(credentials: SyncCredentials, body: SyncV2PushRequest, options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {}) {
  return v2Request<Record<string, unknown>>(credentials, '/api/v2/sync', 'POST', body, options.fetchImpl, options.signal);
}
export async function resolveConflictV2(credentials: SyncCredentials, id: string,
  body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown }, options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {}) {
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/conflicts/${encodeURIComponent(id)}`, 'PATCH', body, options.fetchImpl, options.signal);
}
export async function listConflictsV2(credentials: SyncCredentials, fetchImpl?: SyncV2Fetch) {
  return v2Request<{ items: Array<Record<string, unknown>> }>(credentials, '/api/v2/conflicts', 'GET', undefined, fetchImpl);
}
export function createSyncV2Api(credentials: SyncCredentials, fetchImpl?: SyncV2Fetch) {
  return {
    fetchHealthCapabilities: () => fetchHealthCapabilities(credentials, fetchImpl),
    pullSyncV2: (options?: { cursor?: number; limit?: number }) => pullSyncV2(credentials, { ...options, fetchImpl }),
    pushSyncV2: (body: SyncV2PushRequest) => pushSyncV2(credentials, body, { fetchImpl }),
    listConflictsV2: () => listConflictsV2(credentials, fetchImpl),
    resolveConflictV2: (id: string, body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown }) => resolveConflictV2(credentials, id, body, { fetchImpl }),
    dispatchAgentV2: (body: Parameters<typeof dispatchAgentV2>[1]) => dispatchAgentV2(credentials, body, fetchImpl),
    confirmAgentDispatchV2: (runId: string) => confirmAgentDispatchV2(credentials, runId, fetchImpl),
    undoPlanBatchV2: (batchId: string) => undoPlanBatchV2(credentials, batchId, fetchImpl),
    listHabitRulesV2: (campusId: string) => listHabitRulesV2(credentials, campusId, fetchImpl),
    rollHabitInstancesV2: (body: Parameters<typeof rollHabitInstancesV2>[1]) => rollHabitInstancesV2(credentials, body, fetchImpl),
    listHabitInstancesV2: (ruleId: string, date: string) => listHabitInstancesV2(credentials, ruleId, date, fetchImpl),
    setHabitInstanceStatusV2: (ruleId: string, date: string, status: 'done' | 'skipped') => setHabitInstanceStatusV2(credentials, ruleId, date, status, fetchImpl),
  };
}
export async function listRunsV2(credentials: SyncCredentials, options: { campusId?: string; kind?: string; status?: string; cursor?: string; limit?: number; fetchImpl?: SyncV2Fetch } = {}) {
  const query = new URLSearchParams();
  for (const key of ['campusId', 'kind', 'status', 'cursor'] as const) if (options[key]) query.set(key, options[key]!);
  if (options.limit !== undefined) query.set('limit', String(options.limit));
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/runs${query.size ? '?' + query.toString() : ''}`, 'GET', undefined, options.fetchImpl);
}
export async function getRunV2(credentials: SyncCredentials, id: string, options: { afterSeq?: number; limit?: number; fetchImpl?: SyncV2Fetch } = {}) {
  const query = new URLSearchParams();
  if (options.afterSeq !== undefined) query.set('afterSeq', String(options.afterSeq));
  if (options.limit !== undefined) query.set('limit', String(options.limit));
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/runs/${encodeURIComponent(id)}${query.size ? '?' + query.toString() : ''}`, 'GET', undefined, options.fetchImpl);
}
export async function patchRunV2(credentials: SyncCredentials, id: string, body: Record<string, unknown>, options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {}) {
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/runs/${encodeURIComponent(id)}`, 'PATCH', body, options.fetchImpl, options.signal);
}
export async function dispatchAgentV2(credentials: SyncCredentials, body: {
  text: string; date: string; pressure: 'relaxed' | 'balanced' | 'sprint'; campus_id: string;
  horizon_days?: number; now_min?: number; async?: boolean;
}, fetchImpl?: SyncV2Fetch) {
  return v2Request<Record<string, unknown>>(credentials, '/api/v2/agent/dispatch', 'POST', body, fetchImpl);
}
export async function confirmAgentDispatchV2(credentials: SyncCredentials, runId: string, fetchImpl?: SyncV2Fetch) {
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/runs/${encodeURIComponent(runId)}/confirm`, 'POST', {}, fetchImpl);
}
export async function undoPlanBatchV2(credentials: SyncCredentials, batchId: string, fetchImpl?: SyncV2Fetch) {
  return v2Request<Record<string, unknown>>(credentials, `/api/v2/plan-batches/${encodeURIComponent(batchId)}/undo`, 'POST', {}, fetchImpl);
}
export async function listHabitRulesV2(credentials: SyncCredentials, campusId: string, fetchImpl?: SyncV2Fetch) {
  return v2Request<{ items: Array<Record<string, unknown>> }>(credentials,
    `/api/v2/habit-rules?campusId=${encodeURIComponent(campusId)}`, 'GET', undefined, fetchImpl);
}
export async function rollHabitInstancesV2(credentials: SyncCredentials, body: { campusId: string; date: string; days: number }, fetchImpl?: SyncV2Fetch) {
  return v2Request<{ items: Array<Record<string, unknown>>; count: number }>(credentials,
    '/api/v2/habit-rules/roll', 'POST', body, fetchImpl);
}
export async function listHabitInstancesV2(credentials: SyncCredentials, ruleId: string, date: string, fetchImpl?: SyncV2Fetch) {
  return v2Request<{ items: Array<Record<string, unknown>> }>(credentials,
    `/api/v2/habit-rules/${encodeURIComponent(ruleId)}/instances?from=${encodeURIComponent(date)}&to=${encodeURIComponent(date)}`,
    'GET', undefined, fetchImpl);
}
export async function setHabitInstanceStatusV2(credentials: SyncCredentials, ruleId: string, date: string,
  status: 'done' | 'skipped', fetchImpl?: SyncV2Fetch) {
  return v2Request<{ item: Record<string, unknown> }>(credentials,
    `/api/v2/habit-rules/${encodeURIComponent(ruleId)}/instances/${encodeURIComponent(date)}`,
    'PATCH', { status }, fetchImpl);
}

export async function v2Request<T>(credentials: SyncCredentials, path: string, method: 'GET' | 'POST' | 'PATCH', body: unknown, fetchImpl?: SyncV2Fetch, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  validatePath(path);
  const response = await requestWithFailover(credentials, path, method, body, fetchImpl, signal, timeoutMs);
  if (response.status < 200 || response.status >= 300) {
    const raw = asRecord(response.body); const failure = asRecord(raw.error);
    const message = typeof failure.message === 'string' ? failure.message : typeof raw.detail === 'string' ? raw.detail
      : response.status === 401 ? '设备配对已失效，请重新配对电脑。' : `电脑端请求失败（${response.status}）。`;
    if (response.status === 401) throw new Error(message);
    throw new SyncHttpError(message, response.status, failure.details);
  }
  return response.body as T;
}

export function parsePairingPayload(value: string, allowLan = false): PairingPayload {
  if (value.length > 2048) throw new Error('二维码内容过长。');
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error('无法读取配对信息，请重新扫描二维码或粘贴配对串。'); }
  const envelope = asRecord(parsed);
  const selected = allowLan === true && envelope.lanPayload
    ? envelope.lanPayload : envelope.usbPayload || envelope.lanPayload;
  if (typeof selected === 'string') {
    try { parsed = JSON.parse(selected); } catch { throw new Error('无法读取配对信息，请重新扫描二维码或粘贴配对串。'); }
  } else if (selected) {
    parsed = selected;
  }
  const payload = asRecord(parsed);
  if (typeof payload.code !== 'string' || payload.code.length < 16 || payload.code.length > 128
      || !validFingerprint(payload.fingerprint_sha256)) throw new Error('配对信息缺少有效的配对码或证书指纹。');
  const usb = addressOption(payload.usb_base_url ?? payload.usbBaseUrl);
  const lan = addressOption(payload.lan_base_url ?? payload.lanBaseUrl, allowLan);
  const explicit = typeof payload.base_url === 'string' ? validateAddress(payload.base_url, allowLan) : undefined;
  const base = (allowLan === true && lan) || explicit || usb;
  if (!base) throw new Error('配对信息没有可用的 HTTPS 地址。');
  if (usb && base !== usb && (allowLan !== true || isUsbEndpoint(base))) throw new Error('配对地址必须使用 USB 数据线隧道（127.0.0.1 或 localhost）。');
  return { base_url: base, ...(usb ? { usb_base_url: usb } : {}), code: payload.code, fingerprint_sha256: payload.fingerprint_sha256.toLowerCase() };
}
function addressOption(value: unknown, allowLan = false): string | undefined {
  return typeof value === 'string' && value.trim() ? validateAddress(value, allowLan) : undefined;
}

function validateAddress(value: string, allowLan = false): string {
  const parts = /^https:\/\/((?:\d{1,3}\.){3}\d{1,3}|localhost):(\d{1,5})\/?$/i.exec(value);
  if (!parts) {
    if (allowLan === true) throw new Error('配对地址格式无效，请检查 HTTPS 地址。');
    throw new Error('当前版本已屏蔽无线局域网，请扫描电脑端 USB 数据线直连二维码。');
  }
  const host = parts[1].toLowerCase(), port = Number(parts[2]), octets = host === 'localhost' ? [] : host.split('.').map(Number);
  const loopback = host === 'localhost' || host === '127.0.0.1';
  const [first, second] = octets;
  const privateIpv4 = octets.length === 4 && host === octets.join('.') && octets.every(n => n <= 255)
    && (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168));
  if (!loopback && allowLan !== true) throw new Error('当前版本已屏蔽无线局域网，请扫描电脑端 USB 数据线直连二维码。');
  if (!loopback && !privateIpv4) throw new Error('局域网配对地址必须使用私有 IPv4 地址。');
  if (port < 1 || port > 65535) throw new Error('USB 直连配对地址的端口无效。');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.hostname !== host || Number(parsed.port || 443) !== port || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('配对地址格式无效，请检查 HTTPS 地址。');
  return `https://${host}:${port}`;
}
export async function saveCredentials(credentials: SyncCredentials): Promise<void> { await SecureStore.setItemAsync(CREDENTIALS_KEY, JSON.stringify(credentials)); }
export async function loadCredentials(): Promise<SyncCredentials | null> {
  const raw = await SecureStore.getItemAsync(CREDENTIALS_KEY); if (!raw) return null;
  try { const value = JSON.parse(raw) as Partial<SyncCredentials>;
    return typeof value.deviceId === 'string' && typeof value.token === 'string' && typeof value.baseUrl === 'string' && typeof value.fingerprintSha256 === 'string' ? value as SyncCredentials : null;
  } catch { return null; }
}
export async function removeCredentials(): Promise<void> { await SecureStore.deleteItemAsync(CREDENTIALS_KEY); }

export async function completePairing(payload: PairingPayload, deviceName: string,
  request: (path: string, options?: RequestOptions) => Promise<unknown>,
  wait: (milliseconds: number) => Promise<void> = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), signal?: AbortSignal): Promise<SyncCredentials> {
  const client: SyncClient = { request: async <T>(path: string, options?: RequestOptions) => await request(path, options) as T };
  const requested = await requestWithRetry<{ request_id?: unknown }>(client, '/pair/request', { method: 'POST', body: { code: payload.code, device_name: deviceName.trim().slice(0, 60) || 'Android 手机' }, signal }, { signal });
  if (typeof requested.request_id !== 'string') throw new Error('电脑端没有返回有效的配对请求编号。');
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('配对已取消。');
    const result = await requestWithRetry<{ status?: unknown; device_id?: unknown; token?: unknown }>(client, `/pair/status/${encodeURIComponent(requested.request_id)}`, { signal }, { signal });
    if (result.status === 'rejected') throw new Error('电脑端拒绝了这次配对。');
    if (result.status === 'approved') {
      if (typeof result.device_id !== 'string' || typeof result.token !== 'string') throw new Error('电脑端配对凭据格式无效。');
      return { deviceId: result.device_id, token: result.token, baseUrl: payload.base_url,
        ...(payload.usb_base_url ? { usbBaseUrl: payload.usb_base_url } : {}),
        fingerprintSha256: payload.fingerprint_sha256, activeBaseUrl: payload.base_url, activeChannel: isUsbEndpoint(payload.base_url) ? 'usb' : 'lan' };
    }
    if (result.status !== 'waiting') throw new Error('电脑端配对请求已失效。');
    await abortableWait(wait, 1500, signal);
  }
  throw new Error('等待电脑端确认超时，请重新扫描二维码。');
}
export function createPairingRequest(payload: PairingPayload): (path: string, options?: RequestOptions) => Promise<unknown> {
  return async (path, options = {}) => {
    validatePath(path);
    validateAddress(payload.base_url, lanSyncAllowed);
    if (!validFingerprint(payload.fingerprint_sha256)) throw new Error('配对信息缺少有效的配对码或证书指纹。');
    return pairingAt(payload, payload.base_url, path, options);
  };
}
async function pairingAt(payload: PairingPayload, baseUrl: string, path: string, options: RequestOptions): Promise<any> {
  const response = await pinnedRequest({ url: baseUrl + path, fingerprintSha256: payload.fingerprint_sha256, method: options.method ?? 'GET', headers: { Accept: 'application/json', ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: options.body === undefined ? undefined : JSON.stringify(options.body), timeoutMs: path === '/health' ? 5000 : 15000 });
  let body: any; try { body = response.body ? JSON.parse(response.body) : {}; } catch { throw new Error('电脑端返回了无法读取的数据。'); }
  if (options.signal?.aborted) throw new Error('配对已取消。');
  if (response.status < 200 || response.status >= 300) throw new SyncHttpError(body.detail ?? body.error?.message ?? `配对请求失败（${response.status}）。`, response.status);
  return body;
}

async function requestWithFailover(credentials: SyncCredentials, path: string, method: NonNullable<RequestOptions['method']>, body: unknown, fetchImpl?: SyncV2Fetch, signal?: AbortSignal, timeoutMs?: number): Promise<ResponseData> {
  const endpoints = [credentials.activeBaseUrl, credentials.usbBaseUrl, credentials.baseUrl];
  const primary = endpoints.find((url): url is string => {
    if (!url) return false;
    try { validateAddress(url, lanSyncAllowed); return true; } catch { return false; }
  });
  if (!primary) {
    if (lanSyncAllowed) throw new Error('没有可用的 USB 或私有局域网 HTTPS 地址。');
    throw new Error('当前版本已屏蔽无线局域网，请重新扫描电脑端 USB 数据线直连二维码。');
  }
  const channel = isUsbEndpoint(primary) ? 'usb' : 'lan';
  if (credentials.activeBaseUrl !== primary || credentials.activeChannel !== channel) {
    credentials.activeBaseUrl = primary;
    credentials.activeChannel = channel;
    await saveCredentials(credentials);
  }
  try { return await requestAt(credentials, primary, path, method, body, fetchImpl, signal, timeoutMs); }
  catch (error) {
    if (signal?.aborted) throw error;
    const alternate = [credentials.usbBaseUrl, credentials.baseUrl].find((candidate) => candidate !== primary && isUsbEndpoint(candidate));
    if (!alternate || !isTransportError(error)) throw error;
    validateAddress(alternate);
    try { const health = await requestAt(credentials, alternate, '/health', 'GET', undefined, fetchImpl, signal); if (health.status < 200 || health.status >= 300) throw error; }
    catch { throw error; }
    const response = await requestAt(credentials, alternate, path, method, body, fetchImpl, signal, timeoutMs);
    credentials.activeBaseUrl = alternate; credentials.activeChannel = 'usb';
    await saveCredentials(credentials);
    return response;
  }
}
function isUsbEndpoint(value: string | undefined): value is string {
  if (!value) return false;
  try { validateAddress(value); return true; } catch { return false; }
}
function createAbortError(): Error {
  return Object.assign(new Error('请求已取消。'), { name: 'AbortError' });
}
async function requestAt(credentials: SyncCredentials, baseUrl: string, path: string, method: NonNullable<RequestOptions['method']>, body: unknown, fetchImpl?: SyncV2Fetch, signal?: AbortSignal, timeoutMs?: number): Promise<ResponseData> {
  validateAddress(baseUrl, lanSyncAllowed);
  if (!validFingerprint(credentials.fingerprintSha256)) throw new Error('配对信息缺少有效的配对码或证书指纹。');
  if (signal?.aborted) throw createAbortError();
  const headers = { Authorization: `Bearer ${credentials.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
  if (fetchImpl) { const response = await fetchImpl(baseUrl + path, { method: method as RequestInit['method'], headers, body: body === undefined ? undefined : JSON.stringify(body), signal }); try { return { status: response.status, body: await response.json() }; } catch { throw new Error('电脑端返回了无法读取的数据。'); } }
  const effectiveTimeoutMs = timeoutMs ?? (path === '/health' ? 5000 : 15000);
  const requestPromise = pinnedRequest({ url: baseUrl + path, fingerprintSha256: credentials.fingerprintSha256, method, headers, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: effectiveTimeoutMs });
  let response: Awaited<ReturnType<typeof pinnedRequest>>;
  if (!signal) {
    response = await requestPromise;
  } else {
    let onAbort: (() => void) | undefined;
    try {
      response = await Promise.race([
        requestPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(createAbortError());
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  if (signal?.aborted) throw createAbortError();
  try { return { status: response.status, body: response.body ? JSON.parse(response.body) : {} }; } catch { throw new Error('电脑端返回了无法读取的数据。'); }
}
function isTransportError(error: unknown): boolean { if (error && typeof error === 'object' && 'status' in error) return false; return /sockettimeout|socketexception|connectexception|econnrefused|enetunreach|ehostunreach|unknownhost|network|fetch failed|failed to connect|connection reset|connection refused|timed? ?out/i.test(error instanceof Error ? error.message : String(error)); }
function validatePath(path: string): void { if (!path.startsWith('/') || path.startsWith('//') || path.includes('://')) throw new Error('同步请求地址无效。'); }
function asRecord(value: unknown): Record<string, any> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}; }
function abortableWait(wait: (milliseconds: number) => Promise<void>, milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('配对已取消。'));
  if (!signal) return wait(milliseconds);
  return new Promise((resolve, reject) => {
    const cancel = () => { signal.removeEventListener('abort', cancel); reject(new Error('配对已取消。')); };
    signal.addEventListener('abort', cancel, { once: true });
    void wait(milliseconds).then(() => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) reject(new Error('配对已取消。'));
      else resolve();
    }, (error) => { signal.removeEventListener('abort', cancel); reject(error); });
  });
}
