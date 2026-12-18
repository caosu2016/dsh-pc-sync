import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWorkspacePathMappings,
  remoteHomePrefix,
  rewriteWorkspacePaths,
} from '../lib/path-mapping.js';

const mappings = [
  { from: 'C:\\Users\\admin\\Documents\\datework', to: 'C:\\Users\\BreezeShaw\\Documents\\deepseek-harness\\datework' },
  { from: 'C:\\Users\\admin', to: 'C:\\Users\\BreezeShaw' },
];
const workspaceUnderHome = 'C:\\Users\\admin\\Documents\\datework';
const localWorkspace = 'C:\\Users\\BreezeShaw\\Documents\\deepseek-harness\\datework';
const localHome = 'C:\\Users\\BreezeShaw';

test('session paths are rewritten in Markdown links, JSON tool arguments, tool output, and deliverable records', () => {
  const markdown = `[report](</${workspaceUnderHome.replaceAll('\\', '/')}/工作台/report.md>)`;
  const toolArgs = JSON.stringify({ file_path: `${workspaceUnderHome}\\工作台\\report.md` });
  const value = {
    message: {
      content: [
        { type: 'text', text: markdown },
        { type: 'tool-call', arguments: toolArgs },
      ],
    },
    output: `已保存到 ${workspaceUnderHome}\\工作台\\report.md`,
    files: [{ path: `${workspaceUnderHome}\\工作台\\report.md`, description: 'report' }],
    cwd: workspaceUnderHome,
    attachment: { attachmentId: 'sha256:abc', name: 'screen.png', bytes: 12 },
    count: 3,
  };
  const rewritten = rewriteWorkspacePaths(value, mappings);
  const localForward = localWorkspace.replaceAll('\\', '/');
  assert.equal(rewritten.message.content[0].text, `[report](</${localForward}/工作台/report.md>)`);
  assert.equal(JSON.parse(rewritten.message.content[1].arguments).file_path, `${localWorkspace}\\工作台\\report.md`);
  assert.equal(rewritten.output, `已保存到 ${localWorkspace}\\工作台\\report.md`);
  assert.equal(rewritten.files[0].path, `${localWorkspace}\\工作台\\report.md`);
  assert.equal(rewritten.cwd, localWorkspace);
  assert.deepEqual(rewritten.attachment, value.attachment);
  assert.equal(rewritten.count, 3);
  // The input snapshot stays untouched.
  assert.equal(value.files[0].path, `${workspaceUnderHome}\\工作台\\report.md`);
});

test('the remote home prefix is translated and workspace rules win over the home fallback', () => {
  const value = {
    wxwork: `${'C:\\Users\\admin'}\\Documents\\WXWork\\tenant\\Cache\\File\\quote.pdf`,
    runtime: `${'C:\\Users\\admin'}\\.dsh\\dsh-runtimes\\python.exe`,
    workspace: `${workspaceUnderHome}\\out.pptx`,
    sibling: `${workspaceUnderHome}-backup\\out.pptx`,
    unrelated: 'D:\\shared\\out.pptx',
  };
  const rewritten = rewriteWorkspacePaths(value, mappings);
  assert.equal(rewritten.wxwork, `${localHome}\\Documents\\WXWork\\tenant\\Cache\\File\\quote.pdf`);
  assert.equal(rewritten.runtime, `${localHome}\\.dsh\\dsh-runtimes\\python.exe`);
  assert.equal(rewritten.workspace, `${localWorkspace}\\out.pptx`);
  // A similarly named sibling is not the workspace, but it is still under
  // the old home and therefore follows the less-specific home mapping.
  assert.equal(rewritten.sibling, `${localHome}\\Documents\\datework-backup\\out.pptx`);
  assert.equal(rewritten.unrelated, value.unrelated);
});

test('workspace roots are derived per workspace key and home from the remote cwd', () => {
  assert.equal(remoteHomePrefix('C:\\Users\\admin\\Documents\\datework'), 'C:\\Users\\admin');
  assert.equal(remoteHomePrefix('C:/Users/alice/work'), 'C:/Users/alice');
  assert.equal(remoteHomePrefix('/home/alice/work'), '/home/alice');
  assert.equal(remoteHomePrefix('D:\\work\\project'), '');
  const workspaceMap = {
    'datework-key': { path: localWorkspace },
    'default-key': { path: 'D:\\Local\\default-workspace' },
  };
  const result = buildWorkspacePathMappings({
    workspaceMap,
    remoteSnapshots: [
      { workspaceKey: 'datework-key', snapshot: { header: { cwd: workspaceUnderHome } } },
      { workspaceKey: 'datework-key', snapshot: { header: { cwd: localWorkspace } } },
      { workspaceKey: 'default-key', snapshot: { header: { cwd: 'C:\\Users\\admin\\Documents\\deepseek-harness\\default-workspace' } } },
    ],
    localHome,
  });
  assert.ok(result.some((item) => item.from === workspaceUnderHome && item.to === localWorkspace));
  assert.ok(result.some((item) => item.from === 'C:\\Users\\admin\\Documents\\deepseek-harness\\default-workspace' && item.to === 'D:\\Local\\default-workspace'));
  assert.ok(result.some((item) => item.from === 'C:\\Users\\admin' && item.to === localHome));
  assert.equal(result.some((item) => item.from === localWorkspace), false);
  const rewritten = rewriteWorkspacePaths({ a: `${workspaceUnderHome}\\x.md`, b: `${'C:\\Users\\admin'}\\Documents\\WXWork\\x.pdf` }, result);
  assert.equal(rewritten.a, `${localWorkspace}\\x.md`);
  assert.equal(rewritten.b, `${localHome}\\Documents\\WXWork\\x.pdf`);
});

test('path rewriting is idempotent and leaves missing or unrelated values alone', () => {
  const value = { path: `${workspaceUnderHome}\\a.md`, prose: 'administrators often restrict speed' };
  const once = rewriteWorkspacePaths(value, mappings);
  const twice = rewriteWorkspacePaths(once, mappings);
  assert.deepEqual(twice, once);
  assert.equal(rewriteWorkspacePaths(null, mappings), null);
  assert.equal(rewriteWorkspacePaths(42, mappings), 42);
  assert.equal(rewriteWorkspacePaths(value, []), value);
});

test('path rewriting preserves one, two, and four levels of JSON backslash escaping', () => {
  const two = '\\\\';
  const four = '\\\\\\\\';
  const oldFour = workspaceUnderHome.replaceAll('\\', four);
  const newFour = localWorkspace.replaceAll('\\', four);
  const nestedCode = `const outDir = '${oldFour}${four}tmp_verify'; await fs.mkdir(outDir);`;
  const rewritten = rewriteWorkspacePaths({
    plain: `${workspaceUnderHome}\\out.txt`,
    jsonArguments: JSON.stringify({ path: `${workspaceUnderHome}\\out.txt` }),
    nestedCode,
    alreadyLocal: `${localWorkspace}\\out.txt`,
  }, mappings);
  assert.equal(rewritten.plain, `${localWorkspace}\\out.txt`);
  assert.equal(JSON.parse(rewritten.jsonArguments).path, `${localWorkspace}\\out.txt`);
  assert.equal(rewritten.nestedCode, `const outDir = '${newFour}${four}tmp_verify'; await fs.mkdir(outDir);`);
  assert.equal(rewritten.nestedCode.includes(oldFour), false);
  assert.equal(rewritten.alreadyLocal, `${localWorkspace}\\out.txt`);
  // The four-backslash rewrite must be a fixed point: otherwise the next sync
  // would compare two different encodings of the same session and branch it.
  assert.equal(rewriteWorkspacePaths(rewritten.nestedCode, mappings), rewritten.nestedCode);
  assert.equal(two.length, 2);
});
