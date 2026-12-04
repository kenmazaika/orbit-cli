// A token in the environment silently outranks the token `orbit login` saved. When that happens
// every command has to say so: the clean-room setup read a bare 401 as "the saved token is wrong",
// re-logged-in, and edited the bridge env file before finding out ORBIT_TOKEN was the culprit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const dir = () => mkdtempSync(join(tmpdir(), 'orbit-cli-test-'));

function run(configPath, args, env = {}) {
  const base = { ...process.env, ORBIT_CONFIG: configPath };
  delete base.ORBIT_TOKEN;
  delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { ...base, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('config show names the config as the token source', () => {
  const cfg = join(dir(), 'config.json');
  assert.equal(run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', 'tok']).code, 0);
  const show = run(cfg, ['config', 'show']);
  assert.equal(show.code, 0);
  assert.equal(JSON.parse(show.out).tokenSource, 'config');
});

test('config show names the environment when ORBIT_TOKEN shadows the saved token', () => {
  const cfg = join(dir(), 'config.json');
  run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', 'tok']);
  const show = run(cfg, ['config', 'show'], { ORBIT_TOKEN: 'true' });
  assert.equal(show.code, 0);
  assert.equal(JSON.parse(show.out).tokenSource, 'env ORBIT_TOKEN');
});

test('login warns instead of silently letting ORBIT_TOKEN win', () => {
  const cfg = join(dir(), 'config.json');
  const r = run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', 'tok'], { ORBIT_TOKEN: 'true' });
  assert.equal(r.code, 0);
  assert.match(r.err, /ORBIT_TOKEN is set in this shell/);
  assert.match(r.err, /unset ORBIT_TOKEN/);
});

test('a 401 from an environment token blames the environment, not the saved token', () => {
  // The stub server must live in its own process: spawnSync blocks this process's event loop, so a
  // server here would never answer the child and the assertion would read as a hang, not a 401.
  const stub = join(dir(), 'stub.mjs');
  writeFileSync(stub, `import { createServer } from 'node:http';
const s = createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); });
s.listen(8931, '127.0.0.1');`);
  const server = spawn(process.execPath, [stub], { stdio: 'ignore' });
  try {
    spawnSync('sleep', ['0.7']);
    const base = 'http://127.0.0.1:8931';
    const cfg = join(dir(), 'config.json');
    assert.equal(run(cfg, ['login', '--url', base, '--token', 'tok-from-login']).code, 0);
    const fromEnv = run(cfg, ['status'], { ORBIT_TOKEN: 'true' });
    assert.equal(fromEnv.code, 3);
    assert.match(fromEnv.err, /ORBIT_TOKEN environment variable/);
    assert.doesNotMatch(fromEnv.err, /check your token \(orbit login\)/);
    const plain = run(cfg, ['status']);
    assert.equal(plain.code, 3);
    assert.match(plain.err, /check your token \(orbit login\)/);
  } finally {
    server.kill('SIGKILL');
  }
});

// A login is a credential write. `--token` with no value parses as boolean true, and the old
// code saved the literal string "true", exited 0, and left the next command to report
// "unauthorized — check your token" (Hermes clean-room run, 2026-12-04). Refuse, save nothing.
test('login refuses a --token with no value and writes no config', () => {
  const cfg = join(dir(), 'config.json');
  const r = run(cfg, ['login', '--url', 'https://orbit.example.com', '--token']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--token needs a value/);
  const show = run(cfg, ['config', 'show']);
  assert.equal(JSON.parse(show.out).tokenSource, null);
});

test('login accepts a token after trimming surrounding whitespace', () => {
  const cfg = join(dir(), 'config.json');
  assert.equal(run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', '  tok  ']).code, 0);
  assert.equal(JSON.parse(run(cfg, ['config', 'show']).out).tokenSource, 'config');
});

// Same defect, the blank form: `orbit login --token ""` (or a shell variable that expanded to
// nothing) was a string, so it passed the old truthiness check and saved an empty token with
// exit 0. The person then reads "unauthorized — check your token" from the next command, which
// points at the token that was never there. Whitespace-only is the same mistake.
test('login refuses a blank --token and writes no config', () => {
  for (const blank of ['', '   ']) {
    const cfg = join(dir(), 'config.json');
    const r = run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', blank]);
    assert.equal(r.code, 2, `exit code for --token ${JSON.stringify(blank)}`);
    assert.match(r.err, /--token needs a value|usage: orbit login/);
    assert.equal(JSON.parse(run(cfg, ['config', 'show']).out).tokenSource, null);
  }
});

test('a failed login leaves a previously saved token intact', () => {
  const cfg = join(dir(), 'config.json');
  assert.equal(run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', 'good-token']).code, 0);
  assert.equal(run(cfg, ['login', '--url', 'https://orbit.example.com', '--token', '']).code, 2);
  const show = JSON.parse(run(cfg, ['config', 'show']).out);
  assert.equal(show.tokenSource, 'config');
  assert.equal(show.token, '***');
});
