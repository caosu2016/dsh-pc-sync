import assert from 'node:assert/strict';
import test from 'node:test';
import { compareVersions, fetchLatestPluginVersion } from '../lib/plugin-update.js';

test('semver-like plugin versions compare numerically', () => {
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0'), 0);
});

test('update check reads the latest package version from GitHub', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      assert.ok(String(url).startsWith('https://raw.githubusercontent.com/caosu2016/dsh-pc-sync/main/package.json'));
      return new Response(JSON.stringify({ name: '@local/dsh-pc-sync', version: '9.8.7' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const latest = await fetchLatestPluginVersion();
    assert.equal(latest.version, '9.8.7');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
