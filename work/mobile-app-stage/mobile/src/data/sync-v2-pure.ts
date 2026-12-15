import type { SyncV2Envelope } from '../domain/contracts.ts';

const SENSITIVE_SOURCE_REF = /(?:取件码|取货码|验证码|提货码|柜门密码|明文凭据|凭据\s*[:：=]|取件\s*[:：=#-]\s*[A-Z0-9]{4,}|(?:pickup(?:\s*code)?|verification\s*code|access\s*code)\s*[:：=]\s*[\w-]{4,}|(?:code|credential)\s*[:：=]\s*[\w-]{4,})/i;

export function redactUnifiedEventPayload<T extends Record<string, unknown>>(payload: T): T {
  const sanitized: Record<string, unknown> = { ...payload };
  const credential = payload.credential;
  if (credential && typeof credential === 'object' && !Array.isArray(credential)) {
    const cleanCredential: Record<string, unknown> = { ...(credential as Record<string, unknown>), code: null };
    delete cleanCredential.note;
    sanitized.credential = cleanCredential;
  }
  const sourceRef = payload.sourceRef;
  if (typeof sourceRef === 'string' && SENSITIVE_SOURCE_REF.test(sourceRef)) sanitized.sourceRef = null;
  return sanitized as T;
}

export function preserveLocalEventCredential<T extends Record<string, unknown>>(
  remotePayload: T,
  localPayload: Record<string, unknown> | null,
): T {
  const localCredential = localPayload?.credential;
  if (!localCredential || typeof localCredential !== 'object') return remotePayload;
  return { ...remotePayload, credential: localCredential } as T;
}

export function mergePendingEnvelope(
  existing: SyncV2Envelope,
  update: Pick<SyncV2Envelope, 'campusId' | 'deleted' | 'payload' | 'updatedAt'>,
): SyncV2Envelope {
  const payload = existing.entityType === 'unified_event' && update.payload && typeof update.payload === 'object'
    ? redactUnifiedEventPayload(update.payload as Record<string, unknown>)
    : update.payload;
  return { ...existing, ...update, payload, revision: existing.baseRevision + 1 };
}
