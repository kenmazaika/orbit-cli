// `orbit inbox send` carries the K04/K05 delivery contract: outcome, execution
// proposal, details.kind, normalized structured action items and a primary ref.
// Drives the real CLI as a subprocess against a recording HTTP stub, plus direct
// unit tests of the pure items normalizer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeCliActionItems } from '../src/orbit.mjs';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-contract-'));

function run(cfg, args, env = {}) {
  const base = { ...process.env, ORBIT_CONFIG: cfg };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { ...base, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function startStub() {
  const d = dir();
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.jsonl');
  const stub = join(d, 'stub.mjs');
  writeFileSync(stub, `import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const [portFile, logFile] = process.argv.slice(2);
const ITEM = {
  id: 'inbox_1', status: 'pending', title: 'Batch 1', body: 'Approve the fixes.',
  details: { kind: 'approval-batch', items: [{ id: 'B1-01', label: 'Write tests' }] },
  refs: [{ kind: 'file', id: 'file_00000000000000ab', label: 'Index', primary: true, state: 'ok', available: true }],
  items: [{ id: 'B1-01', label: 'Write tests' }], items_count: 1, items_valid: true, summary_derived: false,
};
const s = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(logFile, JSON.stringify({ method: req.method, url: req.url, body }) + '\\n');
    let out = { item: ITEM };
    if (req.method === 'GET' && /^\\/api\\/v1\\/inbox\\/[^/]+$/.test(req.url)) out = { item: ITEM };
    if (req.method === 'PATCH') out = { item: ITEM };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});
s.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(s.address().port)));
`);
  const proc = spawn(process.execPath, [stub, portFile, logFile], { stdio: 'ignore' });
  for (let i = 0; i < 60 && !existsSync(portFile); i += 1) spawnSync('sleep', ['0.05']);
  const port = readFileSync(portFile, 'utf8').trim();
  const requests = () => existsSync(logFile)
    ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { base: `http://127.0.0.1:${port}`, requests, stop: () => proc.kill('SIGKILL') };
}

async function withStub(fn) {
  const stub = startStub();
  try {
    const cfg = join(dir(), 'config.json');
    writeFileSync(cfg, JSON.stringify({ baseUrl: stub.base, token: 'tok' }, null, 2));
    await fn({ cfg, stub, d: dir() });
  } finally {
    stub.stop();
  }
}

const lastBody = (stub) => JSON.parse(stub.requests().at(-1).body);

const batch1 = {
  recommended_answer: 'Approve all but item 8; hold item 2 pending the deliverability test.',
  reply_instruction: 'Reply with your decision.',
  items: [
    { id: 'B1-01', title: 'Fix the signup redirect', why: 'It drops the invite token.', optional: false, recommended: true },
    { id: 'B1-02', title: 'Raise the newsletter send cap', summary: 'Only after a fresh deliverability test.', optional: true },
    { id: 'B1-03', title: 'Add the unsubscribe link guard', details: 'kept in the file only' },
    { id: 'bad id!', title: 'Should be dropped', why: 'invalid id' },
    { id: 'B1-04', title: '   ', why: 'no label' },
    { id: 'B1-05', title: 'Ship the fix', requires: ['B1-01', 'B1-99', 'B1-01'] },
    { id: 'B1-06', title: 'Gated on an item not in the list', depends_on: ['B1-77'] },
  ],
  groups: [
    { id: 'A', name: 'Plumbing', items: ['B1-01', 'B1-02'] },
    { id: 'B', name: 'Newsletter', items: ['B1-03', 'B1-05', 'B1-06'] },
  ],
};

test('--outcome posts the declared outcome and validates the vocabulary', async () => {
  await withStub(async ({ cfg, stub }) => {
    for (const outcome of ['read', 'work', 'execute']) {
      const r = run(cfg, ['inbox', 'send', '--title', 'Decision', '--outcome', outcome, '--execution', '{"description":"Update the config file"}']);
      assert.equal(r.code, 0, r.err);
      const body = lastBody(stub);
      assert.equal(body.outcome, outcome);
      assert.deepEqual(body.execution, { description: 'Update the config file' });
    }
    const bad = run(cfg, ['inbox', 'send', '--title', 'x', '--outcome', 'ship']);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--outcome must be read, work or execute/);
  });
});

test('--outcome alone with no other content still requires something to send', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--outcome', 'read']);
    assert.equal(r.code, 2);
    assert.match(r.err, /usage: orbit inbox send/);
    assert.equal(stub.requests().length, 0);
  });
});

test('--execution and --execution-file accept an object with description or kind', async () => {
  await withStub(async ({ cfg, stub, d }) => {
    const far = run(cfg, ['inbox', 'send', '--title', 'Execute?', '--outcome', 'execute',
      '--execution', '{"kind":"archive_items","label":"Archive","reversible":true,"external":false}']);
    assert.equal(far.code, 0, far.err);
    assert.deepEqual(lastBody(stub).execution, { kind: 'archive_items', label: 'Archive', reversible: true, external: false });

    const file = join(d, 'execution.json');
    writeFileSync(file, JSON.stringify({ kind: 'add_note', description: 'Add a note to the object' }));
    const near = run(cfg, ['inbox', 'send', '--title', 'Execute?', '--outcome', 'execute', '--execution-file', file]);
    assert.equal(near.code, 0, near.err);
    assert.deepEqual(lastBody(stub).execution, { kind: 'add_note', description: 'Add a note to the object' });
  });
});

test('invalid --execution inputs fail client-side with exit 2 and send nothing', async () => {
  await withStub(async ({ cfg, stub }) => {
    for (const [extra, want] of [
      [['--execution', 'not json'], /execution must be valid JSON/],
      [['--execution', '["a"]'], /--execution must be a JSON object/],
      [['--execution', '{"label":"none"}'], /declare a description or kind/],
      [['--execution', '{"description":"   "}'], /declare a description or kind/],
      [['--execution-file', '/nonexistent/execution.json'], /execution-file: cannot read/],
      [['--execution', '{"kind":"x"}', '--execution-file', '/tmp/none.json'], /use only one/],
    ]) {
      const before = stub.requests().length;
      const r = run(cfg, ['inbox', 'send', '--title', 'x', ...extra]);
      assert.equal(r.code, 2, `${extra.join(' ')} -> ${r.code} ${r.err}`);
      assert.match(r.err, want);
      assert.equal(stub.requests().length, before, `${extra.join(' ')} must not reach the server`);
    }
  });
});

test('--kind merges into details.kind and conflicts with details.kind', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--title', 'Sprint complete', '--text', 'Done.', '--kind', 'sprint-completion',
      '--details', '{"other":"kept"}']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(lastBody(stub).details, { other: 'kept', kind: 'sprint-completion' });

    const fresh = run(cfg, ['inbox', 'send', '--title', 'Decision', '--kind', 'decision']);
    assert.equal(fresh.code, 0, fresh.err);
    assert.deepEqual(lastBody(stub).details, { kind: 'decision' });

    const conflict = run(cfg, ['inbox', 'send', '--title', 'x', '--details', '{"kind":"update"}', '--kind', 'decision']);
    assert.equal(conflict.code, 2);
    assert.match(conflict.err, /--kind conflicts with details\.kind/);

    const nonObject = run(cfg, ['inbox', 'send', '--title', 'x', '--details', '["a"]', '--kind', 'decision']);
    assert.equal(nonObject.code, 2);
    assert.match(nonObject.err, /--details must be a JSON object/);
  });
});

test('--items-file normalizes a batch file: aliases, groups, requires and dropped rows', async () => {
  await withStub(async ({ cfg, stub, d }) => {
    const file = join(d, 'batch1-items.json');
    writeFileSync(file, JSON.stringify(batch1));
    const r = run(cfg, ['inbox', 'send', '--title', 'Batch 1', '--text', 'Approve the fixes.', '--kind', 'approval-batch', '--items-file', file]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /invalid id.*dropped/);
    assert.match(r.err, /B1-04.*no label\/title/);
    const body = lastBody(stub);
    assert.equal(body.details.kind, 'approval-batch');
    assert.deepEqual(body.details.items, [
      { id: 'B1-01', label: 'Fix the signup redirect', detail: 'It drops the invite token.', group: 'A' },
      { id: 'B1-02', label: 'Raise the newsletter send cap', detail: 'Only after a fresh deliverability test.', group: 'A' },
      { id: 'B1-03', label: 'Add the unsubscribe link guard', group: 'B' },
      { id: 'B1-05', label: 'Ship the fix', group: 'B', requires: ['B1-01'] },
      { id: 'B1-06', label: 'Gated on an item not in the list', group: 'B' },
    ]);
    // Unknown keys from the file (optional, recommended, details) never reach the payload.
    assert.ok(!JSON.stringify(body.details.items).includes('recommended'));
    assert.ok(!JSON.stringify(body.details.items).includes('optional'));
  });
});

test('--items accepts inline JSON in either shape and rejects malformed input', async () => {
  await withStub(async ({ cfg, stub, d }) => {
    const inline = run(cfg, ['inbox', 'send', '--title', 'Two fixes', '--items',
      '[{"id":"A1","label":"Fix one","detail":"d"},{"id":"A2","title":"Fix two","summary":"alias detail"}]']);
    assert.equal(inline.code, 0, inline.err);
    assert.deepEqual(lastBody(stub).details.items, [
      { id: 'A1', label: 'Fix one', detail: 'd' },
      { id: 'A2', label: 'Fix two', detail: 'alias detail' },
    ]);
    assert.equal(lastBody(stub).details.kind, undefined);

    const badJson = run(cfg, ['inbox', 'send', '--title', 'x', '--items', '{not json']);
    assert.equal(badJson.code, 2);
    assert.match(badJson.err, /items must be valid JSON/);

    const badShape = run(cfg, ['inbox', 'send', '--title', 'x', '--items', '{"nope":1}']);
    assert.equal(badShape.code, 2);
    assert.match(badShape.err, /items JSON must be an ActionItem\[\]/);

    const tooMany = run(cfg, ['inbox', 'send', '--title', 'x', '--items',
      JSON.stringify(Array.from({ length: 51 }, (_, i) => ({ id: `I${i + 1}`, label: `Item ${i + 1}` })))]);
    assert.equal(tooMany.code, 2);
    assert.match(tooMany.err, /at most 50 action items/);

    const missing = run(cfg, ['inbox', 'send', '--title', 'x', '--items-file', '/nonexistent/items.json']);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /items-file: cannot read/);

    const both = run(cfg, ['inbox', 'send', '--title', 'x', '--items', '[]', '--items-file', '/tmp/other.json']);
    assert.equal(both.code, 2);
    assert.match(both.err, /use only one of --items or --items-file/);

    const conflicts = run(cfg, ['inbox', 'send', '--title', 'x', '--details', '{"items":9}', '--items', '[]']);
    assert.equal(conflicts.code, 2);
    assert.match(conflicts.err, /--items conflicts with details\.items/);

    const nonObject = run(cfg, ['inbox', 'send', '--title', 'x', '--details', '5', '--items', '[]']);
    assert.equal(nonObject.code, 2);
    assert.match(nonObject.err, /--details must be a JSON object/);
  });
});

test('--primary-ref marks one ref primary, orders it first, and obeys the 10-ref limit', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, [
      'inbox', 'send', '--title', 'Sprint complete', '--text', 'Read the index.',
      '--ref', 'folder:fld_0000000000000001',
      '--primary-ref', 'file:file_00000000000000ab=00-START-HERE.md',
      '--ref', 'artifact:posts=a=b',
    ]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(lastBody(stub).refs, [
      { kind: 'file', id: 'file_00000000000000ab', label: '00-START-HERE.md', primary: true },
      { kind: 'folder', id: 'fld_0000000000000001' },
      { kind: 'artifact', id: 'posts', label: 'a=b' },
    ]);

    // A comma inside a primary label is part of the label, not a second ref.
    const comma = run(cfg, ['inbox', 'send', '--title', 'x', '--primary-ref', 'file:file_00000000000000ab=Notes, part 1']);
    assert.equal(comma.code, 0, comma.err);
    assert.deepEqual(lastBody(stub).refs, [
      { kind: 'file', id: 'file_00000000000000ab', label: 'Notes, part 1', primary: true },
    ]);

    // 9 ordinary refs + 1 primary = 10 total: allowed.
    const nine = Array.from({ length: 9 }, () => ['--ref', 'folder:fld_0000000000000001']).flat();
    const ok = run(cfg, ['inbox', 'send', '--title', 'x', '--primary-ref', 'file:file_00000000000000ab', ...nine]);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(lastBody(stub).refs.length, 10);
    assert.equal(lastBody(stub).refs[0].primary, true);

    // 10 ordinary refs + 1 primary = 11: rejected before any request.
    const before = stub.requests().length;
    const ten = Array.from({ length: 10 }, () => ['--ref', 'folder:fld_0000000000000001']).flat();
    const over = run(cfg, ['inbox', 'send', '--title', 'x', '--primary-ref', 'file:file_00000000000000ab', ...ten]);
    assert.equal(over.code, 2);
    assert.match(over.err, /--ref accepts at most 10 references/);

    const twice = run(cfg, ['inbox', 'send', '--title', 'x', '--primary-ref', 'file:file_00000000000000ab', '--primary-ref', 'file:file_00000000000000cd']);
    assert.equal(twice.code, 2);
    assert.match(twice.err, /one --primary-ref only/);

    const bad = run(cfg, ['inbox', 'send', '--title', 'x', '--primary-ref', 'file:fld_0000000000000001']);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--primary-ref file needs a file_… id/);

    assert.equal(stub.requests().length, before + 0, 'no rejected invocation reached the server');
  });
});

test('a send with no new flags keeps the legacy payload shape', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--title', 'Plain', '--text', 'body']);
    assert.equal(r.code, 0, r.err);
    const body = lastBody(stub);
    assert.equal('outcome' in body, false);
    assert.equal('execution' in body, false);
    assert.equal('details' in body, false);
    assert.equal('refs' in body, false);
  });
});

test('long titles, ten refs and an external id survive the boundary intact', async () => {
  await withStub(async ({ cfg, stub }) => {
    const title = `Batch review — ${'a'.repeat(400)}`;
    const refs = Array.from({ length: 10 }, (_, i) => ['--ref', `file:file_0000000000000${String(i).padStart(3, '0')}`]).flat();
    const r = run(cfg, ['inbox', 'send', '--title', title, '--text', 'body', '--id', 'batch-1-2026-12-23', ...refs]);
    assert.equal(r.code, 0, r.err);
    const body = lastBody(stub);
    assert.equal(body.title, title);
    assert.equal(body.externalId, 'batch-1-2026-12-23');
    assert.equal(body.refs.length, 10);
    assert.ok(body.refs.every((ref) => ref.primary === undefined));
  });
});

test('inbox update accepts --primary-ref without changing ordinary refs', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'update', 'inbox_1', '--primary-ref', 'file:file_00000000000000ab=Index']);
    assert.equal(r.code, 0, r.err);
    const req = stub.requests().at(-1);
    assert.equal(req.method, 'PATCH');
    assert.deepEqual(JSON.parse(req.body).refs, [
      { kind: 'file', id: 'file_00000000000000ab', label: 'Index', primary: true },
    ]);
  });
});

test('normalizeCliActionItems: aliases, clamps, requires filtering, dedupe and warnings', () => {
  const out = normalizeCliActionItems({
    items: [
      { id: 'A1', title: `  ${'T'.repeat(200)}  `, why: `  ${'W'.repeat(300)}  `, extra: 'drop me', label: 'label wins' },
      { id: 'A2', label: 'Second', detail: 'canonical detail', summary: 'alias ignored' },
      { id: 'A2', label: 'Duplicate' },
      { id: 'A3', summary: 'summary fills detail' },
      { '-bad': 'x', label: 'invalid id' },
      'not an object',
      { id: 'A4', label: 'Requires many', requires: ['A1', 'A2', 'A4', 'missing', 'A1'] },
      { id: 'A5', label: 'Depends on A4', depends_on: ['A4'] },
    ],
    groups: [{ id: 'G1', name: 'Group one', items: ['A1', 'A2'] }],
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.items, [
    { id: 'A1', label: 'label wins', detail: 'W'.repeat(240), group: 'G1' },
    { id: 'A2', label: 'Second', detail: 'canonical detail', group: 'G1' },
    { id: 'A4', label: 'Requires many', requires: ['A1', 'A2', 'A4'] },
    { id: 'A5', label: 'Depends on A4', requires: ['A4'] },
  ]);
  assert.ok(out.warnings.length >= 4);
  assert.ok(out.warnings.some((w) => /repeats an id/.test(w)));
  assert.ok(out.warnings.some((w) => /invalid id/.test(w)));
  assert.ok(out.warnings.some((w) => /not an object/.test(w)));

  const longLabel = normalizeCliActionItems([{ id: 'L1', title: 'x'.repeat(200) }]);
  assert.equal(longLabel.items[0].label.length, 120);

  const tooMany = normalizeCliActionItems(Array.from({ length: 51 }, (_, i) => ({ id: `I${i}`, label: 'x' })));
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.reason, /at most 50/);

  const wrongShape = normalizeCliActionItems({ items: 'nope' });
  assert.equal(wrongShape.ok, false);
});
