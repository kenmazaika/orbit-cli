// orbit — universal CLI for the Orbit object API.
// Agent-agnostic: talks only to /api/v1. Bridge execution is an adapter.

import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const VERSION = '0.1.0';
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
    '  orbit object create|get|list|update|revisions|relations\n' +
    '  orbit artifact create|show|revisions|revise|feedback\n' +
    '  orbit dispatch publish <file>|list|show|revise|archive\n' +
    '  orbit article ...  (compatibility alias for dispatch)\n' +
    '  orbit inbox send|list|show|respond|close|submit\n' +
    '  orbit work list|show <id>\n' +
    '  orbit actions pending|claim|progress|complete|fail\n' +
    '  orbit eval status|batch|item|pair|resume|splits|pending|completed|label|export\n' +
    '  orbit watch [--object <id>] [--interval 2]\n' +
    '  orbit bridge run|status\n\nFlags: --json  --file  --stdin  --text');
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

async function main() {
  const { _, flags, unknown } = parse(process.argv.slice(2));
  // Help is resolved before config loading, client construction, payload building, or any
  // network call. `--help`/`-h` anywhere in the invocation is a pure read.
  if (flags.help) { printHelp(); return 0; }
  if (unknown.length) fail(`unknown option ${unknown[0]} (see: orbit --help)`, 2);
  const [rawGroup, cmd, ...rest] = _;
  const group = rawGroup === 'article' ? 'dispatch' : rawGroup;

  if (!group || group === 'help') { printHelp(); return 0; }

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

  if (group === 'resolve') {
    const usage = 'usage: orbit resolve <id>  (any copied Orbit id: object uuid, work_… , inbox item, artifact slug)';
    const id = requiredId(cmd, usage);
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
      const usage = 'usage: orbit inbox send --title <title> [--text <body>|--file <path>|--stdin] [--type message|decision] [--actions a,b] [--instruction <text>] [--details json]';
      const title = textFlag(flags, 'title', 'inbox send');
      if (flags.type !== undefined && (typeof flags.type !== 'string' || !flags.type.trim())) fail('inbox send --type must be message or decision', 2);
      const actions = [...repeatedFlag(flags, 'actions', 'inbox send'), ...repeatedFlag(flags, 'options', 'inbox send')];
      const type = (typeof flags.type === 'string' && flags.type.trim()) || (actions.length || flags.instruction ? 'decision' : 'message');
      if (!['message', 'decision'].includes(type)) fail('inbox send --type must be message or decision', 2);
      let details;
      if (flags.details !== undefined) {
        if (typeof flags.details !== 'string') fail('inbox send --details must be JSON', 2);
        try { details = JSON.parse(flags.details); } catch { fail('inbox send --details must be JSON', 2); }
      }
      const body = readContent(flags, { what: 'inbox message', required: false });
      // An item with no title, no body, no choices and no instruction is not an item.
      // Choices/instruction/details alone are a real decision request, so allow those.
      if (!title && !body.trim() && !actions.length && flags.instruction === undefined && details === undefined) fail(usage, 2);
      print(await c.post('/inbox', {
        type, title: title || body.slice(0, 80) || '(untitled)', body,
        summary: textFlag(flags, 'summary', 'inbox send'), details,
        choices: actions, instruction: flags.instruction === true ? '' : flags.instruction,
        externalId: textFlag(flags, 'id', 'inbox send'), source: textFlag(flags, 'source', 'inbox send') || 'cli',
      }), flags); return 0;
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
    fail(e.message || String(e), 1);
  });
}
