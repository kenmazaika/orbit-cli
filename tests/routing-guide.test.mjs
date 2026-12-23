// An agent that reads only `orbit --help` or the README must still learn which Orbit surface
// an outcome belongs on. The canonical routing text lives in orbit-bridge/skills/orbit/SKILL.md
// (the `orbit` guidance skill, version 2.0.0); the CLI help and README carry the same rules so
// the CLI cannot drift from the skill. The hosted parity script compares the README's routing
// block with the skill verbatim; this suite pins the sentences the help text must keep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

const CANONICAL_SENTENCES = [
  /use the lightest-weight Orbit surface that fits the task/i,
  /one result becomes one\s+Orbit object/i,
  /personal delivery\s+habits are preferences, not policy/i,
];

test('orbit --help states the delivery-routing rules for every surface', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Where it goes: use the lightest-weight Orbit surface that fits the task/);
  for (const surface of [
    /Files = one folder home per piece of work, with 00-START-HERE\.md/,
    /Inbox = a\s+real decision \(one atomic item or one meaningful grouping\) or the single completion notice/,
    /Work = exploration, planning, approval, execution/,
    /Artifacts = living\s+documents revised together/,
    /Feed = informational dispatches/,
    /Agent storage = the durable\s+copies/,
  ]) {
    assert.match(r.stdout, surface);
  }
  for (const sentence of CANONICAL_SENTENCES) assert.match(r.stdout, sentence);
  assert.match(r.stdout, /orbit-bridge skills\/orbit\/SKILL\.md/, 'the help names where the full guide lives');
  assert.ok(!/Dispatch = substantial/.test(r.stdout), 'the old surface listing must not survive');
});

test('the CLI README carries the canonical routing block verbatim', () => {
  assert.ok(README.includes('<!-- orbit-routing:start -->') && README.includes('<!-- orbit-routing:end -->'),
    'the README routing block keeps its mirror markers for the parity check');
  assert.match(README, /## Where output goes/);
  for (const sentence of CANONICAL_SENTENCES) assert.match(README, sentence);
  for (const surface of ['**Files**', '**Inbox**', '**Work**', '**Artifacts**', '**Feed**', '**Agent storage**']) {
    assert.ok(README.includes(surface), `README routing table names ${surface}`);
  }
  assert.ok(!README.includes('**Dispatches**'), 'the surface is Feed; a dispatch is its object');
  assert.match(README, /Do not create a dispatch for every answer/);
  assert.match(README, /00-START-HERE\.md/);
  assert.match(README, /skills\/orbit\/references\/scenarios\.md/);
});
