// Turns a transcript into the parts of a video to keep, and builds the render spec.

const FILLER = /^(u+m+|u+h+|uhm+|e+r+m+|a+h+|h+m+|m+h*m+)$/i;
export const LOOKS = ['bold', 'clean', 'minimal', 'cinematic'];
// Brand colours: each agent picks a preset or their own two colours. Neutral (no brand) by default.
// accent = the bright colour (caption highlight, pops, numbers on dark), base = the dark colour (panels, plates).
export const BRAND_PRESETS = {
  neutral: { accent: '#FFD84D', base: '#1C1F26' },
  green: { accent: '#9FF0CF', base: '#0F6E56' },
  blue: { accent: '#8FD3FF', base: '#123B6B' },
  red: { accent: '#FF8A7A', base: '#7A1F17' },
  purple: { accent: '#D6B8FF', base: '#3D2466' },
  gold: { accent: '#F3D38A', base: '#3A2E12' },
};
function lum(h) { const n = parseInt(h.slice(1), 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
// Any saved brand -> a safe pair: the brighter colour is the accent, the darker the base, with enough contrast between them.
export function cleanBrand(b) {
  const ok = h => typeof h === 'string' && /^#[0-9A-Fa-f]{6}$/.test(h);
  const p = BRAND_PRESETS[b && b.preset] || BRAND_PRESETS.neutral;
  let a = b && ok(b.accent) ? b.accent.toUpperCase() : p.accent, d = b && ok(b.base) ? b.base.toUpperCase() : p.base;
  if (lum(a) < lum(d)) { const t = a; a = d; d = t; }
  if (lum(a) < 0.3) a = BRAND_PRESETS.neutral.accent;      // too dark to read on a dark screen
  if (lum(d) > 0.12) d = BRAND_PRESETS.neutral.base;       // too light to carry white text
  return { preset: b && BRAND_PRESETS[b.preset] ? b.preset : (b && (ok(b.accent) || ok(b.base)) ? 'custom' : 'neutral'), accent: a, base: d };
}

// Caption looks on the page -> the editor's captions.look, with the highlight colour that suits each.
const CAPTION_LOOK = { bold: ['plate', '#9FF0CF'], clean: ['outline', '#FFE14D'], minimal: ['minimal', '#9FF0CF'], cinematic: ['caps', '#FFE14D'] };
// Edit styles the agent picks (the AI is told what each one means in the editor guide).
export const STYLES = ['clean', 'punchy', 'editorial', 'listing'];

function bare(w) { return String(w || '').toLowerCase().replace(/[^a-z']/g, ''); }

// Keep ranges ([start, end] in seconds) for one video.
// cutUms: drop ums/uhs and close up long pauses. Without it only the silent start and end go.
export function autoKeep(words, duration, cutUms) {
  const pad = 0.12, maxGap = cutUms ? 0.45 : 1e9;
  const dur = duration || (words.length ? words[words.length - 1][2] + 0.5 : 0);
  const kept = cutUms ? words.filter(w => !FILLER.test(bare(w[0]))) : words.slice();
  if (!kept.length) return dur ? [[0, dur]] : [];
  const out = [];
  let s = kept[0][1], e = kept[0][2];
  for (let i = 1; i < kept.length; i++) {
    const w = kept[i];
    if (w[1] - e > maxGap) { out.push([s, e]); s = w[1]; }
    e = Math.max(e, w[2]);
  }
  out.push([s, e]);
  return out.map(([a, b]) => [Math.max(0, +(a - pad).toFixed(3)), Math.min(dur, +(b + pad).toFixed(3))])
    .filter(([a, b]) => b - a > 0.15);
}

// Remove the stretch [from, to] (output seconds of one video) — used by "cut this" edits.
export function cutRange(keep, from, to) {
  const out = [];
  for (const [a, b] of keep) {
    if (to <= a || from >= b) { out.push([a, b]); continue; }
    if (from > a) out.push([a, from]);
    if (to < b) out.push([to, b]);
  }
  return out.filter(([a, b]) => b - a > 0.1);
}

export function defaultEdit(project) {
  return { instructions: '', cutUms: true, captions: true, photosOver: true, aspect: '9:16', look: 'bold', style: 'punchy',
    headline: project.title && project.title !== 'New video' ? project.title : '', perVideo: {} };
}

// What the renderer needs. transcripts: { mid: { words, duration } }
export function buildSpec(project, edit, transcripts) {
  const items = [];
  for (const mid of project.order) {
    const m = project.media[mid]; if (!m) continue;
    if (m.kind === 'video') {
      const t = transcripts[mid] || { words: [], duration: m.duration || 0 };
      const pv = (edit.perVideo || {})[mid] || {};
      const keep = Array.isArray(pv.keep) && pv.keep.length ? pv.keep : autoKeep(t.words || [], t.duration || m.duration, edit.cutUms !== false);
      if (pv.skip) continue;
      items.push({ mid, kind: 'video', keep, words: t.words || [] });
    } else if (edit.photosOver !== false) {
      const pv = (edit.perVideo || {})[mid] || {};
      if (pv.skip) continue;
      items.push({ mid, kind: 'photo', at: typeof pv.at === 'number' ? pv.at : null, dur: pv.dur || m.photoSecs || 3 });
    }
  }
  return {
    aspect: edit.aspect === '16:9' ? '16:9' : '9:16',
    look: LOOKS.indexOf(edit.look) >= 0 ? edit.look : 'bold',
    headline: String(edit.headline || '').slice(0, 90), headlineSecs: 3,
    captions: edit.captions !== false, items
  };
}

export function outputSeconds(spec) {
  return spec.items.filter(i => i.kind === 'video').reduce((a, i) => a + i.keep.reduce((x, k) => x + (k[1] - k[0]), 0), 0);
}

// ---------------------------------------------------------------------------------------------
// The full editor. Nest Studio renders with the same engine as Tom's Claude editor: an edit is a
// nesttrack.edit/1 document (segments by word number, overlays, transitions, audio). The agent's AI
// writes it (save_studio_edit with edit: {...}); without one, the simple page settings are turned into one.
import compilerPkg from './compiler.cjs';
const { compile } = compilerPkg;

const DOC_KEYS = ['segments', 'overlays', 'pauses', 'reframe', 'grade', 'captions', 'chapters', 'chapterCards', 'audio'];
const SRC_KEYS = ['cropX', 'cropY', 'role', 'follow', 'screen'];

// Transcript words [text, start s, end s] → the editor's { i, text, startMs, endMs } (i counts from 1).
export function engineWords(words) {
  return (words || []).map((w, k) => ({ i: k + 1, text: String(w[0]), startMs: Math.round(w[1] * 1000), endMs: Math.round(w[2] * 1000) }));
}

function strip(o) {                       // nothing in an AI edit may point at files on the server
  if (Array.isArray(o)) return o.map(strip);
  if (!o || typeof o !== 'object') return o;
  const r = {};
  for (const k of Object.keys(o)) {
    if (['file', 'lut', 'matte', 'image', 'sfxDir', 'path'].indexOf(k) >= 0) continue;
    r[k] = strip(o[k]);
  }
  return r;
}

// Animated scenes (the editorial look) cover stretches of the finished video, from one spoken word to another.
const SCENE_SECS_MAX = 180;
function checkScenes(list, compiled, media) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > 8) throw new Error('At most 8 animated scenes per video.');
  const out = []; let total = 0, lastEnd = -1;
  const pos = (src, i, end) => { const ws = compiled.words.filter(w => w.src === src && w.text !== '' && (end ? w.i <= i : w.i >= i)); const w = end ? ws[ws.length - 1] : ws[0]; return w ? (end ? w.outEndMs : w.outStartMs) : null; };
  list.forEach((sc, k) => {
    if (!sc || !media[sc.src]) throw new Error('Scene ' + (k + 1) + ' needs src: a clip_id.');
    const a = parseInt(sc.fromWord, 10), b = parseInt(sc.toWord, 10);
    if (!(a > 0 && b >= a)) throw new Error('Scene ' + (k + 1) + ' needs fromWord and toWord (word numbers, from <= to).');
    const s = pos(sc.src, a, false), e = pos(sc.src, b, true);
    if (s == null || e == null || e <= s) throw new Error('Scene ' + (k + 1) + ': those words are not in the cut. Use kept words.');
    if (s < lastEnd) throw new Error('Scene ' + (k + 1) + ' overlaps the scene before it.');
    lastEnd = e; total += (e - s) / 1000;
    if (!Array.isArray(sc.beats) || !sc.beats.length) throw new Error('Scene ' + (k + 1) + ' needs beats.');
    out.push({ src: sc.src, fromWord: a, toWord: b, beats: sc.beats.slice(0, 40), accents: Array.isArray(sc.accents) ? sc.accents : [], plain: Array.isArray(sc.plain) ? sc.plain : [], focus: sc.focus });
  });
  if (total > SCENE_SECS_MAX) throw new Error('Animated scenes can cover at most ' + SCENE_SECS_MAX + ' seconds of a video.');
  return out;
}

// project + edit settings + transcripts → { doc, media, compiled } ready for the editing server.
export function buildDoc(project, edit, transcripts, override) {
  const horiz = edit.aspect === '16:9';
  const sources = [], media = {}, mediaForCompile = {};
  const aiDoc = override || edit.doc || null;
  const aiSrc = {};
  ((aiDoc && aiDoc.sources) || []).forEach(s => { if (s && s.id) aiSrc[s.id] = s; });
  for (const mid of project.order) {
    const m = project.media[mid]; if (!m || m.status !== 'ready') continue;
    if (m.kind === 'audio') { media[mid] = { kind: 'audio', duration: m.duration || 0, words: [] }; continue; }   // music tracks: not a picture source
    const so = { id: mid, mediaId: mid, role: m.kind === 'photo' ? 'broll' : 'presenter' };
    const a = aiSrc[mid] || {};
    SRC_KEYS.forEach(k => { if (a[k] != null) so[k] = a[k]; });
    sources.push(so);
    const t = transcripts[mid] || { words: [], duration: m.duration || 0 };
    media[mid] = { kind: m.kind, duration: m.kind === 'photo' ? 3600 : (t.duration || m.duration || 0), words: m.kind === 'photo' ? [] : (t.words || []) };
    mediaForCompile[mid] = { mediaId: mid, durationMs: Math.round(media[mid].duration * 1000), hasVideo: true, words: engineWords(media[mid].words) };
  }
  const doc = {
    schema: 'nesttrack.edit/1', rev: 1,
    format: horiz ? { profile: 'horizontal', width: 1920, height: 1080, fps: 30 } : { profile: 'vertical', width: 1080, height: 1920, fps: 30 },
    sources,
    pauses: { maxGapMs: horiz ? 450 : 350 },
    reframe: { mode: 'center', punchIn: 1.12, focusX: 0.5, focusY: 0.3 },
    grade: { look: 'film', intensity: 0.3 },
    captions: { enabled: edit.captions !== false, mode: 'phrase', maxWords: horiz ? 6 : 5, yPct: horiz ? 0.9 : 0.72, highlight: '#9FF0CF', uppercase: false },
    overlays: [],
    audio: { dialogueLufs: horiz ? -14 : -16, clean: 'standard', autoSfx: true },
    segments: [],
  };
  const vids = sources.filter(s => project.media[s.id].kind === 'video' && !(((edit.perVideo || {})[s.id] || {}).skip));
  if (aiDoc) {
    const d = strip(aiDoc);
    DOC_KEYS.forEach(k => {
      if (d[k] == null) return;
      doc[k] = (k === 'captions' || k === 'audio' || k === 'pauses' || k === 'reframe' || k === 'grade') && typeof d[k] === 'object' && !Array.isArray(d[k]) ? Object.assign({}, doc[k], d[k]) : d[k];
    });
    // Music bed: the agent's own track, by its id (audio.music.src); anything else is dropped.
    if (doc.audio && doc.audio.music && !(media[doc.audio.music.src] && media[doc.audio.music.src].kind === 'audio')) delete doc.audio.music;
    doc.segments = (doc.segments || []).map((s, k) => Object.assign({ id: 'seg_' + (k + 1) }, s));
    doc.overlays = (doc.overlays || []).map((o, k) => Object.assign({ id: 'ov_' + (k + 1) }, o));
  } else {
    // The simple settings: each video's keep ranges (or NestTrack's own clean-up) become word segments.
    let n = 0;
    for (const s of vids) {
      const pv = (edit.perVideo || {})[s.id] || {};
      const words = media[s.id].words;
      const keep = Array.isArray(pv.keep) && pv.keep.length ? pv.keep : autoKeep(words, media[s.id].duration, edit.cutUms !== false);
      for (const [a, b] of keep) {
        let first = 0, last = 0;
        words.forEach((w, k) => { if (w[1] >= a - 0.05 && w[2] <= b + 0.05) { if (!first) first = k + 1; last = k + 1; } });
        if (first) doc.segments.push({ id: 'seg_' + (++n), src: s.id, startWord: first, endWord: last });
      }
    }
  }
  // The page's Captions switch and caption look always win over the AI's edit.
  const cl = CAPTION_LOOK[edit.look] || CAPTION_LOOK.bold;
  const brand = cleanBrand(edit.brand);
  doc.brand = { accent: brand.accent, base: brand.base };
  doc.captions = Object.assign({}, doc.captions, { look: cl[0], highlight: brand.accent || cl[1] });
  if (edit.captions === false) doc.captions.enabled = false;
  if (!aiDoc && edit.style === 'clean') { doc.reframe = Object.assign({}, doc.reframe, { punchIn: 1 }); doc.audio = Object.assign({}, doc.audio, { autoSfx: false }); }
  const head = String(edit.headline || '').trim();
  if (head && !doc.overlays.some(o => o.kind === 'headline'))
    doc.overlays.unshift({ id: 'headline', kind: 'headline', atMs: 0, durMs: 5000, props: { text: head.slice(0, 120) } });
  if (!doc.segments.length) throw new Error('Nothing to keep yet: no words were found in the videos.');
  for (const s of doc.segments) if (!media[s.src]) throw new Error('Segment ' + s.id + ' uses ' + s.src + ', which is not a ready clip in this video.');
  let compiled = compile(doc, mediaForCompile);
  // Simple settings: photos go over the talking at their saved time, else spread through the video.
  if (!aiDoc && edit.photosOver !== false) {
    const photos = sources.filter(s => project.media[s.id].kind === 'photo' && !(((edit.perVideo || {})[s.id] || {}).skip));
    const D = compiled.durationMs, start = head ? 5500 : 1500;
    photos.forEach((p, k) => {
      const pv = (edit.perVideo || {})[p.id] || {};
      const at = typeof pv.at === 'number' ? pv.at * 1000 : start + (D - start - 3000) * (photos.length > 1 ? k / (photos.length - 1) : 0.4);
      doc.overlays.push({ id: 'ph_' + (k + 1), kind: 'broll', atMs: Math.max(0, Math.min(D - 1000, Math.round(at))), durMs: Math.round((pv.dur || project.media[p.id].photoSecs || 3) * 1000), broll: { src: p.id, inMs: 0 } });
    });
    compiled = compile(doc, mediaForCompile);
  }
  for (const o of doc.overlays) if (o.kind === 'broll' && (!o.broll || !media[o.broll.src])) throw new Error('B-roll ' + o.id + ' needs broll: { src: a clip_id or photo_id }.');
  const scenes = checkScenes(aiDoc && aiDoc.scenes, compiled, media);
  if (scenes.length) {
    // the scene kit's sounds, under the voice: whoosh on a layout change, pop on tags and stat cards, tick on section kickers
    doc.audio = Object.assign({}, doc.audio); doc.audio.sfx = (doc.audio.sfx || []).slice();
    for (const sc of scenes) {
      let prev = null;
      (sc.beats || []).forEach((b, k) => {
        const face = b.face || 'full', at = k === 0 ? sc.fromWord : b.atWord;
        if (k > 0 && face !== prev) doc.audio.sfx.push({ name: 'whoosh', src: sc.src, atWord: at, offsetMs: -150, gainDb: -16 });
        prev = face;
        (b.pieces || []).forEach(p => {
          const w = p.atWord || at, nm = p.type === 'kicker' ? 'tick' : (p.type === 'tag' || p.type === 'stat') ? 'pop' : null;
          if (nm) doc.audio.sfx.push({ name: nm, src: sc.src, atWord: w, offsetMs: 350, gainDb: -16 });
        });
      });
    }
    compiled = compile(doc, mediaForCompile);
  }
  // Shorts cut from the same footage: each is its own edit (vertical by default), rendered after the main video.
  const shorts = [];
  if (!override || override === aiDoc) {
    const list = Array.isArray(aiDoc && aiDoc.shorts) ? aiDoc.shorts.slice(0, 5) : [];
    list.forEach((sh, k) => {
      if (!sh || typeof sh.edit !== 'object') throw new Error('Short ' + (k + 1) + ' needs edit: { segments, ... }.');
      const e2 = Object.assign({}, edit, { aspect: sh.size === '16:9' ? '16:9' : '9:16', headline: String(sh.headline || ''), doc: null });
      const sub = Object.assign({}, sh.edit); delete sub.shorts;
      let b;
      try { b = buildDoc(project, e2, transcripts, sub); } catch (err) { throw new Error('Short ' + (k + 1) + ': ' + String(err.message || err)); }
      shorts.push({ title: String(sh.title || ('Short ' + (k + 1))).slice(0, 100), edit: b.doc, scenes: b.scenes, seconds: Math.round(b.compiled.durationMs / 1000), post: sh.edit.post || null });
    });
  }
  return { doc, media, compiled, scenes, shorts };
}
