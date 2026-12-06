// `install.sh` must not install a wrapper that depends on whichever `node` is on
// PATH later. The CLI declares node >=22.12.0 while Ubuntu 24.04 ships 18 at
// /usr/bin/node, so the old `exec node .../orbit.mjs` wrapper could work in one
// shell and fail in the next (or in cron) with no clue which interpreter ran.
//
// These tests drive the real installer with ORBIT_NODE_BIN/ORBIT_BIN_DIR pointed at
// a throwaway directory: nothing outside it is written and no real node is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = join(ROOT, 'install.sh');

function fakeNode(dir, version) {
  const path = join(dir, `node-${version}`);
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "-p" ]; then echo ${version}; exit 0; fi\nexit 0\n`);
  chmodSync(path, 0o755);
  return path;
}

async function install(nodeBin) {
  const binDir = mkdtempSync(join(tmpdir(), 'orbit-cli-bin-'));
  try {
    const { stdout } = await run('bash', [INSTALLER], {
      env: { ...process.env, ORBIT_NODE_BIN: nodeBin, ORBIT_BIN_DIR: binDir },
    });
    return { code: 0, stdout, stderr: '', binDir };
  } catch (e) {
    return { code: e.code ?? 1, stdout: e.stdout || '', stderr: e.stderr || '', binDir };
  }
}

test('a Node 18 is refused instead of installing a wrapper that may not run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cli-node-'));
  const r = await install(fakeNode(dir, '18.19.1'));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Node 22\.12\+/);
  assert.match(r.stderr, /Nothing was installed/);
});

test('Node 22.11 is refused: the engine floor is 22.12, not 22', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cli-node-'));
  const r = await install(fakeNode(dir, '22.11.0'));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Node 22\.12\+/);
});

test('an accepted Node is pinned by absolute path in the wrapper', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cli-node-'));
  const node22 = fakeNode(dir, '22.12.0');
  const r = await install(node22);
  assert.equal(r.code, 0, r.stderr);
  const wrapper = readFileSync(join(r.binDir, 'orbit'), 'utf8');
  assert.match(wrapper, new RegExp(`exec "${node22.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
    'the wrapper names the resolved interpreter');
  assert.doesNotMatch(wrapper, /exec node /, 'a bare `node` would be re-resolved from PATH');
});

test('a newer major is accepted (24.x)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-cli-node-'));
  const r = await install(fakeNode(dir, '24.1.0'));
  assert.equal(r.code, 0, r.stderr);
});
