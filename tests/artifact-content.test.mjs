// The CLI is the path the agent actually uses to publish a revision. Two silent
// failures lived here: `readBody()` returned '' when no source was given, and a bare
// `--file` became boolean `true` (a readFileSync TypeError). Both look like a
// transport problem, not "the document never arrived". These drive the real binary
// against a recording stub and assert the request body, or the clear refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-content-'));
const sleep = (ms) => spawnSync('sleep', [String(ms / 1000)]);

function run(cfg, args, env = {}) {
  const base = { ...process.env, ORBIT_CONFIG: cfg };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { ...base, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// A recording server in its own process: spawnSync blocks this process's event loop,
// so an in-process server would never answer the CLI child.
function startStub() {
  const d = dir();
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.jsonl');
  const stub = join(d, 'stub.mjs');
  writeFileSync(stub, `import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const [portFile, logFile] = process.argv.slice(2);
const s = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(logFile, JSON.stringify({ method: req.method, url: req.url, body }) + '\\n');
    if (String(req.url).includes('conflict')) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'conflict', currentRevisionId: 'rev_new' }));
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ revision: { id: 'rev_stub', number: 2 } }));
  });
});
s.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(s.address().port)));
`);
  const proc = spawn(process.execPath, [stub, portFile, logFile], { stdio: 'ignore' });
  for (let i = 0; i < 40 && !existsSync(portFile); i += 1) sleep(50);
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
    assert.equal(run(cfg, ['login', '--url', stub.base, '--token', 'tok']).code, 0);
    await fn({ cfg, stub });
  } finally {
    stub.stop();
  }
}

test('an inline --text revision publishes that exact body', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text', '# Guide\n\nTightened section 2.']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    const body = JSON.parse(req.body);
    assert.equal(req.url, '/api/v1/objects/art_1/revisions');
    assert.equal(body.content, '# Guide\n\nTightened section 2.');
    assert.equal(body.source, 'cli');
  });
});

test('a file-based revision publishes the file contents', async () => {
  await withStub(async ({ cfg, stub }) => {
    const draft = join(dir(), 'draft.md');
    writeFileSync(draft, '# Facilitator guide\n\n19,158 bytes worth of real content.\n');
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--file', draft]);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(JSON.parse(req.body).content, readFileSync(draft, 'utf8'));
  });
});

test('a legitimate short revision is accepted', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text', 'OK']);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(stub.requests()[0].body).content, 'OK');
  });
});

test('a missing file fails clearly, names the path, and posts nothing', async () => {
  await withStub(async ({ cfg, stub }) => {
    const missing = join(dir(), 'nope.md');
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--file', missing]);
    assert.equal(r.code, 2);
    assert.match(r.err, /cannot read/);
    assert.ok(r.err.includes(missing), `the error must name the path: ${r.err}`);
    assert.equal(stub.requests().length, 0, 'a failed read must not publish a revision');
  });
});

test('an empty file fails clearly and posts nothing', async () => {
  await withStub(async ({ cfg, stub }) => {
    const empty = join(dir(), 'empty.md');
    writeFileSync(empty, '   \n\t\n');
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--file', empty]);
    assert.equal(r.code, 2);
    assert.match(r.err, /is empty/);
    assert.equal(stub.requests().length, 0);
  });
});

test('a bare --file is a usage error, not a TypeError', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--file']);
    assert.equal(r.code, 2);
    assert.match(r.err, /--file needs a path/);
    assert.doesNotMatch(r.err, /ERR_INVALID_ARG_TYPE|TypeError/);
    assert.equal(stub.requests().length, 0);
  });
});

test('no content source is a usage error, not a silent empty revision', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1']);
    assert.equal(r.code, 2);
    assert.match(r.err, /no content source/);
    assert.equal(stub.requests().length, 0);
  });
});

test('two content sources are refused instead of resolved by precedence', async () => {
  await withStub(async ({ cfg, stub }) => {
    const draft = join(dir(), 'draft.md');
    writeFileSync(draft, 'file body');
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text', 'inline body', '--file', draft]);
    assert.equal(r.code, 2);
    assert.match(r.err, /choose one source/);
    assert.equal(stub.requests().length, 0);
  });
});

test('--expected-revision is forwarded so a stale write is refused', async () => {
  await withStub(async ({ cfg, stub }) => {
    const ok = run(cfg, ['artifact', 'revise', 'art_1', '--text', 'body', '--expected-revision', 'rev_1']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(stub.requests()[0].body).expectedRevisionId, 'rev_1');

    const stale = run(cfg, ['artifact', 'revise', 'conflict', '--text', 'stale body', '--expected-revision', 'rev_1']);
    assert.equal(stale.code, 1);
    assert.match(stale.err, /current revision is rev_new|current revision rev_new/);
    assert.match(stale.err, /left intact/);
  });
});
