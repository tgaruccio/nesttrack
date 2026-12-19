// Nest Studio worker — projects, uploads (videos + photos), transcription, edit settings and rendering.
// The app signs in with Firebase; every request carries the Firebase ID token.
import { Container } from '@cloudflare/containers';
import { DurableObject } from 'cloudflare:workers';
import { autoKeep, buildSpec, defaultEdit, outputSeconds, LOOKS } from './edit.js';

// Cloudflare Containers rates (standard-3: 2 vCPU, 8 GiB, 16 GB disk), used to show what each job cost.
const RATE = { cpu: 0.00002, memGiB: 8, mem: 0.0000025, diskGB: 16, disk: 0.00000007 };
const PART = 10 * 1024 * 1024;               // upload part size the app uses (R2 needs >= 5 MB)

// ---------- the editing engine (container) ----------
export class Engine extends Container {
  defaultPort = 8080;
  sleepAfter = '10m';
}

// ---------- one per agent: their projects and their job queue ----------
// Each project is its own stored record ("p:<id>"), so one agent's many projects never hit a size limit.
export class AgentStudio extends DurableObject {
  async _get(k, d) { const v = await this.ctx.storage.get(k); return v === undefined ? d : v; }
  async _ids() {
    let ids = await this.ctx.storage.get('ids');
    if (ids === undefined) {                       // one-time move from the Phase 1 single record
      const old = await this.ctx.storage.get('projects') || {};
      ids = Object.keys(old);
      for (const id of ids) await this.ctx.storage.put('p:' + id, old[id]);
      await this.ctx.storage.put('ids', ids); await this.ctx.storage.delete('projects');
    }
    return ids;
  }
  async _p(pid) { await this._ids(); return (await this.ctx.storage.get('p:' + pid)) || null; }
  async _put(pr) { pr.updatedAt = Date.now(); await this.ctx.storage.put('p:' + pr.id, pr); }

  async init(uid) { if (!(await this.ctx.storage.get('uid'))) await this.ctx.storage.put('uid', uid); }

  async list() {
    const ids = await this._ids(); const out = [];
    for (const id of ids) {
      const x = await this.ctx.storage.get('p:' + id); if (!x) continue;
      out.push({ id: x.id, title: x.title, cardId: x.cardId || '', updatedAt: x.updatedAt, count: x.order.length,
        thumb: (x.media[x.order[0]] || {}).thumb || '', rendered: !!(x.render && x.render.status === 'ready') });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async create(title, cardId) {
    const ids = await this._ids();
    if (cardId) for (const id of ids) { const x = await this.ctx.storage.get('p:' + id); if (x && x.cardId === cardId) return x; }
    const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const pr = { id, title: String(title || 'Untitled video').slice(0, 120), cardId: String(cardId || '').slice(0, 80),
      createdAt: Date.now(), updatedAt: Date.now(), order: [], media: {} };
    pr.edit = defaultEdit(pr);
    await this._put(pr); ids.push(id); await this.ctx.storage.put('ids', ids);
    return pr;
  }

  async getProject(pid) { const pr = await this._p(pid); if (pr && !pr.edit) pr.edit = defaultEdit(pr); return pr; }

  async rename(pid, title) {
    const pr = await this._p(pid); if (!pr) return null;
    const was = pr.title;
    pr.title = String(title || '').slice(0, 120) || pr.title;
    if (pr.edit && (!pr.edit.headline || pr.edit.headline === was)) pr.edit.headline = pr.title;
    await this._put(pr); return pr;
  }

  async addMedia(pid, m) {
    const pr = await this._p(pid); if (!pr) return null;
    if (pr.order.length >= 40) return { error: 'A video can hold 40 clips and photos.' };
    const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const kind = m.kind === 'photo' ? 'photo' : 'video';
    pr.media[id] = { id, kind, name: String(m.name || '').slice(0, 120), size: Number(m.size) || 0,
      type: String(m.type || '').slice(0, 60), duration: Number(m.duration) || 0,
      thumb: typeof m.thumb === 'string' && m.thumb.length < 60000 ? m.thumb : '',
      photoSecs: kind === 'photo' ? 3 : 0, status: 'uploading', addedAt: Date.now() };
    pr.order.push(id);
    await this._put(pr);
    return pr.media[id];
  }

  async _enqueue(job) {
    const q = await this._get('queue', []);
    if (!q.some(j => j.type === job.type && j.pid === job.pid && j.mid === job.mid)) q.push(job);
    await this.ctx.storage.put('queue', q);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  async uploaded(pid, mid) {
    const pr = await this._p(pid); const m = pr && pr.media[mid]; if (!m) return null;
    if (m.kind === 'photo') m.status = 'ready';
    else m.status = 'queued';
    await this._put(pr);
    if (m.kind === 'video') await this._enqueue({ type: 'transcribe', pid, mid });
    return m;
  }

  async setOrder(pid, order) {
    const pr = await this._p(pid); if (!pr) return null;
    const keep = (order || []).filter(id => pr.media[id]);
    pr.order.forEach(id => { if (keep.indexOf(id) < 0) keep.push(id); });
    pr.order = keep; await this._put(pr); return pr;
  }

  // Edit settings: what the agent picked on the page, or what their AI saved.
  async saveEdit(pid, patch) {
    const pr = await this._p(pid); if (!pr) return null;
    const e = Object.assign(defaultEdit(pr), pr.edit || {});
    const P = patch || {};
    if (typeof P.instructions === 'string') e.instructions = P.instructions.slice(0, 2000);
    ['cutUms', 'captions', 'photosOver'].forEach(k => { if (typeof P[k] === 'boolean') e[k] = P[k]; });
    if (P.aspect === '9:16' || P.aspect === '16:9') e.aspect = P.aspect;
    if (LOOKS.indexOf(P.look) >= 0) e.look = P.look;
    if (typeof P.headline === 'string') e.headline = P.headline.slice(0, 90);
    if (P.perVideo && typeof P.perVideo === 'object') {
      e.perVideo = e.perVideo || {};
      for (const mid of Object.keys(P.perVideo)) {
        if (!pr.media[mid]) continue;
        const v = P.perVideo[mid] || {}, o = {};
        if (Array.isArray(v.keep)) o.keep = v.keep.filter(r => Array.isArray(r) && r.length === 2 && r[1] > r[0]).slice(0, 400).map(r => [+r[0], +r[1]]);
        if (typeof v.at === 'number') o.at = v.at;
        if (typeof v.dur === 'number') o.dur = Math.max(1, Math.min(10, v.dur));
        if (typeof v.skip === 'boolean') o.skip = v.skip;
        e.perVideo[mid] = Object.assign(e.perVideo[mid] || {}, o);
      }
    }
    if (P.resetCuts === true) e.perVideo = {};
    e.savedAt = Date.now(); e.savedBy = P.by === 'ai' ? 'ai' : 'you';
    pr.edit = e; await this._put(pr); return pr;
  }

  async startRender(pid) {
    const pr = await this._p(pid); if (!pr) return { error: 'Video not found.' };
    const vids = pr.order.map(i => pr.media[i]).filter(m => m && m.kind === 'video');
    if (!vids.length) return { error: 'Add at least one video first.' };
    if (vids.some(m => m.status !== 'ready')) return { error: 'Wait for every video to finish transcribing.' };
    pr.render = Object.assign({}, pr.render || {}, { status: 'queued', queuedAt: Date.now(), error: '' });
    await this._put(pr);
    await this._enqueue({ type: 'render', pid });
    return { project: pr };
  }

  async removeMedia(pid, mid) {
    const pr = await this._p(pid); if (!pr || !pr.media[mid]) return null;
    delete pr.media[mid]; pr.order = pr.order.filter(x => x !== mid);
    if (pr.edit && pr.edit.perVideo) delete pr.edit.perVideo[mid];
    await this._put(pr);
    const q = await this._get('queue', []); await this.ctx.storage.put('queue', q.filter(j => j.mid !== mid));
    return pr;
  }

  async removeProject(pid) {
    const pr = await this._p(pid); if (!pr) return null;
    await this.ctx.storage.delete('p:' + pid);
    const ids = (await this._ids()).filter(x => x !== pid); await this.ctx.storage.put('ids', ids);
    const q = await this._get('queue', []); await this.ctx.storage.put('queue', q.filter(j => j.pid !== pid));
    return pr;
  }

  async usage() {
    const month = new Date().toISOString().slice(0, 7);
    const u = await this._get('usage', { month, seconds: 0, jobs: 0, cost: 0 });
    return u.month === month ? u : { month, seconds: 0, jobs: 0, cost: 0 };
  }
  async _addCost(sec, cost) {
    const u = await this.usage();
    u.seconds += sec; u.jobs += 1; u.cost = Math.round((u.cost + cost) * 100000) / 100000;
    await this.ctx.storage.put('usage', u);
  }

  async _mark(pid, mid, patch) {
    const pr = await this._p(pid); const m = pr && pr.media[mid]; if (!m) return false;
    Object.assign(m, patch); await this._put(pr); return true;
  }
  async _markRender(pid, patch) {
    const pr = await this._p(pid); if (!pr) return false;
    pr.render = Object.assign({}, pr.render || {}, patch); await this._put(pr); return true;
  }

  async _transcribe(uid, job) {
    if (!(await this._mark(job.pid, job.mid, { status: 'transcribing', startedAt: Date.now() }))) return;
    const obj = await this.env.STUDIO.get(mediaKey(uid, job.pid, job.mid));
    if (!obj) throw new Error('The upload was not found.');
    const eng = engine(this.env, uid);
    const r = await eng.fetch(new Request('http://engine/transcribe?mid=' + job.mid, { method: 'POST', body: obj.body }));
    const j = await r.json().catch(() => ({ ok: false, error: 'The editing server did not answer.' }));
    if (!j.ok) throw new Error(j.error || 'Transcription failed.');
    await this.env.STUDIO.put(transcriptKey(uid, job.pid, job.mid), JSON.stringify({ words: j.words, duration: j.duration }),
      { httpMetadata: { contentType: 'application/json' } });
    const cost = jobCost(j);
    await this._mark(job.pid, job.mid, { status: 'ready', duration: j.duration || 0, words: (j.words || []).length,
      stats: { cpu: j.cpu, wall: j.wall, cost }, error: '' });
    await this._addCost(j.duration || 0, cost);
  }

  async _render(uid, job) {
    const pr = await this._p(job.pid); if (!pr) return;
    const edit = Object.assign(defaultEdit(pr), pr.edit || {});
    const tr = {};
    for (const mid of pr.order) {
      if (!pr.media[mid] || pr.media[mid].kind !== 'video') continue;
      const o = await this.env.STUDIO.get(transcriptKey(uid, pr.id, mid));
      tr[mid] = o ? await o.json() : { words: [], duration: pr.media[mid].duration };
    }
    const spec = buildSpec(pr, edit, tr);
    const est = outputSeconds(spec);
    await this._markRender(pr.id, { status: 'rendering', startedAt: Date.now(), est });
    const eng = engine(this.env, uid);
    for (const it of spec.items) {                 // make sure the engine has every file
      const h = await eng.fetch(new Request('http://engine/media/' + it.mid, { method: 'HEAD' }));
      if (h.status === 200) continue;
      const obj = await this.env.STUDIO.get(mediaKey(uid, pr.id, it.mid));
      if (!obj) throw new Error('A file is missing. Remove it and add it again.');
      const up = await eng.fetch(new Request('http://engine/media/' + it.mid, { method: 'POST', body: obj.body }));
      if (!up.ok) throw new Error('Could not hand a file to the editing server.');
    }
    const r = await eng.fetch(new Request('http://engine/render', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec) }));
    if ((r.headers.get('Content-Type') || '').indexOf('video/mp4') < 0) {
      const j = await r.json().catch(() => ({})); throw new Error(j.error || 'The video did not render.');
    }
    const len = parseInt(r.headers.get('Content-Length') || '0', 10);
    const stats = JSON.parse(r.headers.get('X-Stats') || '{}');
    const v = ((pr.render && pr.render.v) || 0) + 1;
    const key = renderKey(uid, pr.id);
    if (len > 0) {
      const { readable, writable } = new FixedLengthStream(len);
      const pipe = r.body.pipeTo(writable);
      await this.env.STUDIO.put(key, readable, { httpMetadata: { contentType: 'video/mp4' } });
      await pipe;
    } else {
      await this.env.STUDIO.put(key, await r.arrayBuffer(), { httpMetadata: { contentType: 'video/mp4' } });
    }
    const cost = jobCost(stats);
    await this._markRender(pr.id, { status: 'ready', doneAt: Date.now(), v, duration: stats.duration || est,
      bytes: stats.bytes || len, aspect: spec.aspect, look: spec.look, stats: { cpu: stats.cpu, wall: stats.wall, cost }, error: '' });
    const u = await this.usage(); u.cost = Math.round((u.cost + cost) * 100000) / 100000; u.renders = (u.renders || 0) + 1;
    await this.ctx.storage.put('usage', u);
  }

  // Works through the queue one job at a time.
  async alarm() {
    const q = await this._get('queue', []);
    const job = q.shift(); await this.ctx.storage.put('queue', q);
    if (job) {
      const uid = await this.ctx.storage.get('uid');
      const type = job.type || 'transcribe';
      try {
        if (type === 'render') await this._render(uid, job); else await this._transcribe(uid, job);
      } catch (e) {
        job.tries = (job.tries || 0) + 1;
        const msg = String(e.message || e).slice(0, 200);
        if (job.tries < 2) {
          if (type === 'render') await this._markRender(job.pid, { status: 'queued' }); else await this._mark(job.pid, job.mid, { status: 'queued' });
          const q2 = await this._get('queue', []); q2.push(job); await this.ctx.storage.put('queue', q2);
        } else if (type === 'render') await this._markRender(job.pid, { status: 'error', error: msg });
        else await this._mark(job.pid, job.mid, { status: 'error', error: msg });
      }
    }
    const left = await this._get('queue', []);
    if (left.length) await this.ctx.storage.setAlarm(Date.now() + 100);
  }
}

// The editing server for this agent. ENGINE_URL is only ever set when testing on a computer.
function engine(env, uid) {
  if (env.ENGINE_URL) return { fetch: (req) => fetch(new Request(env.ENGINE_URL + new URL(req.url).pathname + new URL(req.url).search, req)) };
  return env.ENGINE.getByName('engine-' + uid);
}

function jobCost(j) {
  const c = (j.cpu || 0) * RATE.cpu + (j.wall || 0) * RATE.memGiB * RATE.mem + (j.wall || 0) * RATE.diskGB * RATE.disk;
  return Math.round(c * 100000) / 100000;
}
function renderKey(uid, pid) { return 'r/' + uid + '/' + pid + '/video.mp4'; }

function mediaKey(uid, pid, mid) { return 'm/' + uid + '/' + pid + '/' + mid; }
function transcriptKey(uid, pid, mid) { return 't/' + uid + '/' + pid + '/' + mid + '.json'; }

// ---------- Firebase sign-in check ----------
let _jwks = null, _jwksAt = 0;
async function googleKeys() {
  if (_jwks && Date.now() - _jwksAt < 3600e3) return _jwks;
  const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  _jwks = (await r.json()).keys || []; _jwksAt = Date.now(); return _jwks;
}
function b64u(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
async function verifyToken(tok, env) {
  const parts = String(tok || '').split('.'); if (parts.length !== 3) return null;
  let head, body;
  try { head = JSON.parse(new TextDecoder().decode(b64u(parts[0]))); body = JSON.parse(new TextDecoder().decode(b64u(parts[1]))); } catch (e) { return null; }
  if (head.alg !== 'RS256') return null;
  const now = Date.now() / 1000;
  if (body.aud !== env.FIREBASE_PROJECT || body.iss !== 'https://securetoken.google.com/' + env.FIREBASE_PROJECT) return null;
  if (!(body.exp > now) || !(body.iat < now + 300) || !body.sub) return null;
  const jwk = (await googleKeys()).find(k => k.kid === head.kid); if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  return ok ? { uid: body.sub, email: String(body.email || '').toLowerCase() } : null;
}

async function sameSecret(a, b) {
  const enc = new TextEncoder(), x = await crypto.subtle.digest('SHA-256', enc.encode(String(a))), y = await crypto.subtle.digest('SHA-256', enc.encode(String(b)));
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]; return d === 0;
}

// ---------- HTTP ----------
function cors(req, env) {
  const o = req.headers.get('Origin') || '';
  const allow = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return {
    'Access-Control-Allow-Origin': allow.indexOf(o) >= 0 ? o : (allow[0] || '*'),
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400', 'Vary': 'Origin'
  };
}

export default {
  async fetch(req, env) {
    const h = cors(req, env);
    const out = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { ...h, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: h });
    const u = new URL(req.url); const path = u.pathname.replace(/\/+$/, '');
    if (path === '/v1/health') return out({ ok: true, app: 'nest-studio', phase: 1 });
    if (!path.startsWith('/v1/')) return out({ ok: false, error: 'Not found.' }, 404);

    // The main NestTrack worker (for the agent's AI) proves itself with the shared STUDIO_KEY and says who.
    const proxy = !!(env.STUDIO_KEY && req.headers.get('X-Studio-Key') && await sameSecret(req.headers.get('X-Studio-Key'), env.STUDIO_KEY));
    const who = env.DEV_UID ? { uid: env.DEV_UID, email: env.DEV_EMAIL || '' }   // local testing only
      : proxy ? { uid: String(req.headers.get('X-Studio-Uid') || ''), email: '' }
      : await verifyToken((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), env);
    if (!who || !/^[A-Za-z0-9_-]{6,128}$/.test(who.uid)) return out({ ok: false, error: 'Please sign in again.' }, 401);
    const uid = who.uid;
    const allowed = String(env.STUDIO_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (!proxy && allowed.indexOf(who.email) < 0) return out({ ok: false, error: 'Nest Studio is not switched on for your account yet.' }, 403);

    const ag = env.AGENT.getByName(uid); await ag.init(uid);
    const seg = path.split('/').slice(2);        // after /v1
    const body = (req.method === 'POST' || req.method === 'DELETE') && (req.headers.get('Content-Type') || '').indexOf('json') >= 0
      ? await req.json().catch(() => ({})) : {};
    try {
      if (seg[0] === 'usage') return out({ ok: true, usage: await ag.usage() });
      if (seg[0] !== 'projects') return out({ ok: false, error: 'Not found.' }, 404);
      if (seg.length === 1 && req.method === 'GET') return out({ ok: true, projects: await ag.list() });
      if (seg.length === 1 && req.method === 'POST') return out({ ok: true, project: await ag.create(body.title, body.cardId) });

      const pid = seg[1];
      if (seg.length === 2 && req.method === 'GET') {
        const pr = await ag.getProject(pid); return pr ? out({ ok: true, project: pr, usage: await ag.usage() }) : out({ ok: false, error: 'Project not found.' }, 404);
      }
      if (seg.length === 2 && req.method === 'POST') { const pr = await ag.rename(pid, body.title); return pr ? out({ ok: true, project: pr }) : out({ ok: false, error: 'Project not found.' }, 404); }
      if (seg.length === 2 && req.method === 'DELETE') {
        const pr = await ag.removeProject(pid); if (!pr) return out({ ok: false, error: 'Project not found.' }, 404);
        const keys = pr.order.flatMap(mid => [mediaKey(uid, pid, mid), transcriptKey(uid, pid, mid)]).concat([renderKey(uid, pid)]);
        if (keys.length) await env.STUDIO.delete(keys);
        return out({ ok: true });
      }
      if (seg[2] === 'order' && req.method === 'POST') return out({ ok: true, project: await ag.setOrder(pid, body.order) });
      if (seg[2] === 'edit' && req.method === 'POST') {
        const pr = await ag.saveEdit(pid, body); return pr ? out({ ok: true, project: pr }) : out({ ok: false, error: 'Video not found.' }, 404);
      }
      if (seg[2] === 'render' && seg.length === 3 && req.method === 'POST') {
        const r = await ag.startRender(pid); return r.error ? out({ ok: false, error: r.error }, 400) : out({ ok: true, project: r.project });
      }
      if (seg[2] === 'render' && seg[3] === 'file' && req.method === 'GET') {
        const o = await env.STUDIO.get(renderKey(uid, pid));
        if (!o) return out({ ok: false, error: 'Not rendered yet.' }, 404);
        return new Response(o.body, { headers: { ...h, 'Content-Type': 'video/mp4', 'Content-Length': String(o.size), 'Cache-Control': 'private, no-store' } });
      }
      if (seg[2] === 'transcripts' && req.method === 'GET') {
        const pr = await ag.getProject(pid); if (!pr) return out({ ok: false, error: 'Video not found.' }, 404);
        const t = {};
        for (const mid of pr.order) { const m = pr.media[mid]; if (!m || m.kind !== 'video' || m.status !== 'ready') continue;
          const o = await env.STUDIO.get(transcriptKey(uid, pid, mid)); if (o) t[mid] = await o.json(); }
        return out({ ok: true, transcripts: t, autoKeep: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, autoKeep(v.words || [], v.duration, (pr.edit || {}).cutUms !== false)])) });
      }

      if (seg[2] === 'media') {
        // start an upload
        if (seg.length === 3 && req.method === 'POST') {
          const m = await ag.addMedia(pid, body); if (!m) return out({ ok: false, error: 'Project not found.' }, 404);
          if (m.error) return out({ ok: false, error: m.error }, 400);
          const mp = await env.STUDIO.createMultipartUpload(mediaKey(uid, pid, m.id), { httpMetadata: { contentType: m.type || 'application/octet-stream' } });
          return out({ ok: true, media: m, uploadId: mp.uploadId, partSize: PART });
        }
        const mid = seg[3];
        if (seg[4] === 'part' && req.method === 'PUT') {
          const n = parseInt(u.searchParams.get('n'), 10), up = u.searchParams.get('uploadId');
          if (!(n >= 1 && n <= 10000) || !up) return out({ ok: false, error: 'Bad upload part.' }, 400);
          const mp = env.STUDIO.resumeMultipartUpload(mediaKey(uid, pid, mid), up);
          const part = await mp.uploadPart(n, req.body);
          return out({ ok: true, part: { partNumber: part.partNumber, etag: part.etag } });
        }
        if (seg[4] === 'complete' && req.method === 'POST') {
          const mp = env.STUDIO.resumeMultipartUpload(mediaKey(uid, pid, mid), body.uploadId);
          await mp.complete((body.parts || []).map(p => ({ partNumber: p.partNumber, etag: p.etag })));
          return out({ ok: true, media: await ag.uploaded(pid, mid) });
        }
        if (seg[4] === 'transcript' && req.method === 'GET') {
          const o = await env.STUDIO.get(transcriptKey(uid, pid, mid));
          return o ? new Response(o.body, { headers: { ...h, 'Content-Type': 'application/json' } }) : out({ ok: false, error: 'Not ready yet.' }, 404);
        }
        if (seg.length === 4 && req.method === 'DELETE') {
          const pr = await ag.removeMedia(pid, mid); if (!pr) return out({ ok: false, error: 'Not found.' }, 404);
          await env.STUDIO.delete([mediaKey(uid, pid, mid), transcriptKey(uid, pid, mid)]);
          return out({ ok: true, project: pr });
        }
      }
      return out({ ok: false, error: 'Not found.' }, 404);
    } catch (e) {
      return out({ ok: false, error: String(e.message || e).slice(0, 200) }, 500);
    }
  }
};
