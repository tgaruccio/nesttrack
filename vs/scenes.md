# NestTrack video editor: animated scenes
Use only when they ask for animation, an "upgraded" version, or an animated section. Runs in the **cloud workspace**. Remotion is free for individuals and companies of up to 3 people; a larger team needs a Remotion company license (remotion.dev/license), so mention that once if they say they are a bigger team.

## A. The editorial look (default when they ask for animation)
Calm, premium, keynote feel: a light canvas, dark section screens, bold sans with ONE italic-serif accent word, the speaker's face gliding between layouts. Kit: `remo-kit/editorial.jsx` + `remo-kit/editorial-example.jsx` (below). ~6 s of render per 1 s of scene per format on 2 CPUs.

**Format:** shorts → `EdTall` 1080×1920; YouTube long-form → `EdWide` 1920×1080. Shorts can be animated end to end; the first beat carries the required headline as a `Headline` with `firstFrame` (fully visible on frame 0, no fade). Long-form: animate the intro + 2–4 key sections (20–60 s each) and splice; the rest stays basic.

**Look rules**
- Colors: the kit's `THEME` (light canvas ivory #F4EFE6, ink charcoal #12151B, accent #0F6E56; dark screens charcoal, white, accent lime #CCFF00). Swap in their colors from their details: `scene_style.background` for the dark screens, `scene_style.accent` for the dark-screen accent, `brand.plate` for the light-canvas accent. Never a bright accent on the light canvas.
- Type: Inter 800; the accent word in Instrument Serif italic; small labels in JetBrains Mono caps, letter-spaced. **One accent word per caption page / headline**: the word that carries the meaning.
- Face layouts (`Face keys`): `full` (fills the frame, slow 5% push), `bubble` (circle bottom-right over a graphic), `card` (face card left/top + headline in the other half), `boxed` (small on black: contrast beat only). Change layout with the idea: every ~3–6 s at most in shorts, each new idea in long-form, never one layout for more than ~15 s.
- Canvas (`Canvas keys`): `face`, `light`, `dark`, `black`. Light is home base; dark is for section screens (`BigWords`) and big moments. Switches wipe up; never crossfade (a crossfade turns grey).
- Pieces: `Tag` (white pill beside the head on `full`: the noun being said), `StatCard` (count-up: only numbers they say), `Kicker` ("01 · THE SYSTEM": numbered sections), `Headline` (`*accent*`, `|` = line break), `DocStack` (cards dropping onto a file: systems, checklists, templates), `BigWords` (section screen).
- Contrast beat (optional, only when they contrast "the usual way" with their way): `boxed` on `black` with `plain` captions (caps, no accent), then snap to `full`.
- Timing: anchor every beat to a spoken word with `at(i)`; content enters ~10 frames after a layout change (the face moves first); captions hide themselves during the move.
- Placement: vertical: tags and stat cards beside/above the head, never over the eyes; nothing in the bottom 20% or the top-right corner. Set `Face focus` to the face position (from face.py) when the default '50% 35%' crops badly.
- Motion is real eased moves (jump zooms are hard on viewers). No shakes, flashes or whip transitions.
- Words on screen are their words; numbers only ones they say.

**Steps**
1. Steps 1–3 of B (clean render → `section.js` → `public/src.mp4` + `src/data.json`). `setup.sh` also installs the fonts into `public/fonts`.
2. `cp ~/remo-kit/editorial.jsx ~/remo/src/`; write `~/remo/src/index.jsx` from `editorial-example.jsx`: beat sheet from the words, `FACE` + `CANVAS` keys, `ACCENTS` (word indices), the pieces. Register only the composition you need. The example's words and numbers are placeholders from a test; never reuse them.
3. Syntax check: `npx esbuild src/index.jsx --bundle --loader:.jsx=jsx --outfile=/tmp/chk.js --log-level=error`.
4. Stills at every beat AND 3–5 frames into every layout change (`node stills.mjs EdTall <frames…>`), tile, Read: no grey frames, nothing on the face, nothing cut off, accent word right. Then `node render.mjs EdTall out/scene.mp4` and `mix.sh` (whoosh on layout changes, pop on tags/stat cards, tick on kickers, under the voice), −14 LUFS.
5. Deliver the short, or splice the section into the long-form with `splice.sh`.

## B. Dark-only scenes (when they ask for a dark look)
Custom 2D scenes on a dark background with one bright accent, the speaker in an accent-bordered picture-in-picture top-right, accent word captions, counters, sound effects. ~9 s of render per 1 s of scene on 2 CPUs, so do sections (20–60 s), not whole films.
1. Render the edit with `--clean` (no burned text) → footage source: `node engine/render.js edit.json out/clean --all --clean`.
2. Write the remo-kit files (below) to `~/remo-kit/`, run `bash ~/remo-kit/setup.sh` once, and copy `render.mjs`, `stills.mjs`, `mix.sh` into ~/remo.
3. Cut the section: `node ~/vs/engine/section.js ~/vs/out/clean <fromWord> <toWord> ~/remo [--src m1]` → `public/src.mp4` + `src/data.json`. **Start and end on full sentences.**
4. Write `~/remo/src/index.jsx` for this section, adapting `scene-example.jsx` (its words and beats are a worked example from one video; design only from what this speaker says): anchor every beat to a spoken word with `at(wordIndex)`, colors from `scene_style`. Keep designed text ≥ 20 px, clear of the PiP (top-right 576×324 at 64 px margins) and the caption band (y ≈ 930).
5. Check stills at every beat first: `node stills.mjs <Comp> <frames…>`, tile them, Read. Then `node render.mjs <Comp> out/scene.mp4` (background) and `./mix.sh out/scene.mp4 out/scene_final.mp4 -14 "whoosh 10.30 0.30" "pop 10.80 0.35" …`.
6. Deliver standalone, or splice: `~/vs/engine/splice.sh full.mp4 scene_final.mp4 <startMs> <endMs> out.mp4` (cloud/background only).

# Files
Write each file below under the path in its heading (`~/remo-kit/…`), exactly as given.

## remo-kit/setup.sh
```bash
#!/bin/bash
# One-time per session: Remotion project in ~/remo (cloud workspace; uses the preinstalled Playwright Chromium).
set -e
mkdir -p ~/remo/src ~/remo/public ~/remo/out ~/remo/sfx && cd ~/remo
[ -f package.json ] || npm init -y >/dev/null
npm install --no-audit --no-fund remotion@4.0.539 @remotion/cli@4.0.539 @remotion/renderer@4.0.539 @remotion/bundler@4.0.539 react@18 react-dom@18 >/dev/null
CH=$(ls -d /opt/pw-browsers/chromium-*/chrome-linux64/chrome 2>/dev/null | head -1)
[ -n "$CH" ] || CH=$(node -e "console.log(require('playwright').chromium.executablePath())" 2>/dev/null)
echo "$CH" > chrome_path.txt
# Fonts for the editorial kit (OFL): Instrument Serif italic + JetBrains Mono
npm install --no-audit --no-fund @fontsource/instrument-serif@5.3.0 @fontsource/jetbrains-mono@5.3.0 >/dev/null
mkdir -p public/fonts
cp node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2 public/fonts/serif-italic.woff2
cp node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2 public/fonts/mono.woff2
# Sound effects (synthesized, royalty-free).
ffmpeg -v error -y -f lavfi -i "aevalsrc='0.6*sin(2*PI*(500+900*t)*t)*exp(-t*38)':s=48000:d=0.12" -ac 2 sfx/pop.wav
ffmpeg -v error -y -f lavfi -i "aevalsrc='0.5*sin(2*PI*2600*t)*exp(-t*120)':s=48000:d=0.05" -ac 2 sfx/tick.wav
ffmpeg -v error -y -f lavfi -i "anoisesrc=d=0.45:c=pink:a=0.5:r=48000" -af "highpass=f=400,lowpass=f=5000,afade=t=in:d=0.18:curve=exp,afade=t=out:st=0.2:d=0.25" -ac 2 sfx/whoosh.wav
ffmpeg -v error -y -f lavfi -i "aevalsrc='0.35*(sin(2*PI*1318*t)+0.6*sin(2*PI*1975*t))*exp(-t*9)':s=48000:d=0.5" -ac 2 sfx/chime.wav
echo "REMOTION $(node -e "console.log(require('remotion/package.json').version)") chrome=$CH"
```

## remo-kit/render.mjs
```javascript
// Usage: node render.mjs <CompositionId> <out.mp4> [entry=src/index.jsx]
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import fs from 'fs';
const [id, out, entry = 'src/index.jsx'] = process.argv.slice(2);
const browserExecutable = fs.readFileSync(new URL('./chrome_path.txt', import.meta.url), 'utf8').trim() || undefined;
const t = Date.now();
const serveUrl = await bundle({ entryPoint: new URL('./' + entry, import.meta.url).pathname, publicDir: new URL('./public', import.meta.url).pathname });
const composition = await selectComposition({ serveUrl, id, browserExecutable });
await renderMedia({ composition, serveUrl, codec: 'h264', crf: 18, concurrency: 2, outputLocation: out, browserExecutable });
console.log('RENDERED', out, ((Date.now() - t) / 1000).toFixed(1) + 's');
```

## remo-kit/stills.mjs
```javascript
// Usage: node stills.mjs <CompositionId> <frame> [<frame> ...]   -> out/still_<frame>.png at half size
import { bundle } from '@remotion/bundler';
import { renderStill, selectComposition } from '@remotion/renderer';
import fs from 'fs';
const [id, ...frames] = process.argv.slice(2);
const browserExecutable = fs.readFileSync(new URL('./chrome_path.txt', import.meta.url), 'utf8').trim() || undefined;
const serveUrl = await bundle({ entryPoint: new URL('./src/index.jsx', import.meta.url).pathname, publicDir: new URL('./public', import.meta.url).pathname });
const composition = await selectComposition({ serveUrl, id, browserExecutable });
for (const fr of frames.map(Number)) await renderStill({ composition, serveUrl, frame: fr, output: `out/still_${String(fr).padStart(4, '0')}.png`, browserExecutable, scale: 0.5 });
console.log('STILLS', frames.join(' '));
```

## remo-kit/mix.sh
```bash
#!/bin/bash
# Mix sound effects under a rendered scene and level it.
# Usage: mix.sh <in.mp4> <out.mp4> <lufs> "name seconds gain" ["name seconds gain" ...]
#   names: pop tick whoosh chime (from ~/remo/sfx). Example: mix.sh out/scene.mp4 out/final.mp4 -14 "whoosh 10.30 0.30" "tick 22.51 0.40"
set -e
IN=$1; OUT=$2; LUFS=$3; shift 3
ARGS=(-i "$IN"); F=""; L="[0:a]"; n=0
for ev in "$@"; do set -- $ev; n=$((n+1)); ms=$(python3 -c "print(int($2*1000))")
  ARGS+=(-i ~/remo/sfx/$1.wav); F+="[$n:a]adelay=${ms}|${ms},volume=$3[s$n];"; L+="[s$n]"; done
F+="${L}amix=inputs=$((n+1)):normalize=0:duration=first,loudnorm=I=$LUFS:TP=-1.5:LRA=11[a]"
ffmpeg -v error -y "${ARGS[@]}" -filter_complex "$F" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -movflags +faststart "$OUT"
echo "MIXED $OUT"
```

## remo-kit/editorial.jsx (the editorial kit — copy as is into ~/remo/src/)
```javascript
// Editorial animation kit (the "animated" tier): light ivory canvas + dark charcoal section screens,
// bold sans with ONE italic-serif accent word, the speaker's face moving between full / bubble / card / boxed layouts.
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

// ---- Face: the speaker's footage, gliding between layouts. keys: [{at, layout:'full'|'bubble'|'card'|'boxed'}] ----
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

// ---- Tag: floating white pill that pops in next to the speaker's head and drifts slightly ----
export const Tag = ({ text, at, until, x, y, rot = -4 }) => {
  const { f, s, o } = useEnv(at, until, 4, 6);
  if (!o) return null;
  return <div style={{ position: 'absolute', left: x, top: y + Math.sin(f / 18) * 4, transform: `scale(${0.6 + 0.4 * s}) rotate(${rot}deg)`, opacity: o,
    background: '#FFFFFF', color: T.light.ink, fontFamily: T.sans, fontWeight: 700, fontSize: 40, padding: '14px 28px', borderRadius: 14,
    boxShadow: '0 12px 34px rgba(0,0,0,0.25)', zIndex: 12 }}>{text}</div>;
};

// ---- StatCard: dark card, big number counting up, one-line label (only numbers the speaker says) ----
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

// ---- Kit wrapper: loads fonts once ----
export const Kit = ({ children }) => { loadFonts(); return <AbsoluteFill style={{ background: '#000' }}>{children}</AbsoluteFill>; };
```

## remo-kit/editorial-example.jsx (test scene — adapt the beat sheet per section; write as ~/remo/src/index.jsx)
```javascript
// Example editorial scene (test copy — rewrite the BEATS + words per section; design only from what the speaker says).
// Two compositions from one beat sheet: EdWide (16:9 YouTube) and EdTall (9:16 shorts).
import React from 'react';
import { registerRoot, Composition } from 'remotion';
import { Kit, Face, Canvas, Captions, Kicker, Headline, Tag, StatCard, DocStack, BigWords, makeAt, useFmt } from './editorial.jsx';
import data from './data.json';

const FPS = 30;
const words = data.words;
const at = makeAt(words, FPS);
const idx = (t) => words.find((w) => w.text.toLowerCase().replace(/[^a-z0-9]/g, '') === t.toLowerCase().replace(/[^a-z0-9]/g, '')).i;   // first word matching t

// ---- Beat sheet: every beat anchored to a spoken word. Content enters ~10 frames AFTER a layout change, once the face has moved. ----
const B = {
  open: 0,
  real: at(idx('but')),          // "But the agents who close..."
  system: at(idx('system')),     // "...one simple system."
  five: at(idx('five')),         // "Five touches a year."
  every: at(idx('every')),       // "Every past client."
  saved: at(idx('saved')),       // "Saved once,"
  end: Math.floor((data.endMs - data.startMs) / 1000 * FPS),
};
// Face layout and canvas per beat (contrast beat -> full -> bubble on light -> bubble on dark -> card on light -> bubble on light)
const FACE = [
  { at: B.open, layout: 'boxed' }, { at: B.real, layout: 'full' }, { at: B.system, layout: 'bubble' },
  { at: B.five, layout: 'bubble' }, { at: B.every, layout: 'card' }, { at: B.saved, layout: 'bubble' },
];
const CANVAS = [
  { at: B.open, mode: 'black' }, { at: B.real, mode: 'face' }, { at: B.system, mode: 'light' },
  { at: B.five, mode: 'dark' }, { at: B.every, mode: 'light' }, { at: B.saved, mode: 'light' },
];
const ACCENTS = ['system.', 'touches', 'client.', 'better'].map(idx);

const Scene = () => {
  const { W, H, v } = useFmt();
  return (
    <Kit>
      <Canvas keys={CANVAS} />
      {/* contrast beat: the generic look */}
      <Kicker text="most agents think a crm means" at={B.open} until={B.real} x={v ? 90 : W * 0.2} y={v ? 440 : H * 0.11} dark />
      {/* full face: tags pop beside the head */}
      <Tag text="past clients" at={B.real + 10} until={B.system} x={v ? 70 : 230} y={v ? 380 : 260} rot={-5} />
      <StatCard value={40} label="deals a year" at={B.real + 26} until={B.system} x={v ? W - 470 : W - 640} y={v ? 300 : 150} w={v ? 380 : 420} />
      {/* light canvas + bubble: kicker, headline, doc stack */}
      <Kicker text="01 · the system" at={B.system + 10} until={B.five} x={v ? 70 : 160} y={v ? 230 : 120} />
      <Headline text="one simple *system*" at={B.system + 12} until={B.five} x={v ? 70 : 160} y={v ? 290 : 180} w={v ? 940 : 900} size={v ? 104 : 110} />
      <DocStack titles={['Birthday text', 'Home value', 'Market update']} label="touch-plan.md" at={B.system + 16} until={B.five} cx={v ? W / 2 : 1340} cy={v ? 820 : 520} scale={v ? 1.15 : 1.1} />
      {/* dark section screen */}
      <BigWords text="five *touches*|a year" at={B.five} until={B.every} dark />
      {/* face card + headline */}
      <Kicker text="02 · who gets them" at={B.every + 10} until={B.saved} x={v ? 70 : 960} y={v ? 1040 : 300} />
      <Headline text="every past|*client*" at={B.every + 12} until={B.saved} x={v ? 70 : 960} y={v ? 1100 : 360} w={v ? 940 : 860} size={v ? 110 : 120} />
      {/* end: doc stack again, better every time */}
      <Headline text="saved once,|better *every time*" at={B.saved + 10} x={v ? 70 : 160} y={v ? 230 : 140} w={v ? 940 : 1200} size={v ? 96 : 100} />
      <DocStack titles={['v1', 'v2', 'v3']} label="touch-plan.md" at={B.saved + 16} cx={v ? W / 2 : 1100} cy={v ? 860 : 600} scale={v ? 1.1 : 0.95} />
      <Face keys={FACE} />
      <Captions words={words} faceKeys={FACE} canvasKeys={CANVAS} accents={ACCENTS} plain={[[B.open, B.real]]} />
    </Kit>
  );
};

const dur = Math.floor(((data.endMs - data.startMs) / 1000) * FPS);
registerRoot(() => (
  <>
    <Composition id="EdWide" component={Scene} durationInFrames={dur} fps={FPS} width={1920} height={1080} />
    <Composition id="EdTall" component={Scene} durationInFrames={dur} fps={FPS} width={1080} height={1920} />
  </>
));
```

## remo-kit/scene-example.jsx (the 11:20 commission-buckets scene — adapt per section)
```javascript
import React from 'react';
import {
  registerRoot, Composition, AbsoluteFill, OffthreadVideo, staticFile,
  useCurrentFrame, useVideoConfig, interpolate, spring, Easing,
} from 'remotion';
import data from './data.json';

// ---- Style tokens (Loop "iman"-style look: charcoal + electric lime + white) ----
const C = { bg: '#12151B', panel: '#1A1D24', lime: '#CCFF00', white: '#FFFFFF', dim: 'rgba(255,255,255,0.55)', glass: 'rgba(255,255,255,0.07)' };
const FONT = "'Inter', 'Inter Display', sans-serif";
const FPS = 30;
const W = data.words;
const at = (i) => { const w = W.find((x) => x.i >= i); return Math.round((w.s / 1000) * FPS); };   // frame where word i starts
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' };
const ease = Easing.bezier(0.33, 0, 0.2, 1);

// ---- Key beats, anchored to spoken words ----
const B = {
  sceneIn: at(2631),      // "at Acme we call them buckets"
  buckets: at(2636),      // "buckets,"
  three: at(2658),        // "three different levels"
  top: at(2667),          // "2.75%"
  bps: at(2671),          // "275 basis points"
  focus: at(2696),        // "It's 2.75."
  nexa: at(2703),         // "Acme takes it down to 2.20"
  nexaVal: at(2708),      // "2.20."
  team: at(2728),         // "On my team they take some too"
  less: at(2745),         // "less than 2%."
  full: at(2747),         // "2% at a full commission."
};

// ---- Footage: full frame -> PiP top-right, with punch-ins on alternate cuts ----
const Footage = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const p = spring({ frame: f - B.sceneIn, fps, config: { damping: 18, stiffness: 120 } });
  const cutIdx = data.cuts.filter((c) => (c / 1000) * fps <= f).length - 1;
  const punch = cutIdx % 2 === 1 ? 1.12 : 1.0;
  const zoom = interpolate(p, [0, 1], [punch, 1.0]);      // drop the punch-in once we're in PiP
  const pip = { x: 1920 - 64 - 576, y: 64, w: 576, h: 324 };
  const box = {
    left: interpolate(p, [0, 1], [0, pip.x]), top: interpolate(p, [0, 1], [0, pip.y]),
    width: interpolate(p, [0, 1], [1920, pip.w]), height: interpolate(p, [0, 1], [1080, pip.h]),
    radius: interpolate(p, [0, 1], [0, 22]), border: interpolate(p, [0, 1], [0, 3]),
  };
  return (
    <div style={{ position: 'absolute', left: box.left, top: box.top, width: box.width, height: box.height, borderRadius: box.radius,
      overflow: 'hidden', boxShadow: p > 0.01 ? `0 0 0 ${box.border}px ${C.lime}, 0 24px 60px rgba(0,0,0,0.55), 0 0 40px rgba(204,255,0,${0.18 * p})` : 'none', zIndex: 5 }}>
      <OffthreadVideo src={staticFile('src.mp4')} style={{ width: '100%', height: '100%', objectFit: 'cover',
        transform: `scale(${zoom})`, transformOrigin: '62% 35%', filter: 'contrast(1.06) saturate(1.05)' }} />
    </div>
  );
};

// ---- Scene background ----
const SceneBG = () => {
  const f = useCurrentFrame();
  const o = interpolate(f, [B.sceneIn - 2, B.sceneIn + 10], [0, 1], clamp);
  return (
    <AbsoluteFill style={{ opacity: o, background: `radial-gradient(1200px 700px at 30% 55%, #1E2430 0%, ${C.bg} 70%)` }}>
      <svg width="1920" height="1080" style={{ position: 'absolute', opacity: 0.35 }}>
        {Array.from({ length: 24 }).map((_, x) => Array.from({ length: 14 }).map((__, y) => (
          <circle key={`${x}-${y}`} cx={40 + x * 80} cy={40 + y * 80} r={1.6} fill="rgba(255,255,255,0.18)" />
        )))}
      </svg>
      <div style={{ position: 'absolute', left: 120, top: 92, fontFamily: FONT, fontWeight: 800, fontSize: 30, letterSpacing: 4, color: C.lime }}>WHAT AN MLO TAKES HOME</div>
      <div style={{ position: 'absolute', left: 120, top: 136, fontFamily: FONT, fontWeight: 800, fontSize: 64, color: C.white }}>Acme commission buckets</div>
    </AbsoluteFill>
  );
};

// ---- A glass bucket with animated lime liquid ----
const Bucket = ({ x, y, w, h, level, glow, label, sub, appear }) => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - appear, fps, config: { damping: 13, stiffness: 140 } });
  if (f < appear) return null;
  const r = w * 0.16;
  const path = `M ${x} ${y} L ${x + w} ${y} L ${x + w - w * 0.08} ${y + h - r} Q ${x + w - w * 0.1} ${y + h} ${x + w - w * 0.08 - r} ${y + h} L ${x + w * 0.08 + r} ${y + h} Q ${x + w * 0.1} ${y + h} ${x + w * 0.08} ${y + h - r} Z`;
  const ly = y + h - h * level;
  const wave = (k) => Math.sin(f / 9 + k) * 6;
  const liquid = `M ${x - 10} ${ly + wave(0)} C ${x + w * 0.3} ${ly + wave(1.5)}, ${x + w * 0.7} ${ly + wave(3)}, ${x + w + 10} ${ly + wave(4.5)} L ${x + w + 10} ${y + h + 10} L ${x - 10} ${y + h + 10} Z`;
  const id = `clip-${x}`;
  return (
    <g style={{ transform: `translateY(${(1 - s) * 60}px) scale(${0.85 + 0.15 * s})`, transformOrigin: `${x + w / 2}px ${y + h}px`, opacity: s }}>
      <defs>
        <clipPath id={id}><path d={path} /></clipPath>
        <linearGradient id={`lg-${x}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={C.lime} stopOpacity="0.95" /><stop offset="1" stopColor="#7FA300" stopOpacity="0.9" />
        </linearGradient>
      </defs>
      <path d={path} fill={C.glass} />
      <g clipPath={`url(#${id})`}><path d={liquid} fill={`url(#lg-${x})`} /></g>
      <path d={path} fill="none" stroke={glow ? C.lime : 'rgba(255,255,255,0.35)'} strokeWidth={glow ? 4 : 2.5}
        style={{ filter: glow ? `drop-shadow(0 0 18px ${C.lime})` : 'none' }} />
      <path d={`M ${x + w * 0.16} ${y + 24} L ${x + w * 0.2} ${y + h - 40}`} stroke="rgba(255,255,255,0.18)" strokeWidth={6} strokeLinecap="round" />
      <text x={x + w / 2} y={y + h + 58} textAnchor="middle" fontFamily={FONT} fontWeight={800} fontSize={34} fill={glow ? C.lime : C.white}>{label}</text>
      {sub ? <text x={x + w / 2} y={y + h + 96} textAnchor="middle" fontFamily={FONT} fontWeight={600} fontSize={24} fill={C.dim}>{sub}</text> : null}
    </g>
  );
};

// ---- Animated counter ----
const fmt = (v) => v.toFixed(2) + '%';
const Counter = () => {
  const f = useCurrentFrame();
  let v = interpolate(f, [B.top, B.top + 20], [0, 2.75], { ...clamp, easing: ease });
  v = f >= B.nexaVal - 6 ? interpolate(f, [B.nexaVal - 6, B.nexaVal + 14], [2.75, 2.20], { ...clamp, easing: ease }) : v;
  const isLess = f >= B.less - 4;
  const o = interpolate(f, [B.top - 4, B.top + 6], [0, 1], clamp);
  if (f < B.top - 4) return null;
  const big = f >= B.focus;
  return (
    <div style={{ position: 'absolute', left: big ? 860 : 1180, top: big ? 430 : 720, opacity: o, fontFamily: FONT }}>
      <div style={{ fontWeight: 900, fontSize: big ? 150 : 96, color: C.lime, lineHeight: 1, textShadow: '0 0 30px rgba(204,255,0,0.35)', fontVariantNumeric: 'tabular-nums' }}>
        {isLess ? '< 2%' : fmt(v)}
      </div>
      {!big ? <div style={{ marginTop: 10, fontWeight: 700, fontSize: 30, color: C.white, opacity: interpolate(f, [B.bps, B.bps + 8], [0, 1], clamp) }}>= 275 basis points</div> : null}
    </div>
  );
};

// ---- Ledger of cuts (appears in focus phase) ----
const Ledger = () => {
  const f = useCurrentFrame();
  if (f < B.focus) return null;
  const rows = [
    { at: B.focus, label: 'Top bucket', val: '2.75%', color: C.white },
    { at: B.nexa, label: 'Acme split', val: '− 0.55%', color: '#FF6B6B' },
    { at: B.team, label: 'Team split', val: '− team share', color: '#FF6B6B' },
    { at: B.less, label: 'You keep (full commission)', val: '< 2%', color: C.lime },
  ];
  return (
    <div style={{ position: 'absolute', left: 868, top: 630, width: 760, fontFamily: FONT }}>
      {rows.map((r, k) => {
        const o = interpolate(f, [r.at, r.at + 8], [0, 1], clamp);
        const x = interpolate(f, [r.at, r.at + 10], [-30, 0], { ...clamp, easing: ease });
        return (
          <div key={k} style={{ opacity: o, transform: `translateX(${x}px)`, display: 'flex', justifyContent: 'space-between', padding: '14px 0',
            borderTop: k === 3 ? `2px solid ${C.lime}` : '1px solid rgba(255,255,255,0.14)', fontSize: k === 3 ? 38 : 32, fontWeight: k === 3 ? 900 : 700 }}>
            <span style={{ color: k === 3 ? C.lime : C.white }}>{r.label}</span><span style={{ color: r.color }}>{r.val}</span>
          </div>
        );
      })}
    </div>
  );
};

// ---- Bucket layout: three buckets, then focus on one that drains ----
const Buckets = () => {
  const f = useCurrentFrame();
  if (f < B.sceneIn + 8) return null;
  const focus = interpolate(f, [B.focus, B.focus + 18], [0, 1], { ...clamp, easing: ease });
  const level3 = interpolate(f, [B.top, B.top + 24], [0.35, 0.92], { ...clamp, easing: ease });
  let lv = level3;
  lv = f >= B.nexaVal - 6 ? interpolate(f, [B.nexaVal - 6, B.nexaVal + 14], [0.92, 0.74], { ...clamp, easing: ease }) : lv;
  lv = f >= B.team + 20 ? interpolate(f, [B.team + 20, B.team + 40], [0.74, 0.64], { ...clamp, easing: ease }) : lv;
  const glow3 = f >= B.top;
  const threePulse = f >= B.three && f < B.three + 30;
  const others = 1 - focus;
  return (
    <svg width="1920" height="1080" style={{ position: 'absolute' }}>
      <g style={{ opacity: others }}>
        <Bucket x={150} y={430} w={200} h={300} level={0.28} label="Level 1" appear={B.sceneIn + 10} glow={threePulse} />
        <Bucket x={410} y={390} w={220} h={340} level={0.5} label="Level 2" appear={B.sceneIn + 15} glow={threePulse} />
      </g>
      <g style={{ transform: `translate(${interpolate(focus, [0, 1], [0, -420])}px, ${interpolate(focus, [0, 1], [0, 30])}px) scale(${interpolate(focus, [0, 1], [1, 1.25])})`, transformOrigin: '800px 730px' }}>
        <Bucket x={690} y={350} w={240} h={380} level={lv} label="Top level" sub={f >= B.top ? '2.75% · 275 bps' : null} appear={B.sceneIn + 20} glow={glow3} />
      </g>
    </svg>
  );
};

// ---- Captions: phrase pages, white, active word lime ----
const pages = (() => {
  const out = []; let cur = [];
  for (const w of W) {
    const prev = cur[cur.length - 1];
    if (prev && w.s - prev.e > 600) { out.push(cur); cur = []; }
    cur.push(w);
    if (cur.length >= 5 || /[.?!,]$/.test(w.text)) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  for (let k = out.length - 1; k > 0; k--) if (out[k].length === 1 && out[k - 1].length < 5 && !/[.?!]$/.test(out[k - 1].slice(-1)[0].text)) { out[k - 1].push(...out[k]); out.splice(k, 1); }
  return out;
})();
const Captions = () => {
  const f = useCurrentFrame();
  const ms = (f / FPS) * 1000;
  const k = pages.findIndex((p, j) => ms >= p[0].s && ms < (pages[j + 1] ? Math.min(pages[j + 1][0].s, p[p.length - 1].e + 400) : p[p.length - 1].e + 400));
  if (k < 0) return null;
  const pg = pages[k];
  const pop = interpolate(ms - pg[0].s, [0, 90], [0.92, 1], clamp);
  return (
    <div style={{ position: 'absolute', left: 0, right: 0, top: 930, display: 'flex', justifyContent: 'center', zIndex: 20 }}>
      <div style={{ transform: `scale(${pop})`, fontFamily: FONT, fontWeight: 800, fontSize: 58, color: C.white, letterSpacing: -0.5,
        textShadow: '0 3px 0 rgba(0,0,0,0.55), 0 0 18px rgba(0,0,0,0.45)', whiteSpace: 'nowrap' }}>
        {pg.map((w, j) => {
          const active = ms >= w.s && (j === pg.length - 1 || ms < pg[j + 1].s);
          return <span key={w.i} style={{ color: active ? C.lime : C.white }}>{w.text}{j < pg.length - 1 ? ' ' : ''}</span>;
        })}
      </div>
    </div>
  );
};

const Commission = () => (
  <AbsoluteFill style={{ background: C.bg }}>
    <SceneBG />
    <Buckets />
    <Counter />
    <Ledger />
    <Footage />
    <Captions />
  </AbsoluteFill>
);

registerRoot(() => (
  <Composition id="Commission" component={Commission} durationInFrames={Math.floor(((data.endMs - data.startMs) || 50700) / 1000 * FPS)} fps={FPS} width={1920} height={1080} />
));
```
