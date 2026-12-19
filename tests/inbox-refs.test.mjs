// `orbit inbox send --ref` / `orbit inbox update --ref` / `orbit inbox show` refs.
// Drives the real CLI as a subprocess against a recording HTTP stub of the inbox API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-refs-'));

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
const RESOLVED = {
  kind: 'file', id: 'file_00000000000000ab', label: 'View sprint report',
  state: 'ok', available: true, title: 'report.pdf', filename: 'report.pdf',
  mime: 'application/pdf', size: 9, file_kind: 'pdf', content_available: true,
  route: '/files/file_00000000000000ab/view?from=inbox:inbox_1',
};
const ITEM = {
  id: 'inbox_1', status: 'pending', title: 'Sprint complete', body: 'All done.',
  refs: [RESOLVED],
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
    await fn({ cfg, stub });
  } finally {
    stub.stop();
  }
}

test('inbox send --ref posts structured refs (repeatable, labels with =) and prints the link', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, [
      'inbox', 'send', '--title', 'Sprint complete', '--text', 'All done.',
      '--ref', 'file:file_00000000000000ab=View sprint report',
      '--ref', 'folder:fld_0000000000000001',
      '--ref', 'artifact:posts=a=b', // label is everything after the first =
    ]);
    assert.equal(r.code, 0, r.err);
    const req = stub.requests().at(-1);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/inbox');
    const body = JSON.parse(req.body);
    assert.deepEqual(body.refs, [
      { kind: 'file', id: 'file_00000000000000ab', label: 'View sprint report' },
      { kind: 'folder', id: 'fld_0000000000000001' },
      { kind: 'artifact', id: 'posts', label: 'a=b' },
    ]);
    assert.match(r.out, /ref\tfile\tfile_00000000000000ab\tok\tView sprint report\t\/files\/file_00000000000000ab\/view\?from=inbox:inbox_1/);
  });
});

test('inbox send without --ref does not send a refs field', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--title', 'Plain', '--text', 'body']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests().at(-1).body);
    assert.equal('refs' in body, false);
  });
});

test('inbox send with only a --ref is accepted', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--ref', 'file:file_00000000000000ab']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests().at(-1).body);
    assert.deepEqual(body.refs, [{ kind: 'file', id: 'file_00000000000000ab' }]);
    assert.equal(body.type, 'message');
  });
});

test('invalid --ref syntax fails client-side with exit 2 and sends nothing', async () => {
  await withStub(async ({ cfg, stub }) => {
    const bad = [
      ['inbox', 'send', '--title', 'x', '--ref', 'file'],
      ['inbox', 'send', '--title', 'x', '--ref', 'doc:abc'],
      ['inbox', 'send', '--title', 'x', '--ref', 'file:fld_0000000000000001'],
      ['inbox', 'send', '--title', 'x', '--ref', 'folder:file_00000000000000ab'],
      ['inbox', 'send', '--title', 'x', '--ref', 'work:bad id!'],
      ['inbox', 'send', '--title', 'x', ...Array.from({ length: 11 }, () => ['--ref', 'folder:fld_0000000000000001']).flat()],
    ];
    for (const args of bad) {
      const r = run(cfg, args);
      assert.equal(r.code, 2, `${args.join(' ')} -> ${r.code} ${r.err}`);
      assert.match(r.err, /--ref/);
    }
    assert.equal(stub.requests().length, 0);
  });
});

test('inbox update --ref replaces refs, --clear-refs sends []', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r1 = run(cfg, ['inbox', 'update', 'inbox_1', '--ref', 'file:file_00000000000000ab=New label']);
    assert.equal(r1.code, 0, r1.err);
    const req1 = stub.requests().at(-1);
    assert.equal(req1.method, 'PATCH');
    assert.equal(req1.url, '/api/v1/inbox/inbox_1');
    assert.deepEqual(JSON.parse(req1.body).refs, [{ kind: 'file', id: 'file_00000000000000ab', label: 'New label' }]);

    const r2 = run(cfg, ['inbox', 'update', 'inbox_1', '--clear-refs']);
    assert.equal(r2.code, 0, r2.err);
    assert.deepEqual(JSON.parse(stub.requests().at(-1).body).refs, []);

    const empty = run(cfg, ['inbox', 'update', 'inbox_1']);
    assert.equal(empty.code, 2);
    assert.match(empty.err, /usage: orbit inbox update/);
  });
});

test('inbox show prints each ref and --json includes the resolved refs', async () => {
  await withStub(async ({ cfg }) => {
    const human = run(cfg, ['inbox', 'show', 'inbox_1']);
    assert.equal(human.code, 0, human.err);
    assert.match(human.out, /^inbox_1\tpending\tSprint complete/m);
    assert.match(human.out, /\n  ref\tfile\tfile_00000000000000ab\tok\tView sprint report\t\/files\/file_00000000000000ab\/view\?from=inbox:inbox_1/);

    const json = run(cfg, ['inbox', 'show', 'inbox_1', '--json']);
    assert.equal(json.code, 0, json.err);
    const parsed = JSON.parse(json.out);
    assert.equal(parsed.item.refs[0].state, 'ok');
    assert.equal(parsed.item.refs[0].route, '/files/file_00000000000000ab/view?from=inbox:inbox_1');
  });
});

test('--help mentions the --ref syntax', async () => {
  const r = run('/nonexistent-config.json', ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /--ref kind:id\[=label\]/);
});
