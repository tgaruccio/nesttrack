// Nest Studio worker — projects, uploads (videos + photos), transcription, edit settings and rendering.
// The app signs in with Firebase; every request carries the Firebase ID token.
import { Container } from '@cloudflare/containers';
import { DurableObject } from 'cloudflare:workers';
import { autoKeep, buildDoc, cleanBrand, BRAND_PRESETS, defaultEdit, LOOKS, STYLES } from './edit.js';
import { GUIDE } from './guide.js';
const MAIN_URL = 'https://app.tom-b52.workers.dev';   // the main NestTrack worker
const FREE_RENDERS = 3;              // renders of one video before each render uses minutes
const MAX_RENDERS_DAY = 10;
const MAX_FIXES = 1;                 // the AI may re-make a version once to fix it, before the agent watches it          // renders of one video a day, at most
// Free minutes a month for every agent (STUDIO_FREE_MIN overrides).
function freeSeconds(env) { const n = Number(env.STUDIO_FREE_MIN); return (n > 0 ? n : 45) * 60; }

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
    const runs = await this._runs(), q = await this._get('queue', []);
    // Each card says where its video stands.
    const state = (x) => {
      const mine = runs.filter(r => r.job.pid === x.id);
      if (mine.some(r => r.job.type === 'render')) return 'editing';
      if (mine.some(r => r.job.type === 'transcribe')) return 'transcribing';
      if (mine.some(r => r.job.type === 'check')) return 'checking';
      const qj = q.find(j => j.pid === x.id && j.type !== 'check');
      if (qj) return qj.type === 'render' ? 'waiting_edit' : 'waiting';
      const ms = x.order.map(i => x.media[i]).filter(Boolean);
      if (ms.some(m => m.status === 'uploading')) return 'uploading';
      if (ms.some(m => m.status === 'error') || (x.render && x.render.status === 'error')) return 'attention';
      if (x.render && x.render.status === 'ready') return 'complete';
      if (ms.some(m => m.kind === 'video') && ms.every(m => m.kind !== 'video' || m.status === 'ready')) return 'ready';
      return 'empty';
    };
    const all = [];
    for (const id of ids) { const x = await this.ctx.storage.get('p:' + id); if (x) all.push(x); }
    const titleOf = (pid) => ((all.find(p => p.id === pid) || {}).title || '');
    // A waiting video says what it waits for: the video ahead of it in its lane.
    const waitFor = (x) => {
      const qj = q.find(j => j.pid === x.id && j.type !== 'check'); if (!qj) return '';
      const r = runs.find(rr => laneOf(rr.job) === laneOf(qj));
      if (r && r.job.pid !== x.id) return titleOf(r.job.pid);
      const ahead = q.find(j => laneOf(j) === laneOf(qj) && j.pid !== x.id);
      return ahead && q.indexOf(ahead) < q.indexOf(qj) ? titleOf(ahead.pid) : '';
    };
    for (const x of all) {
      const st = state(x);
      out.push({ id: x.id, title: x.title, cardId: x.cardId || '', updatedAt: x.updatedAt, count: x.order.length,
        thumb: (x.media[x.order[0]] || {}).thumb || '', rendered: !!(x.render && x.render.status === 'ready'), state: st,
        waitFor: st === 'waiting' || st === 'waiting_edit' ? waitFor(x) : '' });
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

  async getProject(pid) {
    const pr = await this._p(pid); if (!pr) return null;
    if (!pr.edit) pr.edit = defaultEdit(pr);
    // A job that is neither running nor waiting (cut off by a server update) is shown as stopped, so it can be tried again.
    const r = pr.render;
    if (r && (r.status === 'rendering' || r.status === 'queued') && Date.now() - (r.startedAt || r.queuedAt || 0) > 120000) {
      const runs = await this._runs(), q = await this._get('queue', []);
      const live = runs.some(x => x.job.pid === pid && x.job.type === 'render') || q.some(j => j.pid === pid && j.type === 'render');
      if (!live) { pr.render = Object.assign({}, r, { status: 'error', error: 'It was stopped part way' }); await this._put(pr); }
    }
    for (const mid of pr.order) {
      const m = pr.media[mid];
      if (m && m.kind === 'video' && (m.status === 'transcribing' || m.status === 'queued') && Date.now() - (m.startedAt || m.addedAt || 0) > 120000) {
        const runs = await this._runs(), q = await this._get('queue', []);
        const live = runs.some(x => x.job.mid === mid) || q.some(j => j.mid === mid);
        if (!live) { m.status = 'error'; m.error = 'Transcription was stopped part way. Remove it and add it again.'; await this._put(pr); }
      }
    }
    return pr;
  }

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
    const kind = m.kind === 'photo' ? 'photo' : m.kind === 'audio' ? 'audio' : 'video';
    if (kind === 'video') { const c = await this.canUse(Number(m.duration) || 0); if (!c.ok) return { error: c.error, out: true }; }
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
    if (m.kind === 'photo' || m.kind === 'audio') m.status = 'ready';      // music tracks are not transcribed
    else m.status = 'queued';
    await this._put(pr);
    if (m.kind === 'video') await this._enqueue({ type: 'transcribe', pid, mid });
    return m;
  }

  // Transcribe a clip again (better settings, or a bad first try). Minutes are not counted twice.
  async retranscribe(pid, mid) {
    const pr = await this._p(pid); const m = pr && pr.media[mid]; if (!m) return { error: 'Not found.' };
    if (m.kind !== 'video') return { error: 'Only videos have a transcript.' };
    if (m.status === 'queued' || m.status === 'transcribing') return { error: 'It is already being transcribed.' };
    if (m.status !== 'ready' && m.status !== 'error') return { error: 'Wait for the upload to finish.' };
    m.status = 'queued'; m.error = ''; await this._put(pr);
    await this._enqueue({ type: 'transcribe', pid, mid, retx: m.words != null });
    return { project: pr };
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
    if (STYLES.indexOf(P.style) >= 0) e.style = P.style;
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
    if (P.resetCuts === true) { e.perVideo = {}; delete e.doc; }
    if (P.clearDoc === true) delete e.doc;
    // The full edit from the agent's AI (nesttrack.edit/1): checked with the editor's own compiler before it is kept,
    // so the AI hears about a bad word number or a missing clip now, not when the render fails.
    let check = null;
    if (P.doc && typeof P.doc === 'object' && !Array.isArray(P.doc)) {
      if (JSON.stringify(P.doc).length > 300000) return { error: 'That edit is too large.' };
      try {
        const { compiled, scenes, shorts } = buildDoc(pr, e, await this._transcripts(pr), P.doc);
        const f = compiled.findings.filter(x => x.type !== 'silence_removed');
        check = { seconds: Math.round(compiled.durationMs / 100) / 10, captionPages: compiled.captions.length, overlays: compiled.overlays.length,
                  soundEffects: (compiled.sfx || []).length, animatedScenes: scenes.length, shorts: shorts.map(x => ({ title: x.title, seconds: x.seconds })), blockers: f.filter(x => x.blocker), warnings: f.filter(x => !x.blocker) };
      } catch (err) { return { error: 'The edit was not saved: ' + String(err.message || err).slice(0, 300) }; }
      e.doc = P.doc;
    }
    // The post that goes with the video, written by the AI (edit.post) or typed by the agent (post).
    const PO = (P.doc && P.doc.post) || P.post;
    if (PO && typeof PO === 'object') {
      const tags = (Array.isArray(PO.hashtags) ? PO.hashtags : []).map(t => '#' + String(t).replace(/^#+/, '').replace(/\s+/g, '')).filter(t => t.length > 1).slice(0, 15);
      e.post = { description: String(PO.description || '').slice(0, 2200), hashtags: tags, title: String(PO.title || PO.youtube_title || '').slice(0, 100), at: Date.now() };
    }
    e.savedAt = Date.now(); e.savedBy = P.by === 'ai' ? 'ai' : 'you';
    pr.edit = e;
    if (check) pr.ai = { step: check.blockers.length ? 'fixing' : 'checked', at: Date.now() };
    await this._put(pr);
    return check ? Object.assign({}, pr, { _check: check }) : pr;
  }

  async _transcripts(pr) {
    const uid = await this.ctx.storage.get('uid'), tr = {};
    for (const mid of pr.order) {
      const m = pr.media[mid];
      if (!m || m.kind !== 'video' || m.status !== 'ready') continue;
      const o = await this.env.STUDIO.get(transcriptKey(uid, pr.id, mid));
      tr[mid] = o ? await o.json() : { words: [], duration: m.duration };
    }
    return tr;
  }

  // What the agent's AI is doing, for the status bar (NestTrack only sees what the AI asks it for).
  async aiStep(pid, step) {
    const pr = await this._p(pid); if (!pr) return;
    const a = pr.ai || {};
    if (a.step === step && Date.now() - (a.at || 0) < 15000) return;
    pr.ai = { step, at: Date.now() }; await this._put(pr);
  }

  // Renders: the first FREE_RENDERS of each video are free. After that each render uses minutes equal to the
  // video's length. At most MAX_RENDERS_DAY renders of one video a day, so a runaway loop stops.
  // Versions: each render the agent asks for is a new version. A render the AI starts before the agent has
  // watched the last one is the AI fixing its own work: same version, free, and at most one per version.
  async _renderCharge(pr) {
    const R = pr.render || {};
    const ver = R.ver || R.v || 0;
    const fix = R.status === 'ready' && !!R.v && R.seenV !== R.v;
    const n = fix ? ver : ver + 1;
    if (fix || n <= FREE_RENDERS) return { sec: 0, n, fix };
    return { sec: Math.max(30, Math.round(R.duration || 60)), n, fix };
  }
  async renderSeen(pid, v) {
    const pr = await this._p(pid); if (!pr || !pr.render || pr.render.v !== v) return;
    if (pr.render.seenV === v) return;
    pr.render.seenV = v; await this._put(pr);
  }
  async startRender(pid, final, again) {
    const pr = await this._p(pid); if (!pr) return { error: 'Video not found.' };
    // One render per edit: the same edit, unchanged, is not rendered again unless the agent asked (again: true).
    const editKey = keyOf(pr.edit || {});
    if (!again && pr.render && pr.render.status === 'ready' && pr.render.editKey === editKey)
      return { error: 'Nothing has changed since the last render, so it was not made again. Tell the agent what you would change; render again only after they ask and you save the change.' };
    const day = new Date().toISOString().slice(0, 10), rd = pr.renderDay && pr.renderDay.d === day ? pr.renderDay : { d: day, n: 0 };
    if (rd.n >= MAX_RENDERS_DAY) return { error: 'This video has been made ' + MAX_RENDERS_DAY + ' times today. Try again tomorrow, or start a new video.' };
    const ch = await this._renderCharge(pr), u = await this.usage();
    if (ch.fix && ((pr.render && pr.render.fixes) || 0) >= MAX_FIXES)
      return { error: 'You already re-made this version once to fix it. Don\'t render it again: tell the agent what still looks wrong and let them watch it and decide.' };
    if (ch.sec && !u.unlimited && u.leftSeconds < ch.sec)
      return { error: 'This would be render ' + ch.n + ' of this video. The first ' + FREE_RENDERS + ' are free; each one after that uses about ' + Math.ceil(ch.sec / 60) + ' minute' + (Math.ceil(ch.sec / 60) === 1 ? '' : 's') + ', and you have ' + Math.floor(u.leftSeconds / 60) + ' left. Buy minutes to keep changing it.', out: true };
    const vids = pr.order.map(i => pr.media[i]).filter(m => m && m.kind === 'video');
    if (!vids.length) return { error: 'Add at least one video first.' };
    if (vids.some(m => m.status !== 'ready')) return { error: 'Wait for every video to finish transcribing.' };
    try { buildDoc(pr, Object.assign(defaultEdit(pr), pr.edit || {}), await this._transcripts(pr)); }
    catch (err) { return { error: String(err.message || err).slice(0, 300) }; }
    pr.render = Object.assign({}, pr.render || {}, { status: 'queued', queuedAt: Date.now(), error: '', progress: null, n: ch.n, paid: !!ch.sec, fix: !!ch.fix, editKey });
    rd.n += 1; pr.renderDay = rd;
    if (pr.ai) pr.ai = { step: 'rendering', at: Date.now() };
    await this._put(pr);
    await this._enqueue({ type: 'render', pid, final: !!final, ver: ch.n, fix: !!ch.fix, charge: ch.sec || 0 });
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

  // The agent's brand colours, used in every video they make (captions, pops, panels, animated scenes).
  async brand() { return cleanBrand(await this._get('brand', null)); }
  async setBrand(b) {
    const v = cleanBrand(b && typeof b === 'object' ? { preset: b.preset, accent: b.preset === 'custom' ? b.accent : undefined, base: b.preset === 'custom' ? b.base : undefined } : null);
    await this.ctx.storage.put('brand', v); return v;
  }

  // Minutes: every agent gets free minutes each month (they reset on the 1st). Minutes they buy go in a
  // separate balance that never expires and is only used once the month's free minutes are gone.
  // A minute is a minute of footage transcribed (a re-transcribe is not counted again).
  async usage() {
    const month = new Date().toISOString().slice(0, 7);
    const u0 = await this._get('usage', { month, seconds: 0, jobs: 0, cost: 0 });
    const u = u0.month === month ? u0 : { month, seconds: 0, jobs: 0, cost: 0 };
    const free = freeSeconds(this.env), extra = Math.max(0, (await this._get('extra', { seconds: 0 })).seconds || 0);
    const freeLeft = Math.max(0, free - (u.freeUsed != null ? u.freeUsed : u.seconds));
    return Object.assign({}, u, { freeSeconds: free, freeLeft, extraSeconds: extra, leftSeconds: freeLeft + extra,
                                  unlimited: !!(await this.ctx.storage.get('unlimited')) });
  }
  async _addCost(sec, cost) {
    const u = await this.usage();
    // Free minutes first, then the bought balance. A clip that runs a little past both is not charged past zero.
    const fromFree = Math.min(sec, u.freeLeft), fromExtra = Math.min(Math.max(0, sec - fromFree), u.extraSeconds);
    const rec = { month: u.month, seconds: u.seconds + sec, freeUsed: (u.freeUsed != null ? u.freeUsed : u.seconds) + fromFree,
                  jobs: u.jobs + 1, cost: Math.round((u.cost + cost) * 100000) / 100000 };
    if (u.renders) rec.renders = u.renders;
    await this.ctx.storage.put('usage', rec);
    if (fromExtra > 0) await this.ctx.storage.put('extra', { seconds: Math.max(0, u.extraSeconds - fromExtra) });
  }
  // Bought minutes (a $10 pack is 90 minutes). Added on top; they roll over until used.
  async addExtra(seconds, ref) {
    const done = await this._get('extraRefs', []);
    if (ref && done.indexOf(ref) >= 0) return { usage: await this.usage(), duplicate: true };   // the same purchase twice
    const e = await this._get('extra', { seconds: 0 });
    await this.ctx.storage.put('extra', { seconds: Math.max(0, (e.seconds || 0) + seconds) });
    if (ref) { done.push(ref); await this.ctx.storage.put('extraRefs', done.slice(-200)); }
    return { usage: await this.usage() };
  }
  async setUnlimited(on) { await this.ctx.storage.put('unlimited', !!on); }
  // Can a clip of this many seconds be added? A clip may run up to a minute past what is left.
  async canUse(sec) {
    const u = await this.usage();
    if (u.unlimited) return { ok: true };
    const left = u.leftSeconds;
    const freeMin = Math.round(u.freeSeconds / 60);
    if (left < 5) return { ok: false, error: 'You have used your ' + freeMin + ' free minutes this month' + (u.extraSeconds ? '' : ' and have no extra minutes') + '. Buy more minutes, or your free minutes come back on the 1st.', out: true };
    if (sec > left + 60) return { ok: false, error: 'This clip is ' + Math.ceil(sec / 60) + ' minutes and you have ' + Math.floor(left / 60) + ' left. Trim it, or buy more minutes.', out: true };
    return { ok: true };
  }

  async _mark(pid, mid, patch) {
    const pr = await this._p(pid); const m = pr && pr.media[mid]; if (!m) return false;
    Object.assign(m, patch); await this._put(pr); return true;
  }
  async _markRender(pid, patch) {
    const pr = await this._p(pid); if (!pr) return false;
    pr.render = Object.assign({}, pr.render || {}, patch); await this._put(pr); return true;
  }

  // ---- Jobs: each step is short. Heavy work runs on the editing server in the background, and the
  // alarm checks on it every few seconds, so nothing waits inside one long request.
  // Stills for the agent's AI: a clip or photo before cutting, or the last render to check it.
  async frames(pid, kind, id, at) {
    const pr = await this._p(pid); if (!pr) return { error: 'Video not found.' };
    const uid = await this.ctx.storage.get('uid'), eng = engine(this.env, uid);
    let mid, k;
    if (kind === 'render') {
      if (!pr.render || pr.render.status !== 'ready') return { error: 'There is no finished render yet.' };
      mid = 'r_' + pid; k = 'render';
      const h = await eng.fetch(new Request('http://engine/media/' + mid, { method: 'HEAD' }));
      if (h.status !== 200) {
        const obj = await this.env.STUDIO.get(renderKey(uid, pid)); if (!obj) return { error: 'The render file is missing.' };
        const up = await eng.fetch(new Request('http://engine/media/' + mid, { method: 'POST', body: obj.body }));
        if (!up.ok) return { error: 'Could not load the render (' + up.status + ').' };
      }
    } else {
      const m = pr.media[id]; if (!m) return { error: 'Give id: a clip_id or photo_id from get_studio_video.' };
      if (m.status !== 'ready' && m.kind !== 'photo') return { error: 'That clip is not ready yet.' };
      mid = id; k = m.kind === 'photo' ? 'photo' : 'clip';
      await this._ensureFiles(eng, uid, pid, [mid]);
    }
    const r = await eng.fetch(new Request('http://engine/frames', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid, kind: k, at }) }));
    if (!r.ok) { const j = await r.json().catch(() => ({})); return { error: j.error || ('Could not make the stills (' + r.status + ').') }; }
    const buf = new Uint8Array(await r.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { image: btoa(bin), at };
  }

  async _ensureFiles(eng, uid, pid, mids) {
    for (const mid of mids) {
      const h = await eng.fetch(new Request('http://engine/media/' + mid, { method: 'HEAD' }));
      if (h.status !== 200) {
        const obj = await this.env.STUDIO.get(mediaKey(uid, pid, mid));
        if (!obj) throw new Error('A file is missing. Remove it and add it again.');
        const up = await eng.fetch(new Request('http://engine/media/' + mid, { method: 'POST', body: obj.body }));
        if (!up.ok) throw new Error('Could not hand a file to the editing server (' + up.status + ').');
      }
      // the working copy, when the transcribe server made one (best effort: the render server can make its own)
      try {
        const hp = await eng.fetch(new Request('http://engine/media/' + mid + '/proxy', { method: 'HEAD' }));
        if (hp.status === 404) {
          const px = await this.env.STUDIO.get(proxyKey(uid, pid, mid));
          if (px) await eng.fetch(new Request('http://engine/media/' + mid + '/proxy', { method: 'POST', body: px.body }));
        }
      } catch (e) {}
    }
  }

  async _startTranscribe(uid, job) {
    if (!(await this._mark(job.pid, job.mid, { status: 'transcribing', startedAt: Date.now() }))) return null;
    const obj = await this.env.STUDIO.get(mediaKey(uid, job.pid, job.mid));
    if (!obj) throw new Error('The upload was not found.');
    const r = await engine(this.env, uid, 't').fetch(new Request('http://engine/jobs/transcribe?mid=' + job.mid, { method: 'POST', body: obj.body }));
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || ('The editing server did not take the clip (' + r.status + ').'));
    return j.job;
  }

  async _finishTranscribe(uid, job, res) {
    await this.env.STUDIO.put(transcriptKey(uid, job.pid, job.mid), JSON.stringify({ words: res.words, duration: res.duration, check: res.check || null }),
      { httpMetadata: { contentType: 'application/json' } });
    const cost = jobCost(res);
    await this._mark(job.pid, job.mid, { status: 'ready', duration: res.duration || 0, words: (res.words || []).length,
      stats: { cpu: res.cpu, wall: res.wall, cost }, error: '', checking: (res.words || []).length > 0 });
    // a re-transcribe of a clip already counted does not use the agent's minutes again
    await this._addCost(job.retx ? 0 : (res.duration || 0), cost);
    // The transcript is usable now; the stutter double-check runs next, in the background.
    if ((res.words || []).length) await this._enqueue({ type: 'check', pid: job.pid, mid: job.mid });
  }

  async _startCheck(uid, job) {
    const pr = await this._p(job.pid); const m = pr && pr.media[job.mid]; if (!m || m.status !== 'ready') return null;
    const o = await this.env.STUDIO.get(transcriptKey(uid, job.pid, job.mid)); if (!o) return null;
    const t = await o.json();
    const eng = engine(this.env, uid, 't');
    await this._ensureFiles(eng, uid, job.pid, [job.mid]);
    const r = await eng.fetch(new Request('http://engine/jobs/check?mid=' + job.mid, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words: t.words || [] }) }));
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || ('The stutter check did not start (' + r.status + ').'));
    return j.job;
  }

  async _finishCheck(uid, job, res) {
    const key = transcriptKey(uid, job.pid, job.mid);
    const o = await this.env.STUDIO.get(key);
    if (o) { const t = await o.json(); t.check = res.check || null; await this.env.STUDIO.put(key, JSON.stringify(t), { httpMetadata: { contentType: 'application/json' } }); }
    // The light working copy made during the check goes to storage, so the render server takes it instead of making it again.
    try {
      const r = await engine(this.env, uid, 't').fetch(new Request('http://engine/media/' + job.mid + '/proxy'));
      const len = parseInt(r.headers.get('Content-Length') || '0', 10);
      if (r.ok && len > 0) {
        const { readable, writable } = new FixedLengthStream(len);
        const pipe = r.body.pipeTo(writable);
        await this.env.STUDIO.put(proxyKey(uid, job.pid, job.mid), readable, { httpMetadata: { contentType: 'video/mp4' } });
        await pipe;
      }
    } catch (e) {}                                   // without it the render server makes its own
    await this._mark(job.pid, job.mid, { checking: false });
    await this._addCost(0, jobCost(res));
  }

  async _startRender(uid, job) {
    const pr = await this._p(job.pid); if (!pr) return null;
    const edit = Object.assign(defaultEdit(pr), pr.edit || {}, { brand: await this.brand() });
    const { doc, media, compiled, scenes, shorts } = buildDoc(pr, edit, await this._transcripts(pr));
    job.shortPosts = shorts.map(s => s.post);
    const est = Math.round(compiled.durationMs / 1000);
    await this._markRender(pr.id, { status: 'rendering', startedAt: Date.now(), est, aspect: edit.aspect, look: edit.look, findings: compiled.findings.filter(x => x.type !== 'silence_removed').slice(0, 20) });
    const eng = engine(this.env, uid);
    await this._ensureFiles(eng, uid, pr.id, Object.keys(media));
    const r = await eng.fetch(new Request('http://engine/jobs/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edit: doc, media, scenes, shorts: shorts.map(s => ({ title: s.title, edit: s.edit, scenes: s.scenes })), final: !!job.final }) }));
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || ('The editing server did not start the video (' + r.status + ').'));
    return j.job;
  }

  async _collect(eng, jid, key, n) {
    const r = await eng.fetch(new Request('http://engine/jobs/' + jid + '/file' + (n == null ? '' : '?n=' + n)));
    if (!r.ok) throw new Error('The finished video could not be collected.');
    const len = parseInt(r.headers.get('Content-Length') || '0', 10);
    if (len > 0) {
      const { readable, writable } = new FixedLengthStream(len);
      const pipe = r.body.pipeTo(writable);
      await this.env.STUDIO.put(key, readable, { httpMetadata: { contentType: 'video/mp4' } });
      await pipe;
    } else {
      await this.env.STUDIO.put(key, await r.arrayBuffer(), { httpMetadata: { contentType: 'video/mp4' } });
    }
    return len;
  }

  async _finishRender(uid, job, res, jid) {
    const pr = await this._p(job.pid); if (!pr) return;
    const eng = engine(this.env, uid);
    const len = await this._collect(eng, jid, renderKey(uid, pr.id));
    // Shorts cut from the same edit, each its own file.
    const shorts = [];
    for (const sh of (res.shorts || [])) {
      await this._collect(eng, jid, renderKey(uid, pr.id, sh.n), sh.n);
      shorts.push({ n: sh.n, title: sh.title, duration: sh.duration, post: ((job.shortPosts || [])[sh.n]) || null });
    }
    await eng.fetch(new Request('http://engine/jobs/' + jid + '/keep?mid=r_' + pr.id, { method: 'POST' })).catch(() => {});   // for get_studio_frames
    await eng.fetch(new Request('http://engine/jobs/' + jid, { method: 'DELETE' })).catch(() => {});
    const cost = jobCost(res);
    const v = ((pr.render && pr.render.v) || 0) + 1;
    const ver = job.ver || v, fixes = job.fix ? (((pr.render && pr.render.fixes) || 0) + 1) : 0;
    // A version past the free ones uses minutes (its finished length). Never the AI's own fix, never an unlimited account.
    const paid = !job.fix && ver > FREE_RENDERS;
    if (paid) { const uu = await this.usage(); if (!uu.unlimited) await this._addCost(Math.max(30, Math.round(res.duration || 0)), 0); }
    // What the editing server noticed while finishing (a transition made a plain cut, lengths matched, a black first frame).
    const late = (res.findings || []).slice(0, 10).map(f => f.type ? f : { type: f.code || 'note', level: f.level || 'info', note: f.message || '' });
    const findings = (((pr.render && pr.render.findings) || []).filter(f => f.type !== 'transition_dropped' && f.type !== 'length_matched' && f.type !== 'first_frame_black')).concat(late).slice(0, 30);
    await this._markRender(pr.id, { status: 'ready', doneAt: Date.now(), v, ver, fixes, duration: res.duration, bytes: res.bytes || len, findings,
      stats: { cpu: res.cpu, wall: res.wall, cost }, error: '', shorts, progress: null, paid });
    const u = await this.usage(); u.cost = Math.round((u.cost + cost) * 100000) / 100000; u.renders = (u.renders || 0) + 1;
    await this.ctx.storage.put('usage', u);
  }

  async _fail(job, msg) {
    if (job.type === 'check') { await this._mark(job.pid, job.mid, { checking: false }); return; }   // the transcript still works without it
    if (job.type === 'render') await this._markRender(job.pid, { status: 'error', error: msg });
    else await this._mark(job.pid, job.mid, { status: 'error', error: msg });
  }

  async _retryOrFail(job, msg) {
    job.tries = (job.tries || 0) + 1;
    job.firstFail = job.firstFail || Date.now();
    // Three quick tries. After that the most likely reason is that every editing server is in use, so
    // the job waits in line, trying again every 30 seconds for up to 20 minutes, before it is called failed.
    const waiting = job.tries >= 3;
    if (job.tries < 3 || Date.now() - job.firstFail < 20 * 60000) {
      job.notBefore = waiting ? Date.now() + 30000 : 0;
      const note = waiting ? 'All editors are busy right now. Yours starts as soon as one is free.' : '';
      if (job.type === 'render') await this._markRender(job.pid, { status: 'queued', queuedAt: Date.now(), note }); else if (job.type !== 'check') await this._mark(job.pid, job.mid, { status: 'queued', startedAt: Date.now(), note });
      const q = await this._get('queue', []); q.push(job); await this.ctx.storage.put('queue', q);
    } else await this._fail(job, 'All editors were busy for 20 minutes. Please try again in a little while.');
  }

  async _runs() {
    return [await this._get('running', null), await this._get('running_t', null)].filter(Boolean);
  }

  // A render waits until every clip in it has finished its stutter check, so stutters are cut.
  async _renderReady(job) {
    const pr = await this._p(job.pid); if (!pr) return 'ready';
    const vids = pr.order.map(i => pr.media[i]).filter(m => m && m.kind === 'video');
    if (vids.some(m => m.status === 'error')) return 'fail';
    return vids.some(m => m.status !== 'ready' || m.checking) ? 'wait' : 'ready';
  }

  async alarm() {
    const uid = await this.ctx.storage.get('uid');
    for (const lane of ['r', 't']) await this._tick(uid, lane);
    const runs = await this._runs(), q = await this._get('queue', []), now = Date.now();
    let next = runs.length ? now + 8000 : 0;
    const idle = q.filter(j => !runs.some(r => laneOf(r.job) === laneOf(j)));
    if (idle.length) {
      const t = Math.min.apply(null, idle.map(j => j.notBefore > now ? j.notBefore : now + (j.type === 'render' ? 5000 : 200)));
      next = next ? Math.min(next, t) : t;
    }
    if (next) await this.ctx.storage.setAlarm(next);
  }

  // One lane: check on its job in progress, or start its next job.
  async _tick(uid, lane) {
    const key = runKey(lane), eng = engine(this.env, uid, lane);
    let run = await this._get(key, null);
    if (run) {
      let st = null;
      try {
        const r = await eng.fetch(new Request('http://engine/jobs/' + run.jid));
        st = r.status === 404 ? { gone: true } : await r.json();
      } catch (e) { st = { wait: true }; }         // engine busy starting: look again shortly
      const age = Date.now() - run.at;
      try {
        if (st.gone) { await this.ctx.storage.delete(key); await this._retryOrFail(run.job, 'The editing server restarted. Please try again.'); }
        else if (st.status === 'done') {
          if (run.job.type === 'render') await this._finishRender(uid, run.job, st.result || {}, run.jid);
          else if (run.job.type === 'check') { await this._finishCheck(uid, run.job, st.result || {}); await eng.fetch(new Request('http://engine/jobs/' + run.jid, { method: 'DELETE' })).catch(() => {}); }
          else await this._finishTranscribe(uid, run.job, st.result || {});
          await this.ctx.storage.delete(key);
        } else if (st.status === 'error') { await this.ctx.storage.delete(key); await this._fail(run.job, st.error || 'It did not finish.'); }
        else if (run.job.type === 'render' && st.progress && JSON.stringify(st.progress) !== JSON.stringify(run.progress || null)) {
          await this._markRender(run.job.pid, { progress: st.progress });
          run.progress = st.progress; await this.ctx.storage.put(key, run);
        }
        else if (age > 90 * 60 * 1000) { await this.ctx.storage.delete(key); await this._fail(run.job, 'This took too long and was stopped.'); }
      } catch (e) { await this.ctx.storage.delete(key); await this._retryOrFail(run.job, String(e.message || e).slice(0, 200)); }
      if (await this._get(key, null)) return;
    }
    // nothing in progress in this lane: start its next job
    const q = await this._get('queue', []);
    let at = -1;
    for (let k = 0; k < q.length; k++) {
      const j = q[k];
      if (laneOf(j) !== lane || j.notBefore > Date.now()) continue;
      if (j.type === 'render') {
        const rr = await this._renderReady(j);
        if (rr === 'wait') continue;
        if (rr === 'fail') { q.splice(k, 1); k--; await this.ctx.storage.put('queue', q); await this._fail(j, 'A clip in this video did not transcribe. Remove it or add it again, then render.'); continue; }
      }
      at = k; break;
    }
    if (at === -1) return;
    const job = q.splice(at, 1)[0]; await this.ctx.storage.put('queue', q);
    try {
      const jid = job.type === 'render' ? await this._startRender(uid, job) : job.type === 'check' ? await this._startCheck(uid, job) : await this._startTranscribe(uid, job);
      if (jid) await this.ctx.storage.put(key, { job, jid, at: Date.now() });
      if (jid && job.notBefore) { if (job.type === 'render') await this._markRender(job.pid, { note: '' }); else if (job.type !== 'check') await this._mark(job.pid, job.mid, { note: '' }); }
    } catch (e) { await this._retryOrFail(job, String(e.message || e).slice(0, 200)); }
  }
}


// The editing server for this agent. ENGINE_URL is only ever set when testing on a computer.
// Two lanes per agent, each with its own editing server: 'r' renders videos, 't' transcribes and checks clips,
// so a new clip never waits behind a render.
function engine(env, uid, lane) {
  if (env.ENGINE_URL) return { fetch: (req) => fetch(new Request(env.ENGINE_URL + new URL(req.url).pathname + new URL(req.url).search, req)) };
  return env.ENGINE.getByName('engine-' + uid + (lane === 't' ? '-t' : '') + ENGINE_GEN);
}
// Bumped when a running editing server has to be left behind (e.g. one stuck on an old version): every agent gets a
// fresh one on the current version; the old one sleeps once nothing calls it. Files are handed over again from storage.
const ENGINE_GEN = '-g2';
function laneOf(job) { return job && job.type === 'render' ? 'r' : 't'; }
function runKey(lane) { return lane === 't' ? 'running_t' : 'running'; }

// A fingerprint of an edit (what the agent and their AI chose), to tell whether anything changed since the last render.
function keyOf(edit) {
  const e = Object.assign({}, edit); delete e.by; delete e.at; delete e.updatedAt;
  const s = JSON.stringify(e); let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + ':' + s.length;
}
function jobCost(j) {
  const c = (j.cpu || 0) * RATE.cpu + (j.wall || 0) * RATE.memGiB * RATE.mem + (j.wall || 0) * RATE.diskGB * RATE.disk;
  return Math.round(c * 100000) / 100000;
}
function renderKey(uid, pid, n) { return 'r/' + uid + '/' + pid + (n == null ? '/video.mp4' : '/short' + n + '.mp4'); }

function mediaKey(uid, pid, mid) { return 'm/' + uid + '/' + pid + '/' + mid; }
function proxyKey(uid, pid, mid) { return mediaKey(uid, pid, mid) + '.proxy'; }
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
  async fetch(req, env, ctx) {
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
    if (!proxy && allowed.indexOf('*') < 0 && allowed.indexOf(who.email) < 0) return out({ ok: false, error: 'Nest Studio is not switched on for your account yet.' }, 403);

    const ag = env.AGENT.getByName(uid); await ag.init(uid);
    // Accounts with no minutes limit (the owner's, for testing).
    if (!proxy && who.email) {
      const unl = String(env.STUDIO_UNLIMITED || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
      await ag.setUnlimited(unl.indexOf(who.email) >= 0);
    }
    const seg = path.split('/').slice(2);        // after /v1
    const body = (req.method === 'POST' || req.method === 'DELETE') && (req.headers.get('Content-Type') || '').indexOf('json') >= 0
      ? await req.json().catch(() => ({})) : {};
    try {
      if (seg[0] === 'usage') return out({ ok: true, usage: await ag.usage(), brand: await ag.brand() });
      // Bought minutes, added by the main NestTrack worker after a paid checkout (proxy only, never the browser).
      if (seg[0] === 'credit' && req.method === 'POST') {
        if (!proxy) return out({ ok: false, error: 'Not allowed.' }, 403);
        const sec = Math.round(Number(body.minutes) * 60);
        if (!(sec > 0 && sec <= 6000 * 60)) return out({ ok: false, error: 'Bad minutes.' }, 400);
        return out(Object.assign({ ok: true }, await ag.addExtra(sec, String(body.ref || '').slice(0, 120))));
      }
      // Minutes packs ($5 for 30, $10 for 90). Payment runs through the main NestTrack worker, which holds
      // the Stripe key; this worker has checked who the agent is and vouches for them with STUDIO_KEY.
      if (seg[0] === 'minutes' && (seg[1] === 'checkout' || seg[1] === 'confirm') && req.method === 'POST' && !proxy) {
        const action = seg[1] === 'checkout' ? 'studio-minutes-checkout' : 'studio-minutes-confirm';
        const payload = seg[1] === 'checkout'
          ? { pack: String(body.pack || ''), successUrl: body.successUrl, cancelUrl: body.cancelUrl, email: who.email || undefined }
          : { sessionId: String(body.sessionId || '') };
        let j = null, why = '';
        try {
          // Through the service binding to the main worker (a Worker cannot reach another Worker on the
          // same account by its workers.dev address); the public address only if the binding is missing.
          const rq = new Request(MAIN_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Action': action,
            'X-Studio-Key': env.STUDIO_KEY || '', 'X-Studio-Uid': uid }, body: JSON.stringify(payload) });
          const rr = env.MAIN ? await env.MAIN.fetch(rq) : await fetch(rq);
          const txt = await rr.text();
          try { j = JSON.parse(txt); } catch (e) { why = rr.status + ' ' + txt.slice(0, 120); }
        } catch (e) { why = String(e && e.message || e); }
        if (!j) console.log('minutes ' + action + ' failed:', why);
        if (!j || !j.ok) return out({ ok: false, pending: !!(j && j.pending), error: (j && j.error) || 'Payments did not answer. Try again in a minute.' }, 400);
        if (seg[1] === 'checkout') return out({ ok: true, url: j.url });
        const added = await ag.addExtra(Math.round(Number(j.minutes) * 60), String(j.ref || ''));
        return out({ ok: true, minutes: j.minutes, duplicate: !!added.duplicate, usage: added.usage });
      }
      if (seg[0] === 'brand' && req.method === 'GET') return out({ ok: true, brand: await ag.brand(), presets: BRAND_PRESETS });
      if (seg[0] === 'brand' && req.method === 'POST') return out({ ok: true, brand: await ag.setBrand(body) });
      if (seg[0] === 'guide') return out({ ok: true, guide: GUIDE });
      if (seg[0] !== 'projects') return out({ ok: false, error: 'Not found.' }, 404);
      if (seg.length === 1 && req.method === 'GET') return out({ ok: true, projects: await ag.list() });
      if (seg.length === 1 && req.method === 'POST') return out({ ok: true, project: await ag.create(body.title, body.cardId) });

      const pid = seg[1];
      if (seg.length === 2 && req.method === 'GET') {
        const pr = await ag.getProject(pid); return pr ? out({ ok: true, project: pr, usage: await ag.usage(), brand: await ag.brand() }) : out({ ok: false, error: 'Project not found.' }, 404);
      }
      if (seg.length === 2 && req.method === 'POST') { const pr = await ag.rename(pid, body.title); return pr ? out({ ok: true, project: pr }) : out({ ok: false, error: 'Project not found.' }, 404); }
      if (seg.length === 2 && req.method === 'DELETE') {
        const pr = await ag.removeProject(pid); if (!pr) return out({ ok: false, error: 'Project not found.' }, 404);
        const keys = pr.order.flatMap(mid => [mediaKey(uid, pid, mid), proxyKey(uid, pid, mid), transcriptKey(uid, pid, mid)]).concat([renderKey(uid, pid), 0, 1, 2, 3, 4].map((x, k) => k ? renderKey(uid, pid, k - 1) : x)).filter(x => typeof x === 'string');
        if (keys.length) await env.STUDIO.delete(keys);
        return out({ ok: true });
      }
      if (seg[2] === 'order' && req.method === 'POST') return out({ ok: true, project: await ag.setOrder(pid, body.order) });
      if (seg[2] === 'edit' && req.method === 'POST') {
        const pr = await ag.saveEdit(pid, body);
        if (!pr) return out({ ok: false, error: 'Video not found.' }, 404);
        if (pr.error) return out({ ok: false, error: pr.error }, 400);
        const check = pr._check; delete pr._check;
        return out(check ? { ok: true, project: pr, check } : { ok: true, project: pr });
      }
      if (seg[2] === 'render' && seg.length === 3 && req.method === 'POST') {
        const r = await ag.startRender(pid, body.final === true, body.again === true); return r.error ? out({ ok: false, error: r.error, outOfMinutes: !!r.out }, 400) : out({ ok: true, project: r.project });
      }
      if (seg[2] === 'render' && seg[3] === 'seen' && req.method === 'POST') { await ag.renderSeen(pid, Number(body.v) || 0); return out({ ok: true }); }
      if (seg[2] === 'frames' && req.method === 'GET') {
        if (proxy) await ag.aiStep(pid, 'frames');
        const at = String(u.searchParams.get('at') || '').split(',').map(Number).filter(x => isFinite(x) && x >= 0).slice(0, 12);
        const fr = await ag.frames(pid, u.searchParams.get('kind') === 'render' ? 'render' : 'clip', String(u.searchParams.get('id') || ''), at.length ? at : [0]);
        return fr.error ? out({ ok: false, error: fr.error }, 400) : out({ ok: true, image: fr.image, at: fr.at });
      }
      if (seg[2] === 'render' && seg[3] === 'file' && req.method === 'GET') {
        const nq = u.searchParams.get('n');
        const o = await env.STUDIO.get(renderKey(uid, pid, nq != null && /^[0-4]$/.test(nq) ? +nq : null));
        if (!o) return out({ ok: false, error: 'Not rendered yet.' }, 404);
        return new Response(o.body, { headers: { ...h, 'Content-Type': 'video/mp4', 'Content-Length': String(o.size), 'Cache-Control': 'private, no-store' } });
      }
      if (seg[2] === 'transcripts' && req.method === 'GET') {
        if (proxy) await ag.aiStep(pid, 'reading');
        const pr = await ag.getProject(pid); if (!pr) return out({ ok: false, error: 'Video not found.' }, 404);
        const t = {};
        for (const mid of pr.order) { const m = pr.media[mid]; if (!m || m.kind !== 'video' || m.status !== 'ready') continue;
          const o = await env.STUDIO.get(transcriptKey(uid, pid, mid)); if (o) t[mid] = await o.json();
          // the stutter double-check runs right after the first listen: tell the AI to come back for it
          if (t[mid] && !t[mid].check && m.checking) t[mid].check = { verbatim: [[0, 0, 'STUTTER CHECK STILL RUNNING (about a minute). Call get_studio_video again before you decide the cuts.']], flags: [] }; }
        return out({ ok: true, transcripts: t, autoKeep: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, autoKeep(v.words || [], v.duration, (pr.edit || {}).cutUms !== false)])) });
      }

      if (seg[2] === 'media') {
        // start an upload
        if (seg.length === 3 && req.method === 'POST') {
          const m = await ag.addMedia(pid, body); if (!m) return out({ ok: false, error: 'Project not found.' }, 404);
          // wake the editing server while the file uploads, so transcription starts the moment it lands
          if (ctx && !m.error) ctx.waitUntil(engine(env, uid).fetch(new Request('http://engine/health')).catch(() => {}));
          if (m.error) return out({ ok: false, error: m.error, outOfMinutes: !!m.out, usage: m.out ? await ag.usage() : undefined }, 400);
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
        if (seg[4] === 'retranscribe' && req.method === 'POST') {
          const rr = await ag.retranscribe(pid, mid);
          return rr.error ? out({ ok: false, error: rr.error }, 400) : out({ ok: true, project: rr.project });
        }
        if (seg.length === 4 && req.method === 'DELETE') {
          const pr = await ag.removeMedia(pid, mid); if (!pr) return out({ ok: false, error: 'Not found.' }, 404);
          await env.STUDIO.delete([mediaKey(uid, pid, mid), proxyKey(uid, pid, mid), transcriptKey(uid, pid, mid)]);
          return out({ ok: true, project: pr });
        }
      }
      return out({ ok: false, error: 'Not found.' }, 404);
    } catch (e) {
      return out({ ok: false, error: String(e.message || e).slice(0, 200) }, 500);
    }
  }
};
