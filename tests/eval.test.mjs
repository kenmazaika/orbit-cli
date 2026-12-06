// The `orbit eval` surface is how an RSI harness imports examples and retrieves
// labels. These tests drive the real binary against a recording stub and assert the
// exact request bodies, because a silently reordered or renamed field would break
// the import without any visible error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const sleep = (ms) => spawnSync('sleep', [String(ms / 1000)]);

function dir() { return mkdtempSync(join(tmpdir(), 'orbit-cli-eval-')); }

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
    if (String(req.url).includes('format=jsonl')) {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{"schema":"orbit.evaluation_export/v1","item_id":"it1","label":{"label":"useful"}}\\n');
      return;
    }
    res.writeHead(String(req.method) === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, batch_id: 'B', item_id: 'it1', label: { id: 'lbl_1' } }));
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

function configFor(base) {
  const file = join(dir(), 'config.json');
  writeFileSync(file, JSON.stringify({ baseUrl: base, token: 'tok_eval' }));
  return file;
}

function run(config, args, env = {}) {
  const base = { ...process.env, ORBIT_CONFIG: config };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...base, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function withStub(fn) {
  const stub = startStub();
  try { await fn(stub, configFor(stub.base)); }
  finally { stub.stop(); }
}

test('batch create maps flags to the ingestion contract', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'batch', 'create', '--client-batch-id', 'rsi-v2',
      '--experiment-id', 'exp_rsi_v2', '--name', 'RSI v2', '--origin', 'experimental',
      '--split-strategy', 'explicit', '--holdout-locked', '--json']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/evaluation/batches');
    const body = JSON.parse(req.body);
    assert.deepEqual(body, {
      clientBatchId: 'rsi-v2', experimentId: 'exp_rsi_v2', name: 'RSI v2',
      origin: 'experimental', splitStrategy: 'explicit', holdoutLocked: true, blind: true,
    });
  });
});

test('item add sends exactly one declared output source', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'item', 'add', 'B', '--client-item-id', 'case/1',
      '--revision', 'rev_1', '--group', 'g1', '--variant', 'candidate', '--json']);
    assert.equal(r.code, 0, r.err);
    const [req] = stub.requests();
    assert.equal(req.url, '/api/v1/evaluation/batches/B/items');
    const body = JSON.parse(req.body);
    assert.equal(body.clientItemId, 'case/1');
    assert.equal(body.outputRevisionId, 'rev_1');
    assert.equal(body.groupId, 'g1');
    assert.equal(body.variantId, 'candidate');
    assert.equal(body.outputText, undefined);
    assert.equal(body.outputObjectId, undefined);
  });
});

test('unmarked free text is refused before any request', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'item', 'add', 'B', '--client-item-id', 'fixture/1', '--text', 'invented']);
    assert.equal(r.code, 2);
    assert.match(r.err, /--origin synthetic-fixture/);
    assert.equal(stub.requests().length, 0, 'a usage error must not reach the server');
  });
});

test('marked free text is submitted as a fixture', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'item', 'add', 'B', '--client-item-id', 'fixture/1',
      '--text', 'planted output', '--origin', 'planted-degradation', '--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.outputText, 'planted output');
    assert.deepEqual(body.datasetClassification, { origin: 'planted-degradation' });
  });
});

test('pair add carries both item ids', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'pair', 'add', 'B', '--client-pair-id', 'pair/1',
      '--a', 'it_a', '--b', 'it_b', '--group', 'g1', '--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.deepEqual(body, { clientPairId: 'pair/1', itemAId: 'it_a', itemBId: 'it_b', groupId: 'g1' });
  });
});

test('individual labels are restricted to the grading vocabulary', async () => {
  await withStub((stub, config) => {
    const bad = run(config, ['eval', 'label', 'item', 'it1', '--label', 'maybe', '--json']);
    assert.equal(bad.code, 2);
    assert.equal(stub.requests().length, 0);

    const ok = run(config, ['eval', 'label', 'item', 'it1', '--label', 'useful',
      '--tag', 'fb.usefulness.useful', '--comment', 'Specific', '--json']);
    assert.equal(ok.code, 0, ok.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.label, 'useful');
    assert.deepEqual(body.tags, ['fb.usefulness.useful']);
    assert.equal(body.comment, 'Specific');
  });
});

test('pair labels send a display position, never an identity', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'label', 'pair', 'pa1', '--choice', 'left', '--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.equal(body.label, 'prefer_left');
    assert.equal(body.itemId, undefined);
    assert.equal(body.variantId, undefined);
  });
});

test('export writes the machine-readable payload to --out', async () => {
  await withStub((stub, config) => {
    const out = join(dir(), 'labels.jsonl');
    const r = run(config, ['eval', 'export', '--batch', 'B', '--split', 'train',
      '--format', 'jsonl', '--out', out]);
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(out, 'utf8'),
      '{"schema":"orbit.evaluation_export/v1","item_id":"it1","label":{"label":"useful"}}\n');
    const req = stub.requests()[0];
    assert.match(req.url, /batch_id=B/);
    assert.match(req.url, /split=train/);
    assert.match(req.url, /format=jsonl/);
  });
});

test('resume reads the manifest so an import can skip stored client ids', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'resume', 'B', '--json']);
    assert.equal(r.code, 0, r.err);
    assert.equal(stub.requests()[0].method, 'GET');
    assert.equal(stub.requests()[0].url, '/api/v1/evaluation/batches/B/resume');
  });
});

test('splits accept repeated group=split assignments', async () => {
  await withStub((stub, config) => {
    const r = run(config, ['eval', 'splits', 'B', '--strategy', 'explicit',
      '--assign', 'g1=train', '--assign', 'g2=holdout', '--json']);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(stub.requests()[0].body);
    assert.deepEqual(body.assignments, { g1: 'train', g2: 'holdout' });
    assert.equal(body.strategy, 'explicit');
  });
});
