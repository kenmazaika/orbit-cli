// orbit — universal CLI for the Orbit object API.
// Agent-agnostic: talks only to /api/v1. Bridge execution is an adapter.

import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, statSync, readdirSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve as resolvePath, relative, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The CLI version is the version the bridge reports to Orbit in its readiness handshake
// (`cli_version`) and the number the agent instruction's `orbit --version` check reads
// (B01 ON §4.2 step 0b; M-11). `--version` prints one machine-readable line: `orbit <semver>`.
// METRICS_MIN_VERSION is the first CLI version that ships `orbit metrics` and `orbit report`;
// the bridge should report `metrics_support: true` only when its installed CLI satisfies it
// (see `supportsMetrics`), and the UI hides the setup form below it.
export const VERSION = '0.2.0';
export const METRICS_MIN_VERSION = '0.2.0';
export const CAPABILITIES = Object.freeze(['metrics', 'report']);

function parseSemver(value) {
  const text = String(value ?? '').trim().replace(/^orbit\s+/i, '').replace(/^v/, '');
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Compare two versions; -1, 0 or 1. Unparseable versions sort below every real one. */
export function compareVersions(a, b) {
  const pa = parseSemver(a) || [-1, -1, -1];
  const pb = parseSemver(b) || [-1, -1, -1];
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** True when the CLI at `version` has the `metrics`/`report` commands (M-11 readiness check). */
export function supportsMetrics(version) {
  return parseSemver(version) !== null && compareVersions(version, METRICS_MIN_VERSION) >= 0;
}

function printVersion(flags) {
  if (flags.json) {
    console.log(JSON.stringify({
      name: 'orbit-cli', version: VERSION, metrics_min_version: METRICS_MIN_VERSION,
      capabilities: CAPABILITIES, supports_metrics: supportsMetrics(VERSION),
    }, null, 2));
    return 0;
  }
  console.log(`orbit ${VERSION}`);
  return 0;
}

const CONFIG = process.env.ORBIT_CONFIG || join(homedir(), '.config', 'orbit', 'config.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message, code = 1) {
  console.error(`orbit: ${message}`);
  process.exit(code);
}

function loadConfig() {
  let cfg = {};
  if (existsSync(CONFIG)) { try { cfg = JSON.parse(readFileSync(CONFIG, 'utf8')); } catch {} }
  const baseUrl = process.env.ORBIT_URL || cfg.baseUrl;
  // An environment token still wins (CI, one-off runs), but every command can say which token it
  // actually used: a stale ORBIT_TOKEN in a shell silently outranks the token `orbit login` just
  // saved, and a bare 401 then reads as "the saved token is wrong".
  const envToken = process.env.ORBIT_TOKEN;
  const token = envToken || cfg.token;
  const tokenSource = envToken ? 'env ORBIT_TOKEN' : (cfg.token ? 'config' : null);
  return { baseUrl, token, tokenSource, ...cfg, ...(process.env.ORBIT_URL ? { baseUrl } : {}), ...(process.env.ORBIT_TOKEN ? { token } : {}) };
}

function saveConfig(cfg) {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
  chmodSync(CONFIG, 0o600);
}

class Client {
  constructor({ baseUrl, token }) {
    if (!baseUrl) fail('no base URL. Run: orbit login --url https://orbit.example.com --token <token>', 3);
    if (!token) fail('no token. Run: orbit login ... or set ORBIT_TOKEN', 3);
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
  }
  async req(method, path, { body, query, raw } = {}) {
    const url = new URL(this.baseUrl + '/api/v1' + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (raw) {
      if (!res.ok) {
        let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
        const err = new Error(`${method} ${path} → ${res.status} ${data.error || ''}`.trim());
        err.status = res.status; err.code = data.error; err.data = data;
        throw err;
      }
      return text;
    }
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error(`${method} ${path} → ${res.status} ${data.error || ''}`.trim());
      err.status = res.status; err.code = data.error; err.data = data;
      throw err;
    }
    return data;
  }
  get(p, o) { return this.req('GET', p, o); }
  post(p, body, o) { return this.req('POST', p, { ...o, body }); }
  patch(p, body, o) { return this.req('PATCH', p, { ...o, body }); }
  raw(p, o) { return this.req('GET', p, { ...o, raw: true }); }

  // Files need what req() does not carry: multipart bodies (FormData sets its own
  // boundary), raw bytes (binary uploads), binary responses (file content, ZIP), and
  // per-request headers (If-Match / content-type). Errors keep the same shape as req():
  // err.status, err.code, err.data.
  async send(method, path, { body, query, headers = {}, bytes, form, binary } = {}) {
    const url = new URL(this.baseUrl + '/api/v1' + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const h = { authorization: `Bearer ${this.token}`, ...headers };
    let payload;
    if (form !== undefined) payload = form;
    else if (bytes !== undefined) payload = bytes;
    else if (body !== undefined && body !== null) { payload = JSON.stringify(body); if (!h['content-type']) h['content-type'] = 'application/json'; }
    const res = await fetch(url, { method, headers: h, body: payload });
    if (binary) {
      if (res.status === 202) {
        // Durable retrieval in progress (ARCHITECTURE §9.3): surface the JSON body as a
        // typed rehydrating error so callers can wait or fail fast with --no-wait.
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
        const err = new Error(`${method} ${path} → 202 ${data.error || 'rehydrating'}`.trim());
        err.status = 202; err.code = data.error || 'rehydrating'; err.data = data;
        throw err;
      }
      if (!res.ok) {
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
        const err = new Error(`${method} ${path} → ${res.status} ${data.error || ''}`.trim());
        err.status = res.status; err.code = data.error; err.data = data;
        throw err;
      }
      return { bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers, status: res.status };
    }
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (res.status === 202) {
      const err = new Error(`${method} ${path} → 202 ${data.error || 'rehydrating'}`.trim());
      err.status = 202; err.code = data.error || 'rehydrating'; err.data = data;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`${method} ${path} → ${res.status} ${data.error || ''}`.trim());
      err.status = res.status; err.code = data.error; err.data = data;
      throw err;
    }
    return data;
  }
}

function parse(argv) {
  const out = { _: [], flags: {}, unknown: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // `-h` is the short help form. It used to fall through to the positional list, so
    // `orbit artifact create -h` created an artifact titled "-h". Detect it before any
    // command can treat it as an argument. A bare `-` is the stdin marker, not a flag.
    if (a === '-h' || a === '--help') { out.flags.help = true; continue; }
    if (a === '-') { out._.push(a); continue; }
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      let value;
      if (inline !== undefined) value = inline;
      // Help is never a flag's value. `--text -h` must show help, and `--create -h`
      // must not look like `--create` consumed a value. Other dash-prefixed values stay
      // legal (`--text "- first bullet"`), and a literal "-h" body is still available as
      // `--text=-h`.
      else if (argv[i + 1] === '-h') value = true;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) value = argv[++i];
      else value = true;
      if (out.flags[k] === undefined) out.flags[k] = value;
      else if (Array.isArray(out.flags[k])) out.flags[k].push(value);
      else out.flags[k] = [out.flags[k], value];
    } else if (a.startsWith('-') && a.length > 1) {
      // Any other short option is unknown. Keeping it positional let `orbit artifact
      // create -x` create a "-x"-titled artifact instead of reporting the typo.
      out.unknown.push(a);
    } else out._.push(a);
  }
  return out;
}

function printHelp() {
  console.log(`orbit ${VERSION}\n\n` +
    '  orbit login --url <base> --token <token>\n  orbit status | config show\n' +
    '  orbit resolve <id>   (any copied Orbit id → object, revision, Work context)\n' +
    '  orbit files ls|get|pull|read|show|push|upload|push-dir|mkdir|mv|rm|download|revisions|rehydrate|resolve|zip|durable' + String.fromCharCode(10) +
    '  orbit object create|get|list|update|revisions|relations\n' +
    '  orbit artifact create|show|revisions|revise|feedback\n' +
    '  orbit dispatch publish <file>|list|show|revise|archive\n' +
    '  orbit article ...  (compatibility alias for dispatch)\n' +
    '  orbit inbox send|list|show|respond|close|submit   (send: --ref kind:id[=label], --primary-ref, --kind, --items[-file], --outcome, --execution[-file])\n' +
    '  orbit work list|show <id>\n' +
    '  orbit actions pending|claim|progress|complete|fail\n' +
    '  orbit eval status|batch|item|pair|resume|splits|pending|completed|label|export\n' +
    '  orbit metrics list|show|track|metric-add|measure|observe|pause|resume|retire|request|request-retry\n' +
    '  orbit report show [YYYY-MM-DD]|history [--limit N]|publish --summary "..." --sections file.json\n' +
    '  orbit watch [--object <id>] [--interval 2]\n' +
    '  orbit bridge run|status\n' +
    '  orbit --version | orbit version --json   (prints `orbit <semver>`; metrics needs orbit >= 0.2.0)\n\n' +
    'Where it goes: use the lightest-weight Orbit surface that fits the task; ordinary requests\n' +
    '  stay in chat. Files = one folder home per piece of work, with 00-START-HERE.md; Inbox = a\n' +
    '  real decision (one atomic item or one meaningful grouping) or the single completion notice,\n' +
    '  short and linked; Work = exploration, planning, approval, execution; Artifacts = living\n' +
    '  documents revised together; Feed = informational dispatches; Agent storage = the durable\n' +
    '  copies. One result becomes one Orbit object - never the same result in two places.\n' +
    '  Personal delivery habits are preferences, not policy.\n' +
    '  Full guide: the `orbit` skill (orbit-bridge skills/orbit/SKILL.md, versioned).\n\n' +
    'Flags: --json  --file  --stdin  --text   (metrics/report: --json -|<file> reads JSON input as well as printing JSON)');
}

// Positional ids and value flags are validated before any body is built or any request is
// made. A missing id previously became the literal path segment "undefined" (`POST
// /objects/undefined/revisions`), which is a write, not a usage error.
function requiredId(value, usage) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) fail(usage, 2);
  return id;
}

function textFlag(flags, key, what) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail(`${what}: --${key} needs a value`, 2);
  return value.trim();
}

function optionalJson(value, flag) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail(`--${flag} needs JSON`, 2);
  try { return JSON.parse(value); }
  catch { fail(`--${flag} must be valid JSON`, 2); }
}

function requiredFlag(flags, key, what) {
  const value = textFlag(flags, key, what);
  if (!value) fail(`--${key} needs a value`, 2);
  return value;
}

const REF_KINDS = ['file', 'folder', 'artifact', 'work'];

function parseOneRef(entry, what, flag = '--ref') {
  if (typeof entry !== 'string' || !entry.trim()) fail(`${what}: ${flag} must be <kind>:<id>[=<label>]`, 2);
  const eq = entry.indexOf('=');
  const spec = eq === -1 ? entry : entry.slice(0, eq);
  const label = eq === -1 ? '' : entry.slice(eq + 1).trim();
  const colon = spec.indexOf(':');
  if (colon === -1) fail(`${what}: ${flag} must be <kind>:<id>[=<label>]`, 2);
  const kind = spec.slice(0, colon).trim().toLowerCase();
  const id = spec.slice(colon + 1).trim();
  if (!REF_KINDS.includes(kind)) fail(`${what}: ${flag} kind must be file, folder, artifact or work`, 2);
  if (!id || id.length > 64 || !/^[A-Za-z0-9_:-]+$/.test(id)) fail(`${what}: ${flag} id is invalid`, 2);
  if (kind === 'file' && !id.startsWith('file_')) fail(`${what}: ${flag} file needs a file_… id`, 2);
  if (kind === 'folder' && !id.startsWith('fld_')) fail(`${what}: ${flag} folder needs a fld_… id`, 2);
  return { kind, id, ...(label ? { label } : {}) };
}

function parseRefFlags(flags, what = 'inbox send') {
  const raw = repeatedFlag(flags, 'ref', what);
  // --primary-ref is a single ref that carries `primary: true`. It is never
  // comma-split (a label may contain commas) and cannot be repeated: a second
  // primary is ambiguous, so it fails client-side instead of picking one.
  const primaryValue = flags['primary-ref'];
  let primary;
  if (primaryValue !== undefined) {
    if (Array.isArray(primaryValue)) fail(`${what}: one --primary-ref only`, 2);
    if (typeof primaryValue !== 'string' || !primaryValue.trim()) fail(`${what}: --primary-ref must be <kind>:<id>[=<label>]`, 2);
    primary = parseOneRef(primaryValue, what, '--primary-ref');
  }
  if (!raw.length && !primary) return undefined;
  if (raw.length + (primary ? 1 : 0) > 10) fail(`${what}: --ref accepts at most 10 references`, 2);
  const out = [];
  // The primary ref comes first so a reader of refs[0] sees it without scanning.
  if (primary) out.push({ ...primary, primary: true });
  for (const entry of raw) out.push(parseOneRef(entry, what, '--ref'));
  return out;
}

const CLI_ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/;
const CLI_MAX_ACTION_ITEMS = 50;

function cleanActionText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function firstActionText(entry, keys, max) {
  for (const key of keys) {
    const text = cleanActionText(entry[key], max);
    if (text) return text;
  }
  return '';
}

/**
 * Pure boundary transform for `orbit inbox send --items/--items-file`.
 *
 * Accepts an `ActionItem[]` or the batch-file shape `{items:[…], groups:[…]}`:
 * `title` becomes `label`, `summary`/`why` become `detail` (clamped to 240),
 * a group membership fills `group`, and `requires`/`depends_on` become
 * `requires` (kept only when they name another kept item). Every other key is
 * dropped — the linked file still carries the full story. Invalid rows are
 * dropped with a warning rather than failing the whole item.
 */
export function normalizeCliActionItems(raw) {
  const warnings = [];
  let list;
  let groups = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object' && Array.isArray(raw.items)) {
    list = raw.items;
    if (Array.isArray(raw.groups)) groups = raw.groups;
  } else {
    return { ok: false, reason: 'items JSON must be an ActionItem[] or an object with an items array', items: [], warnings };
  }
  if (list.length > CLI_MAX_ACTION_ITEMS) {
    return { ok: false, reason: `at most ${CLI_MAX_ACTION_ITEMS} action items (got ${list.length})`, items: [], warnings };
  }

  const groupOf = new Map();
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const key = cleanActionText(g.id ?? g.name, 24) || cleanActionText(g.name, 24);
    if (!key || !Array.isArray(g.items)) continue;
    for (const value of g.items) {
      const id = typeof value === 'string' ? value.trim() : '';
      if (id && !groupOf.has(id)) groupOf.set(id, key);
    }
  }

  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(`item ${i + 1} is not an object — dropped`);
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!CLI_ACTION_ID_RE.test(id)) {
      warnings.push(`item ${i + 1} has an invalid id (${JSON.stringify(entry.id ?? null)}) — dropped`);
      continue;
    }
    if (seen.has(id)) {
      warnings.push(`item ${id} repeats an id — later duplicate dropped`);
      continue;
    }
    const label = firstActionText(entry, ['label', 'title'], 120);
    if (!label) {
      warnings.push(`item ${id} has no label/title — dropped`);
      continue;
    }
    seen.add(id);
    const item = { id, label };
    const detail = firstActionText(entry, ['detail', 'summary', 'why'], 240);
    if (detail) item.detail = detail;
    const group = cleanActionText(entry.group, 24) || groupOf.get(id);
    if (group) item.group = group;
    const rawRequires = entry.requires !== undefined ? entry.requires : entry.depends_on;
    if (Array.isArray(rawRequires)) {
      const requires = [];
      for (const value of rawRequires) {
        const ref = typeof value === 'string' ? value.trim() : '';
        if (!CLI_ACTION_ID_RE.test(ref) || requires.includes(ref)) continue;
        requires.push(ref);
        if (requires.length >= 8) break;
      }
      if (requires.length) item.requires = requires;
    }
    out.push(item);
  }

  const ids = new Set(out.map((item) => item.id));
  for (const item of out) {
    if (!item.requires) continue;
    const kept = item.requires.filter((id) => ids.has(id));
    if (kept.length) item.requires = kept;
    else delete item.requires;
  }
  return { ok: true, items: out, warnings };
}

/** Read one JSON value from an inline flag or its `-file` twin. */
function jsonFlagSource(flags, inlineKey, fileKey, what) {
  const inline = flags[inlineKey];
  const file = flags[fileKey];
  const hasInline = inline !== undefined;
  const hasFile = file !== undefined;
  if (!hasInline && !hasFile) return undefined;
  if (hasInline && hasFile) fail(`${what}: use only one of --${inlineKey} or --${fileKey}`, 2);
  let raw;
  if (hasFile) {
    if (typeof file !== 'string' || !file.trim()) fail(`${what}: --${fileKey} needs a path`, 2);
    const path = file.trim();
    try { raw = path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8'); }
    catch (e) { fail(`${what}: --${fileKey}: cannot read ${path} (${e.code || e.message})`, 2); }
  } else {
    if (typeof inline !== 'string' || !inline.trim()) fail(`${what}: --${inlineKey} needs JSON`, 2);
    raw = inline;
  }
  try { return JSON.parse(raw); }
  catch { fail(`${what}: --${hasFile ? fileKey : inlineKey} must be valid JSON`, 2); }
}

function repeatedFlag(flags, key, what) {
  if (flags[key] === true) fail(`${what}: --${key} needs a value`, 2);
  return repeated(flags, key);
}

function print(data, flags) {
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (data?.object) return print(data.object, flags);
  if (Array.isArray(data)) { for (const row of data) console.log(fmtRow(row)); return; }
  if (data?.objects) return print(data.objects, flags);
  if (data?.dispatch) return print(data.dispatch, flags);
  if (data?.dispatches) {
    for (const d of data.dispatches) console.log(`${d.published_at || '-'}\t${d.status}\t${d.slug}\t${d.title}`);
    return;
  }
  if (data?.item) return print(data.item, flags);
  if (data && typeof data === 'object' && typeof data.id === 'string' &&
      Array.isArray(data.refs) && (data.title !== undefined || data.status !== undefined)) {
    console.log(`${data.id}\t${data.status || ''}\t${data.title || ''}`);
    for (const r of data.refs) {
      console.log(`  ref\t${r.kind}\t${r.id}\t${r.state}\t${r.label || ''}${r.route ? `\t${r.route}` : ''}`);
    }
    return;
  }
  if (data?.items) return print(data.items, flags);
  if (data?.work) { for (const w of data.work) console.log(`${w.id}\t${w.state}\t${w.mode || 'guided'}\t${w.title}`); return; }
  if (data?.active && data?.outbox) {
    console.log('ACTIVE'); print(data.active, flags); console.log('OUTBOX'); print(data.outbox, flags); return;
  }
  if (data?.artifacts) { for (const a of data.artifacts) console.log(`${a.id}\tV${a.current_number}\t${a.closed_at ? 'closed' : 'open'}\t${a.title}`); return; }
  if (data?.revisions) { for (const r of data.revisions) console.log(`V${r.number}\t${r.created_at}\t${r.source}\t${r.id}`); return; }
  if (data?.relations) { for (const r of data.relations) console.log(`${r.relation}\t${r.from_object_id} -> ${r.to_object_id}`); return; }
  if (data?.requests) { for (const r of data.requests) console.log(`${r.id}\t${r.kind}\t${r.status}\t${r.article_id || r.object_id}\t${(r.text || '').slice(0, 80)}`); return; }
  if (Array.isArray(data?.actions) && data.actions.length && data.actions[0] && data.actions[0].id && data.actions[0].status) { for (const a of data.actions) console.log(`${a.id}\t${a.status}\t${a.action || a.request_kind}\t${a.object_id}`); return; }
  console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}

function fmtRow(o) {
  return [o.id, o.kind, o.status, o.title].filter(Boolean).join('\t');
}

function contentSources(flags) {
  const chosen = [];
  if (flags.file !== undefined) chosen.push('--file');
  if (flags.stdin) chosen.push('--stdin');
  if (flags.text !== undefined) chosen.push('--text');
  if (flags.content !== undefined) chosen.push('--content');
  return chosen;
}

/**
 * Read a content body from exactly one named source.
 *
 * The old reader returned '' when nothing was supplied, and a bare `--file` became
 * boolean `true` (a readFileSync TypeError). Both are silent: an empty revision or a
 * crash reads as a transport failure, not as "you forgot the document". Every source
 * is validated, every failure names the source, and nothing is returned unless the
 * body is non-empty. There is no minimum length — one line is a valid revision.
 */
function readContent(flags, { what = 'content', required = true } = {}) {
  const sources = contentSources(flags);
  if (sources.length > 1) fail(`${what}: choose one source, not ${sources.join(' + ')}`, 2);
  if (sources.includes('--file')) {
    if (typeof flags.file !== 'string' || !flags.file.trim()) fail(`${what}: --file needs a path`, 2);
    const path = flags.file.trim();
    let text;
    try { text = path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8'); }
    catch (e) { fail(`${what}: cannot read ${path} (${e.code || e.message})`, 2); }
    if (!text.trim()) fail(`${what}: ${path} is empty`, 2);
    return text;
  }
  if (sources.includes('--stdin')) {
    const text = readFileSync(0, 'utf8');
    if (!text.trim()) fail(`${what}: stdin is empty`, 2);
    return text;
  }
  if (flags.text !== undefined) {
    const text = String(flags.text === true ? '' : flags.text);
    if (!text.trim()) fail(`${what}: --text needs a value`, 2);
    return text;
  }
  if (flags.content !== undefined) {
    const text = String(flags.content === true ? '' : flags.content);
    if (!text.trim()) fail(`${what}: --content needs a value`, 2);
    return text;
  }
  if (required) fail(`${what}: no content source (use --file <path>, --stdin, --text <text>, or --content <text>)`, 2);
  return '';
}

function expectedRevision(flags) {
  const value = flags['expected-revision'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail('--expected-revision needs a revision id', 2);
  return value.trim();
}

function repeated(flags, key) {
  const raw = flags[key] === undefined ? [] : Array.isArray(flags[key]) ? flags[key] : [flags[key]];
  return raw.flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
}

// The bridge runs a Work turn with ORBIT_WORK_SESSION set. Forwarding it makes
// artifact identity a property of the request rather than something the model has
// to remember: the API can then bind the write to the session's source artifact
// (and require an explicit `--intent separate` for a genuinely new deliverable).
function workSessionId(flags = {}) {
  const explicit = flags['work-session'] ?? flags['work-session-id'];
  const value = explicit === undefined ? process.env.ORBIT_WORK_SESSION : explicit;
  return value === undefined || value === null || value === true ? '' : String(value).trim();
}

function artifactWriteFields(flags = {}) {
  const out = {};
  const ws = workSessionId(flags);
  if (ws) out.work_session_id = ws;
  if (typeof flags.intent === 'string' && flags.intent.trim()) out.intent = flags.intent.trim();
  return out;
}

function unquote(value) {
  const text = String(value || '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return text;
}

function listValue(value) {
  const text = String(value || '').trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    return text.slice(1, -1).split(',').map(unquote).map((x) => x.trim()).filter(Boolean);
  }
  return [unquote(text)];
}

export function parseFrontmatter(markdown) {
  const match = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!field) continue;
    const key = field[1]; const value = field[2];
    data[key] = ['tags', 'source_urls', 'sources'].includes(key) ? listValue(value) : unquote(value);
  }
  return data;
}

export function markdownUrls(markdown) {
  return [...new Set((String(markdown || '').match(/https?:\/\/[^\s)>\]"']+/g) || [])
    .map((url) => url.replace(/[.,;:!?]+$/, '')))];
}

function slugify(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function isoDate(value) {
  if (!value) return undefined;
  const date = new Date(String(value).length === 10 ? `${value}T00:00:00.000Z` : value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

function dispatchInput(flags, fileArg) {
  if (flags.file !== undefined && (typeof flags.file !== 'string' || !flags.file.trim())) {
    fail('dispatch: --file needs a path', 2);
  }
  const path = (typeof flags.file === 'string' ? flags.file.trim() : '') || fileArg;
  let content;
  if (flags.stdin || path === '-') content = readFileSync(0, 'utf8');
  else if (path) {
    try { content = readFileSync(path, 'utf8'); }
    catch (e) { fail(`dispatch: cannot read ${path} (${e.code || e.message})`, 2); }
  } else content = flags.text === true || flags.content === true ? '' : String(flags.text || flags.content || '');
  const fm = parseFrontmatter(content);
  const title = flags.title || fm.title;
  const slug = flags.slug || fm.slug || (path && path !== '-' ? basename(path).replace(/\.(md|markdown)$/i, '') : slugify(title));
  const tags = [...repeated(flags, 'tag'), ...listValue(fm.tags || ''), ...(fm.category ? [fm.category] : [])];
  const sources = [...repeated(flags, 'source'), ...listValue(fm.source_urls || fm.sources || ''), ...markdownUrls(content)];
  return {
    slug, title, content,
    summary: flags.summary || fm.summary || fm.description || fm.subtitle || '',
    tags: [...new Set(tags)], source_urls: [...new Set(sources)],
    author: flags.author || fm.author || 'Ken',
    published_at: isoDate(flags['published-at'] || fm.published_at || fm.pubDate || fm.date),
    // A local file path is not a legacy URL. Only an explicit flag sets this.
    legacy_path: flags['legacy-path'] !== undefined && flags['legacy-path'] !== true
      ? flags['legacy-path']
      : null,
    idempotencyKey: flags['idempotency-key'] || null,
    source: flags.source === 'import' ? 'import' : 'cli',
  };
}

// ------------------------------------------------------------------ files ---
// `orbit files` — folders and files (ARCHITECTURE.md §5). An agent handed a folder
// id resolves it, inspects the tree, pulls the bytes, acts, and pushes results back.
// Exit codes here are part of the agent contract: 0 ok, 1 error, 2 usage, 3 auth,
// 4 conflict / precondition_required, 5 not_found.

const FILES_USAGE = 'usage: orbit files ls|get|pull|read|show|push|upload|push-dir|mkdir|mv|rm|download|revisions|rehydrate|resolve|zip|durable';
const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.csv', '.json']);
const MIME_BY_EXT = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip',
};

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function extOf(name) {
  const base = String(name || '').toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

function mimeFor(name) {
  return MIME_BY_EXT[extOf(name)] || 'application/octet-stream';
}

function isUtf8(bytes) {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes);
}

// Text kinds go through the JSON/markdown endpoints; everything else is multipart/raw.
function isTextSource(name, bytes) {
  return TEXT_EXTS.has(extOf(name)) && isUtf8(bytes);
}

// A server manifest is untrusted input for filesystem writes: every relative path is
// validated (no absolute, no `..`, no backslash) and the resolved destination must
// stay inside the target directory.
function safeRelativePath(p) {
  const raw = String(p ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(raw)) return null;
  for (const seg of raw.split('/')) if (!seg || seg === '.' || seg === '..') return null;
  return raw.split('/').join('/');
}

function insideDir(root, rel) {
  const dest = resolvePath(root, ...rel.split('/'));
  const prefix = root.endsWith(sep) ? root : root + sep;
  return dest !== root && dest.startsWith(prefix) ? dest : null;
}

function backupPath(base) {
  if (!existsSync(base)) return base;
  for (let i = 2; i < 1000; i++) if (!existsSync(`${base}.${i}`)) return `${base}.${i}`;
  return `${base}.${Date.now()}`;
}

// Find the `.orbit/manifest.json` a `pull` wrote, walking up from a local file.
function findManifest(localFile) {
  let dir = dirname(resolvePath(localFile));
  for (let i = 0; i < 64; i++) {
    const candidate = join(dir, '.orbit', 'manifest.json');
    if (existsSync(candidate)) {
      try { return { dir, manifest: JSON.parse(readFileSync(candidate, 'utf8')), manifestPath: candidate }; }
      catch { return null; }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Resolve an id, a /path, or a bare name to a folder or file. Exact ids are used
// directly (the next request fails closed with 404/5); names go through the API's
// resolver, which answers `ambiguous` rather than guessing.
async function resolveFilesRef(c, ref, kind) {
  const value = String(ref ?? '').trim();
  if (!value) fail('a folder or file reference is required (id, /path, or name)', 2);
  if (value.startsWith('fld_')) {
    if (kind === 'file') fail(`not a file: ${value}`, 2);
    return { kind: 'folder', id: value, direct: true };
  }
  if (value.startsWith('file_')) {
    if (kind === 'folder') fail(`not a folder: ${value}`, 2);
    return { kind: 'file', id: value, direct: true };
  }
  // A local path inside a pulled folder maps through its `.orbit/manifest.json`, so
  // `orbit files read ./pulled/brief.md` works without copying an id by hand.
  if (kind === 'file' && (value.startsWith('./') || value.startsWith('../') || existsSync(resolvePath(value)))) {
    const found = findManifest(value);
    if (found) {
      const rel = relative(found.dir, resolvePath(value)).split(sep).join('/');
      const entry = (found.manifest.files || []).find((f) => f.path === rel);
      if (entry) return { kind: 'file', id: entry.file_id, direct: true, local: true };
    }
    fail(`no .orbit/manifest.json entry for ${value}; pass the file id or its Orbit path (/Folder/file.md)`, 2);
  }
  try {
    const data = await c.send('GET', '/files/resolve', { query: { ref: value, kind: kind === 'folder' || kind === 'file' ? kind : undefined } });
    if (data.kind === 'folder' && data.folder) return { kind: 'folder', id: data.id, folder: data.folder, path: data.path, direct: false };
    if (data.kind === 'file' && data.file) return { kind: 'file', id: data.id, file: data.file, path: data.path, direct: false };
    return { ...data, direct: false };
  } catch (e) {
    if (e.code === 'ambiguous') {
      const lines = (e.data?.candidates || []).map((x) => `${x.kind}\t${x.id}\t${x.path}`).join('\n');
      fail(`ambiguous — "${value}" matches more than one entry; use an id or a full path:\n${lines}`, 1);
    }
    throw e;
  }
}

function filesError(e, flags) {
  if (e.status === 401) {
    const src = loadConfig().tokenSource;
    fail(src === 'env ORBIT_TOKEN'
      ? 'unauthorized — this command used the token from the ORBIT_TOKEN environment variable, which overrides the token saved by orbit login. Unset it (unset ORBIT_TOKEN) or run orbit login again with the right token.'
      : 'unauthorized — check your token (orbit login)', 3);
  }
  const code = e.code || 'error';
  if (flags.json && e.data && typeof e.data === 'object') console.log(JSON.stringify(e.data, null, 2));
  if (code === 'conflict' || code === 'precondition_required') {
    const current = e.data?.current_version_id || e.data?.currentVersionId;
    const hash = e.data?.current_content_hash;
    const detail = current ? ` (current version ${current}${hash ? `, hash ${hash}` : ''})` : '';
    fail(`${code} — the file changed before this write landed${detail}. Re-read the file and retry with the current version; your local file was not modified.`, 4);
  }
  if (e.status === 404) fail(`${code} — ${e.message}`, 5);
  fail(`${code} — ${e.message}`, 1);
}

// ------------------------------------------------------- durable files (C05) ---
// The bridge owns the durable copy of attested file versions under
// ~/.local/state/orbit-bridge/<environment>/durable-files (or
// ORBIT_DURABLE_FILES_DIR). These commands inspect that store from the operator's
// side; they never modify it. The bridge handles persist/rehydrate automatically, so
// an agent never needs to call these.

function durableRoots() {
  const env = process.env;
  const roots = [];
  const add = (r) => { if (r && existsSync(r) && !roots.includes(r)) roots.push(r); };
  if (env.ORBIT_DURABLE_FILES_DIR) { add(env.ORBIT_DURABLE_FILES_DIR); return roots; }
  if (env.ORBIT_BRIDGE_STATE_DIR) add(join(env.ORBIT_BRIDGE_STATE_DIR, 'durable-files'));
  const stateBase = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const base = join(stateBase, 'orbit-bridge');
  const envName = String(env.ORBIT_BRIDGE_ENVIRONMENT || '').trim().toLowerCase();
  if (envName) add(join(base, envName.replace(/[^a-z0-9._-]/g, '-').slice(0, 64), 'durable-files'));
  add(join(base, 'durable-files'));
  try {
    for (const d of readdirSync(base, { withFileTypes: true })) {
      if (d.isDirectory() && !['tmp', 'quarantine'].includes(d.name)) add(join(base, d.name, 'durable-files'));
    }
  } catch { /* no state directory yet */ }
  if (!roots.length) roots.push(env.ORBIT_DURABLE_FILES_DIR || join(base, 'durable-files'));
  return roots;
}

function readDurableRecords(roots = durableRoots()) {
  const records = [];
  for (const root of roots) {
    let workspaces = [];
    try { workspaces = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ws of workspaces) {
      if (!ws.isDirectory() || ['tmp', 'quarantine'].includes(ws.name)) continue;
      const versionsDir = join(root, ws.name, 'versions');
      let fileDirs = [];
      try { fileDirs = readdirSync(versionsDir, { withFileTypes: true }); } catch { continue; }
      for (const fd of fileDirs) {
        if (!fd.isDirectory()) continue;
        let names = [];
        try { names = readdirSync(join(versionsDir, fd.name)); } catch { continue; }
        for (const name of names) {
          if (!name.endsWith('.json')) continue;
          try {
            const rec = JSON.parse(readFileSync(join(versionsDir, fd.name, name), 'utf8'));
            if (!rec || !rec.file_id || !rec.version_id || !rec.sha256) continue;
            const blobPath = join(root, ws.name, 'blobs', rec.sha256.slice(0, 2), rec.sha256);
            records.push({ ...rec, __root: root, __blob_path: blobPath });
          } catch { /* skip unreadable record */ }
        }
      }
    }
  }
  return records.sort((a, b) => String(a.stored_at || '').localeCompare(String(b.stored_at || '')));
}

function readDurableReconcile(roots = durableRoots()) {
  for (const root of roots) {
    try { return { ...JSON.parse(readFileSync(join(root, 'reconcile-status.json'), 'utf8')), root }; }
    catch { /* try next root */ }
  }
  return null;
}

function localCopyState(rec) {
  if (!existsSync(rec.__blob_path)) return 'missing';
  try {
    const bytes = readFileSync(rec.__blob_path);
    if (bytes.length !== Number(rec.bytes)) return 'corrupt';
    return sha256Hex(bytes) === rec.sha256 ? 'present' : 'corrupt';
  } catch { return 'missing'; }
}

async function waitForRetrieval(c, fileIds, flags) {
  const deadline = Date.now() + 60000;
  const pending = new Set(fileIds.filter(Boolean));
  let announced = false;
  let retryAfter = 1500;
  while (pending.size) {
    if (Date.now() > deadline) {
      fail('still retrieving after 60s — your agent may be offline; try again shortly (or pass --no-wait)', 1);
    }
    if (!announced) {
      process.stderr.write(`orbit: retrieving ${pending.size} file${pending.size === 1 ? '' : 's'} from your agent…\n`);
      announced = true;
    }
    for (const id of [...pending]) {
      const st = await c.send('GET', `/files/${encodeURIComponent(id)}/content-status`);
      retryAfter = Math.min(Math.max(Number(st.retry_after_ms) || 1500, 200), 5000);
      if (st.state === 'active') pending.delete(id);
      else if (st.unavailable_reason) {
        fail(`retrieval unavailable (${st.unavailable_reason}) — your agent could not restore ${id}`, 1);
      } else if (st.state === 'expired' || st.state === 'deleted') {
        fail(`file ${id} is ${st.state}; it cannot be restored automatically`, 1);
      }
    }
    if (pending.size) await sleep(retryAfter);
  }
}

// Fetch file content, waiting out a 202 rehydrating response (ARCHITECTURE §9.3).
async function fetchFileContent(c, id, opts, flags) {
  for (;;) {
    try {
      return await c.send('GET', `/files/${encodeURIComponent(id)}/content`, { ...opts, binary: true });
    } catch (e) {
      if (e.status !== 202 || e.code !== 'rehydrating') throw e;
      if (flags['no-wait']) fail(`file ${id} is rehydrating — retry shortly (--no-wait given)`, 1);
      await waitForRetrieval(c, [e.data?.file_id || id], flags);
    }
  }
}

async function filesDurable(c, rest, flags) {
  const usage = 'usage: orbit files durable list|status <file-id|path>|verify [<file-id>] [--json]';
  const sub = rest[0];
  if (!sub) fail(usage, 2);
  const roots = durableRoots();
  const records = readDurableRecords(roots);
  if (sub === 'list') {
    const reconcile = readDurableReconcile(roots);
    if (flags.json) {
      console.log(JSON.stringify({ roots, records: records.map(({ __root, __blob_path, ...r }) => r), reconcile }, null, 2));
      return 0;
    }
    if (!records.length) {
      console.log(`(no durable copies in ${roots.join(', ')})`);
      return 0;
    }
    for (const r of records) {
      console.log([
        r.file_id, r.version_id, r.sha256, r.bytes, r.stored_at, r.source || '-',
        r.attested_at || '-', r.lost ? 'LOST' : (r.corrupt ? 'CORRUPT' : 'ok'),
      ].join('\t'));
    }
    if (reconcile?.at) {
      console.error(`orbit: last reconcile ${reconcile.at} — entries=${reconcile.entries} repaired=${reconcile.repaired} lost=${reconcile.lost}`);
    }
    return 0;
  }
  if (sub === 'status') {
    if (!rest[1]) fail('usage: orbit files durable status <file-id|path> [--json]', 2);
    const r = await resolveFilesRef(c, rest[1], 'file');
    if (r.kind !== 'file') fail(`not a file: ${rest[1]}`, 2);
    const mine = records.filter((x) => x.file_id === r.id);
    const latest = mine[mine.length - 1] || null;
    let server = null;
    try { server = await c.send('GET', `/files/${encodeURIComponent(r.id)}`); } catch (e) { if (e.status !== 404) throw e; }
    let status = null;
    try { status = await c.send('GET', `/files/${encodeURIComponent(r.id)}/content-status`); } catch (e) { if (e.status !== 404) throw e; }
    const localCopy = latest ? localCopyState(latest) : 'missing';
    const out = {
      file_id: r.id,
      version_id: latest?.version_id || status?.version_id || null,
      sha256: latest?.sha256 || status?.durable?.sha256 || null,
      bytes: latest?.bytes ?? null,
      local_copy: localCopy,
      stored_at: latest?.stored_at || null,
      attested_at: latest?.attested_at || status?.durable?.attested_at || null,
      durable_root: latest?.__root || null,
      state: status?.state || server?.file?.state || null,
      expires_at: status?.expires_at ?? server?.file?.expires_at ?? null,
      durable: status?.durable || null,
      reconcile: readDurableReconcile(roots),
    };
    if (flags.json) { console.log(JSON.stringify(out, null, 2)); return 0; }
    console.log(`file\t${out.file_id}`);
    console.log(`version\t${out.version_id || '-'}`);
    console.log(`sha256\t${out.sha256 || '-'}`);
    console.log(`local_copy\t${out.local_copy}\t${out.durable_root || ''}`);
    console.log(`attested\t${out.durable?.attested || out.attested_at ? 'yes' : 'no'}\t${out.attested_at || ''}`);
    console.log(`state\t${out.state || '-'}`);
    console.log(`expires\t${out.expires_at || 'never'}`);
    return 0;
  }
  if (sub === 'verify') {
    const scopeId = rest[1] ? (await resolveFilesRef(c, rest[1], 'file')).id : null;
    const scoped = scopeId ? records.filter((x) => x.file_id === scopeId) : records;
    const results = [];
    let failed = 0;
    for (const rec of scoped) {
      const local = localCopyState(rec);
      let remote = 'unknown';
      try {
        const got = await c.send('GET', `/files/${encodeURIComponent(rec.file_id)}`);
        const f = got.file || {};
        remote = (f.content_hash === rec.sha256 || (got.version && got.version.content_hash === rec.sha256)) ? 'ok' : 'mismatch';
        if (remote !== 'ok') failed += 1;
      } catch (e) {
        if (e.status === 401) throw e;
        remote = e.status === 404 ? 'file_missing' : 'unreachable';
        if (remote === 'file_missing') failed += 1;
      }
      if (local !== 'present') failed += 1;
      results.push({
        file_id: rec.file_id, version_id: rec.version_id, sha256: rec.sha256,
        bytes: rec.bytes, local_copy: local, remote,
      });
    }
    if (flags.json) { console.log(JSON.stringify({ ok: failed === 0, checked: results.length, failures: failed, results }, null, 2)); }
    else {
      for (const v of results) {
        console.log(`${v.local_copy === 'present' && v.remote === 'ok' ? 'ok' : 'MISMATCH'}\t${v.file_id}\t${v.version_id}\tlocal=${v.local_copy}\tremote=${v.remote}\t${v.sha256}`);
      }
      if (!results.length) console.log(`(no durable records to verify in ${roots.join(', ')})`);
      console.log(`${results.length} checked, ${failed} failed`);
    }
    if (failed > 0) process.exitCode = 1;
    return failed === 0 ? 0 : 1;
  }
  fail(`unknown durable command: ${sub}\n${usage}`, 2);
}

async function filesLs(c, rest, flags) {
  const usage = 'usage: orbit files ls [<folder-id|path>] [--limit N] [--offset N] [--sort name|updated|manual] [--json]';
  let folderId = 'root';
  if (rest[0]) {
    const r = await resolveFilesRef(c, rest[0], 'folder');
    if (r.kind !== 'folder') fail(`not a folder: ${rest[0]}`, 2);
    folderId = r.id;
  }
  const data = await c.send('GET', '/files', { query: {
    folder_id: folderId, limit: textFlag(flags, 'limit', 'files ls'),
    offset: textFlag(flags, 'offset', 'files ls'), sort: textFlag(flags, 'sort', 'files ls'),
  } });
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const rows = [
    ...(data.folders || []).map((f) => ({ name: `${f.name}/`, size: '-', updated: f.updated_at || '', id: f.id })),
    ...(data.files || []).map((f) => ({
      name: f.filename, size: f.size, updated: f.updated_at || '', id: f.id,
      state: f.state || 'active', durable: f.durable ? 'durable' : '',
    })),
  ];
  if (!rows.length) console.log('(empty)');
  for (const row of rows) {
    const extra = row.name.endsWith('/') ? '' : `\t${row.state}${row.durable ? `\t${row.durable}` : ''}`;
    console.log(`${row.name}\t${row.size}\t${row.updated}\t${row.id}${extra}`);
  }
  if (data.next_offset) console.error(`orbit: ${data.total} entries; next page: --offset ${data.next_offset}`);
  return 0;
}

async function filesGet(c, rest, flags) {
  const usage = 'usage: orbit files get <folder-id|path> [--depth N] [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'folder');
  if (r.kind !== 'folder') fail(`not a folder: ${rest[0]}`, 2);
  const data = await c.send('GET', `/folders/${encodeURIComponent(r.id)}/tree`, {
    query: { max_depth: textFlag(flags, 'depth', 'files get') },
  });
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  console.log(`${data.folder?.path || ''}\t${data.folder?.id || r.id}`);
  const entries = [
    ...(data.folders || []).map((f) => ({ path: f.path, dir: true })),
    ...(data.files || []).map((f) => ({ path: f.path, dir: false, size: f.size, version: f.version_id })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const e of entries) {
    const parts = e.path.split('/');
    const indent = '  '.repeat(parts.length - 1);
    console.log(e.dir ? `${indent}${parts.pop()}/` : `${indent}${parts.pop()}\t${e.size}\t${e.version || ''}`);
  }
  if (data.truncated) console.log('(truncated — raise --depth)');
  return 0;
}

async function filesPull(c, rest, flags) {
  const usage = 'usage: orbit files pull <folder-id|path> [<dir>] [--force] [--version <version-id>] [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'folder');
  if (r.kind !== 'folder') fail(`not a folder: ${rest[0]}`, 2);
  const folder = r.folder || (await c.send('GET', `/folders/${encodeURIComponent(r.id)}`)).folder;
  const targetDir = resolvePath(rest[1] || slugify(folder?.name || '') || 'orbit-folder');
  const tree = await c.send('GET', `/folders/${encodeURIComponent(r.id)}/tree`, { query: { max_depth: 12 } });
  const pinned = textFlag(flags, 'version', 'files pull');
  const files = [...(tree.files || [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const written = [];
  const skipped = [];
  const backups = [];
  const manifestFiles = [];

  for (const f of files) {
    const rel = safeRelativePath(f.path);
    if (!rel) fail(`refusing unsafe path from server manifest: ${JSON.stringify(f.path)}`, 1);
    const dest = insideDir(targetDir, rel);
    if (!dest) fail(`refusing to write outside ${targetDir}: ${f.path}`, 1);
    const versionId = pinned || f.version_id || undefined;
    const local = existsSync(dest) ? readFileSync(dest) : null;
    const localHash = local ? sha256Hex(local) : null;
    // Without --version the tree's content hash is authoritative for "already current".
    if (local && !pinned && !flags.force && f.content_hash && localHash === f.content_hash) {
      skipped.push(rel);
      manifestFiles.push({ path: rel, file_id: f.file_id, version_id: f.version_id, content_hash: f.content_hash, size: f.size });
      continue;
    }
    const got = await fetchFileContent(c, f.file_id, { query: { version: versionId } }, flags);
    const gotHash = sha256Hex(got.bytes);
    if (local && gotHash === localHash && !flags.force) {
      skipped.push(rel);
      manifestFiles.push({ path: rel, file_id: f.file_id, version_id: versionId || f.version_id, content_hash: gotHash, size: got.bytes.length });
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    if (local && localHash !== gotHash && !flags.force) {
      // Never lose a locally modified file: keep it beside the server copy.
      const backup = backupPath(`${dest}.local`);
      renameSync(dest, backup);
      backups.push(backup);
    }
    writeFileSync(dest, got.bytes);
    written.push(rel);
    manifestFiles.push({ path: rel, file_id: f.file_id, version_id: versionId || f.version_id, content_hash: gotHash, size: got.bytes.length });
  }
  // Empty folders are part of the folder's shape, so materialize them too.
  for (const fd of tree.folders || []) {
    const rel = safeRelativePath(fd.path);
    if (!rel) continue;
    const dest = insideDir(targetDir, rel);
    if (dest) mkdirSync(dest, { recursive: true });
  }

  const manifest = {
    folder_id: r.id,
    folder_path: folder?.path || tree.folder?.path || null,
    folder_name: folder?.name || tree.folder?.name || null,
    pulled_at: new Date().toISOString(),
    version: pinned || null,
    files: manifestFiles,
  };
  mkdirSync(join(targetDir, '.orbit'), { recursive: true });
  writeFileSync(join(targetDir, '.orbit', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  if (flags.json) {
    console.log(JSON.stringify({ ...manifest, dir: targetDir, written, skipped, backups }, null, 2));
    return 0;
  }
  for (const p of written) console.log(`pulled\t${p}`);
  for (const p of skipped) console.log(`skipped\t${p}`);
  for (const p of backups) console.log(`kept\t${p}`);
  console.log(`${written.length} pulled, ${skipped.length} unchanged in ${targetDir}`);
  return 0;
}

async function filesRead(c, rest, flags) {
  const usage = 'usage: orbit files read <file-id|path> [--version <version-id>] [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'file');
  if (r.kind !== 'file') fail(`not a file: ${rest[0]}`, 2);
  const file = r.file || (await c.send('GET', `/files/${encodeURIComponent(r.id)}`)).file;
  if (!file.text) fail(`not_text — ${file.filename} is ${file.mime}; use: orbit files download ${file.id} <dest>`, 1);
  const pinned = textFlag(flags, 'version', 'files read');
  const versionId = pinned || file.current_version_id;
  if (flags.json) {
    const rev = await c.send('GET', `/files/${encodeURIComponent(r.id)}/revisions/${encodeURIComponent(versionId)}`, { query: { content: 1 } });
    if (typeof rev.content !== 'string') fail(`not_text — version ${versionId} of ${file.filename} has no inline text`, 1);
    console.log(JSON.stringify({ file, version: rev.version, content: rev.content }, null, 2));
    return 0;
  }
  const got = await fetchFileContent(c, r.id, { query: { version: versionId } }, flags);
  process.stdout.write(got.bytes);
  return 0;
}

async function filesShow(c, rest, flags) {
  const usage = 'usage: orbit files show <file-id|path> [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'file');
  if (r.kind !== 'file') fail(`not a file: ${rest[0]}`, 2);
  const data = await c.send('GET', `/files/${encodeURIComponent(r.id)}`);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const f = data.file;
  console.log(`id\t${f.id}`);
  console.log(`filename\t${f.filename}`);
  console.log(`folder\t${f.folder_id || '(root)'}\t${f.path}`);
  console.log(`mime\t${f.mime}\t${f.file_kind}\ttext=${Boolean(f.text)}`);
  console.log(`size\t${f.size}`);
  console.log(`version\tV${f.current_version ?? ''}\t${f.current_version_id || ''}`);
  console.log(`hash\t${f.content_hash}`);
  if (f.retention_class) {
    console.log(`retention\t${f.retention_class}\t${f.retention_state || 'active'}${f.expires_at ? `\t${f.expires_at}` : ''}\tavailable=${f.content_available !== false}`);
  }
  console.log(`updated\t${f.updated_at}`);
  if (f.state !== undefined) console.log(`state\t${f.state}${f.durable ? '\tdurable' : ''}${f.durable_at ? `\tsince ${f.durable_at}` : ''}`);
  if (f.retrieval) console.log(`retrieval\t${f.retrieval}`);
  return 0;
}

async function pushFile(c, { localPath, bytes, name, folderRef, folderId, replaceId, baseVersion, workSession, rehydrate }) {
  const text = isTextSource(name, bytes);
  const mime = mimeFor(name);
  // A Work session is named so the upload is recorded as one of the session's
  // outputs (D4). Absent a value nothing changes: the file is a plain upload.
  const link = workSession ? { work_session_id: workSession } : {};
  if (replaceId) {
    // Local-first (ARCHITECTURE §6): an expired file keeps its id + metadata; putting
    // a new binary back is an explicit rehydration (only valid while expired).
    if (rehydrate) {
      const form = new FormData();
      if (workSession) form.set('work_session_id', workSession);
      form.set('file', new Blob([bytes], { type: mime }), name);
      return { action: 'rehydrated', result: await c.send('POST', `/files/${encodeURIComponent(replaceId)}/rehydrate`, {
        form, query: { source: 'agent' },
      }) };
    }
    if (text) {
      const body = { content: bytes.toString('utf8'), source: 'agent', ...link };
      if (baseVersion) body.base_version_id = baseVersion;
      return { action: 'updated', result: await c.send('PUT', `/files/${encodeURIComponent(replaceId)}/markdown`, { body }) };
    }
    return { action: 'updated', result: await c.send('PUT', `/files/${encodeURIComponent(replaceId)}/content`, {
      bytes, query: { base_version_id: baseVersion, source: 'agent', ...link },
      headers: { 'content-type': mime },
    }) };
  }
  let targetFolderId = folderId;
  if (targetFolderId === undefined) {
    const folder = await resolveFilesRef(c, folderRef, 'folder');
    if (folder.kind !== 'folder') fail(`not a folder: ${folderRef}`, 2);
    targetFolderId = folder.id === 'root' ? null : folder.id;
  }
  if (text) {
    return { action: 'created', result: await c.send('POST', '/files', {
      body: { folder_id: targetFolderId, filename: name, content: bytes.toString('utf8'), mime, ...link },
    }) };
  }
  const form = new FormData();
  form.set('folder_id', targetFolderId || '');
  form.set('filename', name);
  if (workSession) form.set('work_session_id', workSession);
  form.set('file', new Blob([bytes], { type: mime }), name);
  return { action: 'created', result: await c.send('POST', '/files', { form }) };
}

async function filesPush(c, rest, flags) {
  const usage = 'usage: orbit files push <local-path> <folder-id|path> [--name <filename>] [--replace <file-id>] [--base <version-id>] [--update] [--rehydrate] [--work-session <work-id>] [--json]';
  const localPath = rest[0];
  const folderRef = rest[1];
  if (!localPath) fail(usage, 2);
  let bytes;
  try { bytes = readFileSync(localPath); }
  catch (e) { fail(`files push: cannot read ${localPath} (${e.code || e.message})`, 2); }
  if (!bytes.length) fail(`files push: ${localPath} is empty`, 2);
  const name = textFlag(flags, 'name', 'files push') || basename(localPath);
  let replaceId = textFlag(flags, 'replace', 'files push');
  let baseVersion = textFlag(flags, 'base', 'files push');
  const workSession = workSessionId(flags);
  const rehydrate = Boolean(flags.rehydrate);
  if (rehydrate && !replaceId) fail(`files push --rehydrate needs --replace <file-id> (or use: orbit files rehydrate <file-id> <local-path>)`, 2);

  if (!replaceId && flags.update) {
    // `--update` continues from the manifest a `pull` wrote next to the file.
    const found = findManifest(localPath);
    if (found) {
      const rel = relative(found.dir, resolvePath(localPath)).split(sep).join('/');
      const entry = (found.manifest.files || []).find((f) => f.path === rel);
      if (entry) {
        replaceId = entry.file_id;
        if (!baseVersion) baseVersion = entry.version_id;
      }
    }
    if (!replaceId) fail(`files push --update: no .orbit/manifest.json entry for ${localPath}; pass --replace <file-id> and --base <version-id>`, 2);
  }
  if (!replaceId && !folderRef) fail(usage, 2);

  const { action, result } = await pushFile(c, { localPath, bytes, name, folderRef, replaceId, baseVersion, workSession, rehydrate });
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  const file = result.file || {};
  const version = result.version || {};
  if (action === 'rehydrated') {
    console.log(`rehydrated\t${file.id}\t${file.path || name}\tV${version.version ?? ''}\texpires ${file.expires_at || 'never'}`);
    return 0;
  }
  console.log(`${action}\t${file.id}\t${file.path || name}\tV${version.version ?? ''}${result.duplicate ? '\tunchanged' : ''}`);
  // Upload-time disclosure (C05B): a temporary transfer stays in Orbit only until the
  // agent saves a confirmed local copy; with no agent confirming it within the max
  // retention window it is removed.
  const pending = result.pending;
  if (pending && pending.policy) {
    if (pending.pending_expires_at) {
      console.log(`retention\tpending transfer — removed ${pending.pending_expires_at} unless your agent confirms a local copy (reconnect the agent or download the file)`);
    } else {
      console.log(`retention\t${pending.policy}`);
    }
  }
  return 0;
}

// `orbit files rehydrate <file-id|path> <local-path>` — Local-first (ARCHITECTURE §6):
// an expired file keeps its id, folder and metadata; re-uploading the local copy
// reattaches a fresh binary to that same file so old Inbox links work again.
async function filesRehydrate(c, rest, flags) {
  const usage = 'usage: orbit files rehydrate <file-id|path> <local-path> [--work-session <work-id>] [--json]';
  const targetRef = rest[0];
  const localPath = rest[1];
  if (!targetRef || !localPath) fail(usage, 2);
  const r = await resolveFilesRef(c, targetRef, 'file');
  if (r.kind !== 'file') fail(`not a file: ${targetRef}`, 2);
  let bytes;
  try { bytes = readFileSync(localPath); }
  catch (e) { fail(`files rehydrate: cannot read ${localPath} (${e.code || e.message})`, 2); }
  if (!bytes.length) fail(`files rehydrate: ${localPath} is empty`, 2);
  const name = textFlag(flags, 'name', 'files rehydrate') || basename(localPath);
  const workSession = workSessionId(flags);
  const form = new FormData();
  if (workSession) form.set('work_session_id', workSession);
  form.set('file', new Blob([bytes], { type: mimeFor(name) }), name);
  const result = await c.send('POST', `/files/${encodeURIComponent(r.id)}/rehydrate`, {
    form, query: { source: 'agent' },
  });
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  const file = result.file || {};
  const version = result.version || {};
  console.log(`rehydrated\t${file.id}\t${file.path || name}\tV${version.version ?? ''}\texpires ${file.expires_at || 'never'}`);
  return 0;
}

async function filesPushDir(c, rest, flags) {
  const usage = 'usage: orbit files push-dir <dir> <folder-id|path> [--work-session <work-id>] [--json]';
  const dirArg = rest[0];
  const folderRef = rest[1];
  if (!dirArg || !folderRef) fail(usage, 2);
  const workSession = workSessionId(flags);
  const root = resolvePath(dirArg);
  if (!existsSync(root) || !statSync(root).isDirectory()) fail(`files push-dir: ${dirArg} is not a directory`, 2);
  const target = await resolveFilesRef(c, folderRef, 'folder');
  if (target.kind !== 'folder') fail(`not a folder: ${folderRef}`, 2);
  const tree = await c.send('GET', `/folders/${encodeURIComponent(target.id)}/tree`, { query: { max_depth: 12 } });
  const folderIds = new Map([['', target.id]]);
  for (const f of tree.folders || []) folderIds.set(f.path, f.id);

  const entries = [];
  const walk = (dir, rel) => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (item.name === '.orbit') continue;
      const abs = join(dir, item.name);
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) { entries.push({ kind: 'dir', abs, rel: childRel }); walk(abs, childRel); }
      else if (item.isFile()) entries.push({ kind: 'file', abs, rel: childRel });
    }
  };
  walk(root, '');

  for (const e of entries) {
    if (e.kind !== 'dir' || folderIds.has(e.rel)) continue;
    const at = e.rel.lastIndexOf('/');
    const parentRel = at === -1 ? '' : e.rel.slice(0, at);
    const parentId = folderIds.get(parentRel) ?? target.id;
    const made = await c.send('POST', '/folders', { body: { parent_id: parentId, name: e.rel.slice(at + 1) } });
    folderIds.set(e.rel, made.folder.id);
  }

  const uploaded = [];
  const failed = [];
  for (const e of entries) {
    if (e.kind !== 'file') continue;
    const at = e.rel.lastIndexOf('/');
    const parentRel = at === -1 ? '' : e.rel.slice(0, at);
    const folderId = folderIds.get(parentRel) ?? target.id;
    try {
      const bytes = readFileSync(e.abs);
      const { result } = await pushFile(c, { localPath: e.abs, bytes, name: e.rel.split('/').pop(), folderId, workSession });
      uploaded.push({ path: e.rel, file_id: result.file?.id, version_id: result.version?.id, version: result.version?.version });
    } catch (err) {
      failed.push({ path: e.rel, error: err.code || err.message });
    }
  }
  if (flags.json) { console.log(JSON.stringify({ folder_id: target.id, uploaded, failed }, null, 2)); return failed.length ? 1 : 0; }
  for (const u of uploaded) console.log(`uploaded\t${u.path}\t${u.file_id}`);
  for (const f of failed) console.error(`orbit: failed\t${f.path}\t${f.error}`);
  console.log(`${uploaded.length} uploaded, ${failed.length} failed`);
  return failed.length ? 1 : 0;
}

async function filesMkdir(c, rest, flags) {
  const usage = 'usage: orbit files mkdir <name> [--parent <folder-id|path>] [--json]';
  const name = rest[0];
  if (!name) fail(usage, 2);
  const parentRef = textFlag(flags, 'parent', 'files mkdir');
  let parentId = null;
  if (parentRef) {
    const parent = await resolveFilesRef(c, parentRef, 'folder');
    if (parent.kind !== 'folder') fail(`not a folder: ${parentRef}`, 2);
    parentId = parent.id === 'root' ? null : parent.id;
  }
  const result = await c.send('POST', '/folders', { body: { name, parent_id: parentId } });
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  console.log(`mkdir\t${result.folder.id}\t${result.folder.path || name}`);
  return 0;
}

async function filesMv(c, rest, flags) {
  const usage = 'usage: orbit files mv <folder-or-file-id> [--to <folder-id|path>] [--name <new-name>] [--json]';
  const id = rest[0];
  if (!id || !/^(fld|file)_/.test(id)) fail(usage, 2);
  const to = textFlag(flags, 'to', 'files mv');
  const name = textFlag(flags, 'name', 'files mv');
  if (!to && !name) fail(usage, 2);
  let parentId;
  if (to) {
    if (to === 'root') parentId = null;
    else {
      const parent = await resolveFilesRef(c, to, 'folder');
      if (parent.kind !== 'folder') fail(`not a folder: ${to}`, 2);
      parentId = parent.id;
    }
  }
  let result;
  if (id.startsWith('fld_')) {
    const body = {};
    if (name) body.name = name;
    if (to) body.parent_id = parentId;
    result = await c.send('PATCH', `/folders/${encodeURIComponent(id)}`, { body });
  } else {
    const body = {};
    if (name) body.filename = name;
    if (to) body.folder_id = parentId;
    result = await c.send('PATCH', `/files/${encodeURIComponent(id)}`, { body });
  }
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  const moved = result.folder || result.file || {};
  console.log(`moved\t${moved.id || id}\t${moved.path || ''}`);
  return 0;
}

async function filesRm(c, rest, flags) {
  const usage = 'usage: orbit files rm <folder-or-file-id> [--folder] [--recursive] [--yes] [--json]';
  const id = rest[0];
  if (!id || !/^(fld|file)_/.test(id)) fail(usage, 2);
  const isFolder = flags.folder === true || id.startsWith('fld_');
  let result;
  if (isFolder) {
    if (!flags.yes) fail('files rm: deleting a folder needs --yes (deletion is immediate and cannot be undone)', 2);
    result = await c.send('DELETE', `/folders/${encodeURIComponent(id)}`, { query: { recursive: flags.recursive ? 1 : undefined } });
  } else {
    result = await c.send('DELETE', `/files/${encodeURIComponent(id)}`);
  }
  if (flags.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  if (isFolder) console.log(`deleted\t${result.deleted_files ?? '?'} files\t${result.deleted_folders ?? '?'} folders`);
  else console.log(`deleted\t${result.id || id}`);
  return 0;
}

async function filesDownload(c, rest, flags) {
  const usage = 'usage: orbit files download <file-id|path> [<dest>] [--version <version-id>] [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'file');
  if (r.kind !== 'file') fail(`not a file: ${rest[0]}`, 2);
  const file = r.file || (await c.send('GET', `/files/${encodeURIComponent(r.id)}`)).file;
  const dest = resolvePath(rest[1] || basename(file.filename || r.id));
  if (existsSync(dest) && statSync(dest).isDirectory()) fail(`files download: ${dest} is a directory; pass a file path`, 2);
  const pinned = textFlag(flags, 'version', 'files download');
  const versionId = pinned || file.current_version_id;
  const got = await fetchFileContent(c, r.id, { query: { version: versionId, download: 1 } }, flags);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, got.bytes);
  const hash = sha256Hex(got.bytes);
  if (flags.json) {
    console.log(JSON.stringify({ path: dest, file_id: r.id, version_id: versionId, sha256: hash, size: got.bytes.length }, null, 2));
    return 0;
  }
  console.log(`${dest}\t${hash}`);
  return 0;
}

async function filesRevisions(c, rest, flags) {
  const usage = 'usage: orbit files revisions <file-id|path> [--limit N] [--offset N] [--json]';
  if (!rest[0]) fail(usage, 2);
  const r = await resolveFilesRef(c, rest[0], 'file');
  if (r.kind !== 'file') fail(`not a file: ${rest[0]}`, 2);
  const data = await c.send('GET', `/files/${encodeURIComponent(r.id)}/revisions`, {
    query: { limit: textFlag(flags, 'limit', 'files revisions'), offset: textFlag(flags, 'offset', 'files revisions') },
  });
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  for (const v of data.revisions || []) {
    console.log([`V${v.version}`, v.source || '-', v.actor || '-', v.size, v.content_hash, v.created_at, v.id].join('\t'));
  }
  return 0;
}

async function filesResolve(c, rest, flags) {
  const usage = 'usage: orbit files resolve <ref> [--kind folder|file] [--json]';
  const ref = rest[0];
  if (!ref) fail(usage, 2);
  const kind = textFlag(flags, 'kind', 'files resolve');
  if (kind && !['folder', 'file', 'any'].includes(kind)) fail('files resolve: --kind must be folder or file', 2);
  let data;
  try {
    data = await c.send('GET', '/files/resolve', { query: { ref, kind: kind === 'any' ? undefined : kind } });
  } catch (e) {
    if (e.code === 'ambiguous') {
      if (flags.json) console.log(JSON.stringify(e.data, null, 2));
      const lines = (e.data?.candidates || []).map((x) => `${x.kind}\t${x.id}\t${x.path}`).join('\n');
      fail(`ambiguous — "${ref}" matches more than one entry; use an id or a full path:\n${lines}`, 1);
    }
    throw e;
  }
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  if (data.kind === 'folder') {
    console.log(`folder\t${data.id}\t${data.path || ''}\tfiles=${data.folder?.file_count ?? 0}\tfolders=${data.folder?.folder_count ?? 0}`);
  } else {
    console.log(`file\t${data.id}\t${data.path || ''}\tV${data.file?.current_version ?? ''}\t${data.file?.content_hash || ''}`);
  }
  return 0;
}

async function filesZip(c, rest, flags) {
  const usage = 'usage: orbit files zip <folder-id|path> <dest.zip>';
  const ref = rest[0];
  const destArg = rest[1];
  if (!ref || !destArg) fail(usage, 2);
  const r = await resolveFilesRef(c, ref, 'folder');
  if (r.kind !== 'folder') fail(`not a folder: ${ref}`, 2);
  const dest = resolvePath(destArg);
  let got;
  for (;;) {
    try {
      got = await c.send('GET', `/folders/${encodeURIComponent(r.id)}/zip`, { binary: true });
      break;
    } catch (e) {
      if (e.status !== 202 || e.code !== 'rehydrating') throw e;
      if (flags['no-wait']) fail(`folder ${r.id} has files rehydrating — retry shortly (--no-wait given)`, 1);
      const ids = (e.data?.files || []).map((f) => f.file_id).filter(Boolean);
      if (!ids.length) fail('folder is rehydrating but the server named no files to wait for', 1);
      await waitForRetrieval(c, ids, flags);
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, got.bytes);
  const hash = sha256Hex(got.bytes);
  if (flags.json) {
    console.log(JSON.stringify({ path: dest, folder_id: r.id, sha256: hash, size: got.bytes.length }, null, 2));
    return 0;
  }
  console.log(`${dest}\t${hash}\t${got.bytes.length}B`);
  return 0;
}

async function runFiles(c, cmd, rest, flags) {
  if (!cmd) fail(FILES_USAGE, 2);
  const table = {
    ls: filesLs, list: filesLs, get: filesGet, tree: filesGet, pull: filesPull,
    read: filesRead, cat: filesRead, show: filesShow, stat: filesShow,
    push: filesPush, upload: filesPush, 'push-dir': filesPushDir,
    mkdir: filesMkdir, mv: filesMv, move: filesMv, rm: filesRm, delete: filesRm,
    download: filesDownload, revisions: filesRevisions, revs: filesRevisions,
    resolve: filesResolve, zip: filesZip, rehydrate: filesRehydrate, durable: filesDurable,
  };
  const handler = table[cmd];
  if (!handler) fail(`unknown files command: ${cmd}\n${FILES_USAGE}`, 2);
  return handler(c, rest, flags);
}

// ------------------------------------------------------------------ metrics ---
// `orbit metrics` and `orbit report` — the Baijie metric platform (B01 IA §6.1–§6.2).
// The CLI is a thin client over the /api/v1 contract: it validates its own arguments
// before any request, sends the API's shapes unchanged, and never invents a status.
// Derived state (display_status, status_label, stale) is read from the server; a
// measurement's value is JSON null for every non-`ok` status and `0` only when the
// number really is zero (MR §3 invariant 1). Exit codes: 0 ok, 1 error, 2 usage,
// 3 auth, 4 conflict (report_finalized / request_done / request_cancelled),
// 5 not_found (unknown id or foreign workspace).

export const METRIC_UNITS = Object.freeze(['count', 'currency', 'percent', 'rating', 'duration', 'position', 'number']);
export const METRIC_WINDOW_KINDS = Object.freeze(['snapshot', 'day', 'trailing_days', 'month_to_date']);
export const MEASUREMENT_STATUSES = Object.freeze(['ok', 'unknown', 'unavailable', 'failed']);
const OBSERVATION_STATUSES = Object.freeze(['ok', 'partial', 'needs_access', 'failed']);
const METRIC_MARK_STATUSES = Object.freeze(['ok', 'unknown', 'unavailable', 'failed', 'needs_access']);

const METRICS_USAGE = 'usage: orbit metrics list|show|track|metric-add|measure|observe|pause|resume|retire|request|request-retry [--json]';
const REPORT_USAGE = 'usage: orbit report show [YYYY-MM-DD]|history [--limit N]|publish --summary "..." --sections file.json';

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDateOnly(value) {
  if (typeof value !== 'string' || !DATE_ONLY_RE.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

function addDays(dateStr, delta) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function todayLocalDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Calendar date of `now` in an IANA timezone, or null when the zone is unusable. */
function dateInTimeZone(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return y && m && d ? `${y}-${m}-${d}` : null;
  } catch { return null; }
}

/**
 * "Today" for a Daily Report is the workspace's calendar date, not the machine's: the
 * server assembles today in the workspace timezone (UTC until a workspace sets one), so a
 * CLI on a laptop in another zone must not ask for yesterday or tomorrow. Group rows carry
 * the workspace timezone copied at creation (IA §4.1), so /metrics/desired answers it
 * without a new endpoint. No groups yet -> the machine's local date (the call fails as
 * not_found either way, honestly).
 */
async function workspaceReportDate(c) {
  try {
    const data = await c.get('/metrics/desired');
    for (const g of data.groups || []) {
      if (g && typeof g.timezone === 'string' && g.timezone) {
        const date = dateInTimeZone(new Date(), g.timezone);
        if (date) return date;
      }
    }
  } catch (e) {
    if (e.status === 401) throw e;
  }
  return todayLocalDate();
}

function numberFlag(flags, key, what) {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) fail(`${what}: --${key} needs a number`, 2);
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) fail(`${what}: --${key} must be a number (got ${JSON.stringify(raw)})`, 2);
  return n;
}

function intFlag(flags, key, what) {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw.trim())) fail(`${what}: --${key} must be a whole number (got ${JSON.stringify(raw)})`, 2);
  return Number(raw.trim());
}

/** Repeatable flag values kept verbatim (no comma splitting — a sentence may contain commas). */
function repeatableValues(flags, key) {
  const raw = flags[key] === undefined ? [] : Array.isArray(flags[key]) ? flags[key] : [flags[key]];
  for (const v of raw) if (typeof v !== 'string' || !v.trim()) fail(`--${key} needs a value`, 2);
  return raw.map((v) => v.trim());
}

/** Read JSON from a path or `-` (stdin). Used by `--json -`/`--json <file>` and `--sections`. */
function readJsonSource(source, what) {
  const path = String(source ?? '').trim();
  if (!path) fail(`${what} needs a file path or - for stdin`, 2);
  let raw;
  try { raw = path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8'); }
  catch (e) { fail(`${what}: cannot read ${path === '-' ? 'stdin' : path} (${e.code || e.message})`, 2); }
  if (!raw.trim()) fail(`${what}: ${path === '-' ? 'stdin' : path} is empty`, 2);
  try { return JSON.parse(raw); } catch { fail(`${what}: ${path === '-' ? 'stdin' : path} must be valid JSON`, 2); }
}

/**
 * `--json -` / `--json <file>` is JSON INPUT (and still selects JSON output); a bare
 * `--json` is the usual output flag. Keeps one flag for "machine mode" without inventing
 * a second one for the metrics/report commands.
 */
function jsonInputFlag(flags, { what, expect = 'object' } = {}) {
  if (typeof flags.json !== 'string') return undefined;
  const value = readJsonSource(flags.json, `${what}: --json`);
  const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expect === 'object' && !isObject) fail(`${what}: --json input must be a JSON object`, 2);
  if (expect === 'array' && !Array.isArray(value)) fail(`${what}: --json input must be a JSON array`, 2);
  return value;
}

function metricsError(e, flags) {
  if (!e || e.status === undefined || e.status === 401) throw e;
  const code = e.code || 'error';
  if (flags.json && e.data && typeof e.data === 'object') console.log(JSON.stringify(e.data, null, 2));
  if (code === 'active_requires_verified_reading') {
    fail('active_requires_verified_reading — the server keeps a group in setup until a verified `ok` measurement exists. Record a real reading (orbit metrics measure) and observe again with --status ok.', 1);
  }
  if (code === 'human_only') {
    fail('human_only — setup requests belong to a signed-in person; an agent token cannot create or retry them. Use the UI or a human session token.', 1);
  }
  if (e.status === 409) {
    const hint = code === 'request_done' ? ' (this setup request already finished)' : code === 'request_cancelled' ? ' (this setup request was cancelled)' : '';
    fail(`${code} — ${e.message}${hint}`, 4);
  }
  if (e.status === 404) fail(`not_found — ${e.message}`, 5);
  fail(`${code} — ${e.message}`, 1);
}

/** Title for `orbit metrics track "<sentence>"`: drop a leading "track (my)" style phrase. */
export function deriveTrackTitle(sentence) {
  const text = String(sentence || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const stripped = text
    .replace(/^(please\s+|hey\s+|can you\s+|could you\s+|i want to\s+|i'd like to\s+|help me\s+)+/i, '')
    .replace(/^(start\s+)?(track(?:ing)?|monitor(?:ing)?|watch(?:ing)?|follow(?:ing)?)\s+(my\s+|our\s+|the\s+)?/i, '')
    .trim();
  return stripped || text;
}

async function lookupMetricDefinition(c, metricId) {
  // The metric's window kind is required to build a valid measurement row, and the
  // list route carries each group's metric views. A lookup failure is not fatal: the
  // caller falls back to its own flags and the POST reports the real error.
  try {
    const data = await c.get('/metrics/groups');
    for (const g of data.groups || []) {
      for (const m of g.metrics || []) if (m.id === metricId) return m;
    }
  } catch (e) {
    if (e.status === 401) throw e;
  }
  return null;
}

async function metricsList(c, rest, flags) {
  const data = await c.get('/metrics/groups');
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const groups = data.groups || [];
  if (!groups.length) { console.log('(no tracked groups)'); return 0; }
  for (const g of groups) {
    console.log([g.id, g.slug, g.display_status, g.status_label || '', `${g.working_metrics ?? 0}/${g.total_metrics ?? 0}`, g.title].join('\t'));
  }
  return 0;
}

async function metricsShow(c, rest, flags) {
  const ref = requiredId(rest[0], 'usage: orbit metrics show <group-id|group-slug> [--json]');
  const data = await c.get(`/metrics/groups/${encodeURIComponent(ref)}`);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const g = data.group || {};
  console.log(`group\t${g.id}\t${g.slug}\t${g.display_status}\t${g.status_label || ''}`);
  console.log(`title\t${g.title}`);
  console.log(`lifecycle\t${g.lifecycle_intent}\t${g.collection_cadence}\tcollect=${g.collection_time || '-'}\t${g.timezone || '-'}\treport=${g.include_in_report ? 'included' : 'hidden'}`);
  if (g.observation) console.log(`observed\t${g.observation.status}\t${g.observation.observed_at}\tfresh=${Boolean(g.observation.fresh)}`);
  if (g.attention?.line) console.log(`attention\t${g.attention.line}`);
  for (const need of g.observation?.needs || []) console.log(`needs\t${need}`);
  for (const m of data.metrics || []) {
    const value = m.value === null || m.value === undefined ? 'null' : m.value;
    const period = m.latest ? `${m.latest.period_start}..${m.latest.period_end}` : '-';
    console.log(`metric\t${m.id}\t${m.key}\t${m.label}\t${m.status}\tvalue=${value}\t${m.unit}\t${m.window_kind}${m.window_days ? `:${m.window_days}` : ''}\tperiod=${period}\tsource=${m.latest?.source || m.source || '-'}\tcollected=${m.collected_at || '-'}`);
  }
  return 0;
}

async function metricsTrack(c, rest, flags) {
  const usage = 'usage: orbit metrics track "<natural language>" [--title <title>] [--purpose <words>] [--slug <slug>] [--request <req-id>] [--json]';
  const sentence = rest.join(' ').trim();
  const titleFlag = textFlag(flags, 'title', 'metrics track');
  const purposeFlag = textFlag(flags, 'purpose', 'metrics track');
  const slug = textFlag(flags, 'slug', 'metrics track');
  const requestId = textFlag(flags, 'request', 'metrics track') ?? textFlag(flags, 'id', 'metrics track');
  const title = titleFlag || deriveTrackTitle(sentence);
  if (!title) fail(usage, 2);
  const body = { title };
  const purpose = purposeFlag || sentence;
  if (purpose) body.purpose = purpose;
  if (slug) body.slug = slug;
  if (requestId) body.request_id = requestId;
  const data = await c.post('/metrics/groups', body);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const g = data.group || {};
  console.log(`group\t${g.id}\t${g.slug}\t${g.title}\t${g.display_status || ''}${data.existing ? '\texisting' : ''}`);
  if (data.existing) console.error(`orbit: existing group matched by title/slug — nothing new was created (${g.id})`);
  return 0;
}

async function metricsMetricAdd(c, rest, flags) {
  const usage = 'usage: orbit metrics metric-add <group-id|slug> --key <key> --label <label> --unit <unit> --window <window> [--window-days N] [--json]';
  const groupRef = requiredId(rest[0], usage);
  const what = 'metrics metric-add';
  const key = requiredFlag(flags, 'key', what);
  const label = requiredFlag(flags, 'label', what);
  const unit = requiredFlag(flags, 'unit', what).toLowerCase();
  if (!METRIC_UNITS.includes(unit)) fail(`${what}: --unit must be one of ${METRIC_UNITS.join(', ')}`, 2);
  const window = requiredFlag(flags, 'window', what).toLowerCase();
  if (!METRIC_WINDOW_KINDS.includes(window)) fail(`${what}: --window must be one of ${METRIC_WINDOW_KINDS.join(', ')}`, 2);
  const windowDays = intFlag(flags, 'window-days', what);
  if (window === 'trailing_days' && windowDays === undefined) fail(`${what}: --window trailing_days needs --window-days N`, 2);
  if (window !== 'trailing_days' && windowDays !== undefined) fail(`${what}: --window-days is only valid with --window trailing_days`, 2);
  if (windowDays !== undefined && windowDays < 1) fail(`${what}: --window-days must be a positive integer`, 2);

  const body = { key, label, unit, window_kind: window };
  if (windowDays !== undefined) body.window_days = windowDays;
  const optional = {
    currency: textFlag(flags, 'currency', what),
    unit_label: textFlag(flags, 'unit-label', what),
    source: textFlag(flags, 'source', what),
    source_url: textFlag(flags, 'source-url', what),
    comparison: textFlag(flags, 'comparison', what),
    direction: textFlag(flags, 'direction', what),
    next_step: textFlag(flags, 'next-step', what),
    notes: textFlag(flags, 'notes', what),
    precision: intFlag(flags, 'precision', what),
    freshness_hours: numberFlag(flags, 'freshness-hours', what),
  };
  for (const [k, v] of Object.entries(optional)) if (v !== undefined) body[k] = v;
  if (flags.glance) body.glance = true;
  if (flags['no-report']) body.include_in_report = false;
  const rules = jsonFlagSource(flags, 'attention-rules', 'attention-rules-file', what);
  if (rules !== undefined) {
    if (!Array.isArray(rules)) fail(`${what}: --attention-rules must be a JSON array`, 2);
    body.attention_rules = rules;
  }

  const data = await c.post(`/metrics/groups/${encodeURIComponent(groupRef)}/metrics`, body);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const m = data.metric || {};
  console.log(`metric\t${m.id}\t${m.key}\t${m.label}\t${m.unit}\t${m.window_kind}${m.window_days ? `:${m.window_days}` : ''}\t${m.status || ''}${data.existing ? '\texisting' : ''}`);
  if (data.existing) console.error(`orbit: existing metric matched on key — nothing new was created (${m.id})`);
  return 0;
}

async function buildMeasurementItem(c, metricId, flags) {
  const what = 'metrics measure';
  const rawStatus = flags.status === undefined
    ? (flags.value !== undefined ? 'ok' : undefined)
    : (typeof flags.status === 'string' ? flags.status.trim().toLowerCase() : '');
  if (rawStatus === undefined) fail(`${what}: --status is required (${MEASUREMENT_STATUSES.join(', ')})`, 2);
  if (rawStatus === 'stale') {
    fail(`${what}: stale is derived from time and never stored — record the reading with --status ok and its real --collected-at; the server decides staleness`, 2);
  }
  if (rawStatus === 'needs_access') {
    fail(`${what}: needs_access is an observation mark, not a measurement status — use: orbit metrics observe <group> --status partial --metric ${metricId}:needs_access`, 2);
  }
  if (!MEASUREMENT_STATUSES.includes(rawStatus)) fail(`${what}: --status must be one of ${MEASUREMENT_STATUSES.join(', ')}`, 2);

  // `--value null` (or no --value) is JSON null; `--value 0` is the number zero. They are
  // never conflated: null requires a non-ok status and a non-ok status requires null.
  let value = null;
  if (flags.value !== undefined) {
    if (typeof flags.value !== 'string' || !flags.value.trim()) fail(`${what}: --value needs a number (0 is a valid value) or null`, 2);
    const trimmed = flags.value.trim();
    if (trimmed.toLowerCase() !== 'null') {
      const n = Number(trimmed);
      if (!Number.isFinite(n)) fail(`${what}: --value must be a number (got ${JSON.stringify(flags.value)})`, 2);
      value = n;
    }
  }
  if (rawStatus === 'ok' && value === null) {
    fail(`${what}: --status ok needs a numeric --value (0 is a valid value; null is only for unknown/unavailable/failed)`, 2);
  }
  if (rawStatus !== 'ok' && value !== null) {
    fail(`${what}: --value ${value} requires --status ok — a non-ok reading has value null (MR §3 invariant 1)`, 2);
  }

  // Every local check that does not depend on the metric definition runs before the
  // optional lookup, so an invalid invocation never makes a request.
  const periodEnd = textFlag(flags, 'period-end', what) ?? textFlag(flags, 'period', what);
  if (!periodEnd) fail(`${what}: --period YYYY-MM-DD is required (or --period-end)`, 2);
  if (!isDateOnly(periodEnd)) fail(`${what}: --period must be a valid YYYY-MM-DD date (got ${JSON.stringify(periodEnd)})`, 2);
  const explicitPeriodStart = textFlag(flags, 'period-start', what);
  if (explicitPeriodStart !== undefined && !isDateOnly(explicitPeriodStart)) fail(`${what}: --period-start must be a valid YYYY-MM-DD date`, 2);

  const source = textFlag(flags, 'source', what);
  if (!source) fail(`${what}: --source is required (the named origin, e.g. --source "X API")`, 2);
  const collectedAt = textFlag(flags, 'collected-at', what) || new Date().toISOString();

  const flagList = repeated(flags, 'flags');
  let provenance = jsonFlagSource(flags, 'provenance', 'provenance-file', what);
  if (provenance !== undefined && (provenance === null || typeof provenance !== 'object' || Array.isArray(provenance))) {
    fail(`${what}: --provenance must be a JSON object`, 2);
  }
  const error = textFlag(flags, 'error', what);
  if (error) provenance = { ...(provenance || {}), error };
  if (rawStatus === 'failed' && !(provenance && typeof provenance.error === 'string' && provenance.error.trim())) {
    fail(`${what}: --status failed needs --error "<one-line reason>" (stored as provenance.error)`, 2);
  }

  // The window kind must match the metric's declaration; when the caller does not state
  // it, read it from the metric so a trailing-window metric is not mislabelled.
  let windowKind = textFlag(flags, 'window', what)?.toLowerCase();
  if (windowKind !== undefined && !METRIC_WINDOW_KINDS.includes(windowKind)) {
    fail(`${what}: --window must be one of ${METRIC_WINDOW_KINDS.join(', ')}`, 2);
  }
  let windowDays = intFlag(flags, 'window-days', what);
  if (windowDays !== undefined && windowKind !== undefined && windowKind !== 'trailing_days') {
    fail(`${what}: --window-days is only valid with --window trailing_days`, 2);
  }
  if (windowKind === undefined || (windowKind === 'trailing_days' && windowDays === undefined)) {
    const def = await lookupMetricDefinition(c, metricId);
    if (def) {
      if (windowKind === undefined) windowKind = def.window_kind || 'snapshot';
      if (windowKind === 'trailing_days' && windowDays === undefined && def.window_kind === 'trailing_days' && def.window_days) {
        windowDays = Number(def.window_days);
      }
    }
  }
  if (windowKind === undefined) windowKind = 'snapshot';
  if (windowDays !== undefined && windowKind !== 'trailing_days') {
    fail(`${what}: --window-days is only valid with --window trailing_days`, 2);
  }
  if (windowKind === 'trailing_days') {
    if (windowDays === undefined) fail(`${what}: --window trailing_days needs --window-days N`, 2);
    if (!Number.isInteger(windowDays) || windowDays < 1) fail(`${what}: --window-days must be a positive integer`, 2);
  }

  let periodStart = explicitPeriodStart;
  if (periodStart === undefined) {
    if (windowKind === 'trailing_days') periodStart = addDays(periodEnd, -(windowDays - 1));
    else if (windowKind === 'month_to_date') periodStart = `${periodEnd.slice(0, 8)}01`;
    else periodStart = periodEnd;
  }

  const item = {
    metric_id: metricId, window_kind: windowKind,
    ...(windowDays !== undefined ? { window_days: windowDays } : {}),
    period_start: periodStart, period_end: periodEnd,
    value, status: rawStatus, source, collected_at: collectedAt,
  };
  if (flagList.length) item.flags = flagList;
  if (provenance !== undefined) item.provenance = provenance;
  return item;
}

async function metricsMeasure(c, rest, flags) {
  const usage = 'usage: orbit metrics measure <metric-id> --value <n> --period <YYYY-MM-DD> [--window <kind>] [--window-days N] [--period-start <date>] [--period-end <date>] --status ok|unknown|unavailable|failed --source <source> [--collected-at <iso>] [--error <reason>] [--provenance <json>] [--flags a,b] | orbit metrics measure --json -|<file>';
  let items;
  if (typeof flags.json === 'string') {
    // Bulk mode: a JSON array of measurement items, passed to the API unchanged
    // (explicit null stays null; retries are idempotent on the period key server-side).
    const input = readJsonSource(flags.json, 'metrics measure: --json');
    if (!Array.isArray(input)) fail('metrics measure: --json input must be a JSON array of measurement items', 2);
    items = input;
  } else {
    const metricId = requiredId(rest[0], usage);
    items = [await buildMeasurementItem(c, metricId, flags)];
  }
  const data = await c.post('/metrics/measurements', items);
  const rejected = Array.isArray(data.rejected) ? data.rejected : [];
  if (flags.json) console.log(JSON.stringify(data, null, 2));
  else {
    console.log(`written=${data.written ?? 0} unchanged=${data.unchanged ?? 0} superseded=${data.superseded ?? 0} rejected=${rejected.length}`);
    for (const r of rejected) console.log(`rejected\t${r.index}\t${r.reason}`);
  }
  if (rejected.length) {
    fail(`metrics measure: ${rejected.length} measurement(s) rejected (${rejected.map((r) => r.reason).join(', ')})`, 1);
  }
  return 0;
}

async function metricsObserve(c, rest, flags) {
  const usage = 'usage: orbit metrics observe <group-id|slug> --status ok|partial|needs_access|failed [--needs <text> ...] [--metric <id>:<status>[:note] ...] [--activate] [--note <text>] [--json -] [--json]';
  const groupRef = requiredId(rest[0], usage);
  const body = jsonInputFlag(flags, { what: 'metrics observe', expect: 'object' }) || {};
  const status = (textFlag(flags, 'status', 'metrics observe') || (typeof body.status === 'string' ? body.status.trim() : '')).toLowerCase();
  if (!status) fail(usage, 2);
  if (!OBSERVATION_STATUSES.includes(status)) fail(`observe: --status must be one of ${OBSERVATION_STATUSES.join(', ')}`, 2);
  const out = { ...body, status };
  const observedAt = textFlag(flags, 'observed-at', 'metrics observe');
  if (observedAt) out.observed_at = observedAt;
  else if (out.observed_at === undefined || out.observed_at === null || out.observed_at === '') out.observed_at = new Date().toISOString();

  const needs = repeatableValues(flags, 'needs');
  if (needs.length) out.needs = needs;
  const metricFlags = repeatableValues(flags, 'metric');
  if (metricFlags.length) {
    const metrics = [];
    for (const spec of metricFlags) {
      const parts = spec.split(':');
      const metricId = (parts[0] || '').trim();
      const markStatus = (parts[1] || '').trim().toLowerCase();
      if (!metricId || !METRIC_MARK_STATUSES.includes(markStatus)) {
        fail(`observe: --metric must be <metric-id>:<${METRIC_MARK_STATUSES.join('|')}>[:note], got ${JSON.stringify(spec)}`, 2);
      }
      const note = parts.slice(2).join(':').trim();
      metrics.push({ metric_id: metricId, status: markStatus, ...(note ? { note } : {}) });
    }
    out.metrics = metrics;
  }
  const collection = jsonFlagSource(flags, 'collection', 'collection-file', 'metrics observe');
  if (collection !== undefined) {
    if (collection === null || typeof collection !== 'object' || Array.isArray(collection)) fail('observe: --collection must be a JSON object', 2);
    out.collection = collection;
  }
  const latest = textFlag(flags, 'latest-measurement-at', 'metrics observe');
  if (latest) out.latest_measurement_at = latest;
  const note = textFlag(flags, 'note', 'metrics observe');
  if (note) out.note = note;
  // The CLI never forces active: it only forwards lifecycle_intent: active, and the server
  // accepts it solely with status ok|partial AND a verified ok reading (IA §4.4).
  const lifecycle = textFlag(flags, 'lifecycle-intent', 'metrics observe');
  if (lifecycle !== undefined && lifecycle !== 'active') {
    fail('observe: the only lifecycle value an observation may carry is active (the server refuses anything else)', 2);
  }
  if (flags.activate || lifecycle === 'active') out.lifecycle_intent = 'active';
  if (out.status === 'needs_access' && (!Array.isArray(out.needs) || out.needs.length === 0)) {
    fail('observe: --status needs_access needs at least one --needs "<what the person must do>"', 2);
  }
  const data = await c.post(`/metrics/groups/${encodeURIComponent(groupRef)}/observe`, out);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const g = data.group || {};
  console.log(`group\t${g.id}\t${g.display_status || data.display_status || ''}\t${g.status_label || ''}`);
  if (g.attention?.line) console.log(`attention\t${g.attention.line}`);
  return 0;
}

async function metricsLifecycle(c, action, rest, flags) {
  const intent = { pause: 'paused', resume: 'active', retire: 'retired' }[action];
  const ref = requiredId(rest[0], `usage: orbit metrics ${action} <group-id|slug> [--json]`);
  const data = await c.patch(`/metrics/groups/${encodeURIComponent(ref)}`, { lifecycle_intent: intent });
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const g = data.group || {};
  console.log(`group\t${g.id}\t${g.lifecycle_intent}\t${g.display_status}\t${g.status_label || ''}`);
  return 0;
}

function printRequestResult(data, flags) {
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const r = data.request || data;
  const id = r.request_id || r.id;
  console.log(`request\t${id}\t${r.status}\t${r.transport || '-'}${data.existing ? '\texisting' : ''}${r.action_id ? `\taction=${r.action_id}` : ''}`);
  if (r.instruction) console.log(r.instruction);
  return 0;
}

async function metricsRequest(c, rest, flags) {
  const prompt = rest.join(' ').trim();
  if (!prompt) fail('usage: orbit metrics request "<what you want to track>" [--json]', 2);
  return printRequestResult(await c.post('/metrics/requests', { prompt }), flags);
}

async function metricsRequestRetry(c, rest, flags) {
  const id = requiredId(rest[0], 'usage: orbit metrics request-retry <request-id> [--json]');
  return printRequestResult(await c.post(`/metrics/requests/${encodeURIComponent(id)}/retry`, {}), flags);
}

async function runMetrics(c, cmd, rest, flags) {
  if (!cmd) fail(METRICS_USAGE, 2);
  const table = {
    list: metricsList, show: metricsShow, track: metricsTrack, 'metric-add': metricsMetricAdd,
    measure: metricsMeasure, observe: metricsObserve,
    pause: (cc, r, f) => metricsLifecycle(cc, 'pause', r, f),
    resume: (cc, r, f) => metricsLifecycle(cc, 'resume', r, f),
    retire: (cc, r, f) => metricsLifecycle(cc, 'retire', r, f),
    request: metricsRequest, 'request-retry': metricsRequestRetry,
  };
  const handler = table[cmd];
  if (!handler) fail(`unknown metrics command: ${cmd}\n${METRICS_USAGE}`, 2);
  try {
    return await handler(c, rest, flags);
  } catch (e) {
    metricsError(e, flags);
  }
}

// ------------------------------------------------------------------- report ---
// `orbit report` — the Daily Report contract (`/api/v1/reports`, IA §6.1/§6.2).

async function reportShow(c, rest, flags) {
  const usage = 'usage: orbit report show [YYYY-MM-DD] [--json]';
  const arg = rest[0] !== undefined ? String(rest[0]).trim() : '';
  const date = arg || await workspaceReportDate(c);
  if (!isDateOnly(date)) fail(`${usage} — date must be YYYY-MM-DD (got ${JSON.stringify(arg)})`, 2);
  const data = await c.get(`/reports/${encodeURIComponent(date)}`);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const r = data.report || {};
  console.log(`report\t${r.report_date}\t${r.headline}\t${r.finalized_at ? 'finalized' : 'draft'}\t${r.finalized_at || r.generated_at || '-'}`);
  if (r.summary) console.log(`summary\t${r.summary}`);
  if (r.attention_state) console.log(`attention\t${r.attention_state}\t${(r.attention || []).length} item(s)`);
  for (const card of r.glance || []) {
    const value = card.value === null || card.value === undefined ? (card.display_value || 'null') : card.display_value ?? card.value;
    console.log(`glance\t${card.label}\t${value}\t${card.period_label || ''}\t${card.group_id || ''}`);
  }
  for (const g of r.groups || []) {
    console.log(`group\t${g.group_id}\t${g.display_status}\t${g.status_label || ''}\t${g.title}`);
    if (g.needs_attention) console.log(`needs_attention\t${g.group_id}\t${g.needs_attention}`);
    for (const m of g.metrics || []) {
      const value = m.value === null || m.value === undefined ? 'null' : m.value;
      console.log(`metric\t${m.metric_id}\t${m.label}\t${m.status}\tvalue=${value}\t${m.display_value || ''}\t${m.period_label || ''}`);
    }
  }
  for (const g of r.pending_groups || []) console.log(`pending\t${g.group_id}\t${g.display_status}\t${g.status_label || ''}\t${g.title}`);
  for (const a of r.attention || []) console.log(`item\t${a.kind}\t${a.title}${a.detail ? `\t${a.detail}` : ''}`);
  for (const s of r.sections || []) {
    console.log(`section\t${s.kind}\t${s.title}`);
    for (const it of s.items || []) console.log(`  item\t${it.title}${it.detail ? `\t${it.detail}` : ''}`);
  }
  return 0;
}

async function reportHistory(c, rest, flags) {
  const limit = textFlag(flags, 'limit', 'report history');
  if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1)) fail('report history: --limit must be a positive integer', 2);
  const data = await c.get('/reports', { query: { limit } });
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const rows = data.reports || [];
  if (!rows.length) { console.log('(no reports yet)'); return 0; }
  for (const r of rows) console.log(`${r.report_date}\t${r.headline || ''}\t${r.generated_at || '-'}`);
  return 0;
}

async function reportPublish(c, rest, flags) {
  const usage = 'usage: orbit report publish --summary "<summary>" [--sections file.json|-] [--date YYYY-MM-DD] [--headline "<headline>"] [--attention-notes <json>] [--json -|<body.json>] [--json]';
  const body = jsonInputFlag(flags, { what: 'report publish', expect: 'object' }) || {};
  const summaryFlag = textFlag(flags, 'summary', 'report publish');
  if (summaryFlag !== undefined) body.summary = summaryFlag;
  if (typeof body.summary !== 'string' || !body.summary.trim()) {
    fail(`${usage}\nreport publish: --summary "<one or two sentences>" is required`, 2);
  }
  if (flags.sections !== undefined) {
    if (typeof flags.sections !== 'string' || !flags.sections.trim()) fail('report publish: --sections needs a path (or - for stdin)', 2);
    const sections = readJsonSource(flags.sections.trim(), 'report publish: --sections');
    if (!Array.isArray(sections)) fail('report publish: --sections must be a JSON array of {kind, title, items:[{title, detail?, href?}]}', 2);
    body.sections = sections;
  }
  if (body.sections !== undefined && !Array.isArray(body.sections)) fail('report publish: sections must be a JSON array', 2);
  const dateFlag = textFlag(flags, 'date', 'report publish');
  if (dateFlag !== undefined) body.report_date = dateFlag;
  if (body.report_date === undefined || body.report_date === null || body.report_date === '') body.report_date = await workspaceReportDate(c);
  if (!isDateOnly(body.report_date)) fail('report publish: report_date must be a valid YYYY-MM-DD date (--date)', 2);
  const headlineFlag = textFlag(flags, 'headline', 'report publish');
  if (headlineFlag !== undefined) body.headline = headlineFlag;
  if (flags['attention-notes'] !== undefined) {
    const notes = optionalJson(flags['attention-notes'], 'attention-notes');
    if (!Array.isArray(notes)) fail('report publish: --attention-notes must be a JSON array of {title, detail?}', 2);
    body.attention_notes = notes;
  }
  const data = await c.post('/reports', body);
  if (flags.json) { console.log(JSON.stringify(data, null, 2)); return 0; }
  const r = data.report || {};
  console.log(`report\t${r.report_date}\t${r.headline}\tfinalized${r.finalized_at ? `=${r.finalized_at}` : ''}\tglance=${(r.glance || []).length}\tgroups=${(r.groups || []).length}`);
  for (const w of data.warnings || []) console.log(`warning\t${w.code}\t${w.detail || ''}`);
  return 0;
}

async function runReports(c, cmd, rest, flags) {
  if (!cmd) fail(REPORT_USAGE, 2);
  const table = { show: reportShow, history: reportHistory, publish: reportPublish };
  const handler = table[cmd];
  if (!handler) fail(`unknown report command: ${cmd}\n${REPORT_USAGE}`, 2);
  try {
    return await handler(c, rest, flags);
  } catch (e) {
    metricsError(e, flags);
  }
}

async function main() {
  const { _, flags, unknown } = parse(process.argv.slice(2));
  // Help is resolved before config loading, client construction, payload building, or any
  // network call. `--help`/`-h` anywhere in the invocation is a pure read.
  if (flags.help) { printHelp(); return 0; }
  // `orbit --version` prints one machine-readable line (`orbit 0.2.0`) and needs no config,
  // token or network: it is the check the setup instruction and the bridge's M-11 readiness
  // handshake rely on. `--json` turns it into a structured capability record.
  if (flags.version !== undefined) {
    if (flags.version !== true) fail('usage: orbit --version [--json]', 2);
    return printVersion(flags);
  }
  if (unknown.length) fail(`unknown option ${unknown[0]} (see: orbit --help)`, 2);
  const [rawGroup, cmd, ...rest] = _;
  const group = rawGroup === 'article' ? 'dispatch' : rawGroup;

  if (!group || group === 'help') { printHelp(); return 0; }
  if (group === 'version') return printVersion(flags);

  const cfg = loadConfig();

  if (group === 'login') {
    const baseUrl = String(flags.url || '').replace(/\/$/, '');
    const token = String(flags.token || '');
    // `--token` with nothing after it parses as the boolean true, and String(true) is the
    // truthy token "true" — login then exits 0, saves a token the server will never accept,
    // and the next command reports "unauthorized", which reads as a wrong key. A login is a
    // credential write, so a value that is not a non-empty string is refused here, before
    // anything is saved. (Clean-room Hermes run, 2026-12-04: setup lost ten minutes to this.)
    if (typeof flags.token !== 'string' && flags.token !== undefined) {
      fail('orbit login: --token needs a value — the pairing key from the Orbit setup page, e.g.\n' +
        '  orbit login --url ' + (baseUrl || '<base>') + ' --token "$KEY"', 2);
    }
    if (!baseUrl || !token.trim()) fail('usage: orbit login --url <base> --token <token>', 2);
    saveConfig({ baseUrl, token: token.trim() });
    console.log(`saved ${CONFIG}`);
    if (process.env.ORBIT_TOKEN) {
      console.error('orbit: note — ORBIT_TOKEN is set in this shell and takes precedence over the saved token.\n' +
        '       Unset it (unset ORBIT_TOKEN) if this shell should use the token you just saved.');
    }
    return 0;
  }
  if (group === 'config' && cmd === 'show') {
    console.log(JSON.stringify({ config: CONFIG, baseUrl: cfg.baseUrl, token: cfg.token ? '***' : null, tokenSource: cfg.tokenSource }, null, 2));
    return 0;
  }
  if (group === 'status') {
    const c = new Client(cfg);
    const me = await c.get('/objects', { query: { limit: 1 } });
    console.log(JSON.stringify({ ok: true, baseUrl: c.baseUrl, tokenSource: cfg.tokenSource, objects: me.objects?.length ?? 0 }, null, 2));
    return 0;
  }

  const c = new Client(cfg);

  if (group === 'files') {
    try {
      return await runFiles(c, cmd, rest, flags);
    } catch (e) {
      filesError(e, flags);
    }
  }

  if (group === 'metrics') return runMetrics(c, cmd, rest, flags);
  if (group === 'report') return runReports(c, cmd, rest, flags);

  if (group === 'resolve') {
    const usage = 'usage: orbit resolve <id>  (any copied Orbit id: object uuid, fld_…, file_…, work_… , inbox item, artifact slug)';
    const id = requiredId(cmd, usage);
    // A copied folder or file id is resolved against the files API first: that is the
    // read an agent needs (path, child counts, current version + hash), not a generic
    // object row.
    if (id.startsWith('fld_') || id.startsWith('file_')) {
      let resolved;
      try {
        if (id.startsWith('fld_')) {
          const got = await c.get(`/folders/${encodeURIComponent(id)}`);
          const f = got.folder;
          resolved = {
            kind: 'folder', id: f.id, name: f.name, path: f.path,
            file_count: f.file_count, folder_count: f.folder_count,
            folder: f, path_segments: got.path || [],
          };
        } else {
          const got = await c.get(`/files/${encodeURIComponent(id)}`);
          const f = got.file;
          resolved = {
            kind: 'file', id: f.id, filename: f.filename, path: f.path, mime: f.mime,
            file_kind: f.file_kind, text: f.text, size: f.size,
            current_version_id: f.current_version_id, current_version: f.current_version,
            content_hash: f.content_hash, etag: f.etag, file: f,
          };
        }
      } catch (e) {
        if (e.status === 404) fail(`no object "${id}" in this workspace. Check the id, and that the token belongs to the workspace that owns it.`, 5);
        if (e.status === 403) fail(`"${id}" exists but is not readable with this credential (${e.code || 'forbidden'}).`, 1);
        fail(e.code ? `${e.code} — ${e.message}` : e.message, 1);
      }
      if (flags.json) { console.log(JSON.stringify(resolved, null, 2)); return 0; }
      if (resolved.kind === 'folder') {
        console.log(`folder\t${resolved.id}\t${resolved.name}\t${resolved.path}`);
        console.log(`contents\tfiles=${resolved.file_count}\tfolders=${resolved.folder_count}`);
      } else {
        console.log(`file\t${resolved.id}\t${resolved.path}\t${resolved.mime}\tV${resolved.current_version ?? ''}`);
        console.log(`hash\t${resolved.content_hash}\tversion=${resolved.current_version_id}`);
      }
      return 0;
    }
    let object;
    try {
      object = (await c.get(`/objects/${encodeURIComponent(id)}`)).object;
    } catch (e) {
      // The one failure an agent must be able to explain without guessing.
      if (e.status === 404) fail(`no object "${id}" in this workspace. Check the id, and that the token belongs to the workspace that owns it.`, 1);
      if (e.status === 403) fail(`"${id}" exists but is not readable with this credential (${e.code || 'forbidden'}).`, 1);
      fail(e.message, 1);
    }
    if (!object) fail(`no object "${id}" in this workspace.`, 1);
    // Direct lookups only: one object read plus the one kind-specific read that gives
    // the agent the context it needs (current revision for an artifact, the thread for
    // a Work session). Never a workspace scan.
    const extra = {};
    try {
      if (object.kind === 'orbit.artifact') {
        const revs = await c.get(`/objects/${encodeURIComponent(object.id)}/revisions`);
        extra.revisions = revs.revisions || [];
        extra.currentRevision = (extra.revisions || []).find((r) => r.id === object.currentRevisionId)
          || (extra.revisions || []).slice(-1)[0] || null;
      } else if (object.kind === 'orbit.work') {
        const thread = await c.get(`/work/${encodeURIComponent(object.id)}`);
        extra.work = thread.work || null;
        extra.turns = (thread.messages || []).length;
        extra.currentPlan = thread.currentPlan || null;
      }
    } catch (e) {
      // A missing kind-specific read is not a failed resolution: the object itself
      // resolved, and the agent can still act on the id.
      extra.detailError = e.code || e.message;
    }
    const resolved = { kind: object.kind, id: object.id, title: object.title, status: object.status, ...extra, object };
    if (flags.json) { console.log(JSON.stringify(resolved, null, 2)); return 0; }
    console.log(`${object.kind}\t${object.id}\t${object.title}\t${object.status}`);
    if (extra.currentRevision) console.log(`revision\tV${extra.currentRevision.number}\t${extra.currentRevision.id}`);
    if (extra.work) console.log(`work\t${extra.work.state}\t${extra.work.mode || 'guided'}\tturns=${extra.turns}${extra.currentPlan ? `\tplan=${extra.currentPlan.status}` : ''}`);
    if (extra.detailError) console.log(`detail\tunavailable: ${extra.detailError}`);
    return 0;
  }

  if (group === 'work') {
    if (cmd === 'list') { print(await c.get('/work'), flags); return 0; }
    if (cmd === 'show') {
      const id = requiredId(rest[0], 'usage: orbit work show <work-session-id>');
      const data = await c.get(`/work/${encodeURIComponent(id)}`);
      if (flags.json) { print(data, flags); return 0; }
      const w = data.work || {};
      console.log(`${w.id}\t${w.state}\t${w.mode || 'guided'}\t${w.title}`);
      if (w.goal) console.log(`goal\t${w.goal}`);
      for (const m of (data.messages || []).slice(-5)) {
        console.log(`${m.role}\t${String(m.createdAt || '').slice(0, 16)}\t${String(m.text || '').replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      return 0;
    }
    fail('unknown work command. usage: orbit work list | orbit work show <id>', 2);
  }

  if (group === 'object') {
    if (cmd === 'create') {
      const usage = 'usage: orbit object create --kind <kind> --title <t> [--external-id <id>] [--data json] [--intent separate]';
      if (typeof flags.kind !== 'string' || !flags.kind.trim()) fail(usage, 2);
      if (typeof flags.title !== 'string' || !flags.title.trim()) fail(usage, 2);
      const body = {
        kind: flags.kind.trim(), title: flags.title.trim(),
        externalId: textFlag(flags, 'external-id', 'object create'),
        data: optionalJson(flags.data, 'data'), ...artifactWriteFields(flags),
      };
      print(await c.post('/objects', body), flags); return 0;
    }
    if (cmd === 'get') { print(await c.get(`/objects/${encodeURIComponent(rest[0])}`), flags); return 0; }
    if (cmd === 'list') { print(await c.get('/objects', { query: { kind: flags.kind, status: flags.status, limit: flags.limit, offset: flags.offset } }), flags); return 0; }
    if (cmd === 'update') {
      const usage = 'usage: orbit object update <id> [--title <t>] [--status <s>] [--data json]';
      const id = requiredId(rest[0], usage);
      if (flags.title === undefined && flags.status === undefined && flags.data === undefined) fail(usage, 2);
      const body = {
        title: textFlag(flags, 'title', 'object update'),
        status: textFlag(flags, 'status', 'object update'),
        data: optionalJson(flags.data, 'data'),
      };
      print(await c.patch(`/objects/${encodeURIComponent(id)}`, body), flags); return 0;
    }
    if (cmd === 'revisions') {
      const id = requiredId(rest[0], 'usage: orbit object revisions <id> [--create --text <text>]');
      if (flags.create) print(await c.post(`/objects/${encodeURIComponent(id)}/revisions`, { content: readContent(flags, { what: 'revision' }), source: textFlag(flags, 'source', 'object revisions'), ...artifactWriteFields(flags) }), flags);
      else print(await c.get(`/objects/${encodeURIComponent(id)}/revisions`), flags);
      return 0;
    }
    if (cmd === 'relations') {
      const usage = 'usage: orbit object relations <id> [--add --to <object-id> --relation <kind>]';
      const id = requiredId(rest[0], usage);
      if (flags.add) {
        const to = requiredFlag(flags, 'to', 'object relations --add');
        const relation = requiredFlag(flags, 'relation', 'object relations --add');
        print(await c.post(`/objects/${encodeURIComponent(id)}/relations`, { toObjectId: to, relation }), flags);
      } else print(await c.get(`/objects/${encodeURIComponent(id)}/relations`), flags);
      return 0;
    }
    fail(`unknown object command: ${cmd}`, 2);
  }

  if (group === 'artifact') {
    if (cmd === 'create') {
      const usage = 'usage: orbit artifact create <title> [--title <t>] [--id <id>] [--intent separate]';
      const title = flags.title !== undefined ? flags.title : rest[0];
      if (title === true) fail('--title needs a value', 2);
      if (typeof title !== 'string' || !title.trim()) fail(usage, 2);
      const externalId = flags.id !== undefined ? flags.id : flags['external-id'];
      if (externalId !== undefined && (typeof externalId !== 'string' || !externalId.trim())) fail('--id needs a value', 2);
      print(await c.post('/objects', {
        kind: 'orbit.artifact', title: title.trim(),
        externalId: externalId === undefined ? undefined : externalId.trim(),
        data: {}, ...artifactWriteFields(flags),
      }), flags); return 0;
    }
    if (cmd === 'show') {
      const id = requiredId(rest[0], 'usage: orbit artifact show <artifact-id>');
      print(await c.get(`/objects/${encodeURIComponent(id)}`), flags); return 0;
    }
    if (cmd === 'revisions') {
      const id = requiredId(rest[0], 'usage: orbit artifact revisions <artifact-id>');
      print(await c.get(`/objects/${encodeURIComponent(id)}/revisions`), flags); return 0;
    }
    if (cmd === 'revise') {
      const id = requiredId(rest[0], 'usage: orbit artifact revise <artifact-id> [--text <text>|--file <path>|--stdin] [--expected-revision <id>]');
      const expected = expectedRevision(flags);
      print(await c.post(`/objects/${encodeURIComponent(id)}/revisions`, {
        content: readContent(flags, { what: 'artifact revision' }), source: 'cli', ...artifactWriteFields(flags),
        ...(expected !== undefined ? { expectedRevisionId: expected } : {}),
      }), flags); return 0;
    }
    if (cmd === 'feedback') {
      const id = requiredId(rest[0], 'usage: orbit artifact feedback <artifact-id> [--text <text>|--file <path>|--stdin] [--idempotency-key <key>]');
      const idem = textFlag(flags, 'idempotency-key', 'artifact feedback');
      print(await c.post(`/artifacts/${encodeURIComponent(id)}/feedback`, {
        text: readContent(flags, { what: 'feedback' }), idempotencyKey: idem || `cli-${Date.now()}`,
      }), flags); return 0;
    }
    fail(`unknown artifact command: ${cmd}`, 2);
  }

  if (group === 'dispatch') {
    if (cmd === 'publish' || cmd === 'create') {
      const usage = 'usage: orbit dispatch publish <file|-> [--title t] [--summary s] [--tag t] [--source url] [--slug s] [--draft]';
      if (flags.title !== undefined && (typeof flags.title !== 'string' || !flags.title.trim())) fail('dispatch: --title needs a value', 2);
      if (flags.slug !== undefined && (typeof flags.slug !== 'string' || !flags.slug.trim())) fail('dispatch: --slug needs a value', 2);
      if (flags.file !== undefined && (typeof flags.file !== 'string' || !flags.file.trim())) fail('dispatch: --file needs a path', 2);
      const input = dispatchInput(flags, rest[0]);
      if (!input.title || !input.slug || !input.content) fail(usage, 2);
      const made = await c.post('/dispatches', input);
      if (flags.draft || cmd === 'create') { print(made, flags); return 0; }
      const published = await c.post(`/dispatches/${encodeURIComponent(made.dispatch.id)}/publish`, {
        published_at: input.published_at, published_from: flags['published-from'],
      });
      print(published, flags); return 0;
    }
    if (cmd === 'list') {
      print(await c.get('/dispatches', { query: {
        status: flags.status || 'published', limit: flags.limit, offset: flags.offset,
      } }), flags); return 0;
    }
    if (cmd === 'show') {
      print(await c.get(`/dispatches/${encodeURIComponent(rest[0])}`), flags); return 0;
    }
    if (cmd === 'revise') {
      const id = requiredId(rest[0], 'usage: orbit dispatch revise <id-or-slug> <file|->');
      if (flags['expected-revision'] !== undefined && (typeof flags['expected-revision'] !== 'string' || !flags['expected-revision'].trim())) fail('--expected-revision needs a revision id', 2);
      const content = dispatchInput(flags, rest[1]).content;
      if (!content) fail('dispatch revision content is empty', 2);
      const state = await c.get(`/dispatches/${encodeURIComponent(id)}`);
      print(await c.post(`/dispatches/${encodeURIComponent(id)}/revisions`, {
        content, source: flags.source || 'cli', expectedRevisionId: flags['expected-revision'] || state.dispatch.currentRevisionId,
      }), flags); return 0;
    }
    if (cmd === 'archive') {
      const id = requiredId(rest[0], 'usage: orbit dispatch archive <id-or-slug>');
      print(await c.post(`/dispatches/${encodeURIComponent(id)}/archive`, {}), flags); return 0;
    }
    fail(`unknown dispatch command: ${cmd}`, 2);
  }

  if (group === 'inbox') {
    if (cmd === 'send') {
      const usage = 'usage: orbit inbox send --title <title> [--text <body>|--file <path>|--stdin] [--type message|decision] [--actions a,b] [--instruction <text>] [--details json] [--kind <kind>] [--items json|--items-file <path>] [--outcome read|work|execute] [--execution json|--execution-file <path>] [--ref kind:id[=label] ...] [--primary-ref kind:id[=label]]';
      const title = textFlag(flags, 'title', 'inbox send');
      if (flags.type !== undefined && (typeof flags.type !== 'string' || !flags.type.trim())) fail('inbox send --type must be message or decision', 2);
      const actions = [...repeatedFlag(flags, 'actions', 'inbox send'), ...repeatedFlag(flags, 'options', 'inbox send')];
      const refs = parseRefFlags(flags, 'inbox send');
      const type = (typeof flags.type === 'string' && flags.type.trim()) || (actions.length || flags.instruction ? 'decision' : 'message');
      if (!['message', 'decision'].includes(type)) fail('inbox send --type must be message or decision', 2);
      let details;
      if (flags.details !== undefined) {
        if (typeof flags.details !== 'string') fail('inbox send --details must be JSON', 2);
        try { details = JSON.parse(flags.details); } catch { fail('inbox send --details must be JSON', 2); }
      }
      const requireDetailsObject = (flag) => {
        if (details !== undefined && (!details || typeof details !== 'object' || Array.isArray(details))) {
          fail(`inbox send: --details must be a JSON object when used with ${flag}`, 2);
        }
      };
      if (flags.kind !== undefined) {
        const kind = textFlag(flags, 'kind', 'inbox send');
        requireDetailsObject('--kind');
        if (details && Object.prototype.hasOwnProperty.call(details, 'kind')) {
          fail('inbox send: --kind conflicts with details.kind in --details', 2);
        }
        details = { ...(details || {}), kind };
      }
      const rawItems = jsonFlagSource(flags, 'items', 'items-file', 'inbox send');
      if (rawItems !== undefined) {
        const normalized = normalizeCliActionItems(rawItems);
        if (!normalized.ok) fail(`inbox send: --items: ${normalized.reason}`, 2);
        for (const warning of normalized.warnings) console.error(`orbit: inbox send: --items: ${warning}`);
        requireDetailsObject('--items');
        if (details && Object.prototype.hasOwnProperty.call(details, 'items')) {
          fail('inbox send: --items conflicts with details.items in --details', 2);
        }
        details = { ...(details || {}), items: normalized.items };
      }
      let outcome;
      if (flags.outcome !== undefined) {
        if (typeof flags.outcome !== 'string' || !flags.outcome.trim()) fail('usage: orbit inbox send --outcome read|work|execute', 2);
        outcome = flags.outcome.trim().toLowerCase();
        if (!['read', 'work', 'execute'].includes(outcome)) fail('inbox send --outcome must be read, work or execute', 2);
      }
      let execution;
      const rawExecution = jsonFlagSource(flags, 'execution', 'execution-file', 'inbox send');
      if (rawExecution !== undefined) {
        if (!rawExecution || typeof rawExecution !== 'object' || Array.isArray(rawExecution)) {
          fail('inbox send: --execution must be a JSON object with a description or kind', 2);
        }
        const description = typeof rawExecution.description === 'string' ? rawExecution.description.trim() : '';
        const kind = typeof rawExecution.kind === 'string' ? rawExecution.kind.trim() : '';
        if (!description && !kind) fail('inbox send: --execution must declare a description or kind', 2);
        execution = rawExecution;
      }
      const body = readContent(flags, { what: 'inbox message', required: false });
      // A ref-only item is a real notification (e.g. "here is the report"), so it
      // passes the empty guard. `[]` is never sent when no --ref was given.
      if (!title && !body.trim() && !actions.length && flags.instruction === undefined && details === undefined && !refs) fail(usage, 2);
      print(await c.post('/inbox', {
        type, title: title || body.slice(0, 80) || '(untitled)', body,
        summary: textFlag(flags, 'summary', 'inbox send'), details,
        choices: actions, instruction: flags.instruction === true ? '' : flags.instruction,
        externalId: textFlag(flags, 'id', 'inbox send'), source: textFlag(flags, 'source', 'inbox send') || 'cli',
        ...(refs ? { refs } : {}),
        ...(outcome ? { outcome } : {}),
        ...(execution !== undefined ? { execution } : {}),
      }), flags); return 0;
    }
    if (cmd === 'update') {
      const usage = 'usage: orbit inbox update <id> [--title t] [--text body] [--summary s] [--ref kind:id[=label] ...] [--primary-ref kind:id[=label]] [--clear-refs]';
      const id = requiredId(rest[0], usage);
      const refs = parseRefFlags(flags, 'inbox update');
      const body = {};
      if (flags.title !== undefined) body.title = textFlag(flags, 'title', 'inbox update');
      if (flags.summary !== undefined) body.summary = textFlag(flags, 'summary', 'inbox update');
      if (flags.text !== undefined || flags.file !== undefined || flags.stdin) body.body = readContent(flags, { what: 'inbox body', required: false });
      if (flags['clear-refs']) body.refs = [];
      else if (refs) body.refs = refs;
      if (!Object.keys(body).length) fail(usage, 2);
      print(await c.patch(`/inbox/${encodeURIComponent(id)}`, body), flags); return 0;
    }
    if (cmd === 'list') { print(await c.get('/inbox', { query: { scope: flags.scope || flags.status || 'all' } }), flags); return 0; }
    if (cmd === 'show') { print(await c.get(`/inbox/${encodeURIComponent(rest[0])}`), flags); return 0; }
    if (cmd === 'respond') {
      const usage = 'usage: orbit inbox respond <request-id> [--actions a,b | --instruction <text> | --text <text>]';
      const id = requiredId(rest[0], usage);
      const body = {};
      if (flags.actions !== undefined) body.choices = repeatedFlag(flags, 'actions', 'inbox respond');
      if (flags.instruction !== undefined || contentSources(flags).length) {
        body.instruction = typeof flags.instruction === 'string'
          ? flags.instruction
          : flags.instruction === true ? '' : readContent(flags, { what: 'instruction', required: false });
      }
      if (!(Array.isArray(body.choices) && body.choices.length) && body.instruction === undefined) fail(usage, 2);
      print(await c.patch(`/inbox/${encodeURIComponent(id)}/selections`, body), flags); return 0;
    }
    if (cmd === 'submit') {
      const id = requiredId(rest[0], 'usage: orbit inbox submit <request-id> [--actions a,b | --instruction <text> | --text <text>]');
      const idem = textFlag(flags, 'idempotency-key', 'inbox submit');
      const body = { idempotencyKey: idem || `cli-${Date.now()}` };
      if (flags.actions !== undefined) body.choices = repeatedFlag(flags, 'actions', 'inbox submit');
      if (flags.instruction !== undefined || contentSources(flags).length) {
        body.instruction = typeof flags.instruction === 'string'
          ? flags.instruction
          : flags.instruction === true ? '' : readContent(flags, { what: 'instruction', required: false });
      }
      print(await c.post(`/inbox/${encodeURIComponent(id)}/submit`, body), flags); return 0;
    }
    if (cmd === 'close') {
      const id = requiredId(rest[0], 'usage: orbit inbox close <request-id>');
      print(await c.post(`/inbox/${encodeURIComponent(id)}/close`, {}), flags); return 0;
    }
    fail(`unknown inbox command: ${cmd}`, 2);
  }

  if (group === 'actions') {
    if (cmd === 'pending') { print(await c.get('/agent/actions', { query: { limit: flags.limit } }), flags); return 0; }
    const act = { claim: 'claim', progress: 'progress', complete: 'complete', fail: 'fail' }[cmd];
    if (!act) fail(`unknown actions command: ${cmd}`, 2);
    const id = requiredId(rest[0], `usage: orbit actions ${cmd} <action-id>`);
    let body;
    if (cmd === 'progress') {
      const message = textFlag(flags, 'message', 'actions progress') ?? textFlag(flags, 'text', 'actions progress');
      if (!message) fail('usage: orbit actions progress <action-id> --message <text>', 2);
      body = { message, reply: message };
    } else if (cmd === 'fail') {
      body = { error: textFlag(flags, 'error', 'actions fail') || 'failed', retryable: flags.retryable !== 'false' };
    } else if (cmd === 'complete') {
      body = { reply: textFlag(flags, 'message', 'actions complete'), revisionId: textFlag(flags, 'revision', 'actions complete') };
    } else {
      body = { worker: textFlag(flags, 'worker', 'actions claim') || 'orbit-cli' };
    }
    print(await c.post(`/agent/actions/${encodeURIComponent(id)}/${act}`, body), flags); return 0;
  }

  if (group === 'eval' || group === 'evaluation') {
    // Evaluation (EV-1). Ingestion needs an `evaluation:ingest` token; grading,
    // completion and export need a human session. The CLI never invents either:
    // the server derives authorization from the credential it is given.
    const usage = 'usage: orbit eval status|batch create|batch show|item add|pair add|resume|splits|pending|completed|label|export';
    if (!cmd) fail(usage, 2);

    if (cmd === 'status') { print(await c.get('/evaluation/status'), flags); return 0; }

    if (cmd === 'batch') {
      const sub = rest[0];
      if (sub === 'create') {
        const help = 'usage: orbit eval batch create --client-batch-id <id> [--experiment-id <id>] [--name <n>] [--origin <origin>] [--split-strategy explicit] [--holdout-locked] [--no-blind]';
        const clientBatchId = requiredFlag(flags, 'client-batch-id', help);
        const holdout = flags['holdout-locked'] === true || flags['holdout-locked'] === 'true';
        print(await c.post('/evaluation/batches', {
          clientBatchId,
          experimentId: textFlag(flags, 'experiment-id', 'eval batch create'),
          name: textFlag(flags, 'name', 'eval batch create'),
          origin: textFlag(flags, 'origin', 'eval batch create'),
          splitStrategy: textFlag(flags, 'split-strategy', 'eval batch create'),
          holdoutLocked: holdout,
          blind: !flags['no-blind'],
        }), flags); return 0;
      }
      if (sub === 'show') {
        const id = requiredId(rest[1], 'usage: orbit eval batch show <batch-id>');
        print(await c.get(`/evaluation/batches/${encodeURIComponent(id)}`), flags); return 0;
      }
      fail(`unknown eval batch command: ${sub || ''}`, 2);
    }

    if (cmd === 'item' && rest[0] === 'add') {
      const help = 'usage: orbit eval item add <batch-id> --client-item-id <id> (--revision <revision-id> | --object <object-id> | --text <t>|--file <path>|--stdin) [--group <g>] [--variant <v>] [--origin synthetic-fixture|planted-degradation] [--execution <id>] [--order-token <t>]';
      const batchId = requiredId(rest[1], help);
      const clientItemId = requiredFlag(flags, 'client-item-id', help);
      const revision = textFlag(flags, 'revision', 'eval item add');
      const object = textFlag(flags, 'object', 'eval item add');
      const hasText = contentSources(flags).length > 0;
      const chosen = [revision, object].filter(Boolean).length + (hasText ? 1 : 0);
      if (chosen !== 1) fail(help, 2);
      const body = {
        clientItemId,
        groupId: textFlag(flags, 'group', 'eval item add'),
        variantId: textFlag(flags, 'variant', 'eval item add'),
        executionId: textFlag(flags, 'execution', 'eval item add'),
        orderToken: textFlag(flags, 'order-token', 'eval item add'),
      };
      if (revision) body.outputRevisionId = revision;
      else if (object) body.outputObjectId = object;
      else {
        // The server refuses unmarked text: invented text must declare itself a
        // fixture so it can never become human-preference evidence.
        const origin = textFlag(flags, 'origin', 'eval item add');
        if (!['synthetic-fixture', 'planted-degradation'].includes(origin)) {
          fail('eval item add: --text/--file/--stdin needs --origin synthetic-fixture or --origin planted-degradation', 2);
        }
        body.outputText = readContent(flags, { what: 'evaluation output' });
        body.datasetClassification = { origin };
      }
      print(await c.post(`/evaluation/batches/${encodeURIComponent(batchId)}/items`, body), flags); return 0;
    }

    if (cmd === 'pair' && rest[0] === 'add') {
      const help = 'usage: orbit eval pair add <batch-id> --client-pair-id <id> --a <item-id> --b <item-id> [--group <g>] [--order-seed <s>]';
      const batchId = requiredId(rest[1], help);
      const clientPairId = requiredFlag(flags, 'client-pair-id', help);
      const itemA = requiredFlag(flags, 'a', help);
      const itemB = requiredFlag(flags, 'b', help);
      print(await c.post(`/evaluation/batches/${encodeURIComponent(batchId)}/pairs`, {
        clientPairId, itemAId: itemA, itemBId: itemB,
        groupId: textFlag(flags, 'group', 'eval pair add'),
        orderSeed: textFlag(flags, 'order-seed', 'eval pair add'),
      }), flags); return 0;
    }

    if (cmd === 'resume') {
      const id = requiredId(rest[0], 'usage: orbit eval resume <batch-id>');
      print(await c.get(`/evaluation/batches/${encodeURIComponent(id)}/resume`), flags); return 0;
    }

    if (cmd === 'splits') {
      const help = 'usage: orbit eval splits <batch-id> --strategy explicit --assign <group>=<split> [--assign ...] | --file manifest.json';
      const id = requiredId(rest[0], help);
      let input = { strategy: textFlag(flags, 'strategy', 'eval splits') || 'explicit' };
      if (flags.file !== undefined) {
        const text = readContent(flags, { what: 'split manifest' });
        try { input = { ...input, ...JSON.parse(text) }; }
        catch { fail('eval splits: --file must contain JSON', 2); }
      }
      const assignments = {};
      for (const entry of repeated(flags, 'assign')) {
        const at = entry.indexOf('=');
        if (at < 1 || at === entry.length - 1) fail(`eval splits: --assign must be group=split, got "${entry}"`, 2);
        assignments[entry.slice(0, at).trim()] = entry.slice(at + 1).trim();
      }
      if (Object.keys(assignments).length) input.assignments = { ...(input.assignments || {}), ...assignments };
      const defaultSplit = textFlag(flags, 'default-split', 'eval splits');
      if (defaultSplit) input.default_split = defaultSplit;
      print(await c.post(`/evaluation/batches/${encodeURIComponent(id)}/splits`, input), flags); return 0;
    }

    if (cmd === 'pending' || cmd === 'completed') {
      const batchId = textFlag(flags, 'batch', `eval ${cmd}`);
      if (!batchId) fail(`usage: orbit eval ${cmd} --batch <batch-id> [--limit N] [--cursor c]`, 2);
      print(await c.get(`/evaluation/${cmd}`, { query: {
        batch_id: batchId, limit: textFlag(flags, 'limit', `eval ${cmd}`), cursor: textFlag(flags, 'cursor', `eval ${cmd}`),
      } }), flags); return 0;
    }

    if (cmd === 'label') {
      const target = rest[0];
      const id = requiredId(rest[1], 'usage: orbit eval label item|pair <id> --label <value>');
      const tags = repeatedFlag(flags, 'tag', 'eval label');
      if (target === 'item') {
        const value = requiredFlag(flags, 'label', 'eval label item');
        if (!['useful', 'not_useful', 'unsure', 'skip', 'skipped'].includes(value)) {
          fail('eval label item: --label must be useful, not_useful, unsure or skip', 2);
        }
        print(await c.post(`/evaluation/items/${encodeURIComponent(id)}/labels`, {
          label: value, tags: tags.length ? tags : undefined,
          comment: textFlag(flags, 'comment', 'eval label item'),
          idempotencyKey: textFlag(flags, 'idempotency-key', 'eval label item'),
        }), flags); return 0;
      }
      if (target === 'pair') {
        // The grading surface only knows position. Prefer A/B are positions, not
        // identities; the server keeps the secret mapping.
        const choice = requiredFlag(flags, 'choice', 'eval label pair');
        const map = { left: 'prefer_left', a: 'prefer_left', right: 'prefer_right', b: 'prefer_right',
          equal: 'equal', neither: 'neither', unsure: 'unsure', skip: 'skip', skipped: 'skipped' };
        const label = map[String(choice).toLowerCase()];
        if (!label) fail('eval label pair: --choice must be left, right, equal, neither, unsure or skip', 2);
        print(await c.post(`/evaluation/pairs/${encodeURIComponent(id)}/labels`, {
          label, tags: tags.length ? tags : undefined,
          comment: textFlag(flags, 'comment', 'eval label pair'),
          idempotencyKey: textFlag(flags, 'idempotency-key', 'eval label pair'),
        }), flags); return 0;
      }
      fail('usage: orbit eval label item|pair <id> ...', 2);
    }

    if (cmd === 'export') {
      const help = 'usage: orbit eval export --batch <batch-id> [--split <split>] [--format json|jsonl|csv] [--dataset human-preference|diagnostic] [--justification <text>] [--include-behavioral] [--limit N] [--out <path>]';
      const batchId = textFlag(flags, 'batch', 'eval export');
      if (!batchId) fail(help, 2);
      const format = String(flags.format === true ? '' : flags.format || 'json').toLowerCase();
      if (!['json', 'jsonl', 'ndjson', 'csv'].includes(format)) fail('eval export: --format must be json, jsonl or csv', 2);
      if (flags.out !== undefined && (typeof flags.out !== 'string' || !flags.out.trim())) fail('eval export: --out needs a path', 2);
      const dataset = textFlag(flags, 'dataset', 'eval export');
      if (dataset && !['human-preference', 'diagnostic'].includes(dataset)) {
        fail('eval export: --dataset must be human-preference or diagnostic', 2);
      }
      const query = {
        batch_id: batchId, split: textFlag(flags, 'split', 'eval export'),
        dataset: dataset || undefined, justification: textFlag(flags, 'justification', 'eval export'),
        include_behavioral: flags['include-behavioral'] ? 1 : undefined,
        limit: textFlag(flags, 'limit', 'eval export'),
      };
      if (format === 'json') {
        const data = await c.get('/evaluation/export', { query });
        if (flags.out) { writeFileSync(flags.out.trim(), JSON.stringify(data, null, 2) + '\n'); console.error(`wrote ${flags.out.trim()}`); return 0; }
        print(data, flags); return 0;
      }
      const text = await c.raw('/evaluation/export', { query: { ...query, format } });
      if (flags.out) { writeFileSync(flags.out.trim(), text); console.error(`wrote ${flags.out.trim()}`); }
      else process.stdout.write(text);
      return 0;
    }

    fail(usage, 2);
  }

  if (group === 'watch') {
    const interval = Number(flags.interval || 2) * 1000;
    let last = '';
    for (;;) {
      const id = flags.object || rest[0];
      const data = id ? await c.get(`/artifacts/${encodeURIComponent(id)}`) : await c.get('/objects', { query: { limit: 20 } });
      const sig = JSON.stringify(id ? { n: data.currentNumber, a: data.activeRequest?.status, e: data.events?.length } : data.objects?.map((o) => [o.id, o.updatedAt]));
      if (sig !== last) { last = sig; console.log(JSON.stringify({ at: new Date().toISOString(), data })); }
      await sleep(interval);
    }
  }

  if (group === 'bridge') {
    if (cmd === 'status') {
      const q = await c.get('/agent/actions');
      const pending = q.requests?.length || 0;
      const { status = 'unknown' } = {}; // service state is adapter-specific
      console.log(JSON.stringify({ ok: true, pending, transport: 'poll', intervalSeconds: 2, service: 'orbit-artifact-bridge.service', state: status }, null, 2));
      return 0;
    }
    if (cmd === 'run') {
      const script = flags.script || join(homedir(), 'orbit-blog', 'poc', 'artifact-review', 'orbit-artifact-agent.mjs');
      const child = spawn(process.execPath, [script], { stdio: 'inherit', env: { ...process.env, ORBIT_BASE: cfg.baseUrl, ORBIT_ARTIFACT_BRIDGE_TOKEN: cfg.token } });
      child.on('exit', (code) => process.exit(code ?? 1));
      return 0;
    }
    fail(`unknown bridge command: ${cmd}`, 2);
  }

  fail(`unknown command: ${group} ${cmd || ''}`, 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    if (e.status === 401) {
      const src = loadConfig().tokenSource;
      fail(src === 'env ORBIT_TOKEN'
        ? 'unauthorized — this command used the token from the ORBIT_TOKEN environment variable, which overrides the token saved by orbit login. Unset it (unset ORBIT_TOKEN) or run orbit login again with the right token.'
        : 'unauthorized — check your token (orbit login)', 3);
    }
    if (e.code === 'conflict') {
      const current = e.data?.currentRevisionId;
      fail(`the artifact changed before this revision was written${current ? ` (current revision ${current})` : ''}; re-read it and retry — the current revision was left intact`, 1);
    }
    if (e.code === 'empty_content') {
      fail('the revision body is empty; the current revision is unchanged', 1);
    }
    if (e.code === 'artifact_identity_conflict') {
      fail('this Work session already owns a different artifact; use --intent separate to create a new deliverable', 1);
    }
    if (e.code === 'work_not_found') {
      fail(`not_found — no Work session "${e.data?.work_session_id || ''}" in this workspace; the upload was not written`, 5);
    }
    fail(e.message || String(e), 1);
  });
}
