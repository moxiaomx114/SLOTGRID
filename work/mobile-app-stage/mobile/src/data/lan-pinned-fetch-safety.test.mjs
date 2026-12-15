import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const moduleDir = path.join(rootDir, 'modules', 'lan-pinned-fetch');

test('lan-pinned-fetch avoids eager top-level requireNativeModule so cold start cannot crash', () => {
  const indexTs = fs.readFileSync(path.join(moduleDir, 'src', 'index.ts'), 'utf8');
  assert.doesNotMatch(indexTs, /\brequireNativeModule\s*[<(]/);
  assert.match(indexTs, /\brequireOptionalNativeModule\s*[<(]/);
});

test('lan-pinned-fetch retains complete Android native autolinking artifacts', () => {
  const requiredFiles = [
    path.join(moduleDir, 'package.json'),
    path.join(moduleDir, 'expo-module.config.json'),
    path.join(moduleDir, 'android', 'build.gradle'),
    path.join(moduleDir, 'android', 'src', 'main', 'AndroidManifest.xml'),
    path.join(
      moduleDir,
      'android',
      'src',
      'main',
      'java',
      'expo',
      'modules',
      'lanpinnedfetch',
      'LanPinnedFetchModule.kt',
    ),
  ];
  for (const file of requiredFiles) {
    assert.equal(fs.existsSync(file), true, `Missing required native module file: ${file}`);
  }
  const config = JSON.parse(fs.readFileSync(path.join(moduleDir, 'expo-module.config.json'), 'utf8'));
  assert.deepEqual(config.android?.modules, ['expo.modules.lanpinnedfetch.LanPinnedFetchModule']);
});
