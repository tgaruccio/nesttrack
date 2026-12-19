'use strict';
// NestTrack Video Studio — compiler (phase 1).
// Turns a nesttrack.edit/1 document + per-source word timings into exact
// source in/out pieces, an output timeline, caption pages, and outputMs for
// every kept word. Pure function: no I/O, so it can move into the worker as-is.

const DEFAULTS = { maxGapMs: 350, padMs: 120, minRemoveMs: 120 };

// Screen-recording zoom state at source time T (ms): smooth ease into each zoom window and back out.
// screen.zooms: [{ fromMs, toMs, rect: [x, y, w, h] (fractions of the source), easeMs }]. Returns the visible window (fractions).
function screenView(screen, T) {
  let z = 1, cx = 0.5, cy = 0.5;
  for (const w of (screen && screen.zooms) || []) {
    const E = w.easeMs || 450;
    let e = Math.min((T - w.fromMs) / E, (w.toMs - T) / E, 1);
    if (e <= 0) continue;
    e = e * e * (3 - 2 * e);
    const Z = 1 / Math.max(w.rect[2], w.rect[3]);
    z += (Z - 1) * e; cx += (w.rect[0] + w.rect[2] / 2 - 0.5) * e; cy += (w.rect[1] + w.rect[3] / 2 - 0.5) * e;
  }
  const vw = 1 / z, left = Math.min(Math.max(cx - vw / 2, 0), 1 - vw), top = Math.min(Math.max(cy - vw / 2, 0), 1 - vw);
  return { z, left, top, w: vw, h: vw };
}

function snap(ms, fps, dir) {
  const f = 1000 / fps;
  const n = ms / f;
  return (dir === 'down' ? Math.floor(n + 1e-6) : dir === 'up' ? Math.ceil(n - 1e-6) : Math.round(n)) * f;
}

function compile(edit, mediaById) {
  const fps = edit.format.fps;
  const P = Object.assign({}, DEFAULTS, edit.pauses || {});
  const keep = (P.keep || []);
  const srcMap = {};
  for (const s of edit.sources) {
    const m = mediaById[s.mediaId];
    if (!m) throw new Error('missing media for source ' + s.id);
    srcMap[s.id] = m;
  }
  const findings = [];
  const pieces = [];

  for (const seg of edit.segments) {
    const m = srcMap[seg.src];
    if (!m) throw new Error('segment ' + seg.id + ' has unknown src ' + seg.src);

    // Freeze frame: the picture at freeze.atMs held for freeze.holdMs (silent unless keepAudio); pair with a sound effect.
    if (seg.freeze) {
      pieces.push({ seg: seg.id, src: seg.src, inMs: seg.freeze.atMs, outMs: seg.freeze.atMs + seg.freeze.holdMs, gain: 0, words: [], freeze: true });
      continue;
    }
    // Visual hold / B-roll segment: explicit ms range, no words.
    if (seg.inMs != null) {
      pieces.push({ seg: seg.id, src: seg.src, inMs: seg.inMs, outMs: seg.outMs, gain: seg.gain != null ? seg.gain : 1, words: [] });
      continue;
    }

    const words = m.words.filter(w => w.i >= seg.startWord && w.i <= seg.endWord);
    if (!words.length) throw new Error('segment ' + seg.id + ' has no words');
    const before = m.words.find(w => w.i === seg.startWord - 1);
    const after = m.words.find(w => w.i === seg.endWord + 1);

    let curIn = words[0].startMs - P.padMs + (seg.trimHeadMs || 0);
    if (before) curIn = Math.max(curIn, before.endMs + 20);
    curIn = Math.max(0, curIn);
    let curWords = [words[0]];

    for (let k = 0; k < words.length - 1; k++) {
      const a = words[k], b = words[k + 1];
      const gap = b.startMs - a.endMs;
      const kp = keep.find(x => x.src === seg.src && x.afterWord === a.i);
      const allowed = kp ? kp.ms : P.maxGapMs;
      const air = kp ? kp.ms : 2 * P.padMs;
      if (gap > allowed && gap - air >= P.minRemoveMs) {
        const outEdge = a.endMs + (kp ? kp.ms / 2 : P.padMs);
        const inEdge = b.startMs - (kp ? kp.ms / 2 : P.padMs);
        pieces.push({ seg: seg.id, src: seg.src, inMs: curIn, outMs: outEdge, gain: 1, words: curWords });
        findings.push({ type: 'silence_removed', src: seg.src, afterWord: a.i, gapMs: gap, removedMs: Math.round(inEdge - outEdge) });
        curIn = inEdge; curWords = [];
      } else if (gap > 900 && !/[.?!,]$/.test(a.text)) {
        findings.push({ type: 'mid_clause_stall', src: seg.src, afterWord: a.i, gapMs: gap, blocker: true });
      }
      curWords.push(b);
    }
    const last = words[words.length - 1];
    let curOut = last.endMs + P.padMs + (seg.trimTailMs || 0);
    if (after) curOut = Math.min(curOut, after.startMs - 20);
    curOut = Math.min(curOut, m.durationMs);
    pieces.push({ seg: seg.id, src: seg.src, inMs: curIn, outMs: curOut, gain: 1, words: curWords });
  }

  // Frame-snap and lay out the output timeline. segments[].speed (0.25–4; >1 fast, <1 slow-mo) scales the output length.
  let t = 0;
  for (const p of pieces) {
    const seg = edit.segments.find(s => s.id === p.seg);
    p.speed = p.freeze ? 1 : Math.max(0.25, Math.min(4, (seg && seg.speed) || 1));
    p.inMs = snap(p.inMs, fps, 'down');
    p.outMs = snap(p.outMs, fps, 'up');
    if (p.outMs - p.inMs < 1000 / fps) throw new Error('piece shorter than one frame in ' + p.seg);
    p.durMs = Math.max(1, Math.round((p.outMs - p.inMs) / p.speed / (1000 / fps))) * (1000 / fps);
    p.outStartMs = t;
    t += p.durMs;
    if (p.speed > 1.3 && p.words.length) findings.push({ type: 'fast_speech', seg: p.seg, speed: p.speed, note: 'speech above 1.3x sounds rushed — keep speed for B-roll/walkthrough holds' });
  }
  const durationMs = t;

  // Picture source per piece: seg.video = { src, inMs } plays that source's video (advancing with output time)
  // under this segment's audio — used for voiceovers (audio-only source) or narrating over other footage.
  const segFirst = {};
  for (const p of pieces) if (segFirst[p.seg] == null) segFirst[p.seg] = p.outStartMs;
  for (const p of pieces) {
    const seg = edit.segments.find(s => s.id === p.seg);
    if (seg && seg.video) p.video = { src: seg.video.src, inMs: Math.round(seg.video.inMs + (p.outStartMs - segFirst[p.seg]) * p.speed) };
    else if (srcMap[p.src].hasVideo === false) throw new Error('segment ' + p.seg + ' is audio-only: give it video: { src, inMs }');
  }

  // Word fixes (caption text only; transcript stays untouched).
  const fixes = {};
  for (const f of (edit.captions && edit.captions.fixes) || []) fixes[f.src + ':' + f.word] = f.text;

  // outputMs for every kept word.
  const outWords = [];
  for (const p of pieces) {
    for (const w of p.words) {
      const s = Math.max(w.startMs, p.inMs), e = Math.min(w.endMs, p.outMs);
      const key = p.src + ':' + w.i;
      const text = key in fixes ? fixes[key] : w.text;
      outWords.push({ src: p.src, i: w.i, text, outStartMs: Math.round(p.outStartMs + (s - p.inMs) / p.speed), outEndMs: Math.round(p.outStartMs + (e - p.inMs) / p.speed) });
    }
  }

  // Caption pages (phrase mode).
  // Glue transcriber-split tokens ("four" "-bedroom", "2" ".75" "%") onto the previous kept word for captions.
  for (let k = 1; k < outWords.length; k++) {
    const w = outWords[k];
    if (!/^[-.%]/.test(w.text) || w.text === '.') continue;
    let j = k - 1;
    while (j >= 0 && outWords[j].text === '') j--;
    if (j < 0 || outWords[j].src !== w.src || w.i - outWords[j].i > 3) continue;
    outWords[j].text += w.text; w.text = '';
  }

  const C = edit.captions || {};
  const pages = [];
  if (C.enabled || C.srtOnly) {
    const maxWords = C.maxWords || 5;
    const vis = outWords.filter(w => w.text !== '');
    // 1) split into clauses at punctuation, source changes, and long gaps.
    const clauses = [];
    let cl = [];
    for (const w of vis) {
      const prev = cl[cl.length - 1];
      if (prev && (w.outStartMs - prev.outEndMs > 600 || w.src !== prev.src)) { clauses.push(cl); cl = []; }
      cl.push(w);
      if (/[.?!,;:]$/.test(w.text)) { clauses.push(cl); cl = []; }
    }
    if (cl.length) clauses.push(cl);
    // 2) merge a 1-2 word clause into its neighbour when the result still fits one page.
    for (let k = 0; k < clauses.length; k++) {
      const c = clauses[k], nx = clauses[k + 1];
      if (!nx) continue;
      const joinable = nx[0].src === c[c.length - 1].src && nx[0].outStartMs - c[c.length - 1].outEndMs <= 600;
      const fits = Math.min(c.length, nx.length) === 1 || (Math.min(c.length, nx.length) <= 2 && c.length + nx.length <= maxWords);
      if (joinable && fits && !/[.?!]$/.test(c[c.length - 1].text)) {
        clauses.splice(k, 2, c.concat(nx)); k--;
      }
    }
    // 3) chunk each clause into balanced pages of at most maxWords.
    for (const c of clauses) {
      const n = Math.ceil(c.length / maxWords), size = Math.ceil(c.length / n);
      for (let k = 0; k < c.length; k += size) pages.push(c.slice(k, k + size));
    }
  }
  const capPages = pages.map((pg, k) => {
    const next = pages[k + 1];
    let end = pg[pg.length - 1].outEndMs + 250;
    if (next) end = Math.min(end, next[0].outStartMs);
    return { startMs: pg[0].outStartMs, endMs: Math.max(end, pg[pg.length - 1].outEndMs), words: pg };
  });

  const wordOut = {}, wordOutEnd = {};
  for (const w of outWords) { wordOut[w.src + ':' + w.i] = w.outStartMs; wordOutEnd[w.src + ':' + w.i] = w.outEndMs; }
  // Anchor resolution: if the anchor word was cut, use the next kept word from the same source.
  const anchor = (src, i) => {
    for (let k = i; k < i + 50; k++) if (wordOut[src + ':' + k] != null) return wordOut[src + ':' + k];
    return null;
  };
  const chapters = (edit.chapters || []).map(c => ({ title: c.title, atWord: c.atWord, src: c.src, outMs: anchor(c.src, c.atWord) }));
  const anchorEnd = (src, i) => {
    for (let k = i; k > i - 50; k--) if (wordOutEnd[src + ':' + k] != null) return wordOutEnd[src + ':' + k];
    return null;
  };
  // Screen recordings: click ripples, placed where the click lands on screen after zoom + fill-crop.
  const screenOverlays = [];
  for (const so of edit.sources) {
    const sc = so.screen; if (!sc || !sc.clicks) continue;
    const m = srcMap[so.id];
    for (const c of sc.clicks) {
      const p = pieces.find(q => (q.video ? q.video.src : q.src) === so.id && !q.freeze &&
        c.ms >= (q.video ? q.video.inMs : q.inMs) && c.ms < (q.video ? q.video.inMs : q.inMs) + (q.outMs - q.inMs));
      if (!p) continue;
      const pin = p.video ? p.video.inMs : p.inMs;
      const v = screenView(sc, c.ms);
      const u = (c.x - v.left) / v.w, vv = (c.y - v.top) / v.h;            // position in the zoomed picture (0..1)
      const sw = m.width || edit.format.width, sh = m.height || edit.format.height, F = edit.format;
      const k = Math.max(F.width / sw, F.height / sh);                      // fill-crop into the output frame
      const cxp = so.cropX != null ? so.cropX : 0.5, cyp = so.cropY != null ? so.cropY : 0.5;
      const ox = (sw * k - F.width) * cxp, oy = (sh * k - F.height) * cyp;
      const x = (u * sw * k - ox) / F.width, y = (vv * sh * k - oy) / F.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) continue;
      screenOverlays.push({ id: 'click' + c.ms, kind: 'click', props: { x, y }, durMs: 650, outMs: Math.round(p.outStartMs + (c.ms - pin) / p.speed) });
    }
  }
  const overlays = (edit.overlays || []).map(o => {
    // Anchor: a spoken word (src+atWord), a segment start (atSeg + offsetMs — for freeze frames / B-roll holds), or absolute output atMs.
    const segStart = o.atSeg != null ? (pieces.find(q => q.seg === o.atSeg) || {}).outStartMs : null;
    const outMs = o.atMs != null ? o.atMs : segStart != null ? Math.round(segStart + (o.offsetMs || 0)) : anchor(o.src, o.atWord);
    const endMs = o.toWord != null ? anchorEnd(o.src, o.toWord) + (o.tailMs != null ? o.tailMs : 200) : null;
    const dur = endMs != null && outMs != null ? Math.max(500, endMs - outMs) : (o.durMs || 3000);
    return { id: o.id, kind: o.kind, props: o.props || {}, durMs: Math.min(dur, durationMs - (outMs || 0)), outMs, broll: o.broll || null };
  }).filter(o => o.outMs != null).concat(screenOverlays);

  // Sound effects: explicit events (atMs in output time, or src+atWord) plus automatic ones on graphics/transitions.
  const A = edit.audio || {};
  const sfx = [];
  for (const e of A.sfx || []) {
    const segT = e.atSeg != null ? (pieces.find(q => q.seg === e.atSeg) || {}).outStartMs : null;
    const t = e.atMs != null ? e.atMs : segT != null ? segT : anchor(e.src, e.atWord);
    if (t != null) sfx.push({ name: e.name, outMs: Math.max(0, Math.round(t + (e.offsetMs || 0))), gainDb: e.gainDb != null ? e.gainDb : -12 });
  }
  if (A.autoSfx !== false) {
    const AUTO = { stat: ['pop', 0, -11], keyword: ['pop', 0, -12], circle: ['whip', 0, -16], arrow: ['whip', 0, -16], highlight: ['whip', 0, -18],
      listing: ['whoosh', -120, -14], stamp: ['boom', 80, -12], drive: ['whoosh', -120, -14], progress: ['tick', 0, -14], click: ['click', 0, -10] };
    for (const o of overlays) if (AUTO[o.kind] && !(o.props && o.props.sfx === false)) sfx.push({ name: (o.props && o.props.sfx) || AUTO[o.kind][0], outMs: Math.max(0, o.outMs + AUTO[o.kind][1]), gainDb: AUTO[o.kind][2], auto: true });
    if (edit.chapterCards) chapters.forEach((c, k) => { if (k > 0 && c.outMs != null) sfx.push({ name: 'whoosh', outMs: Math.max(0, c.outMs - 50), gainDb: -14, auto: true }); });
    const TS = { whip: ['whoosh', -150, -13], slide: ['whoosh', -150, -15], wipe: ['whoosh', -150, -15], flash: ['whoosh', -180, -15], glitch: ['glitch', 0, -14],
      punch: ['whip', -40, -17], circle: ['whoosh', -150, -16], blur: ['whoosh', -150, -16] };
    for (const seg of edit.segments) {
      const t = seg.transIn; if (!t || !TS[t.type] || t.sfx === false) continue;
      const pc = pieces.find(q => q.seg === seg.id); if (!pc || pc.outStartMs === 0) continue;
      sfx.push({ name: t.sfx || TS[t.type][0], outMs: Math.max(0, Math.round(pc.outStartMs + TS[t.type][1])), gainDb: TS[t.type][2], auto: true });
    }
  }
  // Lint: J/L cuts only make sense across different picture sources (same talking-head shot = lips visibly out of sync).
  edit.segments.forEach((seg, k) => {
    const t = seg.transIn; if (!t || !/^[jl]cut$/.test(t.type) || k === 0) return;
    const pv = edit.segments[k - 1], pic = s => (s.video && s.video.src) || s.src;
    if (pic(pv) === pic(seg)) findings.push({ type: 'jl_cut_same_picture', seg: seg.id, note: 'J/L cut between two pieces of the same shot — lips will be out of sync; use crossfade/punch or a different picture source' });
  });
  sfx.sort((a, b) => a.outMs - b.outMs);

  return {
    schema: 'nesttrack.compiled/1', rev: edit.rev, format: edit.format, durationMs, sfx,
    pieces: pieces.map(p => ({ seg: p.seg, src: p.src, inMs: p.inMs, outMs: p.outMs, outStartMs: p.outStartMs, durMs: p.durMs, speed: p.speed, freeze: !!p.freeze, gain: p.gain, video: p.video || null, firstWord: p.words[0] ? p.words[0].i : null, lastWord: p.words.length ? p.words[p.words.length - 1].i : null })),
    words: outWords, captions: capPages, chapters, overlays, findings,
  };
}

module.exports = { compile, screenView };
