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
      assert.ok(String(url).startsWith('https://api.github.com/repos/caosu2016/dsh-pc-sync/contents/package.json'));
      const content = JSON.stringify({ name: '@local/dsh-pc-sync', version: '9.8.7' });
      return new Response(JSON.stringify({ content: Buffer.from(content).toString('base64') }), {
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

test('update check falls back to raw GitHub when the Contents API fails', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).startsWith('https://api.github.com/')) return new Response('rate limited', { status: 403 });
      return new Response(JSON.stringify({ name: '@local/dsh-pc-sync', version: '9.8.8' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const latest = await fetchLatestPluginVersion();
    assert.equal(latest.version, '9.8.8');
    assert.equal(calls.length, 2);
    assert.ok(calls[1].startsWith('https://raw.githubusercontent.com/'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
