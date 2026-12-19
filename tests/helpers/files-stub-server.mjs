// In-memory stand-in for the Orbit files API (/api/v1/files, /folders) — enough of the
// ARCHITECTURE.md §4 contract to exercise the CLI over real HTTP. It is NOT the real
// worker: tests that need the real handler run against ~/orbit-cloud/orbit (see the
// sprint evidence), while this stub keeps `npm test` self-contained and fast.
//
// argv: <portFile> <logFile> <seedFile>
// Logs one JSON line per request: { method, url, contentType, body }.
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [portFile, logFile, seedFile] = process.argv.slice(2);
const seed = JSON.parse(readFileSync(seedFile, 'utf8'));
const NOW = '2026-12-18T12:00:00.000Z';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const hex = (n) => n.toString(16).padStart(16, '0');

let seq = 0;
const nextId = (prefix) => `${prefix}_${hex(++seq)}`;

const folders = new Map();
const files = new Map();

function folderPath(id) {
  const parts = [];
  let cur = id ? folders.get(id) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parent_id ? folders.get(cur.parent_id) : null;
  }
  return parts.length ? `/${parts.join('/')}` : '';
}

function fileView(f) {
  return {
    id: f.id, kind: 'file', filename: f.filename, folder_id: f.folder_id,
    path: `${folderPath(f.folder_id)}/${f.filename}`,
    mime: f.mime, file_kind: f.file_kind, text: f.text, size: f.size,
    content_hash: f.content_hash, etag: `"${f.content_hash}"`,
    current_version_id: f.current_version_id, current_version: f.current_version,
    // Local-first (ARCHITECTURE §6): metadata + stable id stay after expiry.
    retention_class: f.retention_class || (f.text ? 'authored' : 'temp'),
    expires_at: f.expires_at || null,
    retention_state: f.expired ? 'expired' : 'active',
    content_available: !f.expired,
    artifact_id: null, position: 0, created_at: f.created_at, updated_at: f.updated_at,
    state: f.state || 'active', durable: Boolean(f.durable),
    ...(f.durable_at ? { durable_at: f.durable_at } : {}),
  };
}

function folderView(f) {
  const kids = [...folders.values()].filter((x) => x.parent_id === f.id);
  let totalFolders = 0;
  let totalFiles = [...files.values()].filter((x) => x.folder_id === f.id).length;
  const walk = (id) => {
    for (const c of folders.values()) {
      if (c.parent_id !== id) continue;
      totalFolders += 1;
      totalFiles += [...files.values()].filter((x) => x.folder_id === c.id).length;
      walk(c.id);
    }
  };
  walk(f.id);
  return {
    id: f.id, kind: 'folder', name: f.name, parent_id: f.parent_id, position: 0,
    artifact_id: null, path: folderPath(f.id), file_count: totalFiles,
    folder_count: kids.length, updated_at: f.updated_at, created_at: f.created_at,
  };
}

function versionView(v) {
  return {
    id: v.id, version: v.version, content_hash: v.content_hash, size: v.size,
    mime: v.mime, text: v.text, source: v.source, actor: v.actor,
    base_version_id: v.base_version_id || null, created_at: v.created_at,
  };
}

function versionId(seedId) { return seedId || nextId('fver'); }

for (const f of seed.folders || []) {
  folders.set(f.id, {
    id: f.id, name: f.name, parent_id: f.parent_id ?? null,
    created_at: NOW, updated_at: NOW,
  });
  const m = /^fld_([0-9a-f]+)$/.exec(f.id);
  if (m) seq = Math.max(seq, parseInt(m[1], 16));
}

for (const f of seed.files || []) {
  const text = f.text !== false;
  const bytes = Buffer.from(f.content ?? '');
  const vId = versionId(f.version_id);
  const m = /^(?:fver|file)_([0-9a-f]+)$/.exec(f.id);
  if (m) seq = Math.max(seq, parseInt(m[1], 16));
  const version = {
    id: vId, version: f.version || 1, content_hash: sha(bytes), size: bytes.length,
    mime: f.mime || 'application/octet-stream', text, source: 'upload', actor: 'ken',
    base_version_id: null, created_at: NOW, content: text ? bytes.toString('utf8') : undefined,
  };
  files.set(f.id, {
    id: f.id, filename: f.filename, folder_id: f.folder_id ?? null,
    mime: version.mime, file_kind: f.file_kind || 'text', text,
    size: bytes.length, content_hash: version.content_hash,
    current_version_id: vId, current_version: version.version,
    retention_class: f.retention_class || (text ? 'authored' : 'temp'),
    expires_at: f.expires_at ?? (text ? null : '2026-12-25T12:00:00.000Z'),
    expired: Boolean(f.expired),
    created_at: NOW, updated_at: NOW,
    bytes, versions: [version],
    // Durable-retrieval test hooks: the next N content reads answer 202 rehydrating.
    rehydratePolls: Number(f.rehydrate_polls || 0),
    state: f.state, durable: f.durable, durable_at: f.durable_at,
  });
}

function addVersion(f, bytes, { mime, source, baseVersionId, text }) {
  const hash = sha(bytes);
  const wasExpired = Boolean(f.expired);
  if (!wasExpired && hash === f.content_hash) {
    const cur = f.versions.find((v) => v.id === f.current_version_id);
    return { duplicate: true, version: cur, file: f };
  }
  const version = {
    id: nextId('fver'), version: f.current_version + 1, content_hash: hash, size: bytes.length,
    mime: mime || f.mime, text: text ?? f.text, source: source || 'edit', actor: 'agent',
    base_version_id: baseVersionId || null, created_at: NOW,
    content: (text ?? f.text) ? bytes.toString('utf8') : undefined,
  };
  f.versions.push(version);
  f.current_version = version.version;
  f.current_version_id = version.id;
  f.content_hash = hash;
  f.size = bytes.length;
  if (mime) f.mime = mime;
  f.bytes = bytes;
  if (wasExpired) {
    // Rehydration: availability is back, same id, fresh temp expiry.
    f.expired = false;
    f.retention_class = 'temp';
    f.expires_at = '2026-12-25T12:00:00.000Z';
  }
  return { duplicate: false, version, file: f };
}

function json(res, status, body, extra = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(body));
}
const err = (res, status, code, extra = {}) => json(res, status, { error: code, ...extra });

function readRaw(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function isTaken(folderId, name, exceptId = null) {
  const lower = String(name).toLowerCase();
  for (const f of folders.values()) if (f.id !== exceptId && f.parent_id === (folderId ?? null) && f.name.toLowerCase() === lower) return true;
  for (const f of files.values()) if (f.id !== exceptId && f.folder_id === (folderId ?? null) && f.filename.toLowerCase() === lower) return true;
  return false;
}

function resolveRoot(folderId) {
  if (!folderId || folderId === 'root') {
    return {
      folder: null,
      folders: [...folders.values()].filter((f) => f.parent_id === null).map(folderView),
      files: [...files.values()].filter((f) => f.folder_id === null).map(fileView),
    };
  }
  const folder = folders.get(folderId);
  if (!folder) return null;
  return {
    folder,
    folders: [...folders.values()].filter((f) => f.parent_id === folderId).map(folderView),
    files: [...files.values()].filter((f) => f.folder_id === folderId).map(fileView),
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = url.pathname.replace(/^\/api\/v1/, '');
  const method = req.method.toUpperCase();
  const raw = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRaw(req);
  const contentType = String(req.headers['content-type'] || '');
  let logged = null;
  if (method !== 'GET') {
    logged = { method, url: url.pathname + url.search, contentType };
    if (contentType.includes('application/json')) { try { logged.body = JSON.parse(raw.toString('utf8')); } catch { logged.body = null; } }
    else if (contentType.includes('multipart/form-data')) {
      try {
        const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
        logged.body = { folder_id: form.get('folder_id'), filename: form.get('filename'), work_session_id: form.get('work_session_id'), file: { name: form.get('file')?.name, size: form.get('file')?.size, type: form.get('file')?.type } };
      } catch (e) { logged.body = { parse_error: String(e) }; }
    }
    appendFileSync(logFile, JSON.stringify(logged) + '\n');
  }

  // ---- resolve
  if (route === '/files/resolve' && method === 'GET') {
    const ref = String(url.searchParams.get('ref') || '').trim();
    const kind = url.searchParams.get('kind');
    const matches = [];
    for (const f of folders.values()) {
      const p = folderPath(f.id);
      if (kind === 'file') continue;
      if (f.id === ref || f.name.toLowerCase() === ref.toLowerCase() || ref.toLowerCase() === p.toLowerCase()) {
        matches.push({ kind: 'folder', id: f.id, path: p, folder: folderView(f) });
      }
    }
    for (const f of files.values()) {
      const v = fileView(f);
      if (kind === 'folder') continue;
      if (f.id === ref || f.filename.toLowerCase() === ref.toLowerCase() || v.path.toLowerCase() === ref.toLowerCase()) {
        matches.push({ kind: 'file', id: f.id, path: v.path, file: v });
      }
    }
    if (!matches.length) return err(res, 404, ref.startsWith('fld_') ? 'not_found' : 'not_found');
    if (matches.length > 1) {
      return err(res, 409, 'ambiguous', { candidates: matches.map((m) => ({ id: m.id, kind: m.kind, path: m.path })) });
    }
    const m = matches[0];
    return json(res, 200, m.kind === 'folder'
      ? { kind: 'folder', id: m.id, folder: m.folder, path: m.path }
      : { kind: 'file', id: m.id, file: m.file, path: m.path });
  }

  // ---- folders
  if (route === '/folders' && method === 'POST') {
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const parentId = body.parent_id ?? null;
    if (!String(body.name || '').trim()) return err(res, 400, 'invalid_name');
    if (parentId && !folders.has(parentId)) return err(res, 404, 'parent_not_found');
    if (isTaken(parentId, body.name)) return err(res, 409, 'name_taken');
    const f = { id: nextId('fld'), name: String(body.name), parent_id: parentId, created_at: NOW, updated_at: NOW };
    folders.set(f.id, f);
    return json(res, 201, { folder: folderView(f) });
  }
  const folderOne = route.match(/^\/folders\/([^/]+)$/);
  if (folderOne) {
    const id = decodeURIComponent(folderOne[1]);
    const folder = folders.get(id);
    if (!folder) return err(res, 404, 'not_found');
    if (method === 'GET') {
      const path = [];
      let cur = folder;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        path.unshift({ id: cur.id, name: cur.name });
        cur = cur.parent_id ? folders.get(cur.parent_id) : null;
      }
      const r = resolveRoot(id);
      return json(res, 200, { folder: folderView(folder), path, folders: r.folders, files: r.files, artifact: null });
    }
    if (method === 'PATCH') {
      const body = JSON.parse(raw.toString('utf8') || '{}');
      if (body.name !== undefined) folder.name = String(body.name);
      if (body.parent_id !== undefined) folder.parent_id = body.parent_id;
      folder.updated_at = NOW;
      return json(res, 200, { folder: folderView(folder) });
    }
    if (method === 'DELETE') {
      const recursive = url.searchParams.get('recursive') === '1' || url.searchParams.get('recursive') === 'true';
      const subFolders = [];
      const walk = (fid) => {
        for (const c of [...folders.values()]) {
          if (c.parent_id === fid) { subFolders.push(c.id); walk(c.id); }
        }
      };
      walk(id);
      const ownFiles = [...files.values()].filter((f) => f.folder_id === id || subFolders.includes(f.folder_id));
      if (!recursive && (subFolders.length || ownFiles.length)) return err(res, 409, 'not_empty');
      for (const f of ownFiles) files.delete(f.id);
      for (const fid of subFolders.reverse()) folders.delete(fid);
      folders.delete(id);
      return json(res, 200, { ok: true, deleted_files: ownFiles.length, deleted_folders: subFolders.length + 1 });
    }
  }
  const folderTree = route.match(/^\/folders\/([^/]+)\/tree$/);
  if (folderTree && method === 'GET') {
    const id = decodeURIComponent(folderTree[1]);
    const folder = folders.get(id);
    if (!folder) return err(res, 404, 'not_found');
    const outFolders = [];
    const outFiles = [];
    const walk = (fid, rel) => {
      for (const f of files.values()) {
        if (f.folder_id !== fid) continue;
        outFiles.push({
          path: rel ? `${rel}/${f.filename}` : f.filename, file_id: f.id,
          version_id: f.current_version_id, content_hash: f.content_hash,
          size: f.size, mime: f.mime, file_kind: f.file_kind, updated_at: f.updated_at,
        });
      }
      for (const c of folders.values()) {
        if (c.parent_id !== fid) continue;
        const sub = rel ? `${rel}/${c.name}` : c.name;
        outFolders.push({ id: c.id, path: sub });
        walk(c.id, sub);
      }
    };
    walk(id, '');
    outFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    outFolders.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const maxDepth = Math.min(Math.max(Number(url.searchParams.get('max_depth') || 12) || 12, 1), 12);
    const truncated = outFolders.some((f) => f.path.split('/').length > maxDepth);
    return json(res, 200, {
      folder: { id: folder.id, name: folder.name, path: folderPath(folder.id) },
      folders: outFolders, files: outFiles, truncated,
    });
  }
  const folderZip = route.match(/^\/folders\/([^/]+)\/zip$/);
  if (folderZip && method === 'GET') {
    const folder = folders.get(decodeURIComponent(folderZip[1]));
    if (!folder) return err(res, 404, 'not_found');
    // Any file still rehydrating anywhere under this folder → 202 with the file ids.
    const subFolderIds = new Set([folder.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of folders.values()) {
        if (c.parent_id && subFolderIds.has(c.parent_id) && !subFolderIds.has(c.id)) {
          subFolderIds.add(c.id); grew = true;
        }
      }
    }
    const pending = [...files.values()].filter((f) => subFolderIds.has(f.folder_id) && f.rehydratePolls > 0);
    if (pending.length) {
      return json(res, 202, {
        error: 'rehydrating', state: 'rehydrating',
        files: pending.map((f) => ({ file_id: f.id, state: 'rehydrating' })), retry_after_ms: 50,
      }, { 'retry-after': '1' });
    }
    const body = Buffer.from(`PKZIP:${folder.name}`);
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(body.length) });
    return res.end(body);
  }

  // ---- files collection
  if (route === '/files' && method === 'GET') {
    const folderParam = url.searchParams.get('folder_id');
    const r = resolveRoot(folderParam);
    if (!r) return err(res, 404, 'folder_not_found');
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50) || 50, 1), 100);
    return json(res, 200, {
      folder: r.folder ? folderView(r.folder) : null, path: [], folders: r.folders, files: r.files,
      limit, offset: 0, total: r.folders.length + r.files.length, next_offset: null,
    });
  }
  if (route === '/files' && method === 'POST') {
    let folderId; let filename; let content; let mime; let text; let bytes; let workSession = null;
    if (contentType.includes('multipart/form-data')) {
      let form;
      try { form = await new Response(raw, { headers: { 'content-type': contentType } }).formData(); }
      catch { return err(res, 400, 'bad_request'); }
      const part = form.get('file');
      if (!part || typeof part === 'string') return err(res, 400, 'bad_request');
      const field = form.get('folder_id');
      folderId = field === null || field === '' || field === 'root' ? null : String(field);
      filename = form.get('filename') ? String(form.get('filename')) : String(part.name || '');
      bytes = Buffer.from(await part.arrayBuffer());
      mime = part.type || 'application/octet-stream';
      text = false;
      workSession = form.get('work_session_id') ? String(form.get('work_session_id')) : null;
    } else {
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return err(res, 400, 'bad_json'); }
      folderId = body.folder_id === null || body.folder_id === '' || body.folder_id === undefined || body.folder_id === 'root' ? null : body.folder_id;
      filename = body.filename;
      bytes = Buffer.from(String(body.content ?? ''), 'utf8');
      mime = body.mime || 'text/plain';
      content = body.content;
      text = true;
      workSession = body.work_session_id ? String(body.work_session_id) : null;
    }
    if (folderId && !folders.has(folderId)) return err(res, 404, 'folder_not_found');
    if (workSession && workSession === 'work_0000000000000000') {
      return err(res, 404, 'work_not_found', { work_session_id: workSession });
    }
    if (!filename) return err(res, 400, 'invalid_name');
    if (isTaken(folderId, filename)) return err(res, 409, 'name_taken');
    const f = {
      id: nextId('file'), filename, folder_id: folderId, mime,
      file_kind: text ? (filename.endsWith('.md') ? 'markdown' : 'text') : (mime.startsWith('image/') ? 'image' : 'binary'),
      text, size: 0, content_hash: '', current_version_id: '', current_version: 0,
      created_at: NOW, updated_at: NOW, bytes, versions: [],
    };
    const { version, file: after } = addVersion(f, bytes, { mime, source: 'upload', text });
    files.set(f.id, after);
    // C05B upload-time disclosure: pending-transfer terms (temp binaries only).
    const pending = {
      pending_expires_at: text ? null : new Date(Date.parse(NOW) + 30 * 86400 * 1000).toISOString(),
      max_days: 30,
      warn_days: 7,
      policy: 'Orbit Files keeps a file until your agent saves a confirmed local copy. If no agent confirms it within 30 days, the file is removed. Connect your agent, or download the file to keep it.',
    };
    return json(res, 201, { file: fileView(after), version: versionView(version), ...(workSession ? { work_session_id: workSession } : {}), pending });
  }

  const fileOne = route.match(/^\/files\/([^/]+)$/);
  if (fileOne) {
    const id = decodeURIComponent(fileOne[1]);
    const f = files.get(id);
    if (!f) return err(res, 404, 'not_found');
    if (method === 'GET') return json(res, 200, { file: fileView(f) });
    if (method === 'PATCH') {
      const body = JSON.parse(raw.toString('utf8') || '{}');
      if (body.filename !== undefined) f.filename = String(body.filename);
      if (body.folder_id !== undefined) f.folder_id = body.folder_id;
      f.updated_at = NOW;
      return json(res, 200, { file: fileView(f) });
    }
    if (method === 'DELETE') { files.delete(id); return json(res, 200, { ok: true, id }); }
  }

  const fileContentStatus = route.match(/^\/files\/([^/]+)\/content-status$/);
  if (fileContentStatus && method === 'GET') {
    const f = files.get(decodeURIComponent(fileContentStatus[1]));
    if (!f) return err(res, 404, 'not_found');
    let state = 'active';
    if (f.rehydratePolls > 0) {
      f.rehydratePolls -= 1;
      state = f.rehydratePolls > 0 ? 'rehydrating' : 'active';
    }
    if (f.state === 'deleted') state = 'deleted';
    return json(res, 200, {
      file_id: f.id, version_id: f.current_version_id, state,
      content_available: state === 'active',
      expires_at: f.expires_at || null,
      durable: { attested: true, attested_at: NOW, bytes: f.size, sha256: f.content_hash },
      job: f.rehydratePolls > 0 ? { id: 'fjob_stub', state: 'pending', attempts: 0 } : null,
      retry_after_ms: 50, bridge_last_seen_at: NOW, unavailable_reason: null,
    });
  }

  const fileContent = route.match(/^\/files\/([^/]+)\/content$/);
  if (fileContent) {
    const id = decodeURIComponent(fileContent[1]);
    const f = files.get(id);
    if (!f) return err(res, 404, 'not_found');
    if (method === 'GET') {
      if (f.expired) {
        return json(res, 410, {
          error: 'file_expired', state: 'expired', file_id: f.id, expires_at: f.expires_at || null,
          can_reupload: true,
          file: { id: f.id, filename: f.filename, size: f.size, mime: f.mime, retention_class: f.retention_class, expires_at: f.expires_at || null },
        });
      }
      const versionParam = url.searchParams.get('version');
      const version = versionParam ? f.versions.find((v) => v.id === versionParam) : f.versions.find((v) => v.id === f.current_version_id);
      if (!version) return err(res, 404, 'not_found');
      if (f.rehydratePolls > 0) {
        return json(res, 202, {
          error: 'rehydrating', state: 'rehydrating', file_id: f.id,
          version_id: version.id, job_id: 'fjob_stub', retry_after_ms: 50,
        }, { 'retry-after': '1' });
      }
      let body;
      if (version.id === f.current_version_id) body = f.bytes;
      else if (version.content !== undefined) body = Buffer.from(version.content, 'utf8');
      else return err(res, 404, 'not_found');
      res.writeHead(200, {
        'content-type': version.text ? 'text/plain; charset=utf-8' : version.mime,
        etag: `"${version.content_hash}"`, 'x-content-type-options': 'nosniff',
      });
      return res.end(body);
    }
    if (method === 'PUT') {
      const base = url.searchParams.get('base_version_id') || null;
      if (!base && !req.headers['if-match']) return err(res, 428, 'precondition_required');
      const expected = base || String(req.headers['if-match'] || '').replace(/^"|"$/g, '');
      if (expected !== f.current_version_id && expected !== f.content_hash) {
        return err(res, 409, 'conflict', { current_version_id: f.current_version_id, current_content_hash: f.content_hash });
      }
      if (f.text) return err(res, 415, 'is_text');
      const mime = contentType || 'application/octet-stream';
      const { duplicate, version, file } = addVersion(f, raw, { mime, source: url.searchParams.get('source') || 'edit', baseVersionId: base, text: false });
      return json(res, 200, { file: fileView(file), version: versionView(version), duplicate });
    }
  }

  const fileRehydrate = route.match(/^\/files\/([^/]+)\/rehydrate$/);
  if (fileRehydrate && method === 'POST') {
    const f = files.get(decodeURIComponent(fileRehydrate[1]));
    if (!f) return err(res, 404, 'not_found');
    if (!f.expired) return err(res, 409, 'not_expired', { retention_state: 'active', content_available: true, current_version_id: f.current_version_id });
    let form;
    try { form = await new Response(raw, { headers: { 'content-type': contentType } }).formData(); }
    catch { return err(res, 400, 'bad_request'); }
    const part = form.get('file');
    if (!part || typeof part === 'string') return err(res, 400, 'bad_request');
    const bytes = Buffer.from(await part.arrayBuffer());
    if (!bytes.length) return err(res, 400, 'empty_file');
    const { version, file } = addVersion(f, bytes, { mime: part.type || f.mime, source: url.searchParams.get('source') || 'edit', baseVersionId: f.current_version_id, text: false });
    return json(res, 200, { file: fileView(file), version: versionView(version), duplicate: false, rehydrated: true });
  }

  const fileMarkdown = route.match(/^\/files\/([^/]+)\/markdown$/);
  if (fileMarkdown && method === 'PUT') {
    const f = files.get(decodeURIComponent(fileMarkdown[1]));
    if (!f) return err(res, 404, 'not_found');
    if (!f.text) return err(res, 415, 'not_text');
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const base = body.base_version_id || url.searchParams.get('base_version_id') || null;
    if (!base && !req.headers['if-match']) return err(res, 428, 'precondition_required');
    if (base && base !== f.current_version_id) {
      return err(res, 409, 'conflict', {
        current_version_id: f.current_version_id, current_content_hash: f.content_hash,
        current_content: f.versions.find((v) => v.id === f.current_version_id)?.content ?? '',
      });
    }
    const { duplicate, version, file } = addVersion(f, Buffer.from(String(body.content ?? ''), 'utf8'), {
      mime: f.mime, source: body.source || 'edit', baseVersionId: base,
    });
    return json(res, 200, { file: fileView(file), version: versionView(version), duplicate });
  }

  const fileRevs = route.match(/^\/files\/([^/]+)\/revisions$/);
  if (fileRevs && method === 'GET') {
    const f = files.get(decodeURIComponent(fileRevs[1]));
    if (!f) return err(res, 404, 'not_found');
    const revisions = [...f.versions].reverse().map(versionView);
    return json(res, 200, { revisions, limit: 50, offset: 0, total: revisions.length });
  }
  const fileRevOne = route.match(/^\/files\/([^/]+)\/revisions\/([^/]+)$/);
  if (fileRevOne && method === 'GET') {
    const f = files.get(decodeURIComponent(fileRevOne[1]));
    if (!f) return err(res, 404, 'not_found');
    const version = f.versions.find((v) => v.id === decodeURIComponent(fileRevOne[2]));
    if (!version) return err(res, 404, 'not_found');
    const wantContent = url.searchParams.get('content') === '1';
    return json(res, 200, { version: versionView(version), ...(wantContent && version.text ? { content: version.content ?? '' } : {}) });
  }

  return err(res, 404, 'not_found');
});

server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
