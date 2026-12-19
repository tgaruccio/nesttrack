// Turns a transcript into the parts of a video to keep, and builds the render spec.

const FILLER = /^(u+m+|u+h+|uhm+|e+r+m+|a+h+|h+m+|m+h*m+)$/i;
export const LOOKS = ['bold', 'clean', 'minimal', 'cinematic'];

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
  return { instructions: '', cutUms: true, captions: true, photosOver: true, aspect: '9:16', look: 'bold',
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
