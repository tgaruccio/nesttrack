'use strict';
// NestTrack Video Studio — FFmpeg renderer.
// Usage: node render.js <edit.json> <outDir> [--draft] [--budget SECONDS] [--all]
//   Pieces are rendered one at a time and skipped if they already exist, so the job can be resumed.
//   --budget N : stop starting new pieces after N seconds (use 150 on Tom's Mac, where each command is capped at 180 s)
//   --all      : no budget, and finish in the same run (use in the cloud workspace, run in the background)
//   Finishing (concat + loudness + MP4) happens once every piece exists, or when --finish is passed.
//   --clean    : no burned captions or graphics (footage source for Remotion scenes)
// Each piece: frame-exact seek, fill-crop, grade, burned captions/graphics at its output offset, de-clicked audio.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// How many samples an audio filter chain delays the sound by: the chain runs over the first 20 s of the file, and
// the cleaned sound is lined up against the original (coarse at 6 kHz, then exact at 48 kHz). 0 if unsure.
function chainLag(file, chain) {
  try {
    const pcm = af => { const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-t', '20', '-vn', '-af', af + ',pan=mono|c0=0.5*c0+0.5*c1', '-ar', '48000', '-f', 's16le', '-'], { timeout: 120000, maxBuffer: 1 << 26 });
      const b = r.stdout || Buffer.alloc(0); return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.length / 2)); };
    const A = pcm('aformat=sample_rates=48000:channel_layouts=stereo'), B = pcm(chain);
    const n = Math.min(A.length, B.length) - 4800; if (n < 48000) return 0;
    const dec = (x, k) => { const o = new Float32Array(Math.floor(x.length / k)); for (let i = 0; i < o.length; i++) o[i] = x[i * k]; return o; };
    const corr = (x, y, lag, step, len) => { let s = 0, ex = 0, ey = 0; for (let i = 0; i < len; i += step) { const u = x[i], v = y[i + lag]; s += u * v; ex += u * u; ey += v * v; } return ex && ey ? s / Math.sqrt(ex * ey) : 0; };
    const a8 = dec(A, 8), b8 = dec(B, 8), n8 = Math.floor(n / 8);
    let best = 0, bc = -1;
    for (let L = 0; L <= 600; L++) { const c = corr(a8, b8, L, 1, n8); if (c > bc) { bc = c; best = L; } }
    if (bc < 0.5) return 0;
    let fine = best * 8, fc = -1;
    for (let L = Math.max(0, best * 8 - 12); L <= best * 8 + 12; L++) { const c = corr(A, B, L, 4, n); if (c > fc) { fc = c; fine = L; } }
    return fine > 0 && fine < 4800 ? fine : 0;
  } catch (e) { console.error('sound delay check skipped: ' + e.message); return 0; }
}
const { compile } = require('./compiler');

// ---------- fonts: Inter in the cloud workspace, Lato on Tom's Mac VM ----------
const fc = (() => { try { return spawnSync('fc-list', [':', 'family'], { encoding: 'utf8' }).stdout || ''; } catch (e) { return ''; } })();
const HAS_INTER = /Inter ExtraBold/.test(fc) || /\bInter\b/.test(fc);
const FONT = HAS_INTER ? { heavy: 'Inter ExtraBold', black: 'Inter Black' } : { heavy: 'Lato Heavy', black: 'Lato Black' };

// ---------- helpers ----------
function hexToAss(hex) { const h = hex.replace('#', ''); return '&H00' + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2); }
function assTime(ms) { const cs = Math.round(ms / 10); const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100; return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`; }
function srtTime(ms) { const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, x = Math.round(ms % 1000); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(x).padStart(3, '0')}`; }
function ytTime(ms) { const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0'); }
function esc(t) { return String(t).replace(/\\/g, '\\\\').replace(/{/g, '(').replace(/}/g, ')'); }

// ---------- graphics + captions (ASS) ----------
const PINE0 = '&H00566E0F', MINT0 = '&H00CFF09F', IVORY = '&H00E6EFF4', WHITE = '&H00FFFFFF';
function buildAss(compiled, edit) {
  // The agent's brand colours (edit.brand: accent = highlight/pop colour, base = panel colour). Without one, the original greens.
  const BR = edit.brand && typeof edit.brand === 'object' ? edit.brand : {};
  const okHex = h => typeof h === 'string' && /^#[0-9A-Fa-f]{6}$/.test(h);
  const ACC = okHex(BR.accent) ? BR.accent : null, BASE = okHex(BR.base) ? BR.base : null;
  const PINE = BASE ? hexToAss(BASE) : PINE0, MINT = ACC ? hexToAss(ACC) : MINT0;
  const C = edit.captions || {}, F = edit.format;
  const W = F.width, H = F.height, horiz = W > H;
  const u = Math.min(W, H) / 1080;                         // 1.0 for 1080p landscape and 1080x1920 portrait
  const capSize = Math.round((horiz ? 52 : 76) * u);
  const hi = hexToAss(C.highlight || '#9FF0CF');
  const capY = Math.round(H * (C.yPct != null ? C.yPct : (horiz ? 0.9 : 0.72)));
  const side = Math.round(W * 0.09);
  const S = (name, font, size, fill, back, bw) => `Style: ${name},${font},${Math.round(size)},${fill},${fill},${back},&H80000000,0,0,0,0,100,100,0,0,3,${Math.round(bw)},0,7,${side},${side},0,1`;
  let out = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n`;
  // Caption looks (captions.look): plate (default: words on a soft green plate), outline (white with a black
  // outline, no plate), minimal (smaller, soft shadow), caps (big uppercase, outline). Highlight colour from captions.highlight.
  const CL = C.look || 'plate';
  if (CL === 'outline') out += `Style: Cap,${FONT.black},${capSize},${WHITE},${WHITE},&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${Math.round(capSize * 0.09)},${Math.round(capSize * 0.03)},7,${side},${side},0,1\n`;
  else if (CL === 'minimal') out += `Style: Cap,${FONT.heavy},${Math.round(capSize * 0.82)},${WHITE},${WHITE},&H60000000,&H96000000,0,0,0,0,100,100,0,0,1,${Math.max(1, Math.round(capSize * 0.02))},${Math.round(capSize * 0.05)},7,${side},${side},0,1\n`;
  else if (CL === 'caps') out += `Style: Cap,${FONT.black},${Math.round(capSize * 1.12)},${WHITE},${WHITE},&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${Math.round(capSize * 0.1)},0,7,${side},${side},0,1\n`;
  else out += S('Cap', FONT.heavy, capSize, WHITE, '&H20' + PINE.slice(4), capSize * 0.21) + '\n';
  out += S('LTName', FONT.black, 58 * u, WHITE, PINE, 16 * u) + '\n';
  out += S('LTRole', FONT.heavy, 34 * u, PINE, IVORY, 12 * u) + '\n';
  out += S('ChNum', FONT.heavy, 26 * u, MINT, PINE, 10 * u) + '\n';
  out += S('ChTitle', FONT.black, 46 * u, WHITE, PINE, 14 * u) + '\n';
  out += S('StatVal', FONT.black, 112 * u, MINT, PINE, 18 * u) + '\n';
  out += S('StatLabel', FONT.heavy, 34 * u, WHITE, PINE, 12 * u) + '\n';
  out += `Style: Gfx,${FONT.black},60,${WHITE},${WHITE},&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1\n`;
  out += `\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
  const ev = (layer, s, e, style, text) => { out += `Dialogue: ${layer},${assTime(s)},${assTime(e)},${style},,0,0,0,,${text}\n`; };
  const X = Math.round((horiz ? 96 : 80) * u), off = -Math.round(900 * u);
  const slide = (yy, delay) => `{\\an7\\move(${off},${yy},${X},${yy},${delay},${delay + 340})\\fad(0,280)}`;
  // Layout per orientation (portrait keeps clear of the bottom 20% that Reels/TikTok cover).
  const L = horiz
    ? { ltName: H - 360 * u, ltRole: H - 270 * u, chNum: 56 * u, chTitle: 104 * u, statVal: 330 * u, statLabel: 490 * u }
    : { ltName: H * 0.56, ltRole: H * 0.56 + 90 * u, chNum: H * 0.08, chTitle: H * 0.08 + 48 * u, statVal: H * 0.22, statLabel: H * 0.22 + 160 * u };

  if (C.enabled) for (const pg of compiled.captions) {
    const ws = pg.words;
    for (let k = 0; k < ws.length; k++) {
      const s = k === 0 ? pg.startMs : ws[k].outStartMs;
      const e = k === ws.length - 1 ? pg.endMs : ws[k + 1].outStartMs;
      if (e <= s) continue;
      const pop = k === 0 ? '\\fscx90\\fscy90\\t(0,90,\\fscx100\\fscy100)' : '';
      const text = ws.map((w, j) => { const t = esc(C.uppercase || CL === 'caps' ? w.text.toUpperCase() : w.text); return j === k ? `{\\c${hi}}${t}{\\c${WHITE}}` : t; }).join(' ');
      ev(5, s, e, 'Cap', `{\\an5\\pos(${W / 2},${capY})${pop}}${text}`);
    }
  }
  if (edit.chapterCards) compiled.chapters.forEach((c, k) => {
    if (k === 0 || c.outMs == null) return;
    const s = c.outMs + 150, e = s + 3200;
    ev(3, s, e, 'ChNum', slide(Math.round(L.chNum), 0) + `CHAPTER ${String(k + 1).padStart(2, '0')}`);
    ev(3, s, e, 'ChTitle', slide(Math.round(L.chTitle), 90) + esc(c.title));
  });
  for (const o of compiled.overlays) {
    if (o.kind === 'broll') continue;
    const s = o.outMs, e = o.outMs + o.durMs;
    if (o.kind === 'lowerThird') {
      ev(4, s, e, 'LTName', slide(Math.round(L.ltName), 0) + esc(o.props.name));
      ev(4, s, e, 'LTRole', slide(Math.round(L.ltRole), 130) + esc(o.props.role));
    } else if (o.kind === 'stat') {
      const pop = `\\fscx70\\fscy70\\t(0,170,\\fscx106\\fscy106)\\t(170,280,\\fscx100\\fscy100)\\fad(100,260)`;
      ev(4, s, e, 'StatVal', `{\\an7\\pos(${X + Math.round(24 * u)},${Math.round(L.statVal)})${pop}}` + esc(o.props.value));
      ev(4, s + 120, e, 'StatLabel', `{\\an7\\pos(${X + Math.round(24 * u)},${Math.round(L.statLabel)})\\fad(160,260)}` + esc(o.props.label));
    } else {
      gfx(o, s, e);
    }
  }
  return out;

  // ---------- emphasis graphics + real-estate templates (all vector/ASS: fast, burn per piece, work on FFmpeg 4.4) ----------
  // Positions are fractions of the frame (props.x/y or props.rect [x,y,w,h]) so one edit works in 9:16 and 16:9.
  function gfx(o, s, e) {
    const P = o.props || {};
    const C = { mint: '#9FF0CF', pine: '#0F6E56', green: '#1D9E75', ivory: '#F4EFE6', white: '#FFFFFF', red: '#E0452F', lime: '#CCFF00', yellow: '#FFE14D', charcoal: '#12151B' };
    if (ACC) { C.mint = C.lime = C.green = ACC; } if (BASE) C.pine = BASE;
    C.accent = C.brand = C.lime;
    const c = (n, d) => hexToAss(C[n] || n || C[d] || d);
    const px = (fx, dim) => Math.round(fx * dim);
    const base = (fs_, font) => `\\fn${font || FONT.black}\\fs${Math.round(fs_)}\\bord0\\shad0`;
    const drawEv = (layer, a, b, tags, path) => ev(layer, a, b, 'Gfx', `{\\an7\\pos(0,0)\\p1${tags}}${path}{\\p0}`);
    const ell = (cx, cy, rx, ry) => { const k = 0.5523, f = v => Math.round(v);
      return `m ${f(cx + rx)} ${f(cy)} b ${f(cx + rx)} ${f(cy + k * ry)} ${f(cx + k * rx)} ${f(cy + ry)} ${f(cx)} ${f(cy + ry)} b ${f(cx - k * rx)} ${f(cy + ry)} ${f(cx - rx)} ${f(cy + k * ry)} ${f(cx - rx)} ${f(cy)} b ${f(cx - rx)} ${f(cy - k * ry)} ${f(cx - k * rx)} ${f(cy - ry)} ${f(cx)} ${f(cy - ry)} b ${f(cx + k * rx)} ${f(cy - ry)} ${f(cx + rx)} ${f(cy - k * ry)} ${f(cx + rx)} ${f(cy)}`; };
    const rrect = (x, y, w, h, r) => { const f = Math.round; r = Math.min(r, w / 2, h / 2);
      return `m ${f(x + r)} ${f(y)} l ${f(x + w - r)} ${f(y)} b ${f(x + w)} ${f(y)} ${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + r)} l ${f(x + w)} ${f(y + h - r)} b ${f(x + w)} ${f(y + h)} ${f(x + w)} ${f(y + h)} ${f(x + w - r)} ${f(y + h)} l ${f(x + r)} ${f(y + h)} b ${f(x)} ${f(y + h)} ${f(x)} ${f(y + h)} ${f(x)} ${f(y + h - r)} l ${f(x)} ${f(y + r)} b ${f(x)} ${f(y)} ${f(x)} ${f(y)} ${f(x + r)} ${f(y)}`; };
    const rect = P.rect || [0.3, 0.3, 0.4, 0.15];
    const [rx, ry, rw, rh] = [px(rect[0], W), px(rect[1], H), px(rect[2], W), px(rect[3], H)];
    switch (o.kind) {
      case 'keyword': {          // big word slam: props.text, color (mint|lime|red|white|yellow), y (0..1, default 0.2)
        const y = px(P.y != null ? P.y : 0.2, H), fsz = (P.size || (horiz ? 120 : 150)) * u;
        const pop = `\\fscx40\\fscy40\\t(0,140,\\fscx112\\fscy112)\\t(140,240,\\fscx100\\fscy100)\\fad(60,200)`;
        ev(6, s, e, 'Gfx', `{\\an5\\pos(${W / 2},${y})${base(fsz)}\\c${c(P.color, 'mint')}\\3c&H00000000\\bord${Math.round(10 * u)}\\shad${Math.round(6 * u)}\\4c&H80000000${pop}}` + esc(P.upper === false ? P.text : String(P.text).toUpperCase()));
        break;
      }
      case 'circle': {           // hand-drawn ring around props.rect, wipes on left->right
        const cx = rx + rw / 2, cy = ry + rh / 2, bw = Math.round((P.width || 9) * u);
        const ring = ell(cx, cy, rw / 2 + 14 * u, rh / 2 + 14 * u) + ' ' + ell(cx + 6 * u, cy - 4 * u, rw / 2 + 22 * u, rh / 2 + 10 * u);
        drawEv(6, s, e, `\\1a&HFF&\\3c${c(P.color, 'red')}\\bord${bw}\\shad0\\clip(${rx - 60},${ry - 60},${rx - 59},${ry + rh + 60})\\t(0,${P.drawMs || 380},\\clip(${rx - 60},${ry - 60},${rx + rw + 60},${ry + rh + 60}))\\fad(0,200)`, ring);
        break;
      }
      case 'highlight': {        // highlighter swipe behind props.rect
        drawEv(2, s, e, `\\1c${c(P.color, 'yellow')}\\1a&H90&\\bord0\\clip(${rx},${ry},${rx + 1},${ry + rh})\\t(0,${P.drawMs || 300},\\clip(${rx},${ry},${rx + rw},${ry + rh}))\\fad(0,200)`, rrect(rx, ry, rw, rh, 8 * u));
        break;
      }
      case 'arrow': {            // arrow pointing at props.x/y, slides in from props.from (left|right|top|bottom)
        const tx = px(P.x != null ? P.x : 0.5, W), ty = px(P.y != null ? P.y : 0.5, H), L_ = 170 * u, T = 34 * u, HD = 70 * u;
        const dir = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] }[P.from || 'left'];
        const ang = Math.atan2(-dir[1], -dir[0]); const cs = Math.cos(ang), sn = Math.sin(ang);
        const pt = (a, b) => `${Math.round(tx + a * cs - b * sn)} ${Math.round(ty + a * sn + b * cs)}`;   // a along arrow (0 = tip), b across
        const shape = `m ${pt(0, 0)} l ${pt(-HD, -HD * 0.8)} l ${pt(-HD, -T / 2)} l ${pt(-L_, -T / 2)} l ${pt(-L_, T / 2)} l ${pt(-HD, T / 2)} l ${pt(-HD, HD * 0.8)}`;
        const ox = Math.round(dir[0] * 120 * u), oy = Math.round(dir[1] * 120 * u);
        ev(6, s, e, 'Gfx', `{\\an7\\move(${ox},${oy},0,0,0,220)\\p1\\1c${c(P.color, 'red')}\\3c&H00FFFFFF\\bord${Math.round(5 * u)}\\shad0\\fad(80,200)}${shape}{\\p0}`);
        break;
      }
      case 'progress': {         // list progress: props.step, total, label — segmented bar at the top
        const n = P.total || 5, st = P.step || 1, bw = W * 0.72, x0 = (W - bw) / 2, y0 = (horiz ? 0.06 : 0.07) * H, gap = 10 * u, sw = (bw - gap * (n - 1)) / n, sh = 16 * u;
        for (let i = 0; i < n; i++) {
          const done = i < st;
          drawEv(5, s, e, `\\1c${c(done ? 'mint' : 'white')}\\1a${done ? '&H00&' : '&H99&'}\\bord0${i === st - 1 ? `\\t(0,250,\\1c${c('mint')})` : ''}\\fad(150,200)`, rrect(x0 + i * (sw + gap), y0, sw, sh, sh / 2));
        }
        if (P.label) ev(5, s, e, 'Gfx', `{\\an8\\pos(${W / 2},${Math.round(y0 + sh + 18 * u)})${base(54 * u, FONT.heavy)}\\c&H00FFFFFF\\3c${PINE}\\bord${Math.round(10 * u)}\\fad(150,200)}${esc(`${st}/${n}  ${P.label}`)}`);
        break;
      }
      case 'listing': {          // listing card: props.price, beds, baths, sqft, address (only Tom's numbers / the MLS sheet)
        const cw = (horiz ? 0.36 : 0.84) * W, ch = 250 * u, x0 = horiz ? 80 * u : (W - cw) / 2, y0 = horiz ? H - ch - 120 * u : 0.5 * H;
        const mv = `\\move(${x0},${y0 + 60 * u},${x0},${y0},0,260)`;
        ev(5, s, e, 'Gfx', `{\\an7${mv}\\p1\\1c${c('ivory')}\\bord0\\shad${Math.round(8 * u)}\\4c&H90000000\\fad(120,220)}${rrect(0, 0, cw, ch, 26 * u)}{\\p0}`);
        ev(5, s, e, 'Gfx', `{\\an7${mv}\\p1\\1c${c('pine')}\\bord0\\fad(120,220)}${rrect(0, 0, 18 * u, ch, 9 * u)}{\\p0}`);
        const tmv = (dx, dy) => `\\move(${Math.round(x0 + dx)},${Math.round(y0 + dy + 60 * u)},${Math.round(x0 + dx)},${Math.round(y0 + dy)},0,260)`;
        if (P.price) ev(6, s, e, 'Gfx', `{\\an7${tmv(44 * u, 26 * u)}${base(76 * u)}\\c${c('pine')}\\fad(120,220)}${esc(P.price)}`);
        const facts = [P.beds && `${P.beds} bd`, P.baths && `${P.baths} ba`, P.sqft && `${P.sqft} sq ft`].filter(Boolean).join('  ·  ');
        if (facts) ev(6, s + 80, e, 'Gfx', `{\\an7${tmv(46 * u, 120 * u)}${base(44 * u, FONT.heavy)}\\c&H002A2A2A\\fad(120,220)}${esc(facts)}`);
        if (P.address) ev(6, s + 140, e, 'Gfx', `{\\an7${tmv(46 * u, 180 * u)}${base(34 * u, FONT.heavy)}\\c&H00666666\\fad(120,220)}${esc(P.address)}`);
        break;
      }
      case 'stamp': {            // JUST SOLD / UNDER CONTRACT / JUST LISTED stamp slam
        const y = px(P.y != null ? P.y : 0.36, H), col = c(P.color, 'red');
        const slam = `\\frz-12\\fscx260\\fscy260\\t(0,160,\\fscx92\\fscy92)\\t(160,260,\\fscx100\\fscy100)\\fad(0,250)`;
        ev(6, s, e, 'Gfx', `{\\an5\\pos(${W / 2},${y})${base((P.size || 120) * u)}\\c${col}\\3c${col}\\bord${Math.round(4 * u)}\\1a&H00&${slam}}${esc(String(P.text || 'JUST SOLD').toUpperCase())}`);
        ev(5, s, e, 'Gfx', `{\\an7\\pos(0,0)\\org(${W / 2},${y})${slam}\\p1\\1a&HFF&\\3c${col}\\bord${Math.round(10 * u)}}${rrect(W / 2 - 0.38 * W, y - 95 * u, 0.76 * W, 190 * u, 22 * u)}{\\p0}`);
        break;
      }
      case 'drive': {            // drive-time card: props.from, to, minutes ("Westlake → Bay Village · 8 min") — stylized, no map tiles
        const y = px(P.y != null ? P.y : (horiz ? 0.16 : 0.2), H), cw = (horiz ? 0.5 : 0.86) * W, x0 = (W - cw) / 2, ch = 190 * u;
        ev(5, s, e, 'Gfx', `{\\an7\\pos(${x0},${y})\\p1\\1c${c('charcoal')}\\1a&H18&\\bord0\\fad(150,220)}${rrect(0, 0, cw, ch, 28 * u)}{\\p0}`);
        const dotY = y + 120 * u, a = x0 + 70 * u, b = x0 + cw - 70 * u;
        drawEv(6, s, e, `\\1c${c('lime')}\\bord0\\clip(${a - 20},${dotY - 30},${a - 19},${dotY + 30})\\t(150,${150 + (P.drawMs || 700)},\\clip(${a - 20},${dotY - 30},${b + 20},${dotY + 30}))\\fad(0,220)`,
          Array.from({ length: 14 }, (_, i) => { const x = a + (b - a) * i / 13; return `m ${Math.round(x - 6)} ${Math.round(dotY - 6)} l ${Math.round(x + 6)} ${Math.round(dotY - 6)} l ${Math.round(x + 6)} ${Math.round(dotY + 6)} l ${Math.round(x - 6)} ${Math.round(dotY + 6)}`; }).join(' ')
          + ' ' + ell(a, dotY, 18 * u, 18 * u) + ' ' + ell(b, dotY, 18 * u, 18 * u));
        ev(6, s, e, 'Gfx', `{\\an7\\pos(${Math.round(a - 18 * u)},${Math.round(y + 26 * u)})${base(44 * u, FONT.heavy)}\\c&H00FFFFFF\\fad(150,220)}${esc(P.from || '')}`);
        ev(6, s + 300, e, 'Gfx', `{\\an9\\pos(${Math.round(b + 18 * u)},${Math.round(y + 26 * u)})${base(44 * u, FONT.heavy)}\\c&H00FFFFFF\\fad(150,220)}${esc(P.to || '')}`);
        if (P.minutes != null) ev(7, s + 150 + (P.drawMs || 700), e, 'Gfx', `{\\an5\\pos(${W / 2},${Math.round(dotY - 2)})${base(48 * u)}\\c${c('charcoal')}\\3c${c('lime')}\\bord${Math.round(14 * u)}\\fscx60\\fscy60\\t(0,150,\\fscx100\\fscy100)\\fad(0,220)}${esc(P.minutes + ' min')}`);
        break;
      }
      case 'headline': {         // shorts title card — says plainly what the video is about. props.text (auto-wraps to <=4 lines; '|' forces breaks),
        // accent (index of the lime line, default 0), y (top edge; vertical default 0.44 = over the chest, between face and captions), size.
        // Fully visible on the FIRST frame (no fade-in at 0) so the cover / feed preview shows it; fades out at the end.
        const fsz = (P.size || (horiz ? 66 : 64)) * u, lh = fsz * 1.14, maxW = W * 0.88;
        const perLine = Math.max(10, Math.floor((maxW - 90 * u) / (fsz * 0.5)));
        let lines = [];
        for (const part of String(P.text).split('|')) {
          let cur = '';
          for (const word of part.trim().split(/\s+/)) {
            if (cur && (cur + ' ' + word).length > perLine) { lines.push(cur); cur = word; } else cur = cur ? cur + ' ' + word : word;
          }
          if (cur) lines.push(cur);
        }
        if (lines.length > 5) console.error('headline too long: ' + lines.length + ' lines — shorten props.text'); lines = lines.slice(0, 5);
        const y0 = px(P.y != null ? P.y : (horiz ? 0.1 : 0.44), H);
        const tw = Math.min(maxW, Math.max(...lines.map(t => t.length)) * fsz * 0.52 + 90 * u), th = lines.length * lh + 46 * u;
        const x0 = (W - tw) / 2, acc = P.accent != null ? P.accent : 0;
        const fadeIn = s < 40 ? 0 : 160;
        ev(8, s, e, 'Gfx', `{\\an7\\pos(${Math.round(x0)},${Math.round(y0)})\\p1\\1c${c('charcoal')}\\1a&H14&\\bord0\\shad${Math.round(10 * u)}\\4c&H80000000\\fad(${fadeIn},300)}${rrect(0, 0, tw, th, 24 * u)}{\\p0}`);
        ev(8, s, e, 'Gfx', `{\\an7\\pos(${Math.round(x0)},${Math.round(y0)})\\p1\\1c${c('lime')}\\bord0\\fad(${fadeIn},300)}${rrect(0, 0, 14 * u, th, 7 * u)}{\\p0}`);
        lines.forEach((t, k) => ev(9, s, e, 'Gfx', `{\\an5\\pos(${Math.round(W / 2 + 7 * u)},${Math.round(y0 + 23 * u + lh * (k + 0.5))})${base(fsz)}\\c${k === acc ? c('lime') : '&H00FFFFFF'}\\fad(${fadeIn},300)}${esc(P.upper === true ? t.toUpperCase() : t)}`));
        break;
      }
      case 'click': {            // screen-recording click ripple (auto from screen.clicks)
        const x = px(P.x, W), y = px(P.y, H), r = 30 * u;
        ev(7, s, e, 'Gfx', `{\\an5\\pos(${x},${y})\\p1\\1a&HFF&\\3c${c('green')}\\bord${Math.round(6 * u)}\\fscx40\\fscy40\\t(0,450,\\fscx170\\fscy170)\\fad(0,300)}${ell(0, 0, r, r)}{\\p0}`);
        ev(7, s, s + 260, 'Gfx', `{\\an5\\pos(${x},${y})\\p1\\1c${c('green')}\\1a&H40&\\bord0\\fad(0,150)}${ell(0, 0, 12 * u, 12 * u)}{\\p0}`);
        break;
      }
      case 'endscreen': {        // YouTube end screen (last 5–20 s, 16:9): two video slots + subscribe circle placeholders, "Watch next" title
        const bw = 0.34 * W, bh = bw * 9 / 16, y0 = 0.3 * H;
        ev(4, s, e, 'Gfx', `{\\an7\\pos(0,0)\\p1\\1c${c('charcoal')}\\1a&H30&\\bord0\\fad(300,0)}m 0 0 l ${W} 0 l ${W} ${H} l 0 ${H}{\\p0}`);
        ev(5, s, e, 'Gfx', `{\\an8\\pos(${W / 2},${Math.round(0.12 * H)})${base(72 * u)}\\c&H00FFFFFF\\fad(300,0)}${esc(P.title || 'Watch next')}`);
        for (const x of [0.1 * W, 0.56 * W]) ev(5, s, e, 'Gfx', `{\\an7\\pos(${Math.round(x)},${Math.round(y0)})\\p1\\1a&HFF&\\3c${c('lime')}\\bord${Math.round(4 * u)}\\fad(300,0)}${rrect(0, 0, bw, bh, 16 * u)}{\\p0}`);
        ev(5, s, e, 'Gfx', `{\\an7\\pos(0,0)\\p1\\1a&HFF&\\3c${c('lime')}\\bord${Math.round(4 * u)}\\fad(300,0)}${ell(W / 2, 0.74 * H, 85 * u, 85 * u)}{\\p0}`);
        break;
      }
    }
  }
}
function buildSrt(compiled) { return compiled.captions.map((pg, k) => `${k + 1}\n${srtTime(pg.startMs)} --> ${srtTime(pg.endMs)}\n${pg.words.map(w => w.text).join(' ')}\n`).join('\n'); }

// ---------- color grade ----------
// grade: { look: 'none'|'film'|'warm'|'cool', intensity: 0..1, exposure: -0.1..0.1, contrast: 1, saturation: 1, lut: 'file.cube' }
const LOOKS = {
  film: 'curves=preset=medium_contrast,colorbalance=rs=0.03:bs=-0.03:rh=0.02:bh=-0.02,eq=saturation=0.92',
  warm: 'colorbalance=rs=0.05:gs=0.01:bs=-0.05:rm=0.03:bm=-0.03',
  cool: 'colorbalance=rs=-0.04:bs=0.05:rm=-0.02:bm=0.03',
};
function gradeFilter(g, root) {
  if (!g) return '';
  const parts = [];
  const ex = g.exposure || 0, ct = g.contrast || 1, sat = g.saturation || 1;
  if (ex || ct !== 1 || sat !== 1) parts.push(`eq=brightness=${ex}:contrast=${ct}:saturation=${sat}`);
  let look = g.lut ? `lut3d=file='${path.resolve(root, g.lut).replace(/:/g, '\\:')}'` : (LOOKS[g.look] || '');
  if (look) {
    const i = g.intensity != null ? g.intensity : 0.3;
    parts.push(i >= 0.999 ? look : `split[ga][gb];[gb]${look}[gc];[ga][gc]blend=all_mode=normal:all_opacity=${i}`);
  }
  return parts.length ? ',' + parts.join(',') : '';
}

function main() {
  const argv = process.argv.slice(2);
  const [editPath, outDir] = argv;
  const draft = argv.includes('--draft'), all = argv.includes('--all');
  const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? Number(argv[i + 1]) : d; };
  const root = path.dirname(path.resolve(editPath));
  const edit = JSON.parse(fs.readFileSync(editPath, 'utf8'));
  const media = {};
  for (const s of edit.sources) media[s.mediaId] = JSON.parse(fs.readFileSync(path.join(root, 'media', s.mediaId + '.json'), 'utf8'));
  const compiled = compile(edit, media);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'compiled.json'), JSON.stringify(compiled, null, 1));
  const assPath = path.resolve(outDir, 'captions.ass');
  // --clean: no burned captions/graphics (use as the footage source for a Remotion scene).
  const burn = !argv.includes('--clean') && !!((edit.captions && edit.captions.enabled) || compiled.overlays.some(o => o.kind !== 'broll') || edit.chapterCards);
  if (burn) fs.writeFileSync(assPath, buildAss(compiled, edit));
  if (compiled.captions.length) fs.writeFileSync(path.join(outDir, 'captions.srt'), buildSrt(compiled));
  if (compiled.chapters.length) fs.writeFileSync(path.join(outDir, 'chapters.txt'), compiled.chapters.map(c => `${ytTime(c.outMs)} ${c.title}`).join('\n') + '\n');
  const assEsc = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');

  const F = edit.format, fps = F.fps;
  const run = (args, limitMs) => {
    // Every input gets -reinit_filter 0: when a source's frames change size or format part-way
    // (phone video, screenshots used as B-roll), FFmpeg would otherwise try to rebuild the whole
    // filter graph mid-render and stop with "Error reinitializing filters!". With it, the graph
    // stays as built and the changed frames are scaled to fit.
    const withIn = [];
    for (let i = 0; i < args.length; i++) { if (args[i] === '-i') withIn.push('-reinit_filter', '0'); withIn.push(args[i]); }
    // A time limit on every step: a step that never ends fails with a clear message instead of hanging the render.
    const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-y', ...withIn], { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1 << 26, timeout: Math.round(limitMs || 20 * 60000), killSignal: 'SIGKILL' });
    const err = r.stderr ? r.stderr.toString() : '';
    if (r.error && r.error.code === 'ETIMEDOUT') throw new Error('ffmpeg took too long and was stopped (' + Math.round((limitMs || 20 * 60000) / 60000) + ' min): ' + err.slice(-600));
    if (r.status !== 0) {
      // The cause first: FFmpeg's last lines ("Error reinitializing filters!", "Conversion failed!") only say that it stopped.
      const why = err.split('\n').map(x => x.trim()).filter(x => x && /error|invalid|not match|mismatch|failed|cannot|unable/i.test(x)
        && !/^Error reinitializing filters!?$|^Conversion failed!?$|^Error while filtering/i.test(x));
      throw new Error('ffmpeg failed (' + (r.status ?? r.signal) + '): ' + (why.slice(0, 3).join(' | ') || '') + ' || ' + err.slice(-1200));
    }
    return err;
  };
  const work = path.resolve(outDir, 'pieces');
  fs.mkdirSync(work, { recursive: true });
  const pf = k => path.join(work, `p${String(k).padStart(4, '0')}.mkv`);
  const faceCache = {};   // media/<id>.face.json paths (engine/face.py)
  const faceAt = (id, ms) => {
    if (!(id in faceCache)) { const fp = path.join(root, 'media', id + '.face.json'); faceCache[id] = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')).path : null; }
    const P_ = faceCache[id]; if (!P_ || !P_.length) return null;
    let i = P_.findIndex(r => r[0] >= ms); if (i < 0) return P_[P_.length - 1].slice(1); if (i === 0) return P_[0].slice(1);
    const a_ = P_[i - 1], b_ = P_[i], f = (ms - a_[0]) / Math.max(1, b_[0] - a_[0]);
    return [a_[1] + (b_[1] - a_[1]) * f, a_[2] + (b_[2] - a_[2]) * f, a_[3] + (b_[3] - a_[3]) * f];
  };
  const audCache = {};   // sources without an audio stream (screen recordings, some B-roll) get silence instead of [0:a]
  const hasAud = mm => { const fp = path.resolve(root, mm.path); if (!(fp in audCache)) audCache[fp] = /audio/.test(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', fp], { encoding: 'utf8' }).stdout || ''); return audCache[fp]; };
  const budgetMs = all ? Infinity : opt('--budget', 150) * 1000, t0 = Date.now();
  const grade = gradeFilter(edit.grade, root);

  // Step 1: pieces (resumable; stops starting new ones when the time budget is spent).
  // A piece whose transition FFmpeg won't build is made again as a plain cut, so the video still finishes.
  const plain = new Set();
  for (let k = 0; k < compiled.pieces.length; k++) {
    if (fs.existsSync(pf(k))) continue;
    if (Date.now() - t0 > budgetMs) break;
    const p = compiled.pieces[k];
    const srcOf = id => { const so = edit.sources.find(s => s.id === id); if (!so) throw new Error('unknown source ' + id); return { so, m: media[so.mediaId] }; };
    const { so, m } = srcOf(p.src);
    const dSrc = (p.outMs - p.inMs) / 1000;                                   // source seconds read
    const dMs = p.durMs != null ? p.durMs : p.outMs - p.inMs, d = dMs / 1000;   // output seconds (speed / freeze aware)
    const spd = p.speed || 1;
    const nFrames = Math.round(d * fps);
    const tmp = pf(k) + '.tmp.mkv';
    // Fill the frame; when the aspect differs (e.g. 16:9 footage in a 9:16 short) the crop window sits at the
    // source's cropX/cropY (0..1, where the subject is; default reframe.cropX/cropY, then centre).
    const RF = edit.reframe || {};
    // Face-follow (sources[].follow: true, needs media/<id>.face.json from engine/face.py): the crop pans with Tom's face
    // across the piece (linear from start to end of piece j; tails use the end position).
    const faceCrop = (sObj, ms) => {
      const fc = faceAt(sObj.mediaId, ms); if (!fc) return null;
      const mm = media[sObj.mediaId], sw = mm.width || F.width, sh = mm.height || F.height, kk = Math.max(F.width / sw, F.height / sh);
      const sws = sw * kk, shs = sh * kk, cl = v => Math.max(0, Math.min(1, v));
      return { cx: sws > F.width + 1 ? cl((fc[0] * sws - F.width / 2) / (sws - F.width)) : 0.5, cy: shs > F.height + 1 ? cl((fc[1] * shs - 0.38 * F.height) / (shs - F.height)) : 0.5,
        fx: (fc[0] * sws - (sws - F.width) * (sws > F.width + 1 ? cl((fc[0] * sws - F.width / 2) / (sws - F.width)) : 0.5)) / F.width,
        fy: (fc[1] * shs - (shs - F.height) * (shs > F.height + 1 ? cl((fc[1] * shs - 0.38 * F.height) / (shs - F.height)) : 0.5)) / F.height };
    };
    const picRange = (j, sObj) => {             // picture-source ms at start/end of piece j (for that piece's picture source)
      const q = compiled.pieces[j]; if (!q) return null;
      const a0 = q.video && q.video.src === sObj.id ? q.video.inMs : q.src === sObj.id ? q.inMs : null;
      return a0 == null ? null : { a: a0, b: a0 + (q.outMs - q.inMs), d: (q.durMs || q.outMs - q.inMs) / 1000 };
    };
    const fillFor = (sObj, j, tail) => {
      let cx = sObj.cropX != null ? sObj.cropX : (RF.cropX != null ? RF.cropX : 0.5);
      let cy = sObj.cropY != null ? sObj.cropY : (RF.cropY != null ? RF.cropY : 0.5);
      const rg = sObj.follow && j != null ? picRange(j, sObj) : null;
      if (rg) {
        if (tail) { const f = faceCrop(sObj, tail === 'end' ? rg.b : rg.a); if (f) { cx = f.cx.toFixed(4); cy = f.cy.toFixed(4); } }
        else {
          // piecewise-linear pan through keyframes every ~0.5 s of the piece (output time t)
          const nK = Math.max(1, Math.ceil(rg.d / 0.5)), ks = [];
          for (let i = 0; i <= nK; i++) { const f = faceCrop(sObj, rg.a + (rg.b - rg.a) * i / nK); if (f) ks.push([rg.d * i / nK, f.cx, f.cy]); }
          if (ks.length) {
            cy = (ks.reduce((a_, k_) => a_ + k_[2], 0) / ks.length).toFixed(4);
            if (ks.length === 1 || Math.max(...ks.map(k_ => k_[1])) - Math.min(...ks.map(k_ => k_[1])) < 0.003) cx = ks[0][1].toFixed(4);
            else {
              let e = ks[ks.length - 1][1].toFixed(4);
              for (let i = ks.length - 2; i >= 0; i--) { const [t0, x0] = ks[i], [t1, x1] = ks[i + 1];
                e = `if(lt(t\\,${t1.toFixed(3)})\\,${x0.toFixed(4)}+${((x1 - x0) / (t1 - t0)).toFixed(5)}*(t-${t0.toFixed(3)})\\,${e})`; }
              cx = `(${e})`;
            }
          }
        }
      }
      return `fps=fps=${fps}:start_time=0,scale=${F.width}:${F.height}:force_original_aspect_ratio=increase,crop=${F.width}:${F.height}:(iw-${F.width})*${cx}:(ih-${F.height})*${cy}`;
    };
    // Inputs: 0 = this piece's audio source; picture comes from it, or from p.video (voiceover / narrate over other footage).
    const inputs = ['-ss', (p.inMs / 1000).toFixed(4), '-t', (p.freeze ? 0.5 : dSrc).toFixed(4), '-i', path.resolve(root, m.path)];
    let vIn = '0:v', vRole = so.role, vSo = so;
    if (p.video) {
      const v = srcOf(p.video.src);
      inputs.push('-ss', (p.video.inMs / 1000).toFixed(4), '-t', dSrc.toFixed(4), '-i', path.resolve(root, v.m.path));
      vIn = '1:v'; vRole = v.so.role; vSo = v.so;
    }
    // fps start_time=0 + exact frame count keeps every piece's video exactly as long as its audio (no cumulative drift).
    // Punch-in on alternate pieces hides jump cuts: reframe.punchIn (e.g. 1.12), focus point reframe.focusX/focusY (0..1).
    const R = edit.reframe || {}, P = R.punchIn || 0;
    const punchFor = (sObj, j) => {             // walkthrough / selfie-walk / b-roll footage never punches in
      if (!(P > 1 && j % 2 === 1 && sObj.role === 'presenter')) return '';
      let fx = R.focusX != null ? R.focusX : 0.5, fy = R.focusY != null ? R.focusY : 0.35;
      const rg = sObj.follow ? picRange(j, sObj) : null, fc = rg && faceCrop(sObj, rg.a);
      if (fc) { const cl = v => Math.max(0, Math.min(1, v)); fx = cl((fc.fx * P - 0.5) / (P - 1)); fy = cl((fc.fy * P - 0.4) / (P - 1)); }
      return `,scale=${Math.round(F.width * P / 2) * 2}:${Math.round(F.height * P / 2) * 2},crop=${F.width}:${F.height}:(iw-${F.width})*${fx.toFixed(4)}:(ih-${F.height})*${fy.toFixed(4)}`;
    };
    const chainFor = (sObj, j, tail) => `${fillFor(sObj, j, tail)}${punchFor(sObj, j)},setsar=1,format=yuv420p`;
    const nIn = () => inputs.filter(x => x === '-i').length;
    const seg = edit.segments.find(s => s.id === p.seg) || {};
    // Speed (segments[].speed): retime the picture before the fps filter; audio via atempo below.
    const retime = spd !== 1 ? `setpts=(PTS-STARTPTS)/${spd},` : '';
    let g;
    if (p.freeze) {
      // Freeze frame: first frame held for the piece; look "pop" = slight push-in + desaturate (the classic "yep, that's me" freeze).
      const fz = seg.freeze || {};
      const look = fz.look === 'pop' ? `,scale=${Math.round(F.width * 1.06 / 2) * 2}:${Math.round(F.height * 1.06 / 2) * 2},crop=${F.width}:${F.height},eq=saturation=0.55:contrast=1.08` : '';
      g = `[${vIn}]trim=end_frame=1,setpts=PTS-STARTPTS,${chainFor(vSo, k)}${look},tpad=stop_mode=clone:stop_duration=${(d + 0.1).toFixed(4)}[base0];`;
    } else if (seg.split) {
      // Split screen: this piece's picture + a second source, stacked (vertical) or side by side (horizontal / layout "side").
      const SP = seg.split, side = SP.layout ? SP.layout === 'side' : F.width > F.height;
      const w2 = side ? Math.round(F.width / 4) * 2 : F.width, h2 = side ? F.height : Math.round(F.height / 4) * 2;
      const S2 = srcOf(SP.src), off = (p.outStartMs - (compiled.pieces.find(q => q.seg === p.seg) || p).outStartMs) * spd;
      const i2 = nIn(); inputs.push('-ss', ((SP.inMs + off) / 1000).toFixed(4), '-t', dSrc.toFixed(4), '-i', path.resolve(root, S2.m.path));
      const fit = (sObj, w, h) => `${retime}fps=fps=${fps}:start_time=0,scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:(iw-${w})*${sObj.cropX != null ? sObj.cropX : 0.5}:(ih-${h})*${sObj.cropY != null ? sObj.cropY : 0.4},setsar=1,format=yuv420p`;
      const first = SP.main === 'second' ? [`[${i2}:v]${fit(S2.so, w2, h2)}`, `[${vIn}]${fit(vSo, w2, h2)}`] : [`[${vIn}]${fit(vSo, w2, h2)}`, `[${i2}:v]${fit(S2.so, w2, h2)}`];
      const bar = side ? `drawbox=x=${w2 - 3}:y=0:w=6:h=${F.height}:color=0x0F6E56:t=fill` : `drawbox=x=0:y=${h2 - 3}:w=${F.width}:h=6:color=0x0F6E56:t=fill`;
      g = `${first[0]}[sa];${first[1]}[sb];[sa][sb]${side ? 'hstack' : 'vstack'}=inputs=2,${bar}[base0];`;
    } else if (vSo.screen) {
      // Screen recording: blur / spotlight on the raw screen (piece-relative source time), then smooth zooms, then fit to the output.
      const scr = vSo.screen, vm = media[vSo.mediaId], sw = vm.width || 1920, sh = vm.height || 1080;
      const pin = p.video ? p.video.inMs : p.inMs, pout = pin + (p.outMs - p.inMs);
      const win = o => { const a0 = o.fromMs != null ? Math.max(0, (o.fromMs - pin) / 1000) : 0, b0 = o.toMs != null ? (o.toMs - pin) / 1000 : 1e6; return b0 > 0 && a0 < dSrc + 1 ? `between(t,${a0.toFixed(3)},${b0.toFixed(3)})` : null; };
      const R4 = r => { const x = Math.round(r[0] * sw / 2) * 2, y = Math.round(r[1] * sh / 2) * 2; return [x, y, Math.max(2, Math.round(r[2] * sw / 2) * 2), Math.max(2, Math.round(r[3] * sh / 2) * 2)]; };
      let pre = `[${vIn}]setsar=1,format=yuv420p[sc0];`, sc = 'sc0', n = 0;
      for (const b of scr.blur || []) {           // PII: client names, phones, emails, addresses
        const E = win(b); if (!E) continue; const [x, y, w, h] = R4(b.rect); n++;
        pre += `[${sc}]split[bA${n}][bB${n}];[bB${n}]crop=${w}:${h}:${x}:${y},boxblur=${b.strength || 22}:3[bC${n}];[bA${n}][bC${n}]overlay=${x}:${y}:enable='${E}'[sc${n}];`; sc = `sc${n}`;
      }
      for (const sp of scr.spotlight || []) {      // dim everything except one panel/button, with a green outline
        const E = win(sp); if (!E) continue; const [x, y, w, h] = R4(sp.rect); n++;
        pre += `[${sc}]split=3[sA${n}][sB${n}][sC${n}];[sB${n}]eq=brightness=-0.22:saturation=0.5[sD${n}];[sA${n}][sD${n}]overlay=0:0:enable='${E}'[sE${n}];`
          + `[sC${n}]crop=${w}:${h}:${x}:${y}[sF${n}];[sE${n}][sF${n}]overlay=${x}:${y}:enable='${E}',drawbox=x=${x - 4}:y=${y - 4}:w=${w + 8}:h=${h + 8}:color=0x${String((edit.brand && /^#[0-9A-Fa-f]{6}$/.test(edit.brand.accent || '') ? edit.brand.accent : '#1D9E75')).slice(1)}:t=6:enable='${E}'[sc${n}];`; sc = `sc${n}`;
      }
      // Zoom expressions in output-frame index 'on' (mirrors compiler.screenView so click ripples land on target).
      const fms = 1000 / fps, T = `(${pin}+on*${(fms * spd).toFixed(4)})`;
      const ws = (scr.zooms || []).filter(w => w.toMs > pin - 50 && w.fromMs < pout + 50);
      const env = w => { const E = w.easeMs || 450; const e = `clip(min((${T}-${w.fromMs})/${E},(${w.toMs}-${T})/${E}),0,1)`; return `(${e}*${e}*(3-2*${e}))`; };
      const zE = ws.length ? '1' + ws.map(w => `+${(1 / Math.max(w.rect[2], w.rect[3]) - 1).toFixed(4)}*${env(w)}`).join('') : '1';
      const cE = (i, d) => ws.length ? '0.5' + ws.map(w => `+${(w.rect[i] + w.rect[i + 2] / 2 - 0.5).toFixed(4)}*${env(w)}`).join('') : '0.5';
      const zw = Math.round(F.width / 2) * 2, zh = Math.round(F.width * sh / sw / 2) * 2;
      const zp = `zoompan=z='${zE}':x='clip((${cE(0)})*iw-iw/zoom/2,0,iw-iw/zoom)':y='clip((${cE(1)})*ih-ih/zoom/2,0,ih-ih/zoom)':d=1:s=${zw}x${zh}:fps=${fps}`;
      const cx = vSo.cropX != null ? vSo.cropX : 0.5, cy = vSo.cropY != null ? vSo.cropY : 0.5;
      g = pre + `[${sc}]${retime}fps=fps=${fps}:start_time=0,${zp},scale=${F.width}:${F.height}:force_original_aspect_ratio=increase,crop=${F.width}:${F.height}:(iw-${F.width})*${cx}:(ih-${F.height})*${cy},setsar=1,format=yuv420p[base0];`;
    } else {
      g = `[${vIn}]${retime}${chainFor(vSo, k)}[base0];`;
    }
    let cur = 'base0';
    // Background replacement (segments[].bg): Tom (RVM matte from engine/matte.py) over a photo, a clip, or his own room blurred.
    //   bg: { matte: "media/X.matte_IN_OUT.mp4", matteInMs: IN, image: "src/house.jpg" | src: "b1", inMs: 0 | mode: "blur", blur: 28, dim: 0 }
    if (seg.bg && !p.freeze && !seg.split) {
      const BG = seg.bg, pin = p.video ? p.video.inMs : p.inMs;
      if (!BG.matte || BG.matteInMs == null) throw new Error('segment ' + seg.id + ': bg needs matte + matteInMs (run engine/matte.py first)');
      const off = (pin - BG.matteInMs) / 1000;
      if (off < -0.05) throw new Error('segment ' + seg.id + ': matte starts after this piece — rerun matte.py with an earlier inMs');
      const im = nIn(); inputs.push('-ss', Math.max(0, off).toFixed(4), '-t', dSrc.toFixed(4), '-i', path.resolve(root, BG.matte));
      g += `[${im}:v]${retime}${chainFor(vSo, k)},format=gray[mk];`;
      let bgLabel;
      if (BG.mode === 'blur') {
        g += `[${cur}]split[fgsrc][bgsrc];[bgsrc]gblur=sigma=${BG.blur || 28}${BG.dim ? `,eq=brightness=${-BG.dim}` : ''}[bgv];`; cur = 'fgsrc'; bgLabel = 'bgv';
      } else if (BG.image) {
        const ib = nIn(); inputs.push('-loop', '1', '-t', (d + 0.2).toFixed(4), '-i', path.resolve(root, BG.image));
        g += `[${ib}:v]fps=fps=${fps},scale=${F.width}:${F.height}:force_original_aspect_ratio=increase,crop=${F.width}:${F.height},setsar=1,format=yuv420p${BG.blur ? `,gblur=sigma=${BG.blur}` : ''}${BG.dim ? `,eq=brightness=${-BG.dim}` : ''}[bgv];`; bgLabel = 'bgv';
      } else if (BG.src) {
        const B2 = srcOf(BG.src), segStart = (compiled.pieces.find(q => q.seg === p.seg) || p).outStartMs;
        const ib = nIn(); inputs.push('-ss', ((BG.inMs || 0) / 1000 + (p.outStartMs - segStart) / 1000).toFixed(4), '-t', (d + 0.2).toFixed(4), '-i', path.resolve(root, B2.m.path));
        g += `[${ib}:v]${fillFor(B2.so)},setsar=1,format=yuv420p${BG.blur ? `,gblur=sigma=${BG.blur}` : ''}${BG.dim ? `,eq=brightness=${-BG.dim}` : ''}[bgv];`; bgLabel = 'bgv';
      } else throw new Error('segment ' + seg.id + ': bg needs image, src or mode "blur"');
      g += `[${cur}][mk]alphamerge[fga];[${bgLabel}][fga]overlay=format=auto,format=yuv420p[bgo];`; cur = 'bgo';
    }

    // ---- Transitions (segments[].transIn on the segment AFTER the boundary) ----
    // xfade family uses the previous shot's picture continuing past its out point (tail), so each piece stays self-contained.
    const XF = { crossfade: ['fade', 300], whip: ['smoothleft', 260], flash: ['fadewhite', 240], dip: ['fadeblack', 400], slide: ['slideleft', 300],
      wipe: ['wipeleft', 300], circle: ['circleopen', 450], blur: ['hblur', 300], glitch: ['pixelize', 260] };
    const segOf = id => edit.segments.find(s => s.id === id) || {};
    const firstOfSeg = j => j === 0 || compiled.pieces[j - 1].seg !== compiled.pieces[j].seg;
    const picAt = (j, after) => {   // picture source + time at the start (after=false) or end (after=true) of piece j
      const q = compiled.pieces[j];
      return q.video ? { src: q.video.src, ms: q.video.inMs + (after ? q.outMs - q.inMs : 0) } : { src: q.src, ms: after ? q.outMs : q.inMs };
    };
    const tIn = k > 0 && firstOfSeg(k) && !plain.has(k) ? segOf(p.seg).transIn : null;
    let lcutUsed = false;
    if (tIn && XF[tIn.type]) {
      const style = tIn.style || XF[tIn.type][0], tl = Math.min(d * 0.8, (tIn.ms || XF[tIn.type][1]) / 1000);
      const a = picAt(k - 1, true), A = srcOf(a.src);
      const i0 = nIn(); inputs.push('-ss', (a.ms / 1000).toFixed(4), '-t', (tl + 0.2).toFixed(4), '-i', path.resolve(root, A.m.path));
      // xfade needs both sides identical (size, frame rate, pixel format, time base). Phone video is
      // often variable frame rate, so both sides are pinned to the output's fps and size first, and pinned
      // again last: on FFmpeg 7 the timing filters in between leave the frame rate unknown ("1/0"), and xfade
      // then refuses to build ("The inputs needs to be a constant frame rate").
      const norm = `fps=${fps},scale=${F.width}:${F.height},setsar=1,format=yuv420p`;
      g += `[${i0}:v]${chainFor(A.so, k - 1, 'end')},${norm},tpad=stop_mode=clone:stop_duration=${tl.toFixed(4)},trim=end=${tl.toFixed(4)},setpts=PTS-STARTPTS,settb=AVTB,fps=${fps}[ta];`
        + `[${cur}]${norm},settb=AVTB,fps=${fps}[tb];[ta][tb]xfade=transition=${style}:duration=${tl.toFixed(4)}:offset=0[tx];`;
      cur = 'tx';
    } else if (tIn && tIn.type === 'jcut') {          // J-cut: this segment's audio starts under the previous picture for ms
      const tl = Math.min(d * 0.8, (tIn.ms || 500) / 1000), a = picAt(k - 1, true), A = srcOf(a.src);
      const i0 = nIn(); inputs.push('-ss', (a.ms / 1000).toFixed(4), '-t', (tl + 0.2).toFixed(4), '-i', path.resolve(root, A.m.path));
      g += `[${i0}:v]${chainFor(A.so, k - 1, 'end')},tpad=stop_mode=clone:stop_duration=${tl.toFixed(4)},trim=end=${tl.toFixed(4)},setpts=PTS-STARTPTS[tj];[${cur}][tj]overlay=eof_action=pass[tjo];`;
      cur = 'tjo';
    } else if (tIn && tIn.type === 'punch') {         // zoom punch: snaps from 1.22x back to 1.0 over ms
      const n = Math.max(2, Math.round(((tIn.ms || 260) / 1000) * fps)), z = tIn.zoom || 1.22;
      g += `[${cur}]fps=${fps},scale=${F.width * 2}:${F.height * 2},zoompan=z='if(lte(on,${n}),${z}-(${z}-1)*on/${n},1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${F.width}x${F.height}:fps=${fps},setsar=1[tp];`;
      cur = 'tp';
    }
    // L-cut: the NEXT segment's picture appears under the end of this piece's audio (next.transIn.type === 'lcut').
    if (k + 1 < compiled.pieces.length && firstOfSeg(k + 1) && !plain.has(k)) {
      const nt = segOf(compiled.pieces[k + 1].seg).transIn;
      if (nt && nt.type === 'lcut') {
        const nx = picAt(k + 1, false), N = srcOf(nx.src);
        const tl = Math.min(d * 0.8, (nt.ms || 500) / 1000, nx.ms / 1000);
        if (tl > 0.05) {
          const i0 = nIn(); inputs.push('-ss', (nx.ms / 1000 - tl).toFixed(4), '-t', tl.toFixed(4), '-i', path.resolve(root, N.m.path));
          g += `[${i0}:v]${chainFor(N.so, k + 1, 'start')},setpts=PTS-STARTPTS+${(d - tl).toFixed(4)}/TB[tlc];[${cur}][tlc]overlay=eof_action=pass:enable='gte(t,${(d - tl).toFixed(4)})'[tlo];`;
          cur = 'tlo'; lcutUsed = true;
        }
      }
    }
    // B-roll overlays that intersect this piece cover the picture; the voice keeps playing underneath.
    const pS = p.outStartMs, pE = p.outStartMs + dMs;
    compiled.overlays.filter(o => o.kind === 'broll' && o.outMs < pE && o.outMs + o.durMs > pS).forEach((o, j) => {
      const b = srcOf(o.broll.src);
      const from = Math.max(pS, o.outMs), to = Math.min(pE, o.outMs + o.durMs);
      const off = (from - pS) / 1000, len = (to - from) / 1000;
      const idx = inputs.filter(x => x === '-i').length;
      const isImg = /\.(jpe?g|png|webp|heic)$/i.test(b.m.path);
      if (isImg) inputs.push('-loop', '1', '-t', len.toFixed(4), '-i', path.resolve(root, b.m.path));
      else inputs.push('-ss', ((o.broll.inMs + (from - o.outMs)) / 1000).toFixed(4), '-t', len.toFixed(4), '-i', path.resolve(root, b.m.path));
      // Stills get a slow push-in (Ken Burns), continuous across pieces.
      const kb = isImg ? `,scale=iw*1.08:ih*1.08,zoompan=z='1+0.06*(${((from - o.outMs) / 1000).toFixed(3)}+on/${fps})/${(o.durMs / 1000).toFixed(3)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${F.width}x${F.height}:fps=${fps}` : '';
      // broll.fit "whole": the whole photo shows (nothing cut off at the sides) over a blurred, dimmed
      // copy of itself that fills the frame. Default: the photo fills the frame and its edges are cropped.
      const whole = isImg && o.broll && o.broll.fit === 'whole';
      const fw = Math.round(F.width * 0.94 / 2) * 2, fh = Math.round(F.height * 0.94 / 2) * 2;
      const pre = whole
        ? `split[bA${j}][bB${j}];[bA${j}]scale=${F.width}:${F.height}:force_original_aspect_ratio=increase,crop=${F.width}:${F.height},gblur=sigma=32,eq=brightness=-0.10[bbg${j}];`
          + `[bB${j}]scale=${fw}:${fh}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[bfg${j}];[bbg${j}][bfg${j}]overlay=(W-w)/2:(H-h)/2`
        : fillFor(b.so);
      g += `[${idx}:v]${pre}${kb},setsar=1,setpts=PTS-STARTPTS+${off.toFixed(4)}/TB[br${j}];`;
      g += `[${cur}][br${j}]overlay=enable='between(t,${off.toFixed(4)},${(off + len).toFixed(4)})':eof_action=pass[ov${j}];`;
      cur = `ov${j}`;
    });
    // Picture and sound are each cut to the exact length inside the graph (frames / samples), so the piece ends
    // with both complete. (Stopping on -frames:v dropped the last few ms of sound still in the pipe: the sound of
    // every later piece then started early, and the drift added up over the video.)
    const nSamples = Math.round(nFrames * 48000 / fps);
    g += `[${cur}]null${grade}` + (burn ? `,setpts=PTS-STARTPTS+${(p.outStartMs / 1000).toFixed(4)}/TB,ass='${assEsc}',setpts=PTS-STARTPTS` : '')
      + `,format=yuv420p,tpad=stop_mode=clone:stop_duration=2,trim=end_frame=${nFrames}[vout];`;
    // atempo accepts 0.5–2.0 per stage (FFmpeg 4.4): chain stages for 0.25–4x.
    let tempo = '', r = spd; while (r > 2.0001) { tempo += 'atempo=2.0,'; r /= 2; } while (r < 0.4999) { tempo += 'atempo=0.5,'; r /= 0.5; } if (Math.abs(r - 1) > 1e-3) tempo += `atempo=${r.toFixed(4)},`;
    g += p.freeze || !hasAud(m)
      ? `anullsrc=r=48000:cl=stereo,atrim=end_sample=${nSamples}[aout]`
      : `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,${tempo}volume=${p.gain},afade=t=in:d=0.012,afade=t=out:st=${Math.max(0, d - 0.015).toFixed(4)}:d=0.015,apad,atrim=end_sample=${nSamples}[aout]`;
    try {
      // The graph ends picture and sound at their exact length; -t at that same length is only a safety stop, so an
      // FFmpeg build that doesn't end the graph by itself still finishes the piece, with sound and picture equal.
      run([...inputs, '-filter_complex', g, '-map', '[vout]', '-map', '[aout]',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', draft ? '21' : '18', '-maxrate', '12M', '-bufsize', '24M', '-g', String(fps * 2), '-c:a', 'pcm_s16le',
        '-t', (nFrames / fps).toFixed(6), tmp], 6 * 60000 + dMs * 20);
    } catch (e) {
      if (plain.has(k) || !(tIn || lcutUsed)) throw e;
      plain.add(k);
      try { fs.unlinkSync(tmp); } catch (x) {}
      compiled.findings.push({ type: 'transition_dropped', piece: k, atMs: p.outStartMs, note: 'This transition could not be built, so it is a plain cut.', why: String(e.message || e).slice(0, 240) });
      console.error('transition dropped on piece ' + k + ': ' + String(e.message || e).slice(0, 400));
      k--; continue;                                // the same piece again, without its transition
    }
    fs.renameSync(tmp, pf(k));
  }
  const total = compiled.pieces.length;
  const have = compiled.pieces.filter((_, k) => fs.existsSync(pf(k))).length;
  const finish = all || argv.includes('--finish');
  if (have < total || !finish) {
    console.log(JSON.stringify({ stage: 'pieces', have, total, durationMs: compiled.durationMs, findings: compiled.findings.filter(f => f.type !== 'silence_removed') }));
    return;
  }

  // Step 2: concat (stream copy) + loudness measure.
  const listFile = path.join(work, 'list.txt');
  fs.writeFileSync(listFile, compiled.pieces.map((_, k) => `file '${pf(k)}'`).join('\n') + '\n');
  const joined = path.join(work, 'joined.mkv');
  fs.rmSync(joined, { force: true });
  run(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', joined]);
  const AU = edit.audio || {};
  const lufs = AU.dialogueLufs || -16;
  // Voice cleanup (audio.clean: "standard" default | "strong" | "off"): denoise, de-mud, presence, de-ess, gentle compression.
  // All filters exist in FFmpeg 4.4 (Tom's Mac) and 6.x (cloud).
  const CLEAN = {
    off: 'highpass=f=80',
    standard: 'highpass=f=80,afftdn=nr=12:nf=-50:tn=1,equalizer=f=250:t=q:w=1:g=-2,equalizer=f=3500:t=q:w=1.2:g=2,deesser=i=0.35,acompressor=threshold=0.1:ratio=2.5:attack=10:release=180:makeup=1.4',
    strong: 'highpass=f=100,afftdn=nr=20:nf=-50:tn=1,equalizer=f=250:t=q:w=1:g=-3,equalizer=f=3500:t=q:w=1.2:g=3,deesser=i=0.5,acompressor=threshold=0.08:ratio=3:attack=8:release=160:makeup=1.6,agate=threshold=0.01:ratio=1.8:range=0.3:attack=5:release=300',
  };
  let clean = CLEAN[AU.clean === false ? 'off' : (AU.clean || 'standard')] || CLEAN.standard;
  let meas;
  try { meas = run(['-i', joined, '-vn', '-af', `${clean},loudnorm=I=${lufs}:TP=-1.5:LRA=11:print_format=json`, '-f', 'null', '-']); }
  catch (e) {   // an older FFmpeg missing a cleanup filter/option: fall back to the basic chain rather than fail the render
    console.error('voice cleanup unavailable on this FFmpeg, using basic chain: ' + String(e.message).slice(-200)); clean = CLEAN.off;
    meas = run(['-i', joined, '-vn', '-af', `${clean},loudnorm=I=${lufs}:TP=-1.5:LRA=11:print_format=json`, '-f', 'null', '-']);
  }
  const js = JSON.parse(meas.slice(meas.lastIndexOf('{'), meas.lastIndexOf('}') + 1));

  // Step 3: finish — video stream copied (pieces are already delivery quality); audio = cleaned voice + ducked music + sound effects.
  const silent = !isFinite(parseFloat(js.input_i)) || parseFloat(js.input_i) < -70;   // no dialogue (silent screen demo / B-roll only): skip leveling
  const ln = silent ? 'anull' : `loudnorm=I=${lufs}:TP=-1.5:LRA=11:measured_I=${js.input_i}:measured_TP=${js.input_tp}:measured_LRA=${js.input_lra}:measured_thresh=${js.input_thresh}:offset=${js.target_offset}:linear=true`;
  const outFile = path.join(outDir, 'render.mp4');
  const D = compiled.durationMs / 1000;
  const fmt = 'aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo';
  // The voice chain hands the sound back late: afftdn ~25 ms, and loudnorm adds its own look-ahead when it can't
  // stay linear (~19 ms). Measure this chain's real lag on this video's own first 20 s (line the cleaned sound up
  // against the original), then cut exactly that much off the front so the voice stays on the lips.
  const voiceRaw = `aresample=async=1:first_pts=0,aformat=sample_rates=48000,${clean},${ln},${fmt}`;
  const lag = silent ? 0 : chainLag(joined, voiceRaw);
  const voice = voiceRaw + (lag ? `,atrim=start_sample=${lag},asetpts=PTS-STARTPTS` : '');
  const M = AU.music;
  const sfxDir = AU.sfxDir ? path.resolve(root, AU.sfxDir) : path.join(require('os').homedir(), 'vs', 'sfx');
  const fx = (compiled.sfx || []).filter(e => e.outMs < compiled.durationMs && fs.existsSync(path.join(sfxDir, e.name + '.wav')));
  const missing = (compiled.sfx || []).filter(e => !fs.existsSync(path.join(sfxDir, e.name + '.wav'))).map(e => e.name);
  const ins = ['-i', joined];
  let g = '', mixIn = [];
  // Every branch is padded/trimmed to exactly D so amix's 1/N scaling is constant (then multiplied back) — works without amix normalize= (FFmpeg 4.4).
  const fit = `apad,atrim=end=${D.toFixed(3)}`;
  if (M && M.file) {
    // Music bed: looped to length, gainDb under the voice (default -20), fades, and ducked by the voice (sidechain).
    ins.push('-stream_loop', '-1', '-i', path.resolve(root, M.file));
    const st = (M.startMs || 0) / 1000, fi = (M.fadeInMs != null ? M.fadeInMs : 1500) / 1000, fo = (M.fadeOutMs != null ? M.fadeOutMs : 2500) / 1000;
    const end = Math.min(D, M.endMs != null ? M.endMs / 1000 : D), len = Math.max(0.1, end - st);
    g += `[0:a]${voice},${fit},asplit=2[voice][sc];`
      + `[1:a]${fmt},atrim=start=${((M.inMs || 0) / 1000).toFixed(3)},asetpts=PTS-STARTPTS,atrim=end=${len.toFixed(3)},`
      + `volume=${M.gainDb != null ? M.gainDb : -20}dB,afade=t=in:d=${fi}:curve=tri,afade=t=out:st=${Math.max(0, len - fo).toFixed(3)}:d=${fo},adelay=${Math.round(st * 1000)}|${Math.round(st * 1000)},${fit}[mus];`
      + `[mus][sc]sidechaincompress=threshold=${M.duckThreshold || 0.02}:ratio=${M.duckRatio || 3}:attack=30:release=450:makeup=1,${fit}[duck];`;
    mixIn.push('[voice]', '[duck]');
  } else {
    g += `[0:a]${voice},${fit}[voice];`; mixIn.push('[voice]');
  }
  fx.forEach((e, k) => {
    const idx = ins.filter(x => x === '-i').length;
    ins.push('-i', path.join(sfxDir, e.name + '.wav'));
    g += `[${idx}:a]${fmt},volume=${e.gainDb}dB,adelay=${e.outMs}|${e.outMs},${fit}[fx${k}];`;
    mixIn.push(`[fx${k}]`);
  });
  if (mixIn.length > 1) g += `${mixIn.join('')}amix=inputs=${mixIn.length}:duration=first:dropout_transition=0,volume=${mixIn.length},alimiter=limit=0.84:level=false[a]`;
  else g += `[voice]anull[a]`;
  run([...ins, '-filter_complex', g, '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', D.toFixed(3), outFile]);
  console.log(JSON.stringify({ stage: 'finished', out: outFile, durationMs: compiled.durationMs, findings: compiled.findings.filter(f => f.type === 'transition_dropped'), pieces: total, captionPages: compiled.captions.length, inputLufs: js.input_i, clean: AU.clean || 'standard', sfx: fx.length, sfxMissing: [...new Set(missing)], findings: compiled.findings.filter(f => f.type !== 'silence_removed') }));
}
main();
