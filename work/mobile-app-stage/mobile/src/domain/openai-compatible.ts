export const DEFAULT_MODEL = 'deepseek-flash';

export type OpenAiJsonResponse<T> = { data: T; latencyMs: number; model: string };
export type OpenAiThinkingMode = 'disabled' | 'enabled' | 'default';

function jsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) return index + 1;
  }
  return -1;
}

function tryParsePlainObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
      ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function parseJsonObject<T>(text: string): T {
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/^<think>/i.test(cleaned)) {
    cleaned = cleaned.slice('<think>'.length).trimStart();
    if (!cleaned.startsWith('{')) {
      const boundary = cleaned.search(/```|\r?\n[ \t]*(?=\{)/);
      if (boundary >= 0) cleaned = cleaned.slice(boundary);
    }
  }
  for (const fence of cleaned.matchAll(/```json\b\s*([\s\S]*?)```/gi)) {
    const parsed = tryParsePlainObject(fence[1]);
    if (parsed) return parsed as T;
  }

  const first = cleaned.indexOf('{');
  if (first < 0) throw new Error('大模型返回内容中没有 JSON 对象。');
  let incomplete = false;
  for (let start = first; start >= 0; start = cleaned.indexOf('{', start + 1)) {
    const end = jsonObjectEnd(cleaned, start);
    if (end < 0) { incomplete = true; continue; }
    const parsed = tryParsePlainObject(cleaned.slice(start, end));
    if (parsed) return parsed as T;
  }
  throw new Error(incomplete ? '大模型返回的 JSON 对象不完整，输出可能已截断，请重试。' : '大模型返回的 JSON 格式无效，请重试。');
}

type TextPart = { type?: string; text?: unknown };
type OpenAiPayload = {
  model?: string;
  choices?: { message?: { content?: string | TextPart[] } }[];
  output_text?: unknown;
  output?: { content?: TextPart[] }[];
};

export function extractOpenAiMessageText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const result = payload as OpenAiPayload;
  const chat = result.choices?.[0]?.message?.content;
  const textParts = (parts: unknown) => Array.isArray(parts)
    ? parts.filter((part) => part && ['text', 'output_text'].includes(part.type) && typeof part.text === 'string')
      .map((part) => part.text as string).join('') : '';
  return (typeof chat === 'string' ? chat : textParts(chat)).trim()
    || (typeof result.output_text === 'string' ? result.output_text.trim() : '')
    || (Array.isArray(result.output) ? result.output.map((item) => textParts(item?.content)).join('').trim() : '');
}

export function cleanBaseUrl(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw.includes('://') ? raw : 'https://' + raw); }
  catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null;
  const host = url.hostname.toLowerCase();
  const ipv4 = host.split('.');
  const first = Number(ipv4[0]);
  const second = Number(ipv4[1]);
  const lan = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)
    || (ipv4.length === 4 && ipv4.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
      && (first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31));
  if (url.protocol === 'http:' && !lan) throw new Error('公网大模型接口必须使用 HTTPS。HTTP 仅支持本机或私有局域网地址。');
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/(?:chat\/completions|responses)$/i.test(path) ? path : path + '/chat/completions';
  return url.toString();
}

export function assertProviderKeyOrigin(oldBaseUrl: string, newBaseUrl: string, existingKey: string, newKey?: string): void {
  if (existingKey && newKey === undefined && new URL(oldBaseUrl).origin !== new URL(newBaseUrl).origin) {
    throw new Error('检测到接口域名已变更，为防止旧密钥泄露，请重新输入新接口的 API Key（或先清除旧密钥）。');
  }
}

function retryDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error('大模型请求已取消。')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 800);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); }
  });
}

function statusError(status: number): Error {
  const hints: Record<number, string> = {
    400: '模型名称或请求参数不被接口接受', 401: 'API Key 无效或与接口不匹配',
    403: '接口拒绝访问', 404: '接口路径不存在', 429: '请求频繁或账户额度不足',
  };
  return new Error('大模型请求失败（HTTP ' + status + '：' + (hints[status] ?? '服务端返回异常') + '）。');
}

export async function requestOpenAiJson<T>(input: {
  apiKey: string; baseUrl: string; model: string; systemPrompt: string; userPrompt: string; timeoutMs: number;
  fetcher?: typeof fetch; signal?: AbortSignal; retryTransient?: boolean;
  thinkingMode?: OpenAiThinkingMode; jsonMode?: boolean;
}): Promise<OpenAiJsonResponse<T>> {
  if (!input.apiKey) throw new Error('请先在「我的」页配置大模型 API Key。');
  const baseUrl = cleanBaseUrl(input.baseUrl);
  if (!baseUrl) throw new Error('请输入有效的 OpenAI 兼容接口地址。');
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal?.addEventListener('abort', abort, { once: true });
  if (input.signal?.aborted) abort();
  const startedAt = Date.now();
  const timer = setTimeout(abort, input.timeoutMs);
  const url = new URL(baseUrl);
  const responses = /\/responses$/i.test(url.pathname);
  const baseRequest = { model: input.model, stream: false, ...(responses
    ? { instructions: input.systemPrompt, input: input.userPrompt }
    : { messages: [{ role: 'system', content: input.systemPrompt }, { role: 'user', content: input.userPrompt }] }) };
  const { thinkingMode = 'default' } = input;
  const deepSeek = url.hostname === 'api.deepseek.com' || url.hostname.endsWith('.deepseek.com');
  const jsonMode = !responses && input.jsonMode !== false;
  const thinking = !responses && deepSeek && thinkingMode !== 'default' ? { type: thinkingMode } : undefined;
  const basicBody = JSON.stringify(baseRequest);
  let body = jsonMode || thinking ? JSON.stringify({ ...baseRequest,
    response_format: jsonMode ? { type: 'json_object' } : undefined, thinking,
  }) : basicBody;
  try {
    for (let attempt = 0; ; attempt++) {
      if (controller.signal.aborted) throw new Error('大模型请求已取消。');
      const mayRetry = input.retryTransient && attempt === 0;
      let response: Response;
      let responseText: string | undefined;
      try {
        response = await (input.fetcher ?? fetch)(baseUrl, {
          method: 'POST', signal: controller.signal, redirect: 'error', body,
          headers: { Authorization: 'Bearer ' + input.apiKey, 'Content-Type': 'application/json' },
        });
        if (response.ok) responseText = await response.text();
      } catch (error) {
        if (!mayRetry || controller.signal.aborted || !(error instanceof TypeError)) throw error;
        await retryDelay(controller.signal);
        continue;
      }
      if (controller.signal.aborted) throw new Error('大模型请求已取消。');
      if (!response.ok) {
        if (attempt === 0 && response.status === 400 && body !== basicBody) {
          body = basicBody;
          continue;
        }
        if (!mayRetry || response.status !== 429 && (response.status < 500 || response.status > 599)) {
          throw statusError(response.status);
        }
        await retryDelay(controller.signal);
        continue;
      }
      const payload = JSON.parse(responseText ?? '') as OpenAiPayload;
      const content = extractOpenAiMessageText(payload);
      if (!content) throw new Error('大模型没有返回可用内容，请重试。');
      return { data: parseJsonObject<T>(content), latencyMs: Date.now() - startedAt, model: payload.model || input.model };
    }
  } catch (error) {
    if (input.signal?.aborted) throw new Error('大模型请求已取消。');
    if (controller.signal.aborted) throw new Error('大模型请求超时（' + Math.round(input.timeoutMs / 1000) + ' 秒），请稍后重试。');
    if (error instanceof TypeError) throw new Error('大模型网络连接失败，请检查接口地址或稍后重试。');
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', abort);
  }
}
