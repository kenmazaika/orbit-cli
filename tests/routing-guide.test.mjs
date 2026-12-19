// PROMPT §2 (Great Sage G06): an agent that reads only `orbit --help` or the README
// must still learn which Orbit surface an outcome belongs on. The canonical routing
// text lives in orbit-bridge/skills/orbit/SKILL.md; the CLI help and README carry the
// same rules so the CLI cannot drift from the skill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('orbit --help states the delivery-routing rules for all five surfaces', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Where it goes: answer in chat unless the person asks for another surface/);
  assert.match(r.stdout, /Dispatch = substantial\s+async reading/);
  assert.match(r.stdout, /Inbox = needs attention \(short, link to the material\)/);
  assert.match(r.stdout, /Artifact = evolving\s+document/);
  assert.match(r.stdout, /Work = exploration, planning, execution/);
  assert.match(r.stdout, /Files = transfer, staging, reuse/);
  assert.match(r.stdout, /Lightest mechanism wins; one result, one object; personal delivery habits are not policy\./);
});

test('the CLI README carries the canonical “Where output goes” guide verbatim', () => {
  assert.match(README, /## Where output goes/);
  assert.match(README, /Use the lightest-weight Orbit surface that fits the task/);
  assert.match(README, /answered\s+directly in chat/);
  assert.match(README, /one result becomes one\s+Orbit object/);
  assert.match(README, /personal delivery\s+habits are preferences, not policy/);
  for (const surface of ['**Dispatches**', '**Inbox**', '**Artifacts**', '**Work**', '**Files**']) {
    assert.ok(README.includes(surface), `README routing table names ${surface}`);
  }
  assert.match(README, /Substantial asynchronous material meant mainly to be read/);
  assert.match(README, /Something that needs the person's attention; concise, linking to the material/);
  assert.match(README, /Collaborative, evolving written deliverables/);
  assert.match(README, /Interactive exploration, planning and execution/);
  assert.match(README, /Transfer, staging, organization and reuse of supporting material/);
  assert.match(README, /Do not create a dispatch for every answer/);
});
