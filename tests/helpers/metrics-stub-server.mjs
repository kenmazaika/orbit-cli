// In-memory stand-in for the Orbit metrics + Daily Report API (/api/v1/metrics/*,
// /api/v1/reports*) — enough of the I02/I03 contract to exercise `orbit metrics` and
// `orbit report` over real HTTP. It is NOT the worker: it mirrors the documented
// validation rules (measurement invariants, window matching, period keys, observe
// active-only-with-a-verified-reading, human-only requests, report finalization) so the
// CLI's request shapes, null-vs-zero handling and exit codes can be asserted.
//
// argv: <portFile> <logFile>
// Logs one JSON line per request: { method, url, body }.
import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';

const [portFile, logFile] = process.argv.slice(2);

const NOW = '2026-12-28T15:00:00.000Z';
const OBSERVED = '2026-12-28T06:30:00.000Z';
const COLLECTED = '2026-12-28T06:30:00.000Z';

const METRIC_UNITS = ['count', 'currency', 'percent', 'rating', 'duration', 'position', 'number'];
const WINDOW_KINDS = ['snapshot', 'day', 'trailing_days', 'month_to_date'];
const MEASUREMENT_STATUSES = ['ok', 'unknown', 'unavailable', 'failed'];
const OBSERVATION_STATUSES = ['ok', 'partial', 'needs_access', 'failed'];
const MARK_STATUSES = ['ok', 'unknown', 'unavailable', 'failed', 'needs_access'];

function measurement(metricId, groupId, windowKind, extra = {}) {
  return {
    id: `ms_${metricId.slice(-4)}${(extra.period_end || '').replace(/-/g, '')}`,
    metric_id: metricId, group_id: groupId,
    window_kind: windowKind, window_days: windowKind === 'trailing_days' ? (extra.window_days ?? 7) : null,
    period_start: extra.period_start || '2026-12-28', period_end: extra.period_end || '2026-12-28',
    value: extra.value ?? null, unit: extra.unit || 'count', currency: null,
    status: extra.status || 'ok', source: extra.source || 'X API',
    flags: [], provenance: extra.provenance || {}, collected_at: extra.collected_at || COLLECTED,
    migration_run_id: null, superseded_at: null, created_at: COLLECTED, updated_at: COLLECTED,
  };
}

const FOLLOWERS_ID = 'met_0000000000000001';
const REPOSTS_ID = 'met_0000000000000002';
const SUBS_ID = 'met_0000000000000003';

function seed() {
  const groupOne = {
    id: 'grp_0000000000000001', slug: 'x-audience', title: 'X audience',
    purpose: 'track my Twitter audience',
    lifecycle_intent: 'active', collection_cadence: 'daily', collection_time: '06:30', timezone: 'UTC',
    include_in_report: true, glance_metric_ids: [FOLLOWERS_ID], request_id: null,
    created_at: NOW, updated_at: NOW,
    observation: {
      observed_at: OBSERVED, status: 'partial', fresh: true,
      needs: ['Sign in to X in the browser your agent uses'],
      collection: { mode: 'browser', cadence: 'daily', runtime_job_id: 'orbit-metrics:grp_0000000000000001', runtime: 'openclaw' },
      latest_measurement_at: COLLECTED,
      metrics: [{ metric_id: FOLLOWERS_ID, status: 'ok' }, { metric_id: REPOSTS_ID, status: 'needs_access' }],
      note: null,
    },
    display_status: 'partial', status_label: 'Tracking 1 of 2 metrics',
    working_metrics: 1, total_metrics: 2, blocked_metrics: 1,
    attention: { needed: true, blocked: 1, total: 2, line: '1 of 2 metrics need your X sign-in', needs_access: 1, waiting_for_history: 0, failed: 0, unavailable: 0, stale: 0, reasons: [] },
    latest: measurement(FOLLOWERS_ID, 'grp_0000000000000001', 'snapshot', { value: 1284 }),
  };
  const groupTwo = {
    id: 'grp_0000000000000002', slug: 'newsletter', title: 'Newsletter',
    purpose: '', lifecycle_intent: 'active', collection_cadence: 'daily', collection_time: '06:30', timezone: 'America/Los_Angeles',
    include_in_report: true, glance_metric_ids: [SUBS_ID], request_id: null,
    created_at: NOW, updated_at: NOW, observation: null,
    display_status: 'active', status_label: 'Tracking 1 of 1 metrics',
    working_metrics: 1, total_metrics: 1, blocked_metrics: 0,
    attention: { needed: false, blocked: 0, total: 1, line: '' },
    latest: measurement(SUBS_ID, 'grp_0000000000000002', 'snapshot', { value: 8, source: 'MailerLite' }),
  };
  const metrics = [
    {
      id: FOLLOWERS_ID, group_id: 'grp_0000000000000001', key: 'followers', label: 'Followers', unit: 'count',
      currency: null, precision: 0, unit_label: 'followers', window_kind: 'snapshot', window_days: null,
      comparison: 'previous_snapshot', direction: 'higher_is_better', source: 'X API', source_url: null,
      freshness_hours: 36, effective_freshness_hours: 36, glance: true, include_in_report: true,
      lifecycle_intent: 'active', attention_rules: [], next_step: null, notes: null,
      created_at: NOW, updated_at: NOW, status: 'working', status_label: null, stale: false,
      waiting_for_history: false, blocked_reason: null, ask: null, ask_short: null, next_step_resolved: null,
      observation_note: null, latest: measurement(FOLLOWERS_ID, 'grp_0000000000000001', 'snapshot', { value: 1284 }),
      value: 1284, collected_at: COLLECTED,
    },
    {
      id: REPOSTS_ID, group_id: 'grp_0000000000000001', key: 'reposts', label: 'Reposts', unit: 'count',
      currency: null, precision: 0, unit_label: null, window_kind: 'trailing_days', window_days: 7,
      comparison: 'previous_period', direction: 'higher_is_better', source: 'X API', source_url: null,
      freshness_hours: 36, effective_freshness_hours: 36, glance: false, include_in_report: true,
      lifecycle_intent: 'active', attention_rules: [], next_step: null, notes: null,
      created_at: NOW, updated_at: NOW, status: 'needs_access', status_label: 'Needs access', stale: false,
      waiting_for_history: false, blocked_reason: 'needs_access', ask: 'Sign in to X in the browser your agent uses',
      ask_short: 'X sign-in', next_step_resolved: 'Sign in to X in the browser your agent uses', observation_note: null,
      latest: null, value: null, collected_at: null,
    },
    {
      id: SUBS_ID, group_id: 'grp_0000000000000002', key: 'subscribers', label: 'Subscribers', unit: 'count',
      currency: null, precision: 0, unit_label: 'subscribers', window_kind: 'snapshot', window_days: null,
      comparison: 'previous_snapshot', direction: 'higher_is_better', source: 'MailerLite', source_url: null,
      freshness_hours: 36, effective_freshness_hours: 36, glance: true, include_in_report: true,
      lifecycle_intent: 'active', attention_rules: [], next_step: null, notes: null,
      created_at: NOW, updated_at: NOW, status: 'working', status_label: null, stale: false,
      waiting_for_history: false, blocked_reason: null, ask: null, ask_short: null, next_step_resolved: null,
      observation_note: null, latest: measurement(SUBS_ID, 'grp_0000000000000002', 'snapshot', { value: 8, source: 'MailerLite' }),
      value: 8, collected_at: COLLECTED,
    },
  ];
  return { groups: [groupOne, groupTwo], metrics, measurements: [], periodKeys: new Map(), hasOk: new Map([['grp_0000000000000001', true], ['grp_0000000000000002', true]]), requests: [] };
}

const state = seed();
let seq = 100;
const hexId = (prefix) => `${prefix}_${String(++seq).padStart(16, '0')}`;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function bad(res, error, status = 422, extra = {}) {
  send(res, status, { error, ...extra });
}

function groupView(g) {
  return { ...g };
}

function findGroup(ref) {
  return state.groups.find((g) => g.id === ref || g.slug === ref) || null;
}

function metricsOf(groupId) {
  return state.metrics.filter((m) => m.group_id === groupId);
}

function normalizeTitle(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'tracked-group';
}

function sameValue(existing, item) {
  if (existing.status !== item.status) return false;
  if (item.status !== 'ok') return true;
  return Number(existing.value) === Number(item.value);
}

function validateItem(item, metric) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: 'invalid_item' };
  const status = String(item.status ?? '');
  if (!MEASUREMENT_STATUSES.includes(status)) return { ok: false, reason: 'invalid_status' };
  let value = null;
  if (status === 'ok') {
    if (item.value === null || item.value === undefined) return { ok: false, reason: 'null_value_requires_status' };
    if (typeof item.value !== 'number' || !Number.isFinite(item.value)) return { ok: false, reason: 'invalid_value' };
    value = item.value;
    if (metric.unit === 'percent' && (value < 0 || value > 100)) return { ok: false, reason: 'percent_out_of_range' };
    if (metric.unit === 'rating' && (value < 0 || value > 5)) return { ok: false, reason: 'rating_out_of_range' };
  } else if (item.value !== null && item.value !== undefined) {
    return { ok: false, reason: 'value_requires_status_ok' };
  }
  const windowKind = String(item.window_kind ?? '');
  if (!WINDOW_KINDS.includes(windowKind)) return { ok: false, reason: 'invalid_window_kind' };
  if (windowKind !== metric.window_kind) return { ok: false, reason: 'window_kind_mismatch' };
  let windowDays = null;
  if (windowKind === 'trailing_days') {
    if (item.window_days === null || item.window_days === undefined) return { ok: false, reason: 'window_days_required' };
    windowDays = Number(item.window_days);
    if (!Number.isInteger(windowDays) || windowDays < 1) return { ok: false, reason: 'invalid_window_days' };
    if (windowDays !== Number(metric.window_days)) return { ok: false, reason: 'window_days_mismatch' };
  } else if (item.window_days !== null && item.window_days !== undefined) {
    return { ok: false, reason: 'window_days_not_allowed' };
  }
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof item.period_start !== 'string' || typeof item.period_end !== 'string' || !dateRe.test(item.period_start) || !dateRe.test(item.period_end)) {
    return { ok: false, reason: 'invalid_period' };
  }
  if (item.period_end < item.period_start) return { ok: false, reason: 'period_end_before_start' };
  if (typeof item.collected_at !== 'string' || Number.isNaN(Date.parse(item.collected_at))) return { ok: false, reason: 'invalid_collected_at' };
  if (typeof item.source !== 'string' || !item.source.trim()) return { ok: false, reason: 'source_required' };
  if (status === 'failed' && !(item.provenance && typeof item.provenance === 'object' && typeof item.provenance.error === 'string' && item.provenance.error.trim())) {
    return { ok: false, reason: 'failed_requires_error' };
  }
  return {
    ok: true,
    row: {
      metric_id: metric.id, group_id: metric.group_id, window_kind: windowKind, window_days: windowDays,
      period_start: item.period_start, period_end: item.period_end, value, status,
      source: item.source.trim(), collected_at: item.collected_at, flags: item.flags || [], provenance: item.provenance || {},
    },
  };
}

function sampleReport(date, overrides = {}) {
  return {
    schema: 'orbit.daily_report/v1', report_date: date, timezone: 'America/Los_Angeles',
    headline: overrides.headline || 'Morning report', generated_at: NOW, finalized_at: overrides.finalized_at ?? '2026-12-28T15:00:04Z',
    summary: overrides.summary || 'Subscribers held steady. One metric needs your X sign-in.',
    attention_state: 'needs_attention',
    attention: [{ id: 'flg_1', kind: 'metric_flag', title: 'Reposts needs your X sign-in', detail: 'Sign in to X in the browser your agent uses', metric_id: REPOSTS_ID, group_id: 'grp_0000000000000001' }],
    glance: [{ metric_id: FOLLOWERS_ID, group_id: 'grp_0000000000000001', label: 'Followers', value: 1284, display_value: '1,284', unit: 'count', window_kind: 'snapshot', period_label: 'as of Dec 28', status: 'ok', flags: [] }],
    groups: [{
      group_id: 'grp_0000000000000001', title: 'X audience', display_status: 'partial', status_label: 'Tracking 1 of 2 metrics',
      needs_attention: '1 of 2 metrics need your X sign-in', working_metrics: 1, total_metrics: 2, collection_cadence: 'daily', lifecycle_intent: 'active',
      preview: '1,284 followers · as of Dec 28',
      metrics: [
        { metric_id: FOLLOWERS_ID, label: 'Followers', status: 'ok', value: 1284, display_value: '1,284', period_label: 'as of Dec 28', flags: [] },
        { metric_id: REPOSTS_ID, label: 'Reposts', status: 'needs_access', value: null, display_value: null, period_label: 'last 7 days', next_step: 'Sign in to X in the browser your agent uses', flags: [] },
      ],
      observation: { observed_at: OBSERVED, status: 'partial', needs: ['Sign in to X in the browser your agent uses'], metrics: [] },
    }],
    pending_groups: [],
    sections: overrides.sections || [],
    footer: { tracked_groups: 1 },
    dispatch_slug: date,
    ...(overrides.extra || {}),
  };
}

function handle(req, res, bodyText) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  const method = req.method;
  let body = null;
  if (bodyText) { try { body = JSON.parse(bodyText); } catch { return bad(res, 'bad_json', 400); } }

  // --- auth boundary (the CLI sends the bearer token; this stub knows two values) ---
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (token !== 'tok' && token !== 'agent') return bad(res, 'unauthorized', 401);
  const agent = token === 'agent';

  // ------------------------------------------------------------- metrics ---
  if (path === '/api/v1/metrics/groups' && method === 'GET') {
    return send(res, 200, { groups: state.groups.map((g) => ({ ...groupView(g), metrics: metricsOf(g.id) })) });
  }
  if (path === '/api/v1/metrics/groups' && method === 'POST') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 'invalid_body', 422);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) return bad(res, 'title_required', 422, { field: 'title' });
    const slug = body.slug ? slugify(body.slug) : slugify(title);
    const match = state.groups.find((g) => normalizeTitle(g.title) === normalizeTitle(title) || g.slug === slug);
    if (match) return send(res, 200, { group: groupView(match), existing: true });
    const group = {
      id: hexId('grp'), slug, title, purpose: body.purpose || '',
      lifecycle_intent: 'setup', collection_cadence: 'daily', collection_time: '06:30', timezone: 'America/Los_Angeles',
      include_in_report: true, glance_metric_ids: [], request_id: body.request_id || null,
      created_at: NOW, updated_at: NOW, observation: null,
      display_status: 'awaiting_setup', status_label: 'Setting up', working_metrics: 0, total_metrics: 0, blocked_metrics: 0,
      attention: { needed: false, blocked: 0, total: 0, line: '' }, latest: null,
    };
    state.groups.push(group);
    return send(res, 201, { group: groupView(group) });
  }

  const groupMetrics = path.match(/^\/api\/v1\/metrics\/groups\/([^/]+)\/metrics$/);
  if (groupMetrics && method === 'POST') {
    const g = findGroup(decodeURIComponent(groupMetrics[1]));
    if (!g) return bad(res, 'not_found', 404);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 'invalid_body', 422);
    const key = String(body.key || '').trim().toLowerCase();
    if (!key) return bad(res, 'invalid_key', 422, { field: 'key' });
    const existing = state.metrics.find((m) => m.group_id === g.id && m.key === key);
    if (existing) return send(res, 200, { metric: existing, existing: true });
    if (!body.label) return bad(res, 'label_required', 422, { field: 'label' });
    if (!METRIC_UNITS.includes(body.unit)) return bad(res, 'invalid_unit', 422, { field: 'unit' });
    if (!WINDOW_KINDS.includes(body.window_kind)) return bad(res, 'invalid_window_kind', 422, { field: 'window_kind' });
    if (body.window_kind === 'trailing_days' && !body.window_days) return bad(res, 'window_days_required', 422, { field: 'window_days' });
    if (body.window_kind !== 'trailing_days' && body.window_days !== undefined && body.window_days !== null) return bad(res, 'window_days_not_allowed', 422, { field: 'window_days' });
    const metric = {
      id: hexId('met'), group_id: g.id, key, label: body.label, unit: body.unit, currency: body.currency || null,
      precision: body.precision ?? 0, unit_label: body.unit_label || null,
      window_kind: body.window_kind, window_days: body.window_kind === 'trailing_days' ? Number(body.window_days) : null,
      comparison: body.comparison || (body.window_kind === 'snapshot' ? 'previous_snapshot' : 'previous_period'),
      direction: body.direction || 'higher_is_better', source: body.source || null, source_url: body.source_url || null,
      freshness_hours: body.freshness_hours ?? 36, effective_freshness_hours: body.freshness_hours ?? 36,
      glance: Boolean(body.glance), include_in_report: body.include_in_report !== false,
      lifecycle_intent: 'active', attention_rules: body.attention_rules || [], next_step: body.next_step || null, notes: body.notes || null,
      created_at: NOW, updated_at: NOW, status: 'unknown', status_label: 'Not collected yet', stale: false,
      waiting_for_history: true, blocked_reason: 'waiting_for_history', ask: null, ask_short: null, next_step_resolved: body.next_step || null,
      observation_note: null, latest: null, value: null, collected_at: null,
    };
    state.metrics.push(metric);
    g.total_metrics = metricsOf(g.id).filter((m) => m.lifecycle_intent === 'active').length;
    return send(res, 201, { metric });
  }

  const groupObserve = path.match(/^\/api\/v1\/metrics\/groups\/([^/]+)\/observe$/);
  if (groupObserve && method === 'POST') {
    const g = findGroup(decodeURIComponent(groupObserve[1]));
    if (!g) return bad(res, 'not_found', 404);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 'invalid_body', 422);
    const status = String(body.status ?? '');
    if (!OBSERVATION_STATUSES.includes(status)) return bad(res, 'invalid_status', 422, { field: 'status' });
    if (!body.observed_at || Number.isNaN(Date.parse(body.observed_at))) return bad(res, 'invalid_observed_at', 422, { field: 'observed_at' });
    const needs = Array.isArray(body.needs) ? body.needs : [];
    if (status === 'needs_access' && needs.length === 0) return bad(res, 'needs_required', 422, { field: 'needs' });
    const groupMetricIds = new Set(metricsOf(g.id).map((m) => m.id));
    for (const mark of Array.isArray(body.metrics) ? body.metrics : []) {
      if (!mark || !groupMetricIds.has(mark.metric_id)) return bad(res, 'unknown_metric', 422, { field: 'metric_id' });
      if (!MARK_STATUSES.includes(String(mark.status))) return bad(res, 'invalid_metric_status', 422, { field: 'metrics' });
      if (mark.status === 'needs_access' && status !== 'needs_access' && status !== 'partial') return bad(res, 'metric_status_not_allowed', 422, { field: 'metrics' });
    }
    if (body.lifecycle_intent !== undefined && body.lifecycle_intent !== null) {
      if (String(body.lifecycle_intent) !== 'active') return bad(res, 'lifecycle_intent_not_allowed', 422, { field: 'lifecycle_intent' });
      if (status !== 'ok' && status !== 'partial') return bad(res, 'lifecycle_intent_not_allowed', 422, { field: 'lifecycle_intent' });
      if (!state.hasOk.get(g.id)) return bad(res, 'active_requires_verified_reading', 422, { field: 'lifecycle_intent' });
      g.lifecycle_intent = 'active';
    }
    g.observation = {
      observed_at: body.observed_at, status, fresh: true, needs,
      collection: body.collection || null, latest_measurement_at: body.latest_measurement_at || null,
      metrics: Array.isArray(body.metrics) ? body.metrics : [], note: body.note || null,
    };
    if (status === 'ok' || status === 'partial') {
      const working = state.hasOk.get(g.id) ? (status === 'ok' ? g.total_metrics : Math.max(1, (g.total_metrics || 1) - 1)) : 0;
      g.working_metrics = working;
      g.display_status = working >= (g.total_metrics || 1) ? 'active' : working > 0 ? 'partial' : 'awaiting_setup';
      g.status_label = working > 0 ? `Tracking ${working} of ${g.total_metrics} metrics` : 'Setting up';
    } else if (status === 'needs_access') {
      g.working_metrics = 0; g.display_status = 'needs_access'; g.status_label = 'Needs access';
    } else {
      g.working_metrics = 0; g.display_status = 'failing'; g.status_label = 'Failing';
    }
    return send(res, 200, { group: groupView(g), display_status: g.display_status });
  }

  const groupOne = path.match(/^\/api\/v1\/metrics\/groups\/([^/]+)$/);
  if (groupOne && method === 'GET') {
    const g = findGroup(decodeURIComponent(groupOne[1]));
    if (!g) return bad(res, 'not_found', 404);
    const metrics = metricsOf(g.id);
    const latest = {}; const series = {};
    for (const m of metrics) { latest[m.id] = m.latest; series[m.id] = m.latest ? [m.latest] : []; }
    return send(res, 200, { group: groupView(g), metrics, observations: g.observation ? [g.observation] : [], measurements: { latest, series } });
  }
  if (groupOne && method === 'PATCH') {
    const g = findGroup(decodeURIComponent(groupOne[1]));
    if (!g) return bad(res, 'not_found', 404);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 'invalid_body', 422);
    if (body.lifecycle_intent !== undefined) {
      if (!['setup', 'active', 'paused', 'retired'].includes(body.lifecycle_intent)) return bad(res, 'invalid_lifecycle_intent', 422, { field: 'lifecycle_intent' });
      if (body.lifecycle_intent === 'active' && !state.hasOk.get(g.id)) return bad(res, 'active_requires_verified_reading', 422, { field: 'lifecycle_intent' });
      g.lifecycle_intent = body.lifecycle_intent;
      if (body.lifecycle_intent === 'paused') { g.display_status = 'paused'; g.status_label = 'Paused'; }
      else if (body.lifecycle_intent === 'retired') { g.display_status = 'retired'; g.status_label = 'Retired'; }
      else if (body.lifecycle_intent === 'active') { g.display_status = 'active'; g.status_label = `Tracking ${g.working_metrics} of ${g.total_metrics} metrics`; }
    }
    if (body.include_in_report !== undefined) g.include_in_report = body.include_in_report !== false;
    if (body.collection_cadence !== undefined) g.collection_cadence = body.collection_cadence;
    return send(res, 200, { group: groupView(g) });
  }

  if (path === '/api/v1/metrics/desired' && method === 'GET') {
    return send(res, 200, {
      groups: state.groups.map((g) => ({
        id: g.id, title: g.title, slug: g.slug, lifecycle_intent: g.lifecycle_intent,
        collection_cadence: g.collection_cadence, collection_time: g.collection_time,
        timezone: g.timezone, include_in_report: g.include_in_report, request_id: g.request_id,
        collection_marker: `orbit-metrics:${g.id}`,
        metrics: metricsOf(g.id).map((m) => ({
          id: m.id, key: m.key, label: m.label, unit: m.unit, currency: m.currency,
          window_kind: m.window_kind, window_days: m.window_days, lifecycle_intent: m.lifecycle_intent,
          include_in_report: m.include_in_report, glance: m.glance, freshness_hours: m.freshness_hours, source: m.source,
        })),
      })),
      generated_at: NOW,
    });
  }

  if (path === '/api/v1/metrics/measurements' && method === 'POST') {
    if (!Array.isArray(body)) return bad(res, 'array_required', 400);
    const withIds = body.filter((it) => it && typeof it === 'object' && typeof it.metric_id === 'string');
    for (const it of withIds) {
      if (!state.metrics.find((m) => m.id === it.metric_id)) return bad(res, 'not_found', 404);
    }
    let written = 0; let unchanged = 0; let superseded = 0;
    const rejected = [];
    body.forEach((item, index) => {
      if (!item || typeof item !== 'object' || typeof item.metric_id !== 'string') { rejected.push({ index, reason: 'metric_id_required' }); return; }
      const metric = state.metrics.find((m) => m.id === item.metric_id);
      const result = validateItem(item, metric);
      if (!result.ok) { rejected.push({ index, reason: result.reason }); return; }
      const row = result.row;
      const key = `${row.metric_id}|${row.window_kind}|${row.window_days || 0}|${row.period_start}|${row.period_end}`;
      const existing = state.periodKeys.get(key);
      if (existing) {
        if (sameValue(existing, row)) { unchanged += 1; return; }
        existing.superseded_at = NOW;
        state.periodKeys.set(key, { ...row, superseded_at: null });
        superseded += 1;
      } else {
        state.periodKeys.set(key, { ...row, superseded_at: null });
        written += 1;
      }
      const stored = state.periodKeys.get(key);
      state.measurements.push(stored);
      if (row.status === 'ok') {
        state.hasOk.set(metric.group_id, true);
        metric.status = 'working'; metric.status_label = null;
        metric.latest = measurement(metric.id, metric.group_id, row.window_kind, {
          value: row.value, status: 'ok', source: row.source, window_days: row.window_days,
          period_start: row.period_start, period_end: row.period_end, collected_at: row.collected_at,
          provenance: row.provenance,
        });
        metric.value = row.value; metric.collected_at = row.collected_at;
      } else {
        metric.latest = measurement(metric.id, metric.group_id, row.window_kind, {
          value: null, status: row.status, source: row.source, window_days: row.window_days,
          period_start: row.period_start, period_end: row.period_end, collected_at: row.collected_at,
          provenance: row.provenance,
        });
        metric.value = null;
      }
    });
    return send(res, 200, { written, unchanged, superseded, rejected });
  }
  if (path === '/api/v1/metrics/measurements' && method === 'GET') {
    return send(res, 200, { measurements: state.measurements });
  }
  if (path === '/api/v1/metrics/requests' && method === 'POST') {
    if (agent) return bad(res, 'human_only', 403);
    const prompt = body && typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return bad(res, 'prompt_required', 422, { field: 'prompt' });
    const existing = state.requests.find((r) => r.prompt === prompt && ['open', 'working'].includes(r.status));
    if (existing) return send(res, 200, { ...existing.view, existing: true });
    const id = hexId('req');
    const view = {
      request_id: id, status: 'open', transport: 'paste', action_id: null,
      instruction: `Help me start tracking: "${prompt}".\n\nFirst run \`orbit --version\`; if it is older than 0.2.0 or \`orbit metrics\` is not a command, re-run pairing STEP 5-6 and tell me.`,
      existing_groups: [],
    };
    state.requests.push({ prompt, status: 'open', view });
    return send(res, 201, view);
  }
  const requestRetry = path.match(/^\/api\/v1\/metrics\/requests\/([^/]+)\/retry$/);
  if (requestRetry && method === 'POST') {
    if (agent) return bad(res, 'human_only', 403);
    const id = decodeURIComponent(requestRetry[1]);
    if (id === 'req_done') return bad(res, 'request_done', 409);
    return send(res, 200, { request: { id, request_id: id, status: 'open', transport: 'paste', instruction: 'Retry instruction for ' + id, existing_groups: [] } });
  }

  // ------------------------------------------------------------- reports ---
  if (path === '/api/v1/reports' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 20);
    const all = [
      { report_date: '2026-12-28', headline: 'Morning report', generated_at: NOW },
      { report_date: '2026-12-27', headline: 'Weekend report', generated_at: '2026-12-27T15:00:00.000Z' },
    ];
    return send(res, 200, { reports: all.slice(0, Math.min(Math.max(limit, 1), 100)) });
  }
  if (path === '/api/v1/reports' && method === 'POST') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(res, 'invalid_body', 422);
    if (typeof body.report_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.report_date)) return bad(res, 'invalid_report_date', 422, { field: 'report_date' });
    if (typeof body.summary !== 'string' || !body.summary.trim()) return bad(res, 'summary_required', 422, { field: 'summary' });
    if (body.sections !== undefined && !Array.isArray(body.sections)) return bad(res, 'invalid_sections', 422, { field: 'sections' });
    if (body.report_date === '2026-12-20' && body.summary !== 'Same summary.') return bad(res, 'report_finalized', 409);
    const warnings = body.summary.includes('1,284') ? [{ code: 'summary_restates_values', detail: 'summary repeats 1,284 from At a glance' }] : [];
    const report = sampleReport(body.report_date, { headline: body.headline, summary: body.summary, sections: body.sections || [] });
    return send(res, 200, { report, warnings });
  }
  const reportOne = path.match(/^\/api\/v1\/reports\/([^/]+)$/);
  if (reportOne && method === 'GET') {
    const date = decodeURIComponent(reportOne[1]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 'invalid_report_date', 422, { field: 'report_date' });
    if (date === '2026-01-02') return bad(res, 'not_found', 404);
    const finalized = date !== '2026-12-29';
    return send(res, 200, { report: sampleReport(date, finalized ? {} : { finalized_at: null }) });
  }

  return bad(res, 'not_found', 404);
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    appendFileSync(logFile, JSON.stringify({ method: req.method, url: req.url, body }) + '\n');
    try { handle(req, res, body); }
    catch (e) { bad(res, `stub_error: ${e.message}`, 500); }
  });
});
server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
