// `orbit resolve` is the one lookup an agent uses when a person pastes an id into
// chat. It must resolve the identifiers the product actually hands out (object
// uuid, work_…, artifact slug), fetch the one kind-specific context read, and say
// plainly when the id is not in this workspace — without scanning or listing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-resolve-'));

const STUB = `import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const [portFile, logFile] = process.argv.slice(2);
const OBJECTS = {
  'pricing-position': { id: 'pricing-position', kind: 'orbit.artifact', title: 'Pricing position', status: 'active', currentRevisionId: 'rev_2' },
  'work_abc123def456': { id: 'uuid-work-1', kind: 'orbit.work', title: 'Session', status: 'active' },
};
const server = createServer((req, res) => {
  appendFileSync(logFile, req.method + ' ' + req.url + '\\n');
  const url = String(req.url || '');
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const obj = url.match(/^\\/api\\/v1\\/objects\\/([^/?]+)$/);
  if (obj && req.method === 'GET') {
    const object = OBJECTS[decodeURIComponent(obj[1])];
    return object ? send(200, { object }) : send(404, { error: 'not_found' });
  }
  if (/^\\/api\\/v1\\/objects\\/[^/]+\\/revisions$/.test(url)) {
    return send(200, { revisions: [{ id: 'rev_1', number: 1 }, { id: 'rev_2', number: 2 }] });
  }
  const work = url.match(/^\\/api\\/v1\\/work\\/([^/?]+)$/);
  if (work && req.method === 'GET') {
    return send(200, { work: { id: 'work_abc123def456', state: 'working', mode: 'guided', title: 'Session', goal: 'Find the dead end' },
      messages: [{ role: 'user', text: 'start', createdAt: '2026-12-12T10:00:00Z' }] });
  }
  return send(404, { error: 'not_found' });
});
server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
`;

function stubServer() {
  const d = dir();
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.log');
  const stub = join(d, 'stub.mjs');
  writeFileSync(stub, STUB);
  const child = spawn(process.execPath, [stub, portFile, logFile], { stdio: 'ignore' });
  const deadline = Date.now() + 8000;
  let port = '';
  while (!port && Date.now() < deadline) {
    try { port = readFileSync(portFile, 'utf8').trim(); } catch { /* not written yet */ }
  }
  assert.ok(port, 'stub server did not start');
  return { port, logFile, stop: () => child.kill() };
}

function run(cfg, args) {
  const base = { ...process.env, ORBIT_CONFIG: cfg };
  delete base.ORBIT_TOKEN; delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: base });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function configFor(port) {
  const cfg = join(dir(), 'config.json');
  writeFileSync(cfg, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok' }, null, 2));
  return cfg;
}

test('resolve an artifact fetches the object and its current revision, in two reads', () => {
  const s = stubServer();
  try {
    const cfg = configFor(s.port);
    const r = run(cfg, ['resolve', 'pricing-position']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^orbit\.artifact\tpricing-position\tPricing position\tactive$/m);
    assert.match(r.out, /^revision\tV2\trev_2$/m);
    const calls = readFileSync(s.logFile, 'utf8').trim().split('\n');
    assert.deepEqual(calls, ['GET /api/v1/objects/pricing-position', 'GET /api/v1/objects/pricing-position/revisions']);
  } finally { s.stop(); }
});

test('resolve a work_ id returns the thread context, not just the object', () => {
  const s = stubServer();
  try {
    const cfg = configFor(s.port);
    const r = run(cfg, ['resolve', 'work_abc123def456']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^orbit\.work\tuuid-work-1\tSession\tactive$/m);
    assert.match(r.out, /^work\tworking\tguided\tturns=1/m);
    assert.doesNotMatch(r.out, /workspace scan/i);
  } finally { s.stop(); }
});

test('an unknown id fails closed with a workspace-scoped message and no listing call', () => {
  const s = stubServer();
  try {
    const cfg = configFor(s.port);
    const r = run(cfg, ['resolve', 'not-here']);
    assert.equal(r.code, 1);
    assert.match(r.err, /no object "not-here" in this workspace/);
    const calls = readFileSync(s.logFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.deepEqual(calls, ['GET /api/v1/objects/not-here']);
  } finally { s.stop(); }
});

test('resolve without an id is a usage error and makes no request', () => {
  const s = stubServer();
  try {
    const cfg = configFor(s.port);
    const r = run(cfg, ['resolve']);
    assert.equal(r.code, 2);
    assert.match(r.err, /usage: orbit resolve <id>/);
    let calls = '';
    try { calls = readFileSync(s.logFile, 'utf8').trim(); } catch {}
    assert.equal(calls, '');
  } finally { s.stop(); }
});

test('work show prints the session and its latest turns', () => {
  const s = stubServer();
  try {
    const cfg = configFor(s.port);
    const r = run(cfg, ['work', 'show', 'work_abc123def456']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^work_abc123def456\tworking\tguided\tSession$/m);
    assert.match(r.out, /^goal\tFind the dead end$/m);
    assert.match(r.out, /^user\t/m);
  } finally { s.stop(); }
});
