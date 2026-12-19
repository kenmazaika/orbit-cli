// `orbit files …` — the CLI half of the folder-id handoff contract (ARCHITECTURE.md §5).
// Each test runs the real CLI as a subprocess against an in-memory HTTP stub of the
// documented files API (tests/helpers/files-stub-server.mjs): real fetch, real
// multipart, real filesystem, real exit codes. The live run against the real worker
// handler is recorded in the sprint evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const SERVER = new URL('./helpers/files-stub-server.mjs', import.meta.url).pathname;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const dir = (tag = 'run') => mkdtempSync(join(tmpdir(), `orbit-cli-files-${tag}-`));

const FOLDER = 'fld_000000000000000a';
const SUB = 'fld_000000000000000b';
const EMPTY = 'fld_000000000000000c';
const ARCHIVE = 'fld_000000000000000d';
const NESTED = 'fld_000000000000000e';
const INSTRUCTIONS = 'file_0000000000000001';
const IMAGE = 'file_0000000000000002';
const NOTES = 'file_0000000000000003';
const OTHER_NOTES = 'file_0000000000000005';

const INSTRUCTIONS_TEXT = '# Instructions\nDo the thing.\n';
const IMAGE_BYTES = 'PNGDATA\u0000\u0001\u0002';
const NOTES_TEXT = 'hello notes\n';

const SEED = {
  folders: [
    { id: FOLDER, name: 'Timely Rain', parent_id: null },
    { id: SUB, name: 'mockups', parent_id: FOLDER },
    { id: EMPTY, name: 'empty', parent_id: FOLDER },
    { id: ARCHIVE, name: 'Archive', parent_id: null },
    { id: NESTED, name: 'Nested', parent_id: ARCHIVE },
  ],
  files: [
    { id: INSTRUCTIONS, filename: 'instructions.md', folder_id: FOLDER, content: INSTRUCTIONS_TEXT, mime: 'text/markdown', file_kind: 'markdown', text: true, version_id: 'fver_0000000000000001' },
    { id: IMAGE, filename: 'index.png', folder_id: SUB, content: IMAGE_BYTES, mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_0000000000000002' },
    { id: NOTES, filename: 'notes.txt', folder_id: FOLDER, content: NOTES_TEXT, mime: 'text/plain', file_kind: 'text', text: true, version_id: 'fver_0000000000000003' },
    { id: OTHER_NOTES, filename: 'notes.txt', folder_id: ARCHIVE, content: 'archive notes\n', mime: 'text/plain', file_kind: 'text', text: true, version_id: 'fver_0000000000000005' },
  ],
};

function startStack(seed = SEED) {
  const d = dir('stub');
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.log');
  const seedFile = join(d, 'seed.json');
  writeFileSync(seedFile, JSON.stringify(seed));
  const child = spawn(process.execPath, [SERVER, portFile, logFile, seedFile], { stdio: 'ignore' });
  const deadline = Date.now() + 8000;
  let port = '';
  while (!port && Date.now() < deadline) {
    try { port = readFileSync(portFile, 'utf8').trim(); } catch { /* not written yet */ }
  }
  assert.ok(port, 'files stub server did not start');
  const cfg = join(d, 'config.json');
  writeFileSync(cfg, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token: 'tok' }, null, 2));
  return {
    cfg,
    port,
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
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: base, cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function withStack(fn, seed = SEED) {
  const s = startStack(seed);
  try { await fn(s); } finally { s.stop(); }
}

test('files ls lists a folder (folders first) and root, with --json passthrough', () => withStack(async (s) => {
  const r = run(s.cfg, ['files', 'ls', FOLDER]);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^mockups\/\t-\t/);
  assert.match(lines[0], new RegExp(SUB));
  assert.match(lines[1], /^empty\/\t-\t/);
  assert.match(lines[2], /^instructions\.md\t29\t/);
  assert.match(lines[2], new RegExp(INSTRUCTIONS));

  const root = run(s.cfg, ['files', 'ls']);
  assert.equal(root.code, 0, root.err);
  assert.match(root.out, /^Archive\//m);
  assert.match(root.out, /^Timely Rain\//m);

  const js = run(s.cfg, ['files', 'ls', FOLDER, '--json']);
  assert.equal(js.code, 0, js.err);
  const body = JSON.parse(js.out);
  assert.equal(body.folder.id, FOLDER);
  assert.equal(body.files.length, 2);
  assert.equal(body.folders.length, 2);
}));

test('files get prints the tree; --json is the API manifest', () => withStack(async (s) => {
  const r = run(s.cfg, ['files', 'get', FOLDER]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\/Timely Rain\tfld_/m);
  assert.match(r.out, /^  index\.png\t10\tfver_0000000000000002$/m);
  assert.match(r.out, /^mockups\/$/m);
  assert.match(r.out, /^empty\/$/m);
  assert.match(r.out, /^instructions\.md\t29\t/m);

  const js = run(s.cfg, ['files', 'get', FOLDER, '--json']);
  assert.equal(js.code, 0, js.err);
  const tree = JSON.parse(js.out);
  assert.deepEqual(tree.files.map((f) => f.path), ['instructions.md', 'mockups/index.png', 'notes.txt']);
  assert.equal(tree.files[0].version_id, 'fver_0000000000000001');

  // A path or a bare name resolves too.
  const byName = run(s.cfg, ['files', 'get', 'Timely Rain', '--json']);
  assert.equal(byName.code, 0, byName.err);
  assert.equal(JSON.parse(byName.out).folder.id, FOLDER);
}));

test('files pull materializes the folder recursively, preserves names and bytes, writes a manifest', () => withStack(async (s) => {
  const work = dir('pull');
  const r = run(s.cfg, ['files', 'pull', FOLDER], work);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^pulled\tinstructions\.md$/m);
  assert.match(r.out, /^pulled\tmockups\/index\.png$/m);

  const root = join(work, 'timely-rain');
  assert.equal(readFileSync(join(root, 'instructions.md'), 'utf8'), INSTRUCTIONS_TEXT);
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), NOTES_TEXT);
  assert.equal(sha256(readFileSync(join(root, 'mockups', 'index.png'))), sha256(Buffer.from(IMAGE_BYTES)));
  assert.ok(existsSync(join(root, 'empty')), 'empty folder materialized');
  assert.ok(!existsSync(join(root, '.orbit', 'manifest.json')) === false);

  const manifest = JSON.parse(readFileSync(join(root, '.orbit', 'manifest.json'), 'utf8'));
  assert.equal(manifest.folder_id, FOLDER);
  assert.equal(manifest.folder_path, '/Timely Rain');
  assert.equal(manifest.files.length, 3);
  const img = manifest.files.find((f) => f.path === 'mockups/index.png');
  assert.equal(img.file_id, IMAGE);
  assert.equal(img.version_id, 'fver_0000000000000002');
  assert.equal(img.content_hash, sha256(Buffer.from(IMAGE_BYTES)));

  // A second pull skips everything that is already current.
  const again = run(s.cfg, ['files', 'pull', FOLDER], work);
  assert.equal(again.code, 0, again.err);
  assert.doesNotMatch(again.out, /^pulled\t/m);
  assert.match(again.out, /^skipped\tinstructions\.md$/m);
  assert.match(again.out, /3 unchanged/);
}));

test('files pull never loses a locally modified file: it keeps it as <name>.local; --force overwrites', () => withStack(async (s) => {
  const work = dir('pull-force');
  assert.equal(run(s.cfg, ['files', 'pull', FOLDER], work).code, 0);
  const root = join(work, 'timely-rain');
  writeFileSync(join(root, 'notes.txt'), 'my local edit\n');

  const r = run(s.cfg, ['files', 'pull', FOLDER], work);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), NOTES_TEXT);
  assert.equal(readFileSync(join(root, 'notes.txt.local'), 'utf8'), 'my local edit\n');
  assert.match(r.out, /^kept\t.*notes\.txt\.local$/m);

  writeFileSync(join(root, 'notes.txt'), 'edited again\n');
  const forced = run(s.cfg, ['files', 'pull', FOLDER, '--force'], work);
  assert.equal(forced.code, 0, forced.err);
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), NOTES_TEXT);
  assert.equal(readFileSync(join(root, 'notes.txt.local'), 'utf8'), 'my local edit\n');
}));

test('files read prints text verbatim, handles --version and non-text, and download is binary-safe', () => withStack(async (s) => {
  const text = run(s.cfg, ['files', 'read', INSTRUCTIONS]);
  assert.equal(text.code, 0, text.err);
  assert.equal(text.out, INSTRUCTIONS_TEXT);

  const byPath = run(s.cfg, ['files', 'read', '/Timely Rain/notes.txt']);
  assert.equal(byPath.code, 0, byPath.err);
  assert.equal(byPath.out, NOTES_TEXT);

  const js = run(s.cfg, ['files', 'read', INSTRUCTIONS, '--json']);
  assert.equal(js.code, 0, js.err);
  const body = JSON.parse(js.out);
  assert.equal(body.content, INSTRUCTIONS_TEXT);
  assert.equal(body.version.id, 'fver_0000000000000001');

  const binary = run(s.cfg, ['files', 'read', IMAGE]);
  assert.equal(binary.code, 1);
  assert.match(binary.err, /not_text/);
  assert.match(binary.err, /orbit files download file_0000000000000002/);

  const work = dir('download');
  const dl = run(s.cfg, ['files', 'download', IMAGE], work);
  assert.equal(dl.code, 0, dl.err);
  const dest = join(work, 'index.png');
  assert.equal(sha256(readFileSync(dest)), sha256(Buffer.from(IMAGE_BYTES)));
  assert.match(dl.out, new RegExp(sha256(Buffer.from(IMAGE_BYTES))));

  const revs = run(s.cfg, ['files', 'revisions', NOTES]);
  assert.equal(revs.code, 0, revs.err);
  assert.match(revs.out, /^V1\tupload\tken\t12\t/m);
}));

test('files push creates a text file through the JSON endpoint and a binary file through multipart', () => withStack(async (s) => {
  const work = dir('push');
  const md = join(work, 'brief.md');
  writeFileSync(md, '# Brief\nPush me.\n');

  const r = run(s.cfg, ['files', 'push', md, FOLDER]);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^created\tfile_[0-9a-f]{16}\t\/Timely Rain\/brief\.md\tV1$/);
  // C05B upload-time disclosure: authored text has no pending deadline; the policy is shown.
  assert.match(lines[1], /^retention\tOrbit Files keeps a file until your agent saves a confirmed local copy/);
  const created = s.requests().find((q) => q.method === 'POST' && q.url === '/api/v1/files');
  assert.match(created.contentType, /application\/json/);
  assert.equal(created.body.folder_id, FOLDER);
  assert.equal(created.body.filename, 'brief.md');
  assert.equal(created.body.content, '# Brief\nPush me.\n');

  const png = join(work, 'shot.png');
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
  writeFileSync(png, bytes);
  const up = run(s.cfg, ['files', 'push', png, FOLDER, '--name', 'screenshot.png', '--json']);
  assert.equal(up.code, 0, up.err);
  const body = JSON.parse(up.out);
  assert.equal(body.file.filename, 'screenshot.png');
  assert.equal(body.file.size, bytes.length);
  // The upload response carries the pending terms; --json echoes them.
  assert.equal(body.pending.max_days, 30);
  assert.ok(body.pending.pending_expires_at);
  assert.match(body.pending.policy, /until your agent saves a confirmed local copy/);
  const multipart = s.requests().filter((q) => q.method === 'POST' && q.url === '/api/v1/files').pop();
  assert.match(multipart.contentType, /multipart\/form-data/);
  assert.equal(multipart.body.folder_id, FOLDER);
  assert.equal(multipart.body.filename, 'screenshot.png');
  assert.equal(multipart.body.file.size, bytes.length);

  const missing = run(s.cfg, ['files', 'push', join(work, 'nope.md'), FOLDER]);
  assert.equal(missing.code, 2);
  const badFolder = run(s.cfg, ['files', 'push', md, 'fld_ffffffffffffffff']);
  assert.equal(badFolder.code, 5, badFolder.err);
  assert.match(badFolder.err, /not_found/);
}));

test('files push --work-session links the upload to the Work session (flag, env default, replace)', () => withStack(async (s) => {
  const work = dir('worksession');
  const md = join(work, 'result.md');
  writeFileSync(md, '# Result\nLinked to the session.\n');
  const WORK = 'work_1234567890ab';

  // text upload → JSON body carries work_session_id
  const r = run(s.cfg, ['files', 'push', md, FOLDER, '--work-session', WORK, '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).work_session_id, WORK, 'the server-authorized link is echoed');
  const created = s.requests().filter((q) => q.method === 'POST' && q.url === '/api/v1/files').pop();
  assert.equal(created.body.work_session_id, WORK);

  // binary upload → multipart field, not a JSON body
  const png = join(work, 'shot.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
  const up = run(s.cfg, ['files', 'push', png, FOLDER, '--name', 'shot.png', '--work-session', WORK]);
  assert.equal(up.code, 0, up.err);
  const mp = s.requests().filter((q) => q.method === 'POST' && q.url === '/api/v1/files').pop();
  assert.match(mp.contentType, /multipart\/form-data/);
  assert.equal(mp.body.work_session_id, WORK);

  // no flag and no env → no field at all (an ordinary upload)
  const plain = join(work, 'plain.md');
  writeFileSync(plain, '# Plain\n');
  const p = run(s.cfg, ['files', 'push', plain, FOLDER]);
  assert.equal(p.code, 0, p.err);
  const plainReq = s.requests().filter((q) => q.method === 'POST' && q.url === '/api/v1/files').pop();
  assert.equal(plainReq.body.work_session_id, undefined);

  // the bridge exports ORBIT_WORK_SESSION for a Work turn: push forwards it without the flag
  const envFile = join(work, 'env2.md');
  writeFileSync(envFile, '# Env2\n');
  const e2 = run(s.cfg, ['files', 'push', envFile, FOLDER], undefined, { ORBIT_WORK_SESSION: WORK });
  assert.equal(e2.code, 0, e2.err);
  const envReq = s.requests().filter((q) => q.method === 'POST' && q.url === '/api/v1/files').pop();
  assert.equal(envReq.body.work_session_id, WORK);

  // replacing a file (--replace) forwards the session on the replace endpoint too
  const rep = run(s.cfg, ['files', 'push', md, FOLDER, '--replace', INSTRUCTIONS, '--base', 'fver_0000000000000001', '--work-session', WORK, '--json']);
  assert.equal(rep.code, 0, rep.err);
  const repReq = s.requests().filter((q) => q.method === 'PUT').pop();
  assert.equal(repReq.body.work_session_id, WORK);

  // an unknown session is not_found (exit 5), not a silent unlinked upload
  const bad = run(s.cfg, ['files', 'push', md, FOLDER, '--name', 'bad.md', '--work-session', 'work_0000000000000000']);
  assert.equal(bad.code, 5, bad.err);
  assert.match(bad.err, /not_found/);
}));

test('files push --update continues from the pulled manifest; a stale base exits 4 and leaves the local file untouched', () => withStack(async (s) => {
  const work = dir('update');
  assert.equal(run(s.cfg, ['files', 'pull', FOLDER], work).code, 0);
  const local = join(work, 'timely-rain', 'notes.txt');
  // A local path inside the pulled folder resolves through .orbit/manifest.json.
  const viaManifest = run(s.cfg, ['files', 'read', local]);
  assert.equal(viaManifest.code, 0, viaManifest.err);
  assert.equal(viaManifest.out, NOTES_TEXT);
  writeFileSync(local, 'first update\n');

  const updated = run(s.cfg, ['files', 'push', local, FOLDER, '--update', '--json']);
  assert.equal(updated.code, 0, updated.err);
  const body = JSON.parse(updated.out);
  assert.equal(body.file.id, NOTES);
  assert.equal(body.version.version, 2);
  assert.equal(body.version.base_version_id, 'fver_0000000000000003');
  const put = s.requests().find((q) => q.method === 'PUT' && q.url === `/api/v1/files/${NOTES}/markdown`);
  assert.equal(put.body.base_version_id, 'fver_0000000000000003');
  assert.equal(put.body.content, 'first update\n');
  assert.equal(put.body.source, 'agent');

  // Same local change again, but pinned to the version the manifest still names (v1):
  // the server refuses and the CLI exits 4 with the current version, local file intact.
  const stale = run(s.cfg, ['files', 'push', local, FOLDER, '--update', '--json']);
  assert.equal(stale.code, 4, stale.err);
  assert.match(stale.err, /conflict/);
  assert.match(stale.err, /fver_[0-9a-f]{16}/);
  const staleBody = JSON.parse(stale.out);
  assert.equal(staleBody.error, 'conflict');
  assert.ok(staleBody.current_version_id);
  assert.equal(staleBody.current_content_hash, sha256(Buffer.from('first update\n')));
  assert.equal(readFileSync(local, 'utf8'), 'first update\n');

  // Explicit --replace/--base works the same way (new bytes make a new version).
  writeFileSync(local, 'second update\n');
  const explicit = run(s.cfg, ['files', 'push', local, FOLDER, '--replace', NOTES, '--base', staleBody.current_version_id]);
  assert.equal(explicit.code, 0, explicit.err);
  assert.match(explicit.out.trim(), /^updated\tfile_0000000000000003\t\/Timely Rain\/notes\.txt\tV3$/);

  // No precondition at all: the server answers 428 and the CLI maps it to exit 4.
  const noBase = run(s.cfg, ['files', 'push', local, FOLDER, '--replace', NOTES]);
  assert.equal(noBase.code, 4, noBase.err);
  assert.match(noBase.err, /precondition_required/);
}));

test('files push --replace on a binary file sends raw bytes with ?base_version_id', () => withStack(async (s) => {
  const work = dir('replace-bin');
  const png = join(work, 'index.png');
  const next = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x09, 0x09]);
  writeFileSync(png, next);

  const r = run(s.cfg, ['files', 'push', png, SUB, '--replace', IMAGE, '--base', 'fver_0000000000000002']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.trim(), /^updated\tfile_0000000000000002\t\/Timely Rain\/mockups\/index\.png\tV2$/);
  const put = s.requests().find((q) => q.method === 'PUT' && q.url.startsWith(`/api/v1/files/${IMAGE}/content`));
  assert.match(put.url, /base_version_id=fver_0000000000000002/);
  assert.match(put.contentType, /image\/png/);

  const stale = run(s.cfg, ['files', 'push', png, SUB, '--replace', IMAGE, '--base', 'fver_0000000000000002']);
  assert.equal(stale.code, 4, stale.err);
  assert.match(stale.err, /current version fver_/);
}));

test('files mkdir, mv, rm behave with the documented guards', () => withStack(async (s) => {
  const mk = run(s.cfg, ['files', 'mkdir', 'drafts', '--parent', FOLDER]);
  assert.equal(mk.code, 0, mk.err);
  assert.match(mk.out.trim(), /^mkdir\tfld_[0-9a-f]{16}\t\/Timely Rain\/drafts$/);
  const created = s.requests().find((q) => q.method === 'POST' && q.url === '/api/v1/folders');
  assert.equal(created.body.parent_id, FOLDER);
  assert.equal(created.body.name, 'drafts');

  const mvFile = run(s.cfg, ['files', 'mv', NOTES, '--name', 'renamed.txt']);
  assert.equal(mvFile.code, 0, mvFile.err);
  assert.match(mvFile.out.trim(), /^moved\tfile_0000000000000003\t\/Timely Rain\/renamed\.txt$/);

  const mvFolder = run(s.cfg, ['files', 'mv', EMPTY, '--name', 'emptied']);
  assert.equal(mvFolder.code, 0, mvFolder.err);
  assert.match(mvFolder.out.trim(), /^moved\tfld_[0-9a-f]{16}\t\/Timely Rain\/emptied$/);

  const noYes = run(s.cfg, ['files', 'rm', FOLDER]);
  assert.equal(noYes.code, 2);
  assert.match(noYes.err, /needs --yes/);

  const notEmpty = run(s.cfg, ['files', 'rm', FOLDER, '--yes']);
  assert.equal(notEmpty.code, 1, notEmpty.err);
  assert.match(notEmpty.err, /not_empty/);

  const recursive = run(s.cfg, ['files', 'rm', FOLDER, '--yes', '--recursive']);
  assert.equal(recursive.code, 0, recursive.err);
  assert.match(recursive.out.trim(), /^deleted\t3 files\t4 folders$/);

  const rmFile = run(s.cfg, ['files', 'rm', OTHER_NOTES]);
  assert.equal(rmFile.code, 0, rmFile.err);
  assert.match(rmFile.out.trim(), /^deleted\tfile_0000000000000005$/);
}));

test('files resolve fails closed: unknown id exits 5, an ambiguous name lists candidates and exits 1', () => withStack(async (s) => {
  const ok = run(s.cfg, ['files', 'resolve', FOLDER]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out.trim(), /^folder\tfld_000000000000000a\t\/Timely Rain\tfiles=3\tfolders=2$/);

  const ambiguous = run(s.cfg, ['files', 'resolve', 'notes.txt']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /ambiguous/);
  assert.match(ambiguous.err, new RegExp(`file\\t${NOTES}\\t/Timely Rain/notes\\.txt`));
  assert.match(ambiguous.err, new RegExp(`file\\t${OTHER_NOTES}\\t/Archive/notes\\.txt`));

  const unknown = run(s.cfg, ['files', 'resolve', 'fld_ffffffffffffffff']);
  assert.equal(unknown.code, 5, unknown.err);
  assert.match(unknown.err, /not_found/);

  const byKind = run(s.cfg, ['files', 'resolve', 'Timely Rain', '--kind', 'folder', '--json']);
  assert.equal(byKind.code, 0, byKind.err);
  assert.equal(JSON.parse(byKind.out).id, FOLDER);
}));

test('orbit resolve accepts fld_ and file_ ids and fails closed with exit 5', () => withStack(async (s) => {
  const folder = run(s.cfg, ['resolve', FOLDER]);
  assert.equal(folder.code, 0, folder.err);
  assert.match(folder.out, /^folder\tfld_000000000000000a\tTimely Rain\t\/Timely Rain$/m);
  assert.match(folder.out, /^contents\tfiles=3\tfolders=2$/m);

  const file = run(s.cfg, ['resolve', INSTRUCTIONS, '--json']);
  assert.equal(file.code, 0, file.err);
  const body = JSON.parse(file.out);
  assert.equal(body.kind, 'file');
  assert.equal(body.current_version_id, 'fver_0000000000000001');
  assert.equal(body.content_hash, sha256(Buffer.from(INSTRUCTIONS_TEXT)));

  const missing = run(s.cfg, ['resolve', 'file_ffffffffffffffff']);
  assert.equal(missing.code, 5, missing.err);
  assert.match(missing.err, /no object "file_ffffffffffffffff" in this workspace/);
}));

test('files push-dir uploads a local tree, creating nested folders and skipping .orbit', () => withStack(async (s) => {
  const work = dir('pushdir');
  mkdirSync(join(work, 'sub', 'deep'), { recursive: true });
  mkdirSync(join(work, '.orbit'), { recursive: true });
  writeFileSync(join(work, 'top.md'), '# top\n');
  writeFileSync(join(work, 'sub', 'mid.txt'), 'mid\n');
  writeFileSync(join(work, 'sub', 'deep', 'deep.md'), '# deep\n');
  writeFileSync(join(work, '.orbit', 'manifest.json'), '{}');

  const r = run(s.cfg, ['files', 'push-dir', work, FOLDER, '--json']);
  assert.equal(r.code, 0, r.err);
  const body = JSON.parse(r.out);
  assert.equal(body.failed.length, 0);
  assert.deepEqual(body.uploaded.map((u) => u.path), ['sub/deep/deep.md', 'sub/mid.txt', 'top.md']);

  const tree = run(s.cfg, ['files', 'get', FOLDER, '--json']);
  const paths = JSON.parse(tree.out).files.map((f) => f.path);
  assert.ok(paths.includes('sub/deep/deep.md'));
  assert.ok(paths.includes('sub/mid.txt'));
  assert.ok(paths.includes('top.md'));
  assert.ok(!paths.some((p) => p.includes('.orbit')));
}));

test('files zip streams the folder archive to a file', () => withStack(async (s) => {
  const work = dir('zip');
  const r = run(s.cfg, ['files', 'zip', FOLDER, 'out.zip'], work);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(work, 'out.zip'), 'utf8'), 'PKZIP:Timely Rain');
  assert.match(r.out.trim(), /out\.zip\t[0-9a-f]{64}\t17B$/);
}));

test('files rehydrate restores an expired file under the same id; push --replace --rehydrate is the explicit alias', () => {
  const EXPIRED_PDF = 'file_00000000000000f1';
  const EXPIRED_PNG = 'file_00000000000000f2';
  const seed = {
    ...SEED,
    files: [
      ...SEED.files,
      { id: EXPIRED_PDF, filename: 'report.pdf', folder_id: FOLDER, content: '%PDF-1.4 old report', mime: 'application/pdf', file_kind: 'pdf', text: false, version_id: 'fver_00000000000000f1', expired: true, retention_class: 'temp', expires_at: '2026-12-18T11:00:00.000Z' },
      { id: EXPIRED_PNG, filename: 'shot.png', folder_id: FOLDER, content: 'PNGOLD', mime: 'image/png', file_kind: 'image', text: false, version_id: 'fver_00000000000000f2', expired: true, retention_class: 'temp', expires_at: '2026-12-18T11:00:00.000Z' },
    ],
  };
  return withStack(async (s) => {
    const work = dir('rehydrate');
    // Metadata survives expiry: show reports the expired state; content is 410.
    const meta = run(s.cfg, ['files', 'show', EXPIRED_PDF]);
    assert.equal(meta.code, 0, meta.err);
    assert.match(meta.out, /^retention\ttemp\texpired\t2026-12-18T11:00:00\.000Z\tavailable=false$/m);
    const gone = run(s.cfg, ['files', 'download', EXPIRED_PDF], work);
    assert.equal(gone.code, 1, gone.err);
    assert.match(gone.err, /file_expired/);

    // Explicit rehydrate by id: same file id, new version, fresh expiry.
    const localPdf = join(work, 'report.pdf');
    writeFileSync(localPdf, '%PDF-1.4 new report');
    const r = run(s.cfg, ['files', 'rehydrate', EXPIRED_PDF, localPdf]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out.trim(), new RegExp(`^rehydrated\\t${EXPIRED_PDF}\\t/Timely Rain/report\\.pdf\\tV2\\texpires 2026-12-25T12:00:00\\.000Z$`));
    const req = s.requests().find((q) => q.method === 'POST' && q.url.startsWith(`/api/v1/files/${EXPIRED_PDF}/rehydrate`));
    assert.ok(req, 'POST /files/:id/rehydrate');
    assert.match(req.contentType, /multipart\/form-data/);
    assert.equal(req.body.file.size, Buffer.byteLength('%PDF-1.4 new report'));

    const back = run(s.cfg, ['files', 'show', EXPIRED_PDF]);
    assert.match(back.out, /^retention\ttemp\tactive\t2026-12-25T12:00:00\.000Z\tavailable=true$/m);
    const dl = run(s.cfg, ['files', 'download', EXPIRED_PDF], dir('rehydrated-dl'));
    assert.equal(dl.code, 0, dl.err);
    assert.equal(readFileSync(join(dl.out.split('\t')[0]), 'utf8'), '%PDF-1.4 new report');

    // Rehydrating an available file is refused (409 not_expired, exit 1).
    const again = run(s.cfg, ['files', 'rehydrate', EXPIRED_PDF, localPdf]);
    assert.equal(again.code, 1);
    assert.match(again.err, /not_expired/);

    // push --replace <id> --rehydrate sends the same multipart rehydrate request.
    const localPng = join(work, 'shot.png');
    writeFileSync(localPng, 'PNGNEW');
    const pr = run(s.cfg, ['files', 'push', localPng, '--replace', EXPIRED_PNG, '--rehydrate']);
    assert.equal(pr.code, 0, pr.err);
    assert.match(pr.out.trim(), new RegExp(`^rehydrated\\t${EXPIRED_PNG}\\t/Timely Rain/shot\\.png\\tV2\\texpires `));
    const req2 = s.requests().find((q) => q.method === 'POST' && q.url.startsWith(`/api/v1/files/${EXPIRED_PNG}/rehydrate`));
    assert.ok(req2, 'push --rehydrate used the rehydrate endpoint');

    // --rehydrate without --replace is a usage error (exit 2).
    const bad = run(s.cfg, ['files', 'push', localPng, FOLDER, '--rehydrate']);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /--replace/);
  }, seed);
});
test('files push discloses the pending-transfer policy for a binary and the retention deadline (C05B)', () => withStack(async (s) => {
  const work = dir('push-pending');
  const png = join(work, 'scan.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x08, 0x07]));
  const r = run(s.cfg, ['files', 'push', png, FOLDER, '--name', 'scan.png']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^created\tfile_[0-9a-f]{16}\t\/Timely Rain\/scan\.png\tV1$/);
  assert.match(lines[1], /^retention\tpending transfer — removed .+ unless your agent confirms a local copy \(reconnect the agent or download the file\)$/);
  assert.match(lines[1], /removed 2027-01-17T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
}));
