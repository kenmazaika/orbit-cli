// Docs prevention tests for README.md.
//
// The README is the public entry point for the CLI (R2 documentation alignment). These tests
// pin the facts that drifted before: the Orbit link pointed at the retired `orbit-blog` repo,
// the README called OpenClaw "the first adapter", it advertised an `ORBIT_BRIDGE_SCRIPT`
// variable nothing reads, and command groups that exist in `orbit --help` were missing from the
// reference. Every assertion below corresponds to something a reader would act on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { VERSION, METRICS_MIN_VERSION } from '../src/orbit.mjs';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const HELP = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 20000 });
const VERSION_OUT = spawnSync(process.execPath, [CLI, '--version'], { encoding: 'utf8', timeout: 20000 });

test('the README links the live Orbit product and the core repository, never the retired blog repo', () => {
  assert.ok(!README.includes('orbit-blog'), 'the retired orbit-blog link must not appear');
  assert.match(README, /https:\/\/orbit\.notesfromtheloop\.com/);
  assert.match(README, /https:\/\/github\.com\/kenmazaika\/orbit\b/);
  assert.match(README, /https:\/\/github\.com\/kenmazaika\/orbit-bridge/);
});

test('the README distinguishes the hosted and self-hosted editions', () => {
  assert.match(README, /## Editions/);
  assert.match(README, /\*\*Orbit Cloud\*\* \(hosted\)/);
  assert.match(README, /\*\*Self-hosted\*\*/);
  assert.match(README, /private beta, invitation only/i);
  assert.match(README, /## Self-hosting/);
});

test('the README describes the supported integration model without overstating it', () => {
  for (const needle of ['OpenClaw', 'Hermes', 'ORBIT_AGENT_CMD', 'stdin', 'stdout']) {
    assert.ok(README.includes(needle), `README names ${needle}`);
  }
  assert.ok(!/OpenClaw is the first/i.test(README), 'OpenClaw is not "the first adapter" any more');
  assert.match(README, /Native adapters are not\s+promised for other runtimes/);
  assert.match(README, /outbound/i);
  assert.ok(!README.includes('ORBIT_BRIDGE_SCRIPT'), 'nothing reads ORBIT_BRIDGE_SCRIPT');
  // `orbit bridge status` reports a fixed service name and never inspects a local service.
  assert.match(README, /legacy helpers/i);
  assert.match(README, /state.*always `unknown`/s);
});

test('the README carries the documented install and connect flow', () => {
  assert.match(README, /git clone https:\/\/github\.com\/kenmazaika\/orbit-cli\.git/);
  assert.match(README, /install\.sh/);
  assert.match(README, /Node 22\.12 or newer/);
  assert.match(README, /orbit login --url .* --token/);
  assert.match(README, /orbit status/);
  assert.match(README, /orbit config show/);
  assert.match(README, /ORBIT_TOKEN.*outranks the saved token/s);
});

test('the README documents the shipped version and the metrics minimum', () => {
  assert.equal(HELP.status, 0, HELP.stderr);
  assert.equal(VERSION_OUT.status, 0, VERSION_OUT.stderr);
  assert.equal(VERSION_OUT.stdout.trim(), `orbit ${VERSION}`);
  assert.ok(README.includes(`Shipped version: \`${VERSION}\``));
  assert.ok(README.includes(`Minimum version with \`metrics\`/\`report\`: \`${METRICS_MIN_VERSION}\``));
  assert.ok(README.includes(`orbit --version       # → orbit ${VERSION}`));
});

test('every command group advertised by --help is documented in the README', () => {
  const groups = [...HELP.stdout.matchAll(/^\s+orbit ([a-z-]+)/gm)].map((m) => m[1]);
  const wanted = ['files', 'object', 'artifact', 'dispatch', 'inbox', 'work', 'actions', 'eval', 'metrics', 'report', 'watch', 'bridge', 'login', 'status', 'resolve'];
  for (const g of wanted) {
    assert.ok(groups.includes(g), `--help lists the ${g} group`);
    assert.ok(new RegExp(`orbit ${g}\\b`).test(README), `README documents orbit ${g}`);
  }
  assert.match(README, /orbit report show/);
  assert.match(README, /orbit report publish/);
  assert.match(README, /orbit metrics measure/);
  assert.match(README, /orbit dispatch publish/);
});

test('the README links the walkthrough, routing guide and worked examples', () => {
  assert.match(README, /https:\/\/www\.youtube\.com\/watch\?v=Q5zsygIY1rw/);
  assert.match(README, /docs\/agent-routing\.md/);
  assert.match(README, /skills\/orbit\/references\/scenarios\.md/);
  assert.match(README, /skills\/orbit\/SKILL\.md/);
  assert.match(README, /practical|worked delivery examples|Delivering work from an agent/i);
});

test('internal README anchors resolve', () => {
  const headings = [...README.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1]);
  const slug = (h) => h.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  const anchors = new Set(headings.map(slug));
  const links = [...README.matchAll(/\]\(#([a-z0-9-]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length > 0, 'the README uses in-page links');
  for (const a of links) assert.ok(anchors.has(a), `anchor #${a} matches a heading`);
});

test('the README never mentions a retired/personal path', () => {
  assert.ok(!README.includes('orbit-blog'));
  assert.ok(!/\/home\/matthew|~\/\.openclaw/.test(README), 'no personal machine paths in the public README');
});

test('the README says nothing about secrets or credentials beyond the public contract', () => {
  assert.ok(!/orb_live_[0-9a-f]{8,}/i.test(README), 'no concrete token values');
  assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(README), 'no provider keys');
  assert.match(README, /Never commit `~\/\.config\/orbit\/config\.json`/);
});
