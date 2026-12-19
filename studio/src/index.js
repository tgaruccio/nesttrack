// Nest Studio worker — Phase 1: projects, uploads (videos + photos), transcription.
// The app signs in with Firebase; every request carries the Firebase ID token.
import { Container } from '@cloudflare/containers';
import { DurableObject } from 'cloudflare:workers';

// Cloudflare Containers rates (standard-3: 2 vCPU, 8 GiB, 16 GB disk), used to show what each job cost.
const RATE = { cpu: 0.00002, memGiB: 8, mem: 0.0000025, diskGB: 16, disk: 0.00000007 };
const PART = 10 * 1024 * 1024;               // upload part size the app uses (R2 needs >= 5 MB)

// ---------- the editing engine (container) ----------
export class Engine extends Container {
  defaultPort = 8080;
  sleepAfter = '10m';
}

// ---------- one per agent: their projects and their job queue ----------
export class AgentStudio extends DurableObject {
  async _get(k, d) { const v = await this.ctx.storage.get(k); return v === undefined ? d : v; }
  async _projects() { return this._get('projects', {}); }
  async _save(p) { await this.ctx.storage.put('projects', p); }

  async init(uid) { if (!(await this.ctx.storage.get('uid'))) await this.ctx.storage.put('uid', uid); }

  async list() {
    const p = await this._projects();
    return Object.values(p).sort((a, b) => b.updatedAt - a.updatedAt)
      .map(x => ({ id: x.id, title: x.title, cardId: x.cardId || '', updatedAt: x.updatedAt, count: x.order.length,
        thumb: (x.media[x.order[0]] || {}).thumb || '' }));
  }

  async create(title, cardId) {
    const p = await this._projects();
    if (cardId) { const hit = Object.values(p).find(x => x.cardId === cardId); if (hit) return hit; }
    const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    p[id] = { id, title: String(title || 'Untitled video').slice(0, 120), cardId: String(cardId || '').slice(0, 80),
      createdAt: Date.now(), updatedAt: Date.now(), order: [], media: {} };
    await this._save(p);
    return p[id];
  }

  async getProject(pid) { const p = await this._projects(); return p[pid] || null; }

  async rename(pid, title) {
    const p = await this._projects(); if (!p[pid]) return null;
    p[pid].title = String(title || '').slice(0, 120) || p[pid].title; p[pid].updatedAt = Date.now();
    await this._save(p); return p[pid];
  }

  async addMedia(pid, m) {
    const p = await this._projects(); const pr = p[pid]; if (!pr) return null;
    if (pr.order.length >= 40) return { error: 'A project can hold 40 videos and photos.' };
    const id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const kind = m.kind === 'photo' ? 'photo' : 'video';
    pr.media[id] = { id, kind, name: String(m.name || '').slice(0, 120), size: Number(m.size) || 0,
      type: String(m.type || '').slice(0, 60), duration: Number(m.duration) || 0,
      thumb: typeof m.thumb === 'string' && m.thumb.length < 60000 ? m.thumb : '',
      photoSecs: kind === 'photo' ? 3 : 0, status: 'uploading', addedAt: Date.now() };
    pr.order.push(id); pr.updatedAt = Date.now();
    await this._save(p);
    return pr.media[id];
  }

  async uploaded(pid, mid) {
    const p = await this._projects(); const pr = p[pid]; const m = pr && pr.media[mid]; if (!m) return null;
    if (m.kind === 'photo') { m.status = 'ready'; }
    else {
      m.status = 'queued';
      const q = await this._get('queue', []);
      q.push({ pid, mid }); await this.ctx.storage.put('queue', q);
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 100);
    }
    pr.updatedAt = Date.now(); await this._save(p);
    return m;
  }

  async setOrder(pid, order) {
    const p = await this._projects(); const pr = p[pid]; if (!pr) return null;
    const keep = (order || []).filter(id => pr.media[id]);
    pr.order.forEach(id => { if (keep.indexOf(id) < 0) keep.push(id); });
    pr.order = keep; pr.updatedAt = Date.now(); await this._save(p); return pr;
  }

  async removeMedia(pid, mid) {
    const p = await this._projects(); const pr = p[pid]; if (!pr || !pr.media[mid]) return null;
    delete pr.media[mid]; pr.order = pr.order.filter(x => x !== mid); pr.updatedAt = Date.now();
    await this._save(p);
    const q = await this._get('queue', []); await this.ctx.storage.put('queue', q.filter(j => j.mid !== mid));
    return pr;
  }

  async removeProject(pid) {
    const p = await this._projects(); const pr = p[pid]; if (!pr) return null;
    delete p[pid]; await this._save(p);
    const q = await this._get('queue', []); await this.ctx.storage.put('queue', q.filter(j => j.pid !== pid));
    return pr;
  }

  async usage() {
    const month = new Date().toISOString().slice(0, 7);
    const u = await this._get('usage', { month, seconds: 0, jobs: 0, cost: 0 });
    return u.month === month ? u : { month, seconds: 0, jobs: 0, cost: 0 };
  }

  async _mark(pid, mid, patch) {
    const p = await this._projects(); const m = p[pid] && p[pid].media[mid]; if (!m) return false;
    Object.assign(m, patch); p[pid].updatedAt = Date.now(); await this._save(p); return true;
  }

  // Works through the queue one video at a time.
  async alarm() {
    const q = await this._get('queue', []);
    const job = q.shift(); await this.ctx.storage.put('queue', q);
    if (job) {
      const uid = await this.ctx.storage.get('uid');
      if (await this._mark(job.pid, job.mid, { status: 'transcribing', startedAt: Date.now() })) {
        try {
          const obj = await this.env.STUDIO.get(mediaKey(uid, job.pid, job.mid));
          if (!obj) throw new Error('The upload was not found.');
          const eng = this.env.ENGINE.getByName('engine-' + uid);
          const r = await eng.fetch(new Request('http://engine/transcribe', { method: 'POST', body: obj.body }));
          const j = await r.json().catch(() => ({ ok: false, error: 'The editing server did not answer.' }));
          if (!j.ok) throw new Error(j.error || 'Transcription failed.');
          await this.env.STUDIO.put(transcriptKey(uid, job.pid, job.mid), JSON.stringify({ words: j.words, duration: j.duration }),
            { httpMetadata: { contentType: 'application/json' } });
          const cost = j.cpu * RATE.cpu + j.wall * RATE.memGiB * RATE.mem + j.wall * RATE.diskGB * RATE.disk;
          await this._mark(job.pid, job.mid, { status: 'ready', duration: j.duration || 0, words: (j.words || []).length,
            stats: { cpu: j.cpu, wall: j.wall, cost: Math.round(cost * 100000) / 100000 }, error: '' });
          const u = await this.usage();
          u.seconds += j.duration || 0; u.jobs += 1; u.cost = Math.round((u.cost + cost) * 100000) / 100000;
          await this.ctx.storage.put('usage', u);
        } catch (e) {
          job.tries = (job.tries || 0) + 1;
          if (job.tries < 2) {
            await this._mark(job.pid, job.mid, { status: 'queued' });
            const q2 = await this._get('queue', []); q2.push(job); await this.ctx.storage.put('queue', q2);
          } else await this._mark(job.pid, job.mid, { status: 'error', error: String(e.message || e).slice(0, 200) });
        }
      }
    }
    const left = await this._get('queue', []);
    if (left.length) await this.ctx.storage.setAlarm(Date.now() + 100);
  }
}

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

    const who = await verifyToken((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), env);
    if (!who) return out({ ok: false, error: 'Please sign in again.' }, 401);
    const uid = who.uid;
    const allowed = String(env.STUDIO_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (allowed.indexOf(who.email) < 0) return out({ ok: false, error: 'Nest Studio is not switched on for your account yet.' }, 403);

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
        const keys = pr.order.flatMap(mid => [mediaKey(uid, pid, mid), transcriptKey(uid, pid, mid)]);
        if (keys.length) await env.STUDIO.delete(keys);
        return out({ ok: true });
      }
      if (seg[2] === 'order' && req.method === 'POST') return out({ ok: true, project: await ag.setOrder(pid, body.order) });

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
