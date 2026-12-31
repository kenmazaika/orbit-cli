// `orbit metrics` and `orbit report` — the CLI half of the Baijie metrics contract
// (B01 IA §6.1–§6.2, I02 metrics API, I03 reports API). Each test runs the real CLI as a
// subprocess against an in-memory HTTP stub of the documented API
// (tests/helpers/metrics-stub-server.mjs): real fetch, real stdin, real exit codes.
// The stub mirrors the server's validation rules, so a wrong shape fails like the worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VERSION, METRICS_MIN_VERSION, CAPABILITIES, compareVersions, supportsMetrics,
  deriveTrackTitle, METRIC_UNITS, METRIC_WINDOW_KINDS, MEASUREMENT_STATUSES,
} from '../src/orbit.mjs';

const CLI = new URL('../src/orbit.mjs', import.meta.url).pathname;
const STUB = new URL('./helpers/metrics-stub-server.mjs', import.meta.url).pathname;
const dir = (tag = 'run') => mkdtempSync(join(tmpdir(), `orbit-cli-metrics-${tag}-`));

const GROUP_X = 'grp_0000000000000001';
const GROUP_NEWSLETTER = 'grp_0000000000000002';
const MET_FOLLOWERS = 'met_0000000000000001';
const MET_REPOSTS = 'met_0000000000000002';
const MET_SUBS = 'met_0000000000000003';

function startStack({ token = 'tok' } = {}) {
  const d = dir('stub');
  const portFile = join(d, 'port');
  const logFile = join(d, 'requests.log');
  const child = spawn(process.execPath, [STUB, portFile, logFile], { stdio: 'ignore' });
  const deadline = Date.now() + 8000;
  let port = '';
  while (!port && Date.now() < deadline) {
    try { port = readFileSync(portFile, 'utf8').trim(); } catch { /* not written yet */ }
  }
  assert.ok(port, 'metrics stub server did not start');
  const cfg = join(d, 'config.json');
  writeFileSync(cfg, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, token }, null, 2));
  return {
    dir: d, cfg, port,
    stop: () => child.kill('SIGKILL'),
    requests: () => {
      try { return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
      catch { return []; }
    },
  };
}

function run(cfg, args, { input, env = {} } = {}) {
  const base = { ...process.env, ORBIT_CONFIG: cfg, ...env };
  if (!('ORBIT_TOKEN' in env)) delete base.ORBIT_TOKEN;
  if (!('ORBIT_URL' in env)) delete base.ORBIT_URL;
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: base, input });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function withStack(fn, opts) {
  const s = startStack(opts);
  return Promise.resolve().then(() => fn(s)).finally(() => s.stop());
}

const lastRequest = (s) => s.requests().at(-1);
const lastBody = (s) => JSON.parse(lastRequest(s).body);

// ------------------------------------------------------------- version/M-11 ---

test('--version prints one machine-readable line and needs no config or network', () => {
  const missing = join(dir('nocfg'), 'config.json');
  const r = run(missing, ['--version']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `orbit ${VERSION}\n`);
  assert.match(r.out, /^orbit \d+\.\d+\.\d+\n$/, 'second token is the semver the bridge reports');
  assert.equal(existsSync(missing), false, '--version must not write or create config');
});

test('version matches package.json and the metrics minimum is the shipped version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.equal(METRICS_MIN_VERSION, VERSION);
  assert.deepEqual([...CAPABILITIES], ['metrics', 'report']);
  assert.equal(METRIC_UNITS.length, 7, 'closed unit list from MR §1');
  assert.deepEqual([...METRIC_WINDOW_KINDS], ['snapshot', 'day', 'trailing_days', 'month_to_date']);
  assert.deepEqual([...MEASUREMENT_STATUSES], ['ok', 'unknown', 'unavailable', 'failed']);
});

test('the metrics capability check (M-11 handshake) compares semver correctly', () => {
  assert.equal(supportsMetrics('0.2.0'), true);
  assert.equal(supportsMetrics('orbit 0.2.0'), true, 'the whole --version line is accepted');
  assert.equal(supportsMetrics('0.2.1'), true);
  assert.equal(supportsMetrics('0.10.0'), true);
  assert.equal(supportsMetrics('1.0.0'), true);
  assert.equal(supportsMetrics('0.1.0'), false);
  assert.equal(supportsMetrics('0.1.9'), false);
  assert.equal(supportsMetrics('0.0.99'), false);
  assert.equal(supportsMetrics(''), false);
  assert.equal(supportsMetrics(null), false);
  assert.equal(supportsMetrics('dev'), false);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('0.1.9', '0.2.0'), -1);
  assert.equal(compareVersions('0.10.0', '0.2.0'), 1);
});

test('--version --json and version --json expose the structured capability record', () => {
  const missing = join(dir('nocfg'), 'config.json');
  for (const args of [['--version', '--json'], ['version', '--json']]) {
    const r = run(missing, args);
    assert.equal(r.code, 0, r.err);
    const body = JSON.parse(r.out);
    assert.equal(body.version, VERSION);
    assert.equal(body.metrics_min_version, METRICS_MIN_VERSION);
    assert.deepEqual(body.capabilities, ['metrics', 'report']);
    assert.equal(body.supports_metrics, true);
  }
});

// --------------------------------------------------------------- metrics list ---

test('metrics list prints groups with their server-derived status; --json is the API body', () => withStack(async (s) => {
  const r = run(s.cfg, ['metrics', 'list']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], new RegExp(`^${GROUP_X}\\tx-audience\\tpartial\\tTracking 1 of 2 metrics\\t1/2\\tX audience$`));
  assert.match(lines[1], new RegExp(`^${GROUP_NEWSLETTER}\\tnewsletter\\tactive\\tTracking 1 of 1 metrics\\t1/1\\tNewsletter$`));

  const js = run(s.cfg, ['metrics', 'list', '--json']);
  assert.equal(js.code, 0, js.err);
  const body = JSON.parse(js.out);
  assert.equal(body.groups.length, 2);
  assert.equal(body.groups[0].display_status, 'partial');
  assert.equal(lastRequest(s).url, '/api/v1/metrics/groups');
}));

test('metrics show accepts an id or a slug, prints null for blocked values, and 404s as exit 5', () => withStack(async (s) => {
  for (const ref of [GROUP_X, 'x-audience']) {
    const r = run(s.cfg, ['metrics', 'show', ref]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`^group\\t${GROUP_X}\\tx-audience\\tpartial\\tTracking 1 of 2 metrics$`, 'm'));
    assert.match(r.out, new RegExp(`^metric\\t${MET_FOLLOWERS}\\tfollowers\\tFollowers\\tworking\\tvalue=1284\\tcount\\tsnapshot\\tperiod=2026-12-28\\.\\.2026-12-28`, 'm'));
    assert.match(r.out, new RegExp(`^metric\\t${MET_REPOSTS}\\treposts\\tReposts\\tneeds_access\\tvalue=null\\tcount\\ttrailing_days:7`, 'm'));
    assert.match(r.out, /^attention\t1 of 2 metrics need your X sign-in$/m);
  }
  const js = run(s.cfg, ['metrics', 'show', 'x-audience', '--json']);
  assert.equal(js.code, 0, js.err);
  const body = JSON.parse(js.out);
  assert.equal(body.group.id, GROUP_X);
  assert.equal(body.metrics.length, 2);
  assert.equal(body.metrics[1].value, null, 'blocked metric value is JSON null, not 0');

  const missing = run(s.cfg, ['metrics', 'show', 'grp_missing']);
  assert.equal(missing.code, 5);
  assert.match(missing.err, /not_found/);
  const noId = run(s.cfg, ['metrics', 'show']);
  assert.equal(noId.code, 2);
  assert.match(noId.err, /usage: orbit metrics show/);
}));

test('auth failure exits 3 and blames the environment token when it shadows the saved one', () => withStack(async (s) => {
  const wrong = startStack({ token: 'nope' });
  try {
    const r = run(wrong.cfg, ['metrics', 'list']);
    assert.equal(r.code, 3);
    assert.match(r.err, /unauthorized/);
    assert.match(r.err, /check your token \(orbit login\)/);
  } finally { wrong.stop(); }

  const fromEnv = run(s.cfg, ['metrics', 'list'], { env: { ORBIT_TOKEN: 'nope' } });
  assert.equal(fromEnv.code, 3);
  assert.match(fromEnv.err, /ORBIT_TOKEN environment variable/);

  const report = run(s.cfg, ['report', 'history'], { env: { ORBIT_TOKEN: 'nope' } });
  assert.equal(report.code, 3);
}));

// --------------------------------------------------------------------- track ---

test('metrics track derives a title, keeps the sentence as purpose, and retries into the existing group', () => withStack(async (s) => {
  const r = run(s.cfg, ['metrics', 'track', 'track my Twitter audience']);
  assert.equal(r.code, 0, r.err);
  let body = lastBody(s);
  assert.equal(lastRequest(s).url, '/api/v1/metrics/groups');
  assert.equal(body.title, 'Twitter audience');
  assert.equal(body.purpose, 'track my Twitter audience');
  assert.match(r.out, /^group\tgrp_0000000000000101\ttwitter-audience\tTwitter audience\tawaiting_setup$/m);

  // A retry of the same sentence is a no-op: the API returns the existing group.
  const retry = run(s.cfg, ['metrics', 'track', 'Twitter audience']);
  assert.equal(retry.code, 0, retry.err);
  assert.match(retry.out, new RegExp(`^group\\tgrp_0000000000000101\\ttwitter-audience\\tTwitter audience\\tawaiting_setup\\texisting$`, 'm'));
  assert.match(retry.err, /existing group matched by title\/slug/);

  // An existing-group match from the seed data is reported the same way.
  const seeded = run(s.cfg, ['metrics', 'track', 'x audience', '--json']);
  assert.equal(seeded.code, 0, seeded.err);
  assert.equal(JSON.parse(seeded.out).existing, true);
  assert.equal(JSON.parse(seeded.out).group.id, GROUP_X);

  // --title / --slug / --request map onto the API body.
  const explicit = run(s.cfg, ['metrics', 'track', 'growth for the book', '--title', 'The book', '--slug', 'book-sales', '--request', 'req_0000000000000009', '--json']);
  assert.equal(explicit.code, 0, explicit.err);
  body = lastBody(s);
  assert.equal(body.title, 'The book');
  assert.equal(body.slug, 'book-sales');
  assert.equal(body.request_id, 'req_0000000000000009');
  assert.equal(body.purpose, 'growth for the book');

  const noArgs = run(s.cfg, ['metrics', 'track']);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.err, /usage: orbit metrics track/);
}));

test('deriveTrackTitle drops only a leading tracking phrase', () => {
  assert.equal(deriveTrackTitle('track my Twitter audience'), 'Twitter audience');
  assert.equal(deriveTrackTitle('start tracking GitHub stars for my project'), 'GitHub stars for my project');
  assert.equal(deriveTrackTitle('Please monitor our newsletter'), 'newsletter');
  assert.equal(deriveTrackTitle('how is my newsletter doing'), 'how is my newsletter doing');
  assert.equal(deriveTrackTitle('track'), 'track', 'never returns an empty title');
  assert.equal(deriveTrackTitle(''), '');
});

// ----------------------------------------------------------------- metric-add ---

test('metric-add validates the closed unit/window vocabulary before any request', () => withStack(async (s) => {
  const before = s.requests().length;
  const badUnit = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'k', '--label', 'L', '--unit', 'score', '--window', 'snapshot']);
  assert.equal(badUnit.code, 2);
  assert.match(badUnit.err, /--unit must be one of count, currency, percent, rating, duration, position, number/);

  const badWindow = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'k', '--label', 'L', '--unit', 'count', '--window', 'week']);
  assert.equal(badWindow.code, 2);
  assert.match(badWindow.err, /--window must be one of snapshot, day, trailing_days, month_to_date/);

  const noDays = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'k', '--label', 'L', '--unit', 'count', '--window', 'trailing_days']);
  assert.equal(noDays.code, 2);
  assert.match(noDays.err, /trailing_days needs --window-days N/);

  const daysOnSnapshot = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'k', '--label', 'L', '--unit', 'count', '--window', 'snapshot', '--window-days', '7']);
  assert.equal(daysOnSnapshot.code, 2);
  assert.match(daysOnSnapshot.err, /--window-days is only valid with --window trailing_days/);

  const noKey = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--label', 'L', '--unit', 'count', '--window', 'snapshot']);
  assert.equal(noKey.code, 2);
  assert.match(noKey.err, /--key needs a value/);

  assert.equal(s.requests().length, before, 'invalid arguments must not call the API');
}));

test('metric-add posts the API shape (trailing window, optional fields) and reports existing keys', () => withStack(async (s) => {
  const r = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'engagement_rate', '--label', 'Engagement rate',
    '--unit', 'percent', '--window', 'trailing_days', '--window-days', '7', '--source', 'X API',
    '--unit-label', 'engagement rate', '--freshness-hours', '48', '--glance', '--no-report']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, `/api/v1/metrics/groups/${GROUP_X}/metrics`);
  const body = lastBody(s);
  assert.deepEqual(
    { key: body.key, label: body.label, unit: body.unit, window_kind: body.window_kind, window_days: body.window_days, source: body.source, unit_label: body.unit_label, freshness_hours: body.freshness_hours, glance: body.glance, include_in_report: body.include_in_report },
    { key: 'engagement_rate', label: 'Engagement rate', unit: 'percent', window_kind: 'trailing_days', window_days: 7, source: 'X API', unit_label: 'engagement rate', freshness_hours: 48, glance: true, include_in_report: false },
  );
  assert.match(r.out, /^metric\tmet_\d+\tengagement_rate\tEngagement rate\tpercent\ttrailing_days:7/m);

  const existing = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'followers', '--label', 'Followers', '--unit', 'count', '--window', 'snapshot']);
  assert.equal(existing.code, 0, existing.err);
  assert.match(existing.out, /\texisting$/m);
  assert.match(existing.err, /existing metric matched on key/);

  const js = run(s.cfg, ['metrics', 'metric-add', GROUP_X, '--key', 'followers', '--label', 'Followers', '--unit', 'count', '--window', 'snapshot', '--json']);
  assert.equal(js.code, 0, js.err);
  assert.equal(JSON.parse(js.out).existing, true);
}));

// ------------------------------------------------------------------- measure ---

test('measure posts one-item array with the exact period fields; 0 is a value', () => withStack(async (s) => {
  const r = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '0', '--period', '2026-12-28',
    '--status', 'ok', '--source', 'X API', '--collected-at', '2026-12-28T06:30:00.000Z']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, '/api/v1/metrics/measurements');
  const body = lastBody(s);
  assert.ok(Array.isArray(body), 'the API takes an array of measurement items');
  assert.equal(body.length, 1);
  assert.deepEqual(body[0], {
    metric_id: MET_FOLLOWERS, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28',
    value: 0, status: 'ok', source: 'X API', collected_at: '2026-12-28T06:30:00.000Z',
  });
  assert.equal(body[0].value, 0, 'a genuine zero is stored as 0');
  assert.notEqual(body[0].value, null);
  assert.match(r.out, /^written=1 unchanged=0 superseded=0 rejected=0$/m);

  // Same period, same value: the API reports unchanged and no new row is written (retry-safe).
  const again = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '0', '--period', '2026-12-28',
    '--status', 'ok', '--source', 'X API', '--collected-at', '2026-12-28T06:30:00.000Z']);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^written=0 unchanged=1 superseded=0 rejected=0$/m);
}));

test('measure sends null for unknown/unavailable/failed and never treats null as zero', () => withStack(async (s) => {
  const unknown = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--status', 'unknown', '--period', '2026-12-27', '--source', 'X API']);
  assert.equal(unknown.code, 0, unknown.err);
  let item = lastBody(s)[0];
  assert.equal(item.status, 'unknown');
  assert.equal(item.value, null);
  assert.ok(Object.prototype.hasOwnProperty.call(item, 'value'), 'value is explicitly null, not omitted');
  assert.notEqual(item.value, 0);

  const explicitNull = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--status', 'unavailable', '--value', 'null', '--period', '2026-12-26', '--source', 'X API']);
  assert.equal(explicitNull.code, 0, explicitNull.err);
  item = lastBody(s)[0];
  assert.equal(item.status, 'unavailable');
  assert.equal(item.value, null);

  const failed = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--status', 'failed', '--period', '2026-12-25',
    '--source', 'X API', '--error', '429 from X API', '--provenance', '{"attempt":1}']);
  assert.equal(failed.code, 0, failed.err);
  item = lastBody(s)[0];
  assert.equal(item.value, null);
  assert.deepEqual(item.provenance, { attempt: 1, error: '429 from X API' });

  // Client-side invariant checks: nothing reaches the API.
  const before = s.requests().length;
  const okNull = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--status', 'ok', '--value', 'null', '--period', '2026-12-27', '--source', 'X API']);
  assert.equal(okNull.code, 2);
  assert.match(okNull.err, /--status ok needs a numeric --value/);

  const unknownZero = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--status', 'unknown', '--value', '0', '--period', '2026-12-27', '--source', 'X API']);
  assert.equal(unknownZero.code, 2);
  assert.match(unknownZero.err, /requires --status ok/);

  const stale = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '5', '--period', '2026-12-27', '--status', 'stale', '--source', 'X API']);
  assert.equal(stale.code, 2);
  assert.match(stale.err, /stale is derived from time and never stored/);

  const needsAccess = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--period', '2026-12-27', '--status', 'needs_access', '--source', 'X API']);
  assert.equal(needsAccess.code, 2);
  assert.match(needsAccess.err, /needs_access is an observation mark, not a measurement status/);

  const failedNoError = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--period', '2026-12-25', '--status', 'failed', '--source', 'X API']);
  assert.equal(failedNoError.code, 2);
  assert.match(failedNoError.err, /--status failed needs --error/);

  const noSource = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '1', '--period', '2026-12-27', '--status', 'ok']);
  assert.equal(noSource.code, 2);
  assert.match(noSource.err, /--source is required/);

  const badDate = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '1', '--period', '2026-02-30', '--status', 'ok', '--source', 'X API']);
  assert.equal(badDate.code, 2);
  assert.match(badDate.err, /--period must be a valid YYYY-MM-DD date/);

  const noPeriod = run(s.cfg, ['metrics', 'measure', MET_FOLLOWERS, '--value', '1', '--status', 'ok', '--source', 'X API']);
  assert.equal(noPeriod.code, 2);
  assert.match(noPeriod.err, /--period YYYY-MM-DD is required/);

  assert.equal(s.requests().length, before, 'invalid arguments must not call the API');
}));

test('measure resolves the window kind from the metric when --window is omitted', () => withStack(async (s) => {
  // Reposts is declared trailing_days 7: the CLI reads the definition and sends the right period.
  const r = run(s.cfg, ['metrics', 'measure', MET_REPOSTS, '--value', '4', '--period', '2026-12-28',
    '--status', 'ok', '--source', 'X API', '--collected-at', '2026-12-28T06:30:00.000Z']);
  assert.equal(r.code, 0, r.err);
  const item = lastBody(s)[0];
  assert.equal(item.window_kind, 'trailing_days');
  assert.equal(item.window_days, 7);
  assert.equal(item.period_start, '2026-12-22', '7-day trailing window ending 2026-12-28');
  assert.equal(item.period_end, '2026-12-28');

  // month_to_date derives the first of the month; --period-start overrides.
  const added = run(s.cfg, ['metrics', 'metric-add', GROUP_NEWSLETTER, '--key', 'royalties', '--label', 'Estimated royalties', '--unit', 'currency', '--window', 'month_to_date', '--json']);
  assert.equal(added.code, 0, added.err);
  const royaltyId = JSON.parse(added.out).metric.id;
  const mtd = run(s.cfg, ['metrics', 'measure', royaltyId, '--value', '1.66', '--period', '2026-12-28', '--status', 'ok', '--source', 'Amazon KDP']);
  assert.equal(mtd.code, 0, mtd.err);
  assert.equal(lastBody(s)[0].window_kind, 'month_to_date');
  assert.equal(lastBody(s)[0].period_start, '2026-12-01');
  assert.equal(lastBody(s)[0].period_end, '2026-12-28');

  const explicitStart = run(s.cfg, ['metrics', 'measure', royaltyId, '--value', '1.66', '--period-end', '2026-12-28', '--period-start', '2026-12-15', '--status', 'ok', '--source', 'Amazon KDP']);
  assert.equal(explicitStart.code, 0, explicitStart.err);
  assert.equal(lastBody(s)[0].period_start, '2026-12-15');
}));

test('a rejected measurement row still prints the API result and exits 1', () => withStack(async (s) => {
  // Window mismatch is enforced by the server; the CLI must surface rejected[] honestly.
  const r = run(s.cfg, ['metrics', 'measure', MET_REPOSTS, '--value', '4', '--period', '2026-12-28',
    '--window', 'snapshot', '--status', 'ok', '--source', 'X API']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^written=0 unchanged=0 superseded=0 rejected=1$/m);
  assert.match(r.out, /^rejected\t0\twindow_kind_mismatch$/m);
  assert.match(r.err, /1 measurement\(s\) rejected \(window_kind_mismatch\)/);

  const js = run(s.cfg, ['metrics', 'measure', MET_REPOSTS, '--value', '4', '--period', '2026-12-28',
    '--window', 'snapshot', '--status', 'ok', '--source', 'X API', '--json']);
  assert.equal(js.code, 1);
  assert.deepEqual(JSON.parse(js.out).rejected, [{ index: 0, reason: 'window_kind_mismatch' }]);
}));

test('measure --json - reads a bulk array from stdin unchanged, preserving null vs 0', () => withStack(async (s) => {
  const items = [
    { metric_id: MET_FOLLOWERS, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: 0, status: 'ok', source: 'X API', collected_at: '2026-12-28T06:30:00.000Z' },
    { metric_id: MET_SUBS, window_kind: 'snapshot', period_start: '2026-12-28', period_end: '2026-12-28', value: null, status: 'unknown', source: 'MailerLite', collected_at: '2026-12-28T06:30:00.000Z' },
  ];
  const r = run(s.cfg, ['metrics', 'measure', '--json', '-'], { input: JSON.stringify(items) });
  assert.equal(r.code, 0, r.err);
  const posted = lastBody(s);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].value, 0);
  assert.equal(posted[1].value, null);
  const out = JSON.parse(r.out);
  assert.equal(out.written, 2);
  assert.deepEqual(out.rejected, []);

  const file = join(s.dir, 'batch.json');
  writeFileSync(file, JSON.stringify(items));
  const fromFile = run(s.cfg, ['metrics', 'measure', '--json', file]);
  assert.equal(fromFile.code, 0, fromFile.err);
  assert.equal(lastBody(s).length, 2);

  const notArray = run(s.cfg, ['metrics', 'measure', '--json', '-'], { input: '{"metric_id":"x"}' });
  assert.equal(notArray.code, 2);
  assert.match(notArray.err, /must be a JSON array of measurement items/);

  const badJson = run(s.cfg, ['metrics', 'measure', '--json', '-'], { input: 'not json' });
  assert.equal(badJson.code, 2);
  assert.match(badJson.err, /must be valid JSON/);
}));

// ------------------------------------------------------------------- observe ---

test('observe merges stdin JSON with flags and posts the observation body', () => withStack(async (s) => {
  const stdin = JSON.stringify({
    metrics: [{ metric_id: MET_FOLLOWERS, status: 'ok' }],
    collection: { mode: 'browser', cadence: 'daily', runtime: 'openclaw' },
  });
  const r = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'partial', '--needs', 'Sign in to X in the browser your agent uses',
    '--note', 'partial access', '--json', '-'], { input: stdin });
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, `/api/v1/metrics/groups/${GROUP_X}/observe`);
  const body = lastBody(s);
  assert.equal(body.status, 'partial');
  assert.deepEqual(body.needs, ['Sign in to X in the browser your agent uses']);
  assert.deepEqual(body.metrics, [{ metric_id: MET_FOLLOWERS, status: 'ok' }]);
  assert.deepEqual(body.collection, { mode: 'browser', cadence: 'daily', runtime: 'openclaw' });
  assert.equal(body.note, 'partial access');
  assert.ok(Date.parse(body.observed_at) > 0, 'observed_at defaults to now when the body omits it');
  // `--json -` is JSON input AND JSON output: the raw API body comes back.
  const out = JSON.parse(r.out);
  assert.equal(out.group.id, GROUP_X);
  assert.equal(out.display_status, 'partial');
  assert.equal(out.group.status_label, 'Tracking 1 of 2 metrics');

  // Without `--json -` the shell-friendly lines are printed.
  const plain = run(s.cfg, ['metrics', 'observe', 'x-audience', '--status', 'partial',
    '--metric', `${MET_FOLLOWERS}:ok`, '--needs', 'Sign in to X in the browser your agent uses']);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, new RegExp(`^group\\t${GROUP_X}\\tpartial\\tTracking 1 of 2 metrics$`, 'm'));

  // --metric flags build the marks without any stdin.
  const flagged = run(s.cfg, ['metrics', 'observe', 'x-audience', '--status', 'partial',
    '--metric', `${MET_FOLLOWERS}:ok`, '--metric', `${MET_REPOSTS}:needs_access:Sign in X`, '--observed-at', '2026-12-28T06:30:00.000Z', '--json']);
  assert.equal(flagged.code, 0, flagged.err);
  const fb = lastBody(s);
  assert.deepEqual(fb.metrics, [
    { metric_id: MET_FOLLOWERS, status: 'ok' },
    { metric_id: MET_REPOSTS, status: 'needs_access', note: 'Sign in X' },
  ]);
  assert.equal(fb.observed_at, '2026-12-28T06:30:00.000Z');
  assert.equal(JSON.parse(flagged.out).display_status, 'partial');
}));

test('observe --activate only forwards lifecycle_intent; the server decides whether active is allowed', () => withStack(async (s) => {
  const ok = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'ok', '--observed-at', '2026-12-28T06:30:00.000Z', '--activate', '--json']);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(lastBody(s).lifecycle_intent, 'active');

  // A brand-new group has no verified reading: the server refuses active and the CLI explains.
  const created = run(s.cfg, ['metrics', 'track', 'A new thing', '--json']);
  assert.equal(created.code, 0, created.err);
  const newGroupId = JSON.parse(created.out).group.id;
  const refused = run(s.cfg, ['metrics', 'observe', newGroupId, '--status', 'ok', '--observed-at', '2026-12-28T06:30:00.000Z', '--activate']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /active_requires_verified_reading/);
  assert.match(refused.err, /verified `ok` measurement/);

  // Client-side validation: nothing is sent for invalid observation arguments.
  const before = s.requests().length;
  const needsAccess = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'needs_access']);
  assert.equal(needsAccess.code, 2);
  assert.match(needsAccess.err, /--status needs_access needs at least one --needs/);

  const badStatus = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'working']);
  assert.equal(badStatus.code, 2);
  assert.match(badStatus.err, /--status must be one of ok, partial, needs_access, failed/);

  const badLifecycle = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'ok', '--lifecycle-intent', 'paused']);
  assert.equal(badLifecycle.code, 2);
  assert.match(badLifecycle.err, /only lifecycle value an observation may carry is active/);

  const badMetric = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'ok', '--metric', `${MET_FOLLOWERS}:working`]);
  assert.equal(badMetric.code, 2);
  assert.match(badMetric.err, /--metric must be <metric-id>:/);

  const autoObserved = run(s.cfg, ['metrics', 'observe', GROUP_X, '--status', 'ok', '--json', '-'], { input: '{"needs":["one"]}' });
  assert.equal(autoObserved.code, 0, autoObserved.err);
  assert.equal(s.requests().length, before + 1, 'only the valid autoObserved call reached the API');
}));

// ----------------------------------------------------------- pause/resume/retire ---

test('metrics pause, resume and retire PATCH lifecycle_intent on an id or a slug', () => withStack(async (s) => {
  const pause = run(s.cfg, ['metrics', 'pause', GROUP_X]);
  assert.equal(pause.code, 0, pause.err);
  assert.equal(lastRequest(s).method, 'PATCH');
  assert.equal(lastRequest(s).url, `/api/v1/metrics/groups/${GROUP_X}`);
  assert.deepEqual(lastBody(s), { lifecycle_intent: 'paused' });
  assert.match(pause.out, new RegExp(`^group\\t${GROUP_X}\\tpaused\\tpaused\\tPaused$`, 'm'));
  assert.match(pause.out, /^group\tgrp_0000000000000001\tpaused\tpaused\tPaused$/m);

  const resume = run(s.cfg, ['metrics', 'resume', 'x-audience', '--json']);
  assert.equal(resume.code, 0, resume.err);
  assert.deepEqual(lastBody(s), { lifecycle_intent: 'active' });
  assert.equal(JSON.parse(resume.out).group.lifecycle_intent, 'active');

  const retire = run(s.cfg, ['metrics', 'retire', GROUP_X]);
  assert.equal(retire.code, 0, retire.err);
  assert.deepEqual(lastBody(s), { lifecycle_intent: 'retired' });
  assert.match(retire.out, new RegExp(`^group\\t${GROUP_X}\\tretired\\tretired\\tRetired$`, 'm'));

  const noRef = run(s.cfg, ['metrics', 'pause']);
  assert.equal(noRef.code, 2);
  assert.match(noRef.err, /usage: orbit metrics pause/);
}));

// ----------------------------------------------------- setup request helper ---

test('metrics request posts the prompt (human-only), reports existing requests and retries', () => withStack(async (s) => {
  const r = run(s.cfg, ['metrics', 'request', 'how is my newsletter doing']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, '/api/v1/metrics/requests');
  assert.deepEqual(lastBody(s), { prompt: 'how is my newsletter doing' });
  assert.match(r.out, /^request\treq_\d+\topen\tpaste$/m);
  assert.match(r.out, /orbit --version/, 'the instruction opens with the M-11 version check');

  const again = run(s.cfg, ['metrics', 'request', 'how is my newsletter doing']);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^request\treq_\d+\topen\tpaste\texisting$/m);

  const retry = run(s.cfg, ['metrics', 'request-retry', 'req_done']);
  assert.equal(retry.code, 4, 'a finished request is a conflict');
  assert.match(retry.err, /request_done/);
  assert.match(retry.err, /already finished/);

  const okRetry = run(s.cfg, ['metrics', 'request-retry', 'req_0000000000000001', '--json']);
  assert.equal(okRetry.code, 0, okRetry.err);
  assert.equal(lastRequest(s).url, '/api/v1/metrics/requests/req_0000000000000001/retry');
  assert.equal(JSON.parse(okRetry.out).request.id, 'req_0000000000000001');

  const empty = run(s.cfg, ['metrics', 'request']);
  assert.equal(empty.code, 2);
  assert.match(empty.err, /usage: orbit metrics request/);

  const agent = startStack({ token: 'agent' });
  try {
    const denied = run(agent.cfg, ['metrics', 'request', 'track my audience']);
    assert.equal(denied.code, 1);
    assert.match(denied.err, /human_only/);
    assert.match(denied.err, /signed-in person/);
  } finally { agent.stop(); }
}));

// -------------------------------------------------------------------- report ---

test('report show prints the report, glance and groups; --json is the API body; unknown date exits 5', () => withStack(async (s) => {
  const r = run(s.cfg, ['report', 'show', '2026-12-28']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, '/api/v1/reports/2026-12-28');
  assert.match(r.out, /^report\t2026-12-28\tMorning report\tfinalized\t/m);
  assert.match(r.out, /^summary\tSubscribers held steady\. One metric needs your X sign-in\.$/m);
  assert.match(r.out, /^glance\tFollowers\t1,284\tas of Dec 28\tgrp_0000000000000001$/m);
  assert.match(r.out, /^group\tgrp_0000000000000001\tpartial\tTracking 1 of 2 metrics\tX audience$/m);
  assert.match(r.out, /^needs_attention\tgrp_0000000000000001\t1 of 2 metrics need your X sign-in$/m);
  assert.match(r.out, /^metric\tmet_0000000000000001\tFollowers\tok\tvalue=1284\t/m);
  assert.match(r.out, new RegExp(`^metric\\t${MET_REPOSTS}\\tReposts\\tneeds_access\\tvalue=null\\t`, 'm'));
  assert.match(r.out, /^item\tmetric_flag\tReposts needs your X sign-in\t/m);

  const js = run(s.cfg, ['report', 'show', '2026-12-28', '--json']);
  assert.equal(js.code, 0, js.err);
  assert.equal(JSON.parse(js.out).report.report_date, '2026-12-28');

  // No date: the workspace's calendar date is used (its timezone comes from /metrics/desired),
  // matching the server's "assemble today" path instead of the CLI machine's clock.
  const workspaceToday = new Date().toISOString().slice(0, 10);
  const latest = run(s.cfg, ['report', 'show']);
  assert.equal(latest.code, 0, latest.err);
  assert.equal(lastRequest(s).url, `/api/v1/reports/${workspaceToday}`);
  const desired = s.requests().find((r) => r.url === '/api/v1/metrics/desired' && r.method === 'GET');
  assert.ok(desired, 'the workspace date is resolved from /metrics/desired');

  const missing = run(s.cfg, ['report', 'show', '2026-01-02']);
  assert.equal(missing.code, 5);
  assert.match(missing.err, /not_found/);

  const before = s.requests().length;
  const bad = run(s.cfg, ['report', 'show', '2026-13-40']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /date must be YYYY-MM-DD/);
  assert.equal(s.requests().length, before, 'an invalid date never calls the API');
}));

test('report history lists dates newest first and passes --limit through', () => withStack(async (s) => {
  const r = run(s.cfg, ['report', 'history']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, '/api/v1/reports');
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^2026-12-28\tMorning report\t/);
  assert.match(lines[1], /^2026-12-27\tWeekend report\t/);

  const limited = run(s.cfg, ['report', 'history', '--limit', '1', '--json']);
  assert.equal(limited.code, 0, limited.err);
  assert.match(lastRequest(s).url, /\/api\/v1\/reports\?limit=1$/);
  assert.equal(JSON.parse(limited.out).reports.length, 1);

  const bad = run(s.cfg, ['report', 'history', '--limit', '0']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--limit must be a positive integer/);
}));

test('report publish posts report_date, summary, sections and reports warnings', () => withStack(async (s) => {
  const sectionsFile = join(s.dir, 'sections.json');
  const sections = [
    { kind: 'project_progress', title: 'Project progress', items: [{ title: 'Shipped the metrics API', detail: 'Group, metric and measurement routes are live.' }] },
  ];
  writeFileSync(sectionsFile, JSON.stringify(sections));
  const r = run(s.cfg, ['report', 'publish', '--summary', 'Subscribers held steady.',
    '--sections', sectionsFile, '--date', '2026-12-28', '--headline', 'Morning report']);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastRequest(s).url, '/api/v1/reports');
  assert.deepEqual(lastBody(s), { report_date: '2026-12-28', headline: 'Morning report', summary: 'Subscribers held steady.', sections });
  assert.match(r.out, /^report\t2026-12-28\tMorning report\tfinalized=/m);

  // A summary that repeats a glance value returns a warning, printed without failing.
  const warned = run(s.cfg, ['report', 'publish', '--summary', 'Followers reached 1,284 today.', '--date', '2026-12-28']);
  assert.equal(warned.code, 0, warned.err);
  assert.match(warned.out, /^warning\tsummary_restates_values\t/m);
  assert.equal(lastBody(s).sections, undefined, 'sections omitted when not supplied');

  // `--json -` reads the whole narrative body from stdin and still prints JSON.
  const body = {
    report_date: '2026-12-27', headline: 'Weekend report', summary: 'A quiet weekend.',
    sections: [{ kind: 'completed_work', title: 'Completed work', items: [{ title: 'Drafted the report' }] }],
    attention_notes: [{ title: 'Note from the agent' }],
  };
  const fromStdin = run(s.cfg, ['report', 'publish', '--json', '-'], { input: JSON.stringify(body) });
  assert.equal(fromStdin.code, 0, fromStdin.err);
  assert.deepEqual(lastBody(s), body);
  assert.equal(JSON.parse(fromStdin.out).report.report_date, '2026-12-27');

  // No --date and no report_date in the body: the workspace date (UTC here) is filled in.
  const defaulted = run(s.cfg, ['report', 'publish', '--summary', 'A quiet day.', '--json']);
  assert.equal(defaulted.code, 0, defaulted.err);
  assert.equal(lastBody(s).report_date, new Date().toISOString().slice(0, 10));
  assert.ok(s.requests().some((r) => r.url === '/api/v1/metrics/desired'), 'resolved the workspace date');

  // A finalized day refuses a different narrative (409 -> exit 4).
  const conflict = run(s.cfg, ['report', 'publish', '--summary', 'A different story.', '--date', '2026-12-20']);
  assert.equal(conflict.code, 4);
  assert.match(conflict.err, /report_finalized/);

  const before = s.requests().length;
  const noSummary = run(s.cfg, ['report', 'publish', '--date', '2026-12-28']);
  assert.equal(noSummary.code, 2);
  assert.match(noSummary.err, /--summary "<one or two sentences>" is required/);

  const badDate = run(s.cfg, ['report', 'publish', '--summary', 'x', '--date', '2026-2-3']);
  assert.equal(badDate.code, 2);
  assert.match(badDate.err, /report_date must be a valid YYYY-MM-DD/);

  const badSections = join(s.dir, 'bad-sections.json');
  writeFileSync(badSections, '{"not":"an array"}');
  const notArray = run(s.cfg, ['report', 'publish', '--summary', 'x', '--sections', badSections]);
  assert.equal(notArray.code, 2);
  assert.match(notArray.err, /--sections must be a JSON array/);

  const missingSections = join(s.dir, 'nope.json');
  const unreadable = run(s.cfg, ['report', 'publish', '--summary', 'x', '--sections', missingSections]);
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.err, /--sections: cannot read/);

  assert.equal(s.requests().length, before, 'invalid publish arguments must not call the API');
}));

// ------------------------------------------------------------- help/parsing ---

test('help names the metrics and report commands and help never calls the API', () => withStack(async (s) => {
  const help = run(s.cfg, ['--help']);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /orbit metrics list\|show\|track\|metric-add\|measure\|observe\|pause\|resume\|retire\|request\|request-retry/);
  assert.match(help.out, /orbit report show \[YYYY-MM-DD\]\|history \[--limit N\]\|publish/);
  assert.match(help.out, /orbit --version/);
  assert.match(help.out, /metrics needs orbit >= 0\.2\.0/);

  for (const args of [['metrics', '-h'], ['metrics', 'measure', '-h', '--value', '1'], ['report', 'publish', '-h', '--summary', 'x'], ['report', 'show', '-h']]) {
    const r = run(s.cfg, args);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^orbit \d+\.\d+\.\d+/);
  }
  assert.equal(s.requests().length, 0, 'help must not call the API');

  const unknownMetrics = run(s.cfg, ['metrics', 'config']);
  assert.equal(unknownMetrics.code, 2);
  assert.match(unknownMetrics.err, /unknown metrics command: config/);

  const noMetrics = run(s.cfg, ['metrics']);
  assert.equal(noMetrics.code, 2);
  assert.match(noMetrics.err, /usage: orbit metrics/);

  const unknownReport = run(s.cfg, ['report', 'delete']);
  assert.equal(unknownReport.code, 2);
  assert.match(unknownReport.err, /unknown report command: delete/);

  const noReport = run(s.cfg, ['report']);
  assert.equal(noReport.code, 2);
  assert.match(noReport.err, /usage: orbit report/);
}));
