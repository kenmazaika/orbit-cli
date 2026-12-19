// `orbit files durable …` + retry-on-202 for uncached files (C05 CLI half).
// Real CLI subprocess against the in-memory files stub server; durable stores are
// temporary directories written in the bridge's exact layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const SERVER = new URL('./helpers/files-stub-server.mjs', import.meta.url).pathname;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const dir = (tag = 'run') => mkdtempSync(join(tmpdir(), `orbit-cli-durable-${tag}-`));

const FOLDER = 'fld_000000000000000a';
const IMAGE = 'file_0000000000000002';
const INSTRUCTIONS = 'file_0000000000000001';
const IMAGE_BYTES = 'PNGDATA\u0000\u0001\u0002';
const INSTRUCTIONS_TEXT = '# Instructions\nDo the thing.\n';
const NOW = '2026-12-19T15:00:00.000Z';
const WS = 'ws_test';

function seedWith(overrides = {}) {
  return {
    folders: [{ id: FOLDER, name: 'Timely Rain', parent_id: null }],
    files: [
      { id: INSTRUCTIONS, filename: 'instructions.md', folder_id: FOLDER, content: INSTRUCTIONS_TEXT, mime: 'text/markdown', file_kind: 'markdown', text: true, version_id: 'fver_0000000000000001' },
      { id: IMAGE, filename: 'index.png', folder_id: FOLDER, content: IMAGE_BYTES, mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_0000000000000002' },
    ],
    ...overrides,
  };
}

function startStack(seed) {
  const d = dir('stub');
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.log');
  const seedFile = join(d, 'seed.json');
  writeFileSync(seedFile, JSON.stringify(seed));
  const child = spawn(process.execPath, [SERVER, portFile, logFile, seedFile], { stdio: 'ignore' });
  const deadline = Date.now() + 8000;
  let port = '';
  while (!port && Date.now() < deadline) {
    try { port = readFileSync(portFile, 'utf8').trim(); } catch { /* not ready */ }
  }
  assert.ok(port, 'files stub server did not start');
  const cfg = join(d, 'config.json');
  writeFileSync(cfg, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok' }, null, 2));
  return {
    cfg,
    stop: () => child.kill(),
    requests: () => {
      try { return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
      catch { return []; }
    },
  };
}

function run(cfg, args, cwd, extraEnv = {}) {
  const base = { ...process.env, ORBIT_CONFIG: cfg, ...extraEnv };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  delete base.ORBIT_DURABLE_FILES_DIR;
  delete base.ORBIT_BRIDGE_STATE_DIR;
  delete base.ORBIT_BRIDGE_ENVIRONMENT;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, env: { ...base, ...extraEnv }, cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function withStack(fn, seed = seedWith()) {
  const s = startStack(seed);
  try { await fn(s); } finally { s.stop(); }
}

/** Write a durable store in the bridge layout: <root>/<ws>/versions/... + blobs/... */
function makeStore(files) {
  const root = dir('store');
  for (const f of files) {
    const bytes = Buffer.from(f.content, 'utf8');
    const hash = sha256(bytes);
    const blob = join(root, WS, 'blobs', hash.slice(0, 2), hash);
    mkdirSync(join(root, WS, 'blobs', hash.slice(0, 2)), { recursive: true });
    writeFileSync(blob, f.storeBytes ?? bytes);
    const recDir = join(root, WS, 'versions', f.file_id);
    mkdirSync(recDir, { recursive: true });
    writeFileSync(join(recDir, `${f.version_id}.json`), JSON.stringify({
      schema: 1, workspace_id: WS, file_id: f.file_id, version_id: f.version_id,
      sha256: hash, bytes: bytes.length, mime: f.mime, filename_hint: f.filename,
      stored_at: NOW, source: 'persist', attested_at: f.attested_at ?? NOW,
      bridge: 'test:worker:host', content_checked_at: null,
    }, null, 2));
  }
  writeFileSync(join(root, 'reconcile-status.json'), JSON.stringify({
    at: NOW, entries: files.length, checked: files.length, hashed: files.length,
    repaired: 0, missing: 0, corrupt: 0, lost: 0, errors: 0,
  }));
  return root;
}

test('durable list prints the local manifest and --json includes roots/reconcile', () => withStack(async (s) => {
  const store = makeStore([{ file_id: IMAGE, version_id: 'fver_0000000000000002', filename: 'index.png', mime: 'image/png', content: IMAGE_BYTES }]);
  const env = { ORBIT_DURABLE_FILES_DIR: store };
  const txt = run(s.cfg, ['files', 'durable', 'list'], process.cwd(), env);
  assert.equal(txt.code, 0, txt.err);
  const line = txt.out.trim().split('\n')[0];
  assert.match(line, new RegExp(`^${IMAGE}\\tfver_0000000000000002\\t[0-9a-f]{64}\\t10\\t${NOW}\\tpersist\\t${NOW}\\tok$`));
  assert.match(txt.err, /last reconcile/);

  const js = run(s.cfg, ['files', 'durable', 'list', '--json'], process.cwd(), env);
  assert.equal(js.code, 0, js.err);
  const body = JSON.parse(js.out);
  assert.equal(body.roots[0], store);
  assert.equal(body.records.length, 1);
  assert.equal(body.records[0].file_id, IMAGE);
  assert.equal(body.reconcile.repaired, 0);
}));

test('durable status joins the local record with server state/content-status', () => withStack(async (s) => {
  const store = makeStore([{ file_id: IMAGE, version_id: 'fver_0000000000000002', filename: 'index.png', mime: 'image/png', content: IMAGE_BYTES }]);
  const js = run(s.cfg, ['files', 'durable', 'status', IMAGE, '--json'], process.cwd(), { ORBIT_DURABLE_FILES_DIR: store });
  assert.equal(js.code, 0, js.err);
  const out = JSON.parse(js.out);
  assert.equal(out.file_id, IMAGE);
  assert.equal(out.local_copy, 'present');
  assert.equal(out.state, 'active');
  assert.equal(out.durable.attested, true);
  assert.equal(out.durable_root, store);

  const txt = run(s.cfg, ['files', 'durable', 'status', IMAGE], process.cwd(), { ORBIT_DURABLE_FILES_DIR: store });
  assert.equal(txt.code, 0, txt.err);
  assert.match(txt.out, /^local_copy\tpresent\t/m);
  assert.match(txt.out, /^attested\tyes\t/m);
  assert.match(txt.out, /^state\tactive$/m);
}));

test('durable verify exits 0 when local hashes and server hashes agree, 1 on mismatch', () => withStack(async (s) => {
  const okStore = makeStore([{ file_id: IMAGE, version_id: 'fver_0000000000000002', filename: 'index.png', mime: 'image/png', content: IMAGE_BYTES }]);
  const ok = run(s.cfg, ['files', 'durable', 'verify', '--json'], process.cwd(), { ORBIT_DURABLE_FILES_DIR: okStore });
  assert.equal(ok.code, 0, ok.err);
  const okBody = JSON.parse(ok.out);
  assert.equal(okBody.ok, true);
  assert.equal(okBody.results[0].local_copy, 'present');
  assert.equal(okBody.results[0].remote, 'ok');

  // Corrupt local bytes → local_copy corrupt → exit 1.
  const badLocal = makeStore([{ file_id: IMAGE, version_id: 'fver_0000000000000002', filename: 'index.png', mime: 'image/png', content: IMAGE_BYTES, storeBytes: Buffer.from('TAMPERED!!') }]);
  const bad = run(s.cfg, ['files', 'durable', 'verify'], process.cwd(), { ORBIT_DURABLE_FILES_DIR: badLocal });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /MISMATCH\tfile_0000000000000002\tfver_0000000000000002\tlocal=corrupt\tremote=ok/);
  assert.match(bad.out, /1 checked, 1 failed/);

  // Local record claims a different sha than the server's content_hash → remote mismatch.
  const badRemote = makeStore([{ file_id: IMAGE, version_id: 'fver_0000000000000002', filename: 'index.png', mime: 'image/png', content: 'different content' }]);
  const rm = run(s.cfg, ['files', 'durable', 'verify', IMAGE], process.cwd(), { ORBIT_DURABLE_FILES_DIR: badRemote });
  assert.equal(rm.code, 1);
  assert.match(rm.out, /remote=mismatch/);
}));

test('files download waits out 202 rehydrating via content-status, and --no-wait fails fast', () => withStack(async (s) => {
  const work = dir('dl');
  const env = { ORBIT_DURABLE_FILES_DIR: dir('empty') };
  const dl = run(s.cfg, ['files', 'download', IMAGE], work, env);
  assert.equal(dl.code, 0, dl.err);
  assert.equal(readFileSync(join(work, 'index.png'), 'utf8'), IMAGE_BYTES);
  assert.match(dl.err, /retrieving 1 file from your agent/);

  // A second file that needs retrieval refuses fast with --no-wait.
  const noWait = run(s.cfg, ['files', 'download', INSTRUCTIONS, 'notes.md', '--no-wait'], work, env);
  assert.equal(noWait.code, 1);
  assert.match(noWait.err, /rehydrating/);
}, seedWith({
  files: [
    { id: IMAGE, filename: 'index.png', folder_id: FOLDER, content: IMAGE_BYTES, mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_0000000000000002', rehydrate_polls: 2 },
    { id: INSTRUCTIONS, filename: 'instructions.md', folder_id: FOLDER, content: INSTRUCTIONS_TEXT, mime: 'text/markdown', file_kind: 'markdown', text: true, version_id: 'fver_0000000000000001', rehydrate_polls: 2 },
  ],
})));

test('files read waits out 202 for a rehydrating file, pull and zip wait too', () => withStack(async (s) => {
  const env = { ORBIT_DURABLE_FILES_DIR: dir('empty') };
  const work = dir('pull');
  const rd = run(s.cfg, ['files', 'read', INSTRUCTIONS], work, env);
  assert.equal(rd.code, 0, rd.err);
  assert.equal(rd.out, INSTRUCTIONS_TEXT);

  const pull = run(s.cfg, ['files', 'pull', FOLDER, 'out'], work, env);
  assert.equal(pull.code, 0, pull.err);
  assert.equal(readFileSync(join(work, 'out', 'index.png'), 'utf8'), IMAGE_BYTES);
  assert.equal(readFileSync(join(work, 'out', 'instructions.md'), 'utf8'), INSTRUCTIONS_TEXT);

  const zip = run(s.cfg, ['files', 'zip', FOLDER, 'out.zip'], work, env);
  assert.equal(zip.code, 0, zip.err);
  assert.equal(readFileSync(join(work, 'out.zip'), 'utf8'), 'PKZIP:Timely Rain');
}, seedWith({
  files: [
    { id: INSTRUCTIONS, filename: 'instructions.md', folder_id: FOLDER, content: INSTRUCTIONS_TEXT, mime: 'text/markdown', file_kind: 'markdown', text: true, version_id: 'fver_0000000000000001', rehydrate_polls: 3 },
    { id: IMAGE, filename: 'index.png', folder_id: FOLDER, content: IMAGE_BYTES, mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_0000000000000002', rehydrate_polls: 3 },
  ],
})));

test('files ls and show surface state and durable', () => withStack(async (s) => {
  const ls = run(s.cfg, ['files', 'ls', FOLDER], process.cwd());
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /^index\.png\t10\t/m);
  assert.match(ls.out, /\tevicted\tdurable$/m);

  const show = run(s.cfg, ['files', 'show', IMAGE], process.cwd());
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /^state\tevicted\tdurable$/m);
}, seedWith({
  files: [
    { id: IMAGE, filename: 'index.png', folder_id: FOLDER, content: IMAGE_BYTES, mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_0000000000000002', state: 'evicted', durable: true },
  ],
})));
