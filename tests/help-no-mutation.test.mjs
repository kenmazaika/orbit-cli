// Help is a read-only operation. `orbit artifact create -h` used to create an empty
// artifact titled "-h", because the parser only recognised the long `--help` form: `-h`
// fell through to the positional list and became a title. The same hole existed on every
// other mutating verb, and several verbs also sent a write with a missing or malformed
// argument (for example `artifact revise` with no id posted to /objects/undefined).
//
// These tests drive the real binary against a recording HTTP stub. Help and invalid
// arguments must exit non-zero-or-zero-as-specified with the stub seeing *zero* requests;
// a valid invocation must still reach the API. Red on 4d25435, green after the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-help-'));

function run(cfg, args, env = {}) {
  const base = { ...process.env, ORBIT_CONFIG: cfg };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { ...base, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr, signal: r.signal };
}

function writeConfig(cfg, base) {
  writeFileSync(cfg, JSON.stringify({ baseUrl: base, token: 'tok' }, null, 2));
}

// The recording server must live in its own process: spawnSync blocks this process's
// event loop, so an in-process server would never answer the CLI child.
function startStub() {
  const d = dir();
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.jsonl');
  const stub = join(d, 'stub.mjs');
  writeFileSync(stub, `import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const [portFile, logFile] = process.argv.slice(2);
function reply(req) {
  const url = String(req.url || '');
  if (req.method === 'GET') {
    if (/^\\/api\\/v1\\/dispatches\\//.test(url)) return { dispatch: { id: 'disp_1', slug: 's', title: 't', currentRevisionId: 'rev_1' } };
    return { objects: [], revisions: [], artifacts: [] };
  }
  if (url === '/api/v1/objects') return { object: { id: 'obj_1', kind: 'orbit.artifact', title: 'fixture' } };
  if (/\\/revisions$/.test(url)) return { revision: { id: 'rev_2', number: 2 } };
  if (url === '/api/v1/dispatches') return { dispatch: { id: 'disp_1' } };
  if (url === '/api/v1/inbox') return { item: { id: 'inbox_1' } };
  if (/\\/feedback$/.test(url)) return { request: { id: 'req_1' } };
  return { ok: true };
}
const s = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    appendFileSync(logFile, JSON.stringify({ method: req.method, url: req.url, body }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply(req)));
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
    writeConfig(cfg, stub.base);
    await fn({ cfg, stub });
  } finally {
    stub.stop();
  }
}

function draftFile(contents = '# Facility guide\n\nA real body.\n') {
  const path = join(dir(), 'draft.md');
  writeFileSync(path, contents);
  return path;
}

// Every mutating verb, with `-h` placed before any value-taking flag so the parser has a
// chance to keep it as help rather than consuming it as that flag's value. On 4d25435 each
// of these reaches the API (or, for dispatch revise, a GET followed by a TypeError).
const MUTATING_HELP = [
  ['artifact', 'create', '-h', '--title', 'Fixture'],
  ['artifact', 'revise', 'art_1', '-h', '--text', 'body'],
  ['artifact', 'feedback', 'art_1', '-h', '--text', 'good'],
  ['object', 'create', '-h', '--kind', 'note', '--title', 'Fixture'],
  ['object', 'update', 'obj_1', '-h', '--title', 'Fixture'],
  ['object', 'revisions', 'obj_1', '--create', '-h', '--text', 'body'],
  ['object', 'relations', 'obj_1', '--add', '-h', '--to', 'obj_2', '--relation', 'ref'],
  ['dispatch', 'archive', 'disp_1', '-h'],
  ['dispatch', 'revise', 'disp_1', '-h', '--text', 'body'],
  ['inbox', 'send', '-h', '--title', 'Hi'],
  ['inbox', 'respond', 'inbox_1', '-h', '--instruction', 'ok'],
  ['inbox', 'submit', 'inbox_1', '-h'],
  ['inbox', 'close', 'inbox_1', '-h'],
  ['actions', 'claim', 'act_1', '-h'],
  ['actions', 'progress', 'act_1', '-h', '--message', 'working'],
  ['actions', 'complete', 'act_1', '-h', '--message', 'done'],
  ['actions', 'fail', 'act_1', '-h', '--error', 'boom'],
];

for (const args of MUTATING_HELP) {
  const label = args.filter((a) => a !== '-h').join(' ');

  test(`${label} -h prints help and writes nothing`, async () => {
    await withStub(async ({ cfg, stub }) => {
      const r = run(cfg, args);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /orbit \d+\.\d+\.\d+\n/);
      assert.match(r.out, /Flags: --json/);
      assert.equal(stub.requests().length, 0, `help must not call the API: ${JSON.stringify(stub.requests())}`);
    });
  });

  test(`${label} --help prints help and writes nothing`, async () => {
    await withStub(async ({ cfg, stub }) => {
      const r = run(cfg, args.map((a) => (a === '-h' ? '--help' : a)));
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /orbit \d+\.\d+\.\d+\n/);
      assert.equal(stub.requests().length, 0, `help must not call the API: ${JSON.stringify(stub.requests())}`);
    });
  });
}

test('dispatch publish <file> -h publishes nothing', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['dispatch', 'publish', draftFile(), '-h']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /orbit \d+\.\d+\.\d+\n/);
    assert.equal(stub.requests().length, 0, `help must not publish: ${JSON.stringify(stub.requests())}`);
  });
});

test('-h immediately after a value flag is help, not that flag\'s value', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text', '-h']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /orbit \d+\.\d+\.\d+\n/);
    assert.equal(stub.requests().length, 0);
  });
});

test('login -h prints help and writes no config', () => {
  const cfg = join(dir(), 'config.json');
  const r = run(cfg, ['login', '-h']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /orbit \d+\.\d+\.\d+\n/);
  assert.equal(existsSync(cfg), false, 'help must not save credentials');
});

// Invalid or incomplete arguments must produce a usage error *before* any request, not a
// write to a path built from `undefined`. Each row previously reached the stub on 4d25435
// unless noted; the assertion is the same either way: exit non-zero, say why, zero requests.
const INVALID = [
  { args: ['artifact', 'create'], name: 'artifact create without a title', usage: /usage: orbit artifact create/ },
  { args: ['artifact', 'create', '--title'], name: 'artifact create with a valueless --title', usage: /--title needs a value/ },
  { args: ['artifact', 'revise', '--text', 'body'], name: 'artifact revise without an id', usage: /usage: orbit artifact revise/ },
  { args: ['artifact', 'feedback', '--text', 'good'], name: 'artifact feedback without an id', usage: /usage: orbit artifact feedback/ },
  { args: ['object', 'create', '--kind', 'note'], name: 'object create without a title', usage: /usage: orbit object create/ },
  { args: ['object', 'create', '--kind', 'note', '--title', 'x', '--data', 'notjson'], name: 'object create with malformed --data', usage: /--data must be valid JSON/ },
  { args: ['object', 'update', '--title', 'x'], name: 'object update without an id', usage: /usage: orbit object update/ },
  { args: ['object', 'update', 'obj_1'], name: 'object update with nothing to change', usage: /usage: orbit object update/ },
  { args: ['object', 'revisions', '--create', '--text', 'body'], name: 'object revisions --create without an id', usage: /usage: orbit object revisions/ },
  { args: ['object', 'relations', '--add', '--to', 'obj_2', '--relation', 'ref'], name: 'object relations --add without an id', usage: /usage: orbit object relations/ },
  { args: ['object', 'relations', 'obj_1', '--add', '--relation', 'ref'], name: 'object relations --add without --to', usage: /--to needs a value/ },
  { args: ['object', 'relations', 'obj_1', '--add', '--to', 'obj_2'], name: 'object relations --add without --relation', usage: /--relation needs a value/ },
  { args: ['dispatch', 'archive'], name: 'dispatch archive without an id', usage: /usage: orbit dispatch archive/ },
  { args: ['inbox', 'send'], name: 'inbox send with no title or body', usage: /usage: orbit inbox send/ },
  { args: ['inbox', 'send', '--type', 'bogus', '--title', 'x'], name: 'inbox send with an unknown --type', usage: /--type must be message or decision/ },
  { args: ['inbox', 'respond'], name: 'inbox respond without an id', usage: /usage: orbit inbox respond/ },
  { args: ['inbox', 'respond', 'inbox_1'], name: 'inbox respond with nothing to respond with', usage: /usage: orbit inbox respond/ },
  { args: ['inbox', 'submit'], name: 'inbox submit without an id', usage: /usage: orbit inbox submit/ },
  { args: ['inbox', 'close'], name: 'inbox close without an id', usage: /usage: orbit inbox close/ },
  { args: ['actions', 'claim'], name: 'actions claim without an id', usage: /usage: orbit actions claim/ },
  { args: ['actions', 'progress', 'act_1'], name: 'actions progress without a message', usage: /usage: orbit actions progress/ },
  { args: ['login'], name: 'login with no arguments', usage: /usage: orbit login/ },
];

for (const { args, name, usage } of INVALID) {
  test(`${name} is a usage error with zero writes`, async () => {
    await withStub(async ({ cfg, stub }) => {
      const r = run(cfg, args);
      assert.notEqual(r.code, 0, `expected a non-zero exit, got ${r.code}: ${r.out}`);
      assert.match(r.err, usage);
      assert.equal(stub.requests().length, 0, `invalid arguments must not call the API: ${JSON.stringify(stub.requests())}`);
    });
  });
}

test('a bare short option other than -h is refused instead of becoming a title', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'create', '-x', '--title', 'Fixture']);
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown option -x/);
    assert.equal(stub.requests().length, 0);
  });
});

// Guard against over-correction: these are legitimate invocations and must still reach
// the API with the same shape they had before the fix.

test('artifact create --title still creates an artifact', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'create', '--title', 'Release notes']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/objects');
    const body = JSON.parse(req.body);
    assert.equal(body.kind, 'orbit.artifact');
    assert.equal(body.title, 'Release notes');
  });
});

test('artifact create <title> positional still creates an artifact', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'create', 'Positional title']);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(stub.requests()[0].body).title, 'Positional title');
  });
});

test('artifact revise --text=-h still publishes the literal body "-h"', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text=-h']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.url, '/api/v1/objects/art_1/revisions');
    assert.equal(JSON.parse(req.body).content, '-h');
  });
});

test('dash-leading --text content is still accepted', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['artifact', 'revise', 'art_1', '--text', '- first bullet']);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(stub.requests()[0].body).content, '- first bullet');
  });
});

test('object create with valid arguments still posts', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['object', 'create', '--kind', 'note', '--title', 'Fixture']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.kind, 'note');
    assert.equal(body.title, 'Fixture');
  });
});

test('object update with a real change still patches', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['object', 'update', 'obj_1', '--title', 'Renamed']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'PATCH');
    assert.equal(req.url, '/api/v1/objects/obj_1');
    assert.equal(JSON.parse(req.body).title, 'Renamed');
  });
});

test('inbox send with a title still posts a message', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--title', 'Heads up', '--text', 'Body']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/inbox');
    const body = JSON.parse(req.body);
    assert.equal(body.title, 'Heads up');
    assert.equal(body.body, 'Body');
  });
});

test('inbox send --text with no title still posts a message (documented usage)', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--text', 'Hello.']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.body, 'Hello.');
    assert.equal(body.title, 'Hello.');
  });
});

test('inbox send with choices and no title still posts a decision', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['inbox', 'send', '--type', 'decision', '--actions', 'Start work', '--actions', 'Dismiss']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.type, 'decision');
    assert.deepEqual(body.choices, ['Start work', 'Dismiss']);
  });
});

test('actions claim with an id still posts a claim', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['actions', 'claim', 'act_1']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/agent/actions/act_1/claim');
  });
});

test('dispatch publish --draft with a valid file still creates a draft', async () => {
  await withStub(async ({ cfg, stub }) => {
    const r = run(cfg, ['dispatch', 'publish', draftFile(), '--draft', '--title', 'Facility guide']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/dispatches');
    const body = JSON.parse(req.body);
    assert.match(body.content, /Facility guide/);
    assert.equal(body.title, 'Facility guide');
    assert.equal(body.slug, 'draft');
  });
});
