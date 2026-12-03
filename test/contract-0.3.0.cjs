/**
 * Zero-dependency contract test for dsh-file-tree-drag v0.3.0.
 *
 * Extracts the real function bodies from lib/client.js with a brace counter and
 * executes them against fake ctx/input/menu objects. Verifies:
 *   1. referenceToken still round-trips (drag + menu insert the same @ref form)
 *   2. insertViaService writes through conversation.input.setDraft (the official
 *      channel that makes the composer show a name chip instead of a raw path)
 *   3. the right-click contribution registers for both file and directory, and
 *      its run() inserts into the draft
 *
 * Run: node test/contract-0.3.0.cjs
 */
const fs = require('node:fs');
const path = require('node:path');

const clientPath = path.join(__dirname, '..', 'lib', 'client.js');
const source = fs.readFileSync(clientPath, 'utf8');

function extract(name) {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  return source.slice(start, end);
}

const refSrc = extract('referenceToken');
const referenceToken = new Function(`${refSrc}\nreturn referenceToken;`)();
// insertViaService calls referenceToken and uses a module-level lastSessionId cache.
const insertViaService = new Function(`let lastSessionId = null;\n${refSrc}\n${extract('insertViaService')}\nreturn insertViaService;`)();

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// 1. reference token round-trip
const refCases = [
  ['F:\\1 工作\\小组培训\\CLAUDE.md', '@"F:\\1 工作\\小组培训\\CLAUDE.md"'],
  ['F:\\a\\b.xlsx', '@F:\\a\\b.xlsx'],
];
for (const [input, expected] of refCases) {
  const out = referenceToken(input);
  check(`referenceToken(${input})`, out === expected, `got ${out}`);
}

// 2. insertViaService uses the official insertReference channel (file-name chip)
const calls = [];
const refCalls = [];
const inputState = { getSnapshot: () => ({ draft: 'existing', draftRev: 7 }) };
const input = {
  state: inputState,
  setDraft: (text) => { calls.push(text); },
  insertReference: (ref, span) => { refCalls.push({ ref, span }); return true; },
};
const scope = {};
const sessions = {
  // SessionListState has ids/byId/phase/projectionsBySession, NOT `current`.
  list: { getSnapshot: () => ({ ids: ['session-1'], byId: { 'session-1': { updatedAt: 1 } } }) },
  scope: (id) => (id === 'session-1' ? scope : undefined),
};
const conversation = { input: { for: (s) => (s === scope ? input : undefined) } };
const ctx = {
  sessions,
  get: (name) => (name === 'conversation' ? conversation : undefined),
};
const r1 = insertViaService(ctx, 'F:\\个人资料\\简历.docx');
check('insertViaService uses insertReference', r1.ok === true && r1.via === 'insertReference', JSON.stringify(r1));
const rc = refCalls[0];
check('reference source is "reference"', rc && rc.ref.source === 'reference', JSON.stringify(rc));
check('reference label is file name', rc && rc.ref.label === '简历.docx', JSON.stringify(rc && rc.ref.label));
check('reference appearance is file', rc && rc.ref.appearance === 'file');
check('reference ref is @mention', rc && rc.ref.ref === '@F:\\个人资料\\简历.docx', JSON.stringify(rc && rc.ref.ref));
check('reference span uses draftRev', rc && rc.span.draftRev === 7 && rc.span.start === 8, JSON.stringify(rc && rc.span));
check('insertReference avoids setDraft', calls.length === 0, JSON.stringify(calls));

// when insertReference declines, falls back to setDraft @ref
input.insertReference = () => false;
insertViaService(ctx, 'F:\\a\\b.xlsx');
check('fallback to setDraft @ref on decline', calls.length === 1 && calls[0] === 'existing\n@F:\\a\\b.xlsx', JSON.stringify(calls));

// no session → graceful failure (falls back to DOM path)
const badCtx = { sessions: { list: { getSnapshot: () => ({}) } }, get: () => undefined };
const r2 = insertViaService(badCtx, 'F:\\a\\b.xlsx');
check('insertViaService no-session graceful', r2.ok === false, JSON.stringify(r2));

// 3. right-click contribution shape (static source contract)
check('menu registers for file', source.includes('"file"') && source.includes('file-tree-drag.add-${kind}'));
check('menu uses contextMenus register', source.includes('menus.register({') && source.includes('target: kind'));
check('menu run inserts path with sessionId',
  source.includes('const result = insertPath(path, undefined, ctx, sessionId)'));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
check('package.json declares context-menu package in dsh.client.inject',
  (pkg.dsh.client.inject || []).includes('@deepseek-ai/dsh-client-ui-context-menu'));
check('client.js exports.inject uses service names only',
  /exports\.inject = \["sessions", "workspaces", "conversation"\]/.test(source));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
