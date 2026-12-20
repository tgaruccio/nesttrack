// Editorial animation kit (the "animated" tier): light ivory canvas + dark charcoal section screens,
// bold sans with ONE italic-serif accent word, Tom's face moving between full / bubble / card / boxed layouts.
// Works in 16:9 (1920x1080) and 9:16 (1080x1920) — every position is computed from the composition size.
// Import into a scene file:  import { Kit, Face, Canvas, Captions, Kicker, Headline, Tag, StatCard, DocStack, BigWords, makeAt } from './editorial.jsx';
import React from 'react';
import {
  AbsoluteFill, OffthreadVideo, staticFile, useCurrentFrame, useVideoConfig,
  interpolate, spring, Easing, delayRender, continueRender,
} from 'remotion';

// ---- Tokens ----
export const T = {
  light: { bg: '#F4EFE6', ink: '#12151B', sub: 'rgba(18,21,27,0.55)', accent: '#0F6E56', card: '#FFFFFF' },
  dark: { bg: '#12151B', ink: '#FFFFFF', sub: 'rgba(255,255,255,0.55)', accent: '#CCFF00', card: '#1A1D24' },
  sans: "'Inter', 'Inter Display', sans-serif",
  serif: "'EdSerif', Georgia, serif",
  mono: "'EdMono', 'DejaVu Sans Mono', monospace",
};
// The agent's brand colours: accent (bright: pops on dark screens) and base (dark: the accent on light screens).
// Without them the kit keeps its own greens.
export const setBrand = (b) => {
  const ok = (h) => typeof h === 'string' && /^#[0-9A-Fa-f]{6}$/.test(h);
  if (!b) return;
  if (ok(b.accent)) T.dark.accent = b.accent;
  if (ok(b.base)) T.light.accent = b.base;
};
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' };
const ease = Easing.bezier(0.33, 0, 0.2, 1);

// ---- Fonts (Instrument Serif italic + JetBrains Mono, OFL, copied to public/fonts by setup) ----
let fontsReady = null;
const loadFonts = () => {
  if (fontsReady) return;
  const h = delayRender('fonts');
  fontsReady = Promise.all([
    new FontFace('EdSerif', `url(${staticFile('fonts/serif-italic.woff2')})`, { style: 'normal' }).load(),
    new FontFace('EdMono', `url(${staticFile('fonts/mono.woff2')})`).load(),
  ]).then((fs) => { fs.forEach((f) => document.fonts.add(f)); continueRender(h); })
    .catch((e) => { console.error('font load failed', e); continueRender(h); });
};

// ---- Helpers ----
// makeAt(words, fps): at(i) = frame where word i (its transcript index) starts. Anchor every beat to a spoken word.
export const makeAt = (words, fps) => (i) => { const w = words.find((x) => x.i >= i) || words[words.length - 1]; return Math.round((w.s / 1000) * fps); };
export const useFmt = () => { const { width: W, height: H } = useVideoConfig(); return { W, H, v: H > W }; };
// Active entry of a keyframe list [{at, ...}] at frame f, plus the previous one (for blends).
const pick = (keys, f) => { let k = 0; for (let j = 0; j < keys.length; j++) if (f >= keys[j].at) k = j; return { cur: keys[k], prev: keys[Math.max(0, k - 1)], k }; };
// "it looked *cheap*" -> words with accent flags; | forces a line break.
const parse = (s) => s.split(/(\*[^*]+\*|\|)/).filter(Boolean).map((p) => (p === '|' ? { br: true } : p.startsWith('*') ? { t: p.slice(1, -1), acc: true } : { t: p }));
// appear/disappear envelope for anything with at / until
const useEnv = (at, until, inF = 8, outF = 6) => {
  const f = useCurrentFrame(), { fps } = useVideoConfig();
  const s = spring({ frame: f - at, fps, config: { damping: 16, stiffness: 150 } });
  const out = until == null ? 1 : interpolate(f, [until - outF, until], [1, 0], clamp);
  return { f, s, o: Math.min(interpolate(f, [at, at + inF], [0, 1], clamp), out), on: f >= at && (until == null || f < until) };
};

// ---- Layout rectangles for the face, per format ----
const rects = (W, H, v) => ({
  full: { x: 0, y: 0, w: W, h: H, r: 0, b: 0 },
  // small circle, bottom-right; vertical: above the caption band and the Reels UI
  bubble: v ? { x: W - 56 - 250, y: H * 0.6, w: 250, h: 250, r: 125, b: 6 } : { x: W - 56 - 230, y: H - 56 - 230, w: 230, h: 230, r: 115, b: 6 },
  // face card: left half (16:9) / top half (9:16); headline goes in the other half
  card: v ? { x: 64, y: 210, w: W - 128, h: 780, r: 30, b: 0 } : { x: 110, y: 170, w: 760, h: 740, r: 30, b: 0 },
  // contrast beat: face boxed small on black with plain captions ("how AI edits usually look")
  boxed: v ? { x: 90, y: 520, w: W - 180, h: 700, r: 10, b: 0 } : { x: W * 0.2, y: H * 0.18, w: W * 0.6, h: H * 0.62, r: 10, b: 0 },
});

// ---- Canvas: background mode per beat. keys: [{at, mode:'face'|'light'|'dark'|'black'}]. 'face' = no canvas (full-frame face). ----
export const Canvas = ({ keys }) => {
  const f = useCurrentFrame();
  const { cur, prev } = pick(keys, f);
  const col = (m) => (m === 'light' ? T.light.bg : m === 'dark' ? T.dark.bg : '#000000');
  // Old canvas stays solid underneath; the new one wipes up from the bottom over ~10 frames (no muddy crossfade).
  // Coming out of a full-frame face the canvas is there at once — the shrinking face reveals it.
  const t = prev.mode === 'face' || cur === prev ? 1 : interpolate(f, [cur.at, cur.at + 10], [0, 1], { ...clamp, easing: ease });
  return (
    <AbsoluteFill>
      {prev.mode !== 'face' && cur !== prev ? <AbsoluteFill style={{ background: col(prev.mode) }} /> : null}
      {cur.mode !== 'face' ? <AbsoluteFill style={{ background: col(cur.mode), clipPath: `inset(${(1 - t) * 100}% 0 0 0)` }} /> : null}
    </AbsoluteFill>
  );
};
export const modeAt = (keys, f) => pick(keys, f).cur.mode;

// ---- Face: Tom's footage, gliding between layouts. keys: [{at, layout:'full'|'bubble'|'card'|'boxed'}] ----
// Real eased moves (never jump-zooms). Optional slow push-in on full layouts (push: 1.06 over the beat).
export const Face = ({ keys, src = 'src.mp4', focus = '50% 35%', push = 1.05 }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { W, H, v } = useFmt();
  const R = rects(W, H, v);
  const { cur, prev, k } = pick(keys, f);
  const p = k === 0 ? 1 : spring({ frame: f - cur.at, fps, config: { damping: 20, stiffness: 110 } });
  const a = R[prev.layout], b = R[cur.layout];
  const L = (key) => interpolate(p, [0, 1], [a[key], b[key]]);
  const next = keys[k + 1] ? keys[k + 1].at : cur.at + 300;
  const zoom = cur.layout === 'full' ? interpolate(f, [cur.at, next], [1, push], clamp) : 1;
  const accent = T.light.accent;
  return (
    <div style={{ position: 'absolute', left: L('x'), top: L('y'), width: L('w'), height: L('h'), borderRadius: L('r'), overflow: 'hidden', zIndex: 5,
      boxShadow: cur.layout === 'full' && p > 0.99 ? 'none' : `0 0 0 ${L('b')}px #FFFFFF, 0 0 0 ${L('b') + 2}px ${accent}33, 0 24px 60px rgba(0,0,0,0.28)` }}>
      <OffthreadVideo src={staticFile(src)} style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: focus, transform: `scale(${zoom})`, transformOrigin: focus }} />
    </div>
  );
};
export const layoutAt = (keys, f) => pick(keys, f).cur.layout;

// ---- Captions: phrase pages, words appear as spoken. Over full face: white sans on the footage.
// On a canvas: ink color, beside the bubble. Accent words (by transcript index) render in italic serif accent color.
// plain: [[fromFrame, toFrame]] ranges for the contrast beat (bold caps, no accent — the "generic" look). ----
export const Captions = ({ words, faceKeys, canvasKeys, accents = [], maxWords, plain = [] }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { W, H, v } = useFmt();
  const mw = maxWords || (v ? 4 : 6);
  const pages = React.useMemo(() => {
    const out = []; let cur = [];
    for (const w of words) {
      const prev = cur[cur.length - 1];
      if (prev && w.s - prev.e > 600) { out.push(cur); cur = []; }
      cur.push(w);
      if (cur.length >= mw || /[.?!,]$/.test(w.text)) { out.push(cur); cur = []; }
    }
    if (cur.length) out.push(cur);
    return out;
  }, [words, mw]);
  const ms = (f / fps) * 1000;
  const k = pages.findIndex((p, j) => ms >= p[0].s && ms < (pages[j + 1] ? Math.min(pages[j + 1][0].s, p[p.length - 1].e + 450) : p[p.length - 1].e + 450));
  if (k < 0) return null;
  const pg = pages[k];
  // hide captions for the ~10 frames the face is gliding to a new layout (they'd sit on the moving face)
  const mv = pick(faceKeys, f);
  if (mv.k > 0 && f - mv.cur.at < 10 && mv.cur.layout !== mv.prev.layout) return null;
  // captions follow the face's new layout once its move has mostly landed (~10 frames), so they never sit on the moving face
  const layout = layoutAt(faceKeys, f - 10), mode = modeAt(canvasKeys, f);
  const isPlain = plain.some(([a, b]) => f >= a && f < b);
  // vertical face card: captions sit inside the bottom of the card (the headline owns the space under it)
  const inCard = v && layout === 'card' && !isPlain;
  const onFace = layout === 'full' || isPlain || inCard;
  const theme = mode === 'dark' || mode === 'black' ? T.dark : T.light;
  const size = v ? 68 : 58;
  const pos = isPlain
    ? (v ? { left: 90, right: 90, top: 520 + 700 - 150 } : { left: W * 0.2, right: W * 0.2, top: H * 0.18 + H * 0.62 - 110 })
    : inCard ? { left: 100, right: 100, top: 210 + 780 - 150 }
    : onFace ? (v ? { left: 60, right: 60, top: H * 0.7 } : { left: 120, right: 120, top: H * 0.84 })
      : (v ? { left: 60, right: 340, top: H * 0.635 } : { left: 160, right: 360, top: H * 0.86 });
  const color = onFace ? '#FFFFFF' : theme.ink;
  const acc = onFace ? '#FFFFFF' : theme.accent;
  return (
    <div style={{ position: 'absolute', ...pos, display: 'flex', justifyContent: onFace ? 'center' : (v ? 'flex-start' : 'center'), zIndex: 20 }}>
      <div style={{ fontFamily: T.sans, fontWeight: 800, fontSize: isPlain ? size * 0.8 : size, letterSpacing: isPlain ? 0.5 : -1.2, lineHeight: 1.1, color,
        textTransform: isPlain ? 'uppercase' : 'none', textAlign: onFace ? 'center' : (v ? 'left' : 'center'),
        textShadow: onFace ? '0 2px 14px rgba(0,0,0,0.55), 0 1px 2px rgba(0,0,0,0.6)' : 'none' }}>
        {pg.map((w, j) => {
          const t = ms - w.s;
          const o = interpolate(t, [-20, 70], [0, 1], clamp);
          const y = interpolate(t, [-20, 110], [14, 0], { ...clamp, easing: ease });
          const isAcc = !isPlain && accents.includes(w.i);
          return (
            <span key={w.i} style={{ display: 'inline-block', opacity: o, transform: `translateY(${y}px)`, marginRight: '0.24em',
              ...(isAcc ? { fontFamily: T.serif, fontWeight: 400, fontSize: '1.12em', letterSpacing: 0, color: acc } : {}) }}>{w.text}</span>
          );
        })}
      </div>
    </div>
  );
};

// ---- Kicker: small monospace label ("01 · THE SYSTEM") ----
export const Kicker = ({ text, at, until, x, y, dark = false, align = 'left' }) => {
  const { o } = useEnv(at, until);
  const f = useCurrentFrame();
  if (!o) return null;
  const n = Math.round(interpolate(f, [at, at + 14], [0, text.length], clamp));   // types on
  return <div style={{ position: 'absolute', left: x, top: y, fontFamily: T.mono, fontSize: 24, letterSpacing: 5, textTransform: 'uppercase',
    color: dark ? T.dark.sub : T.light.sub, opacity: o, textAlign: align, zIndex: 8 }}>{text.slice(0, n)}</div>;
};

// ---- Headline: bold sans with *accent* word(s) in italic serif. Rises in. ----
export const Headline = ({ text, at, until, x, y, w, size = 96, dark = false, align = 'left', firstFrame = false }) => {
  const env = useEnv(at, until);
  const { f } = env;
  // firstFrame: fully visible from frame `at` with no fade or rise (shorts headline = the feed cover frame)
  const s = firstFrame ? 1 : env.s;
  const o = firstFrame ? (f < at ? 0 : until == null ? 1 : interpolate(f, [until - 6, until], [1, 0], clamp)) : env.o;
  const th = dark ? T.dark : T.light;
  if (!o) return null;
  const parts = parse(text);
  return (
    <div style={{ position: 'absolute', left: x, top: y, width: w, fontFamily: T.sans, fontWeight: 800, fontSize: size, lineHeight: 1.02, letterSpacing: -size * 0.035,
      color: th.ink, textAlign: align, opacity: o, zIndex: 8 }}>
      {parts.map((p, j) => (p.br ? <br key={j} /> : (
        <span key={j} style={{ display: 'inline-block', whiteSpace: 'pre', transform: `translateY(${(1 - Math.min(1, Math.max(0, s - j * 0.08))) * 40}px)`,
          ...(p.acc ? { fontFamily: T.serif, fontWeight: 400, fontSize: '1.14em', letterSpacing: 0, color: th.accent } : {}) }}>{p.t}</span>
      )))}
    </div>
  );
};

// ---- Tag: floating white pill that pops in next to Tom's head and drifts slightly ----
export const Tag = ({ text, at, until, x, y, rot = -4 }) => {
  const { f, s, o } = useEnv(at, until, 4, 6);
  if (!o) return null;
  return <div style={{ position: 'absolute', left: x, top: y + Math.sin(f / 18) * 4, transform: `scale(${0.6 + 0.4 * s}) rotate(${rot}deg)`, opacity: o,
    background: '#FFFFFF', color: T.light.ink, fontFamily: T.sans, fontWeight: 700, fontSize: 40, padding: '14px 28px', borderRadius: 14,
    boxShadow: '0 12px 34px rgba(0,0,0,0.25)', zIndex: 12 }}>{text}</div>;
};

// ---- StatCard: dark card, big number counting up, one-line label (only numbers Tom says) ----
export const StatCard = ({ value, prefix = '', suffix = '', label, at, until, x, y, w = 420, rot = 4 }) => {
  const { f, s, o } = useEnv(at, until, 4, 6);
  if (!o) return null;
  const n = interpolate(f, [at, at + 20], [0, value], { ...clamp, easing: ease });
  const shown = Number.isInteger(value) ? Math.round(n).toLocaleString('en-US') : n.toFixed(1);
  return (
    <div style={{ position: 'absolute', left: x, top: y + Math.sin(f / 20 + 1) * 4, width: w, transform: `scale(${0.7 + 0.3 * s}) rotate(${rot}deg)`, opacity: o,
      background: T.dark.card, borderRadius: 22, padding: '26px 30px', boxShadow: '0 18px 44px rgba(0,0,0,0.35)', zIndex: 12 }}>
      <div style={{ fontFamily: T.sans, fontWeight: 900, fontSize: 84, color: '#FFFFFF', lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{prefix}{shown}{suffix}</div>
      <div style={{ marginTop: 10, height: 5, width: interpolate(f, [at + 6, at + 26], [0, w - 60], clamp), background: T.dark.accent, borderRadius: 3 }} />
      <div style={{ marginTop: 12, fontFamily: T.mono, fontSize: 20, letterSpacing: 3, textTransform: 'uppercase', color: T.dark.sub }}>{label}</div>
    </div>
  );
};

// ---- DocStack: a fan of document cards dropping onto a dark "file" card (saved instructions, systems, checklists) ----
export const DocStack = ({ titles = [], label, at, until, cx, cy, scale = 1 }) => {
  const { f, o } = useEnv(at, until);
  const { fps } = useVideoConfig();
  if (!o) return null;
  return (
    <div style={{ position: 'absolute', left: cx, top: cy, transform: `translate(-50%,-50%) scale(${scale})`, opacity: o, zIndex: 7 }}>
      <div style={{ position: 'relative', width: 520, height: 420 }}>
        {titles.map((t, j) => {
          const s = spring({ frame: f - at - 6 - j * 5, fps, config: { damping: 15, stiffness: 120 } });
          const rot = (j - (titles.length - 1) / 2) * 9;
          return (
            <div key={j} style={{ position: 'absolute', left: 130 + (j - (titles.length - 1) / 2) * 46 * s, top: interpolate(s, [0, 1], [-260, 40 - j * 6]), width: 260, height: 300, background: '#FFFFFF', borderRadius: 12,
              transform: `rotate(${rot * s}deg)`, boxShadow: '0 10px 28px rgba(0,0,0,0.18)', padding: 22, opacity: s, boxSizing: 'border-box' }}>
              <div style={{ fontFamily: T.sans, fontWeight: 800, fontSize: 22, color: T.light.ink }}>{t}</div>
              {[0, 1, 2, 3, 4, 5].map((r) => <div key={r} style={{ marginTop: 14, height: 9, borderRadius: 5, width: `${90 - ((r * 37 + j * 13) % 40)}%`, background: 'rgba(18,21,27,0.12)' }} />)}
            </div>
          );
        })}
        <div style={{ position: 'absolute', left: 60, bottom: 0, width: 400, height: 150, background: T.dark.card, borderRadius: 22, boxShadow: '0 24px 50px rgba(0,0,0,0.35)', display: 'flex', alignItems: 'flex-end', padding: 24, boxSizing: 'border-box' }}>
          <div style={{ fontFamily: T.mono, fontSize: 24, color: '#FFFFFF' }}><span style={{ color: T.dark.accent }}>●</span> {label}</div>
        </div>
      </div>
    </div>
  );
};

// ---- BigWords: section screen. Centered phrase on the canvas, slight scale settle. Pair with Canvas mode 'dark' or 'light'. ----
export const BigWords = ({ text, at, until, dark = true, size }) => {
  const { W, v } = useFmt();
  const { f, o } = useEnv(at, until);
  if (!o) return null;
  const sc = interpolate(f, [at, at + 30], [1.06, 1], { ...clamp, easing: ease });
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', opacity: o, transform: `scale(${sc})`, zIndex: 9 }}>
      <Headline text={text} at={at} until={until} x={(W - (v ? 900 : 1400)) / 2} y={v ? 760 : 400} w={v ? 900 : 1400} size={size || (v ? 130 : 150)} dark={dark} align="center" />
    </AbsoluteFill>
  );
};

// ---- RouteMap: a stylized map card (no real map): soft streets, two pins, a route drawing itself, the drive time ----
export const RouteMap = ({ from, to, minutes, at, until, cx, cy, w = 900, dark = false }) => {
  const { f, s, o } = useEnv(at, until);
  if (!o) return null;
  const th = dark ? T.dark : T.light, h = Math.round(w * 0.62);
  const k = interpolate(f, [at + 8, at + 38], [0, 1], { ...clamp, easing: ease });
  const P0 = [w * 0.16, h * 0.72], P1 = [w * 0.84, h * 0.3], C = [w * 0.42, h * 0.08];
  const pt = (t) => [(1 - t) * (1 - t) * P0[0] + 2 * (1 - t) * t * C[0] + t * t * P1[0], (1 - t) * (1 - t) * P0[1] + 2 * (1 - t) * t * C[1] + t * t * P1[1]];
  const len = 1.25 * Math.hypot(P1[0] - P0[0], P1[1] - P0[1]);
  const car = pt(k);
  const streets = [[0.05, 0.2, 0.95, 0.26], [0.1, 0.55, 0.9, 0.48], [0.3, 0.02, 0.36, 0.98], [0.68, 0.05, 0.62, 0.95], [0.02, 0.85, 0.98, 0.8]];
  const pin = (p, label, on) => (
    <div style={{ position: 'absolute', left: p[0], top: p[1], transform: `translate(-50%,-100%) scale(${on})` }}>
      <div style={{ background: th.ink, color: th.bg, fontFamily: T.sans, fontWeight: 800, fontSize: 30, padding: '10px 18px', borderRadius: 12, whiteSpace: 'nowrap', boxShadow: '0 8px 22px rgba(0,0,0,0.25)' }}>{label}</div>
      <div style={{ width: 18, height: 18, borderRadius: 9, background: T.dark.accent, border: `4px solid ${th.ink}`, margin: '8px auto 0' }} />
    </div>
  );
  return (
    <div style={{ position: 'absolute', left: cx - w / 2, top: cy - h / 2, width: w, height: h, opacity: o, transform: `scale(${0.92 + 0.08 * s})`, zIndex: 7,
      background: dark ? '#1A1D24' : '#FFFFFF', borderRadius: 28, boxShadow: '0 24px 60px rgba(0,0,0,0.22)', overflow: 'visible' }}>
      <svg width={w} height={h} style={{ position: 'absolute', inset: 0, borderRadius: 28 }}>
        {streets.map((l, j) => <line key={j} x1={l[0] * w} y1={l[1] * h} x2={l[2] * w} y2={l[3] * h} stroke={dark ? 'rgba(255,255,255,0.08)' : 'rgba(18,21,27,0.07)'} strokeWidth={j % 2 ? 22 : 14} strokeLinecap="round" />)}
        <path d={`M${P0[0]},${P0[1]} Q${C[0]},${C[1]} ${P1[0]},${P1[1]}`} fill="none" stroke={dark ? T.dark.accent : T.light.accent} strokeWidth={10} strokeLinecap="round"
          strokeDasharray={`${len}`} strokeDashoffset={len * (1 - k)} />
        <circle cx={car[0]} cy={car[1]} r={14} fill={dark ? T.dark.accent : T.light.accent} opacity={k > 0 && k < 1 ? 1 : 0} />
      </svg>
      {pin(P0, from, Math.min(1, s * 1.2))}
      {pin(P1, to, interpolate(f, [at + 30, at + 40], [0, 1], clamp))}
      {minutes ? <div style={{ position: 'absolute', left: w / 2, bottom: 22, transform: 'translateX(-50%)', background: T.dark.accent, color: '#12151B', fontFamily: T.sans, fontWeight: 900, fontSize: 36,
        padding: '8px 22px', borderRadius: 40, opacity: interpolate(f, [at + 34, at + 42], [0, 1], clamp) }}>{minutes} min</div> : null}
    </div>
  );
};

// ---- Steps: 2-4 boxes joined by arrows, each drawing on in turn (a process, a plan, how something works) ----
export const Steps = ({ steps = [], at, until, cx, cy, w = 920, dark = false }) => {
  const { f, o } = useEnv(at, until);
  const { fps } = useVideoConfig();
  if (!o || !steps.length) return null;
  const th = dark ? T.dark : T.light, n = steps.length, gap = 26, bh = 120;
  const h = n * bh + (n - 1) * (gap + 40);
  return (
    <div style={{ position: 'absolute', left: cx - w / 2, top: cy - h / 2, width: w, opacity: o, zIndex: 7 }}>
      {steps.map((t, j) => {
        const s = spring({ frame: f - at - j * 14, fps, config: { damping: 16, stiffness: 140 } });
        const arrow = interpolate(f, [at + j * 14 + 8, at + j * 14 + 16], [0, 1], clamp);
        return (
          <div key={j}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 22, height: bh, background: dark ? '#1A1D24' : '#FFFFFF', borderRadius: 22, padding: '0 30px', boxSizing: 'border-box',
              boxShadow: '0 14px 36px rgba(0,0,0,0.16)', opacity: s, transform: `translateX(${(1 - s) * -60}px)` }}>
              <div style={{ width: 64, height: 64, borderRadius: 32, background: dark ? T.dark.accent : T.light.accent, color: dark ? '#12151B' : '#FFFFFF', fontFamily: T.sans, fontWeight: 900, fontSize: 32,
                display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto' }}>{j + 1}</div>
              <div style={{ fontFamily: T.sans, fontWeight: 800, fontSize: 44, color: th.ink, lineHeight: 1.05 }}>{t}</div>
            </div>
            {j < n - 1 ? <div style={{ height: gap + 40, display: 'flex', justifyContent: 'flex-start', paddingLeft: 60 }}>
              <svg width={24} height={gap + 40}><line x1={12} y1={4} x2={12} y2={4 + (gap + 26) * arrow} stroke={th.sub} strokeWidth={5} strokeLinecap="round" />
                <path d={`M3,${gap + 22} L12,${gap + 34} L21,${gap + 22}`} fill="none" stroke={th.sub} strokeWidth={5} strokeLinecap="round" opacity={arrow > 0.95 ? 1 : 0} /></svg></div> : null}
          </div>
        );
      })}
    </div>
  );
};

// ---- Icons: up to 4 simple line icons with labels, popping in one after another ----
const ICONS = {
  house: 'M4 11 12 4l8 7M6 10v9h12v-9M10 19v-5h4v5', key: 'M14 10a4 4 0 1 0-1 2.6L20 20M17 17l2-2M15 19l2-2', dollar: 'M12 3v18M16 7.5c-.8-1.2-2.2-2-4-2-2.2 0-4 1.2-4 3s1.8 2.6 4 3 4 1.4 4 3.3-1.8 3.2-4 3.2c-1.9 0-3.4-.8-4.2-2.2',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4', chart: 'M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6', check: 'M4 12l5 5L20 6', phone: 'M7 3h10v18H7zM11 18h2',
  school: 'M3 9l9-5 9 5-9 5zM7 11v5c3 2 7 2 10 0v-5', car: 'M3 15l2-6h14l2 6v4H3zM7 19v1M17 19v1M6 15h0M18 15h0', tree: 'M12 3l6 9H6zM12 8l7 9H5zM12 17v4',
  wrench: 'M14 6a4 4 0 0 0 5 5l-8 8a2 2 0 0 1-3-3l8-8a4 4 0 0 0-2-2z', heart: 'M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z',
  star: 'M12 3l2.7 6 6.3.6-4.8 4.3 1.4 6.3L12 17l-5.6 3.2 1.4-6.3L3 9.6 9.3 9z', people: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M17 11a2.5 2.5 0 1 0 0-5M21 20c0-2.8-1.6-5-4-5.6',
};
export const ICON_NAMES = Object.keys(ICONS);
export const Icons = ({ items = [], at, until, cx, cy, w = 940, dark = false }) => {
  const { f, o } = useEnv(at, until);
  const { fps } = useVideoConfig();
  if (!o || !items.length) return null;
  const th = dark ? T.dark : T.light, n = items.length, cell = w / n;
  return (
    <div style={{ position: 'absolute', left: cx - w / 2, top: cy - 130, width: w, height: 260, display: 'flex', opacity: o, zIndex: 7 }}>
      {items.map((it, j) => {
        const s = spring({ frame: f - at - j * 7, fps, config: { damping: 12, stiffness: 170 } });
        return (
          <div key={j} style={{ width: cell, display: 'flex', flexDirection: 'column', alignItems: 'center', opacity: Math.min(1, s * 1.4), transform: `scale(${0.6 + 0.4 * s})` }}>
            <div style={{ width: 132, height: 132, borderRadius: 34, background: dark ? '#1A1D24' : '#FFFFFF', boxShadow: '0 12px 30px rgba(0,0,0,0.16)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg width={76} height={76} viewBox="0 0 24 24" fill="none" stroke={dark ? T.dark.accent : T.light.accent} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d={ICONS[it.icon] || ICONS.check} /></svg>
            </div>
            <div style={{ marginTop: 16, fontFamily: T.sans, fontWeight: 800, fontSize: 32, color: th.ink, textAlign: 'center', lineHeight: 1.05, maxWidth: cell - 10 }}>{it.label}</div>
          </div>
        );
      })}
    </div>
  );
};

// ---- Kit wrapper: loads fonts once ----
export const Kit = ({ children }) => { loadFonts(); return <AbsoluteFill style={{ background: '#000' }}>{children}</AbsoluteFill>; };
