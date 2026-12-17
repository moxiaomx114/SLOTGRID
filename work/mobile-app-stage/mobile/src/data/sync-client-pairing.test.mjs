import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const shim = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
const moduleHooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier === 'expo-secure-store') {
      return shim('export const getItemAsync=async()=>null; export const setItemAsync=async()=>{}; export const deleteItemAsync=async()=>{};');
    }
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier === 'lan-pinned-fetch') {
      return shim('export const pinnedRequest=async()=>({status:200,body:"{}",headers:{}});');
    }
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier === './sync-engine') {
      return shim('export class SyncHttpError extends Error{}; export const requestWithRetry=async()=>({});');
    }
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { fetchHealthCapabilities, parsePairingPayload } = await import('./sync-client.ts');
moduleHooks.deregister();

const fingerprint = 'a'.repeat(64);
function pairing(base_url) {
  return JSON.stringify({ base_url, code: 'pairing-code-1234', fingerprint_sha256: fingerprint });
}

test('pairing payload accepts only USB loopback hosts', () => {
  for (const host of ['127.0.0.1', 'localhost']) {
    const parsed = parsePairingPayload(pairing(`https://${host}:8765`));
    assert.equal(parsed.base_url, `https://${host}:8765`);
    assert.equal(parsed.fingerprint_sha256, fingerprint);
  }
});

test('pairing payload rejects wireless LAN addresses with a USB-only explanation when LAN is disabled', () => {
  for (const baseUrl of [
    'https://10.0.0.8:8765',
    'https://172.16.2.3:8765',
    'https://192.168.1.5:8765',
    'https://8.8.8.8:8765',
  ]) {
    assert.throws(() => parsePairingPayload(pairing(baseUrl), false), /当前版本已屏蔽无线局域网/);
  }
  assert.throws(() => parsePairingPayload(JSON.stringify({
    base_url: 'https://192.168.1.5:8765', usb_base_url: 'https://127.0.0.1:8765',
    code: 'pairing-code-1234', fingerprint_sha256: fingerprint,
  })), /当前版本已屏蔽无线局域网/);
});

test('opted-in pairing accepts pinned RFC-1918 HTTPS and rejects HTTP, public and invalid private IPv4', () => {
  for (const baseUrl of [
    'https://10.1.2.3:8765',
    'https://172.16.2.3:8765',
    'https://172.31.2.3:8765',
    'https://192.168.1.5:8765',
  ]) {
    assert.equal(parsePairingPayload(pairing(baseUrl), true).base_url, baseUrl);
  }
  for (const baseUrl of ['http://192.168.1.5:8765', 'https://8.8.8.8:8765',
    'https://172.32.2.3:8765', 'https://192.168.1.256:8765']) {
    assert.throws(() => parsePairingPayload(pairing(baseUrl), true), Error);
  }
  assert.throws(() => parsePairingPayload(JSON.stringify({
    base_url: 'https://192.168.1.5:8765', code: 'pairing-code-1234',
  }), true), /配对信息缺少有效的配对码或证书指纹/);
});

test('pairing payload rejects non-loopback legacy LAN endpoint fields', () => {
  assert.throws(() => parsePairingPayload(JSON.stringify({
    usb_base_url: 'https://127.0.0.1:8765', lan_base_url: 'https://192.168.1.20:8765',
    code: 'pairing-code-1234', fingerprint_sha256: fingerprint,
  })), /当前版本已屏蔽无线局域网/);
});

test('pairing payload rejects malformed local endpoints and insecure transports', () => {
  for (const baseUrl of [
    'https://127.0.0.2:8765',
    'http://127.0.0.1:8765',
    'https://127.000.0.1:8765',
    'https://127.0.0.1:0',
    'https://127.0.0.1:65536',
    'https://user@127.0.0.1:8765',
    'https://127.0.0.1:8765/path',
  ]) {
    assert.throws(() => parsePairingPayload(pairing(baseUrl)), Error);
  }
});

test('V2 sync never fails over from USB loopback to an old wireless LAN credential', async () => {
  const credentials = {
    deviceId: 'phone-1', token: 'paired-token', baseUrl: 'https://127.0.0.1:8765',
    usbBaseUrl: 'https://127.0.0.1:8765', lanBaseUrl: 'https://192.168.1.20:8765',
    fingerprintSha256: fingerprint, activeBaseUrl: 'https://127.0.0.1:8765', activeChannel: 'usb',
  };
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    throw new Error('Network request failed');
  };
  await assert.rejects(() => fetchHealthCapabilities(credentials, fetchImpl), /Network request failed/);
  assert.deepEqual(requests, ['https://127.0.0.1:8765/health']);
});

test('V2 sync moves legacy LAN-active credentials to their saved USB endpoint', async () => {
  const credentials = {
    deviceId: 'phone-1', token: 'paired-token', baseUrl: 'https://192.168.1.20:8765',
    usbBaseUrl: 'https://127.0.0.1:8765', lanBaseUrl: 'https://192.168.1.20:8765',
    fingerprintSha256: fingerprint, activeBaseUrl: 'https://192.168.1.20:8765', activeChannel: 'lan',
  };
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    return { status: 200, json: async () => ({ status: 'ok' }) };
  };
  await fetchHealthCapabilities(credentials, fetchImpl);
  assert.deepEqual(requests, ['https://127.0.0.1:8765/health']);
  assert.equal(credentials.activeBaseUrl, 'https://127.0.0.1:8765');
  assert.equal(credentials.activeChannel, 'usb');
});
