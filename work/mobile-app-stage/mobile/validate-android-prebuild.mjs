import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileRoot = path.dirname(fileURLToPath(import.meta.url));
const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'campus-mobile-android-'));
const probeRoot = path.join(temporaryRoot, 'mobile');
const excludedDirectories = new Set([
  '.git', '.expo', 'node_modules', 'android', 'ios', 'dist', 'coverage',
]);

function copyFilter(source) {
  const relative = path.relative(mobileRoot, source);
  return !relative.split(path.sep).some((part) => excludedDirectories.has(part));
}

function run(command, args, workingDirectory) {
  const result = spawnSync(command, args, {
    cwd: workingDirectory,
    encoding: 'utf8',
    env: {
      ...process.env,
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      all_proxy: '',
    },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function findFile(root, fileName) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name === fileName) return fullPath;
    if (entry.isDirectory()) {
      const match = findFile(fullPath, fileName);
      if (match) return match;
    }
  }
  return null;
}

try {
  cpSync(mobileRoot, probeRoot, { recursive: true, filter: copyFilter });
  symlinkSync(path.join(mobileRoot, 'node_modules'), path.join(probeRoot, 'node_modules'), 'junction');

  const cliPath = path.join(probeRoot, 'node_modules', 'expo', 'bin', 'cli');
  run(process.execPath, [cliPath, 'prebuild', probeRoot, '--platform', 'android', '--no-install'], probeRoot);
  const manifestPath = path.join(probeRoot, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  assert.ok(existsSync(manifestPath), 'Android manifest was not generated.');
  const manifest = readFileSync(manifestPath, 'utf8');
  assert.match(manifest, /android\.permission\.INTERNET/);
  assert.match(manifest, /android\.permission\.CAMERA/);
  assert.ok(findFile(path.join(probeRoot, 'android', 'app', 'src', 'main', 'java'), 'MainApplication.kt'));
  console.log('ANDROID_PREBUILD_OK module=lan-pinned-fetch permissions=INTERNET,CAMERA');
} finally {
  const resolvedTemporaryRoot = path.resolve(temporaryRoot);
  const resolvedProbeRoot = path.resolve(probeRoot);
  assert.ok(resolvedProbeRoot.startsWith(resolvedTemporaryRoot + path.sep));
  unlinkSync(path.join(probeRoot, 'node_modules'));
  try {
    rmSync(resolvedTemporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (error) {
    console.warn(`Temporary Android prebuild files remain at ${resolvedTemporaryRoot}: ${error.message}`);
  }
}
