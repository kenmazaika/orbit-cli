// Release guard: the published README must keep describing the shipped CLI version,
// the metrics minimum version and the orbit skill version that ships Daily Reports.
// Cheap drift catcher — fails loudly when a release bumps the code but not the docs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION, METRICS_MIN_VERSION } from '../src/orbit.mjs';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const compare = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
};

test('README documents the shipped version and the metrics minimum version', () => {
  assert.ok(
    readme.includes(`Shipped version: \`${VERSION}\``),
    `README must state "Shipped version: \`${VERSION}\`"`,
  );
  assert.ok(
    readme.includes(`Minimum version with \`metrics\`/\`report\`: \`${METRICS_MIN_VERSION}\``),
    `README must state the metrics minimum version (${METRICS_MIN_VERSION})`,
  );
  assert.match(readme, new RegExp(`orbit --version\\s+# .*orbit ${VERSION.replace(/\./g, '\\.')}`));
  assert.ok(readme.includes('orbit version --json'), 'README documents the machine-readable version record');
});

test('README documents the metrics and report commands offered by this release', () => {
  for (const command of [
    'orbit metrics track',
    'orbit metrics metric-add',
    'orbit metrics measure',
    'orbit metrics observe',
    'orbit report show',
    'orbit report history',
    'orbit report publish',
  ]) {
    assert.ok(readme.includes(command), `README is missing \`${command}\``);
  }
});

test('README skill version reference is a semver at least the metrics platform version (2.2.0)', () => {
  const match = readme.match(/`orbit-bridge\/skills\/orbit\/SKILL\.md`, version (\d+\.\d+\.\d+)/);
  assert.ok(match, 'README must reference the orbit skill version next to skills/orbit/SKILL.md');
  assert.ok(
    compare(match[1], '2.2.0') >= 0,
    `README references orbit skill ${match[1]}; Daily Reports needs >= 2.2.0`,
  );
  assert.ok(
    compare(match[1], '2.0.0') > 0,
    `README still points at the pre-metrics skill version ${match[1]}`,
  );
});
