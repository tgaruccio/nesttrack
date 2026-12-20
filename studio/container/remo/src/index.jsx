// Nest Studio animated scenes: the editorial kit, driven by data instead of code.
// The agent's AI writes beats (face layout, canvas, pieces); this file places every piece for the layout and
// size, so no code written by an AI ever runs here. Input props:
//   { width, height, fps, durationInFrames, words: [{ i, text, s, e }], accents: [i], plain: [[fromFrame, toFrame]],
//     focus, beats: [{ at, face, canvas, pieces: [{ type, text, value, prefix, suffix, label, titles, at }] }] }
import React from 'react';
import { registerRoot, Composition, getInputProps } from 'remotion';
import { setBrand, Kit, Face, Canvas, Captions, Kicker, Headline, Tag, StatCard, DocStack, BigWords, RouteMap, Steps, Icons, ICON_NAMES, useFmt } from './editorial.jsx';

const FACES = ['full', 'bubble', 'card', 'boxed'];
const CANVASES = ['face', 'light', 'dark', 'black'];

// Where each kind of piece sits, per face layout and orientation (from the tested beat sheets).
const slots = (W, H, v) => ({
  full: v
    ? { tag: { x: 70, y: 380, rot: -5 }, stat: { x: W - 470, y: 300, w: 380 }, kicker: { x: 70, y: 230 } }
    : { tag: { x: 230, y: 260, rot: -5 }, stat: { x: W - 640, y: 150, w: 420 }, kicker: { x: 160, y: 110 } },
  bubble: v
    ? { kicker: { x: 70, y: 230 }, headline: { x: 70, y: 290, w: 940, size: 104 }, docs: { cx: W / 2, cy: 820, scale: 1.15 }, stat: { x: (W - 420) / 2, y: 720, w: 420 }, tag: { x: 70, y: 760, rot: -4 } }
    : { kicker: { x: 160, y: 120 }, headline: { x: 160, y: 180, w: 900, size: 110 }, docs: { cx: 1340, cy: 520, scale: 1.1 }, stat: { x: 1180, y: 360, w: 420 }, tag: { x: 160, y: 560, rot: -4 } },
  card: v
    ? { kicker: { x: 70, y: 1040 }, headline: { x: 70, y: 1100, w: 940, size: 110 }, stat: { x: W - 470, y: 260, w: 380 }, tag: { x: 90, y: 260, rot: -5 } }
    : { kicker: { x: 960, y: 300 }, headline: { x: 960, y: 360, w: 860, size: 120 }, stat: { x: 1000, y: 680, w: 420 }, tag: { x: 1000, y: 700, rot: -4 }, docs: { cx: 1380, cy: 760, scale: 0.8 } },
  boxed: v
    ? { kicker: { x: 90, y: 440 }, headline: { x: 90, y: 260, w: 900, size: 80 } }
    : { kicker: { x: W * 0.2, y: H * 0.11 }, headline: { x: W * 0.2, y: H * 0.03, w: W * 0.6, size: 64 } },
});
const DELAY = { kicker: 10, headline: 12, tag: 10, stat: 18, docs: 16, bigwords: 0, map: 16, steps: 16, icons: 16 };
// Where a big graphic (map, steps, icons) sits: the open area of the layout. Full-face layouts have none.
const gfx = (W, H, v, layout) => layout === 'bubble' ? (v ? { cx: W / 2, cy: 800, w: 920 } : { cx: 1240, cy: 620, w: 900 })
  : layout === 'card' ? (v ? null : { cx: 1390, cy: 800, w: 760 }) : null;

const Scene = (props) => {
  const { W, H, v } = useFmt();
  const beats = props.beats || [];
  const FACE = beats.map((b) => ({ at: b.at, layout: FACES.includes(b.face) ? b.face : 'full' }));
  const CANVAS = beats.map((b) => ({ at: b.at, mode: CANVASES.includes(b.canvas) ? b.canvas : (b.face === 'full' ? 'face' : 'light') }));
  const S = slots(W, H, v);
  const out = [];
  beats.forEach((b, k) => {
    const until = beats[k + 1] ? beats[k + 1].at : undefined;
    const layout = FACE[k].layout, mode = CANVAS[k].mode, dark = mode === 'dark' || mode === 'black';
    const sl = S[layout] || {};
    (b.pieces || []).forEach((p, j) => {
      const at = p.firstFrame ? b.at : p.at != null ? p.at : b.at + (DELAY[p.type] || 12);
      const key = k + '-' + j;
      if (p.type === 'kicker' && sl.kicker) out.push(<Kicker key={key} text={String(p.text || '')} at={at} until={until} x={sl.kicker.x} y={sl.kicker.y} dark={dark} />);
      else if (p.type === 'headline' && sl.headline) out.push(<Headline key={key} text={String(p.text || '')} at={at} until={until} {...sl.headline} dark={dark} firstFrame={!!p.firstFrame} />);
      else if (p.type === 'headline' && layout === 'full') out.push(<Headline key={key} text={String(p.text || '')} at={at} until={until} x={v ? 70 : 160} y={v ? 230 : 120} w={v ? 940 : 1200} size={v ? 84 : 96} dark firstFrame={!!p.firstFrame} />);
      else if (p.type === 'tag' && sl.tag) out.push(<Tag key={key} text={String(p.text || '')} at={at} until={until} {...sl.tag} />);
      else if (p.type === 'stat' && sl.stat) out.push(<StatCard key={key} value={Number(p.value) || 0} prefix={p.prefix || ''} suffix={p.suffix || ''} label={String(p.label || '')} at={at} until={until} {...sl.stat} />);
      else if (p.type === 'docs' && sl.docs) out.push(<DocStack key={key} titles={(p.titles || []).slice(0, 4).map(String)} label={String(p.label || '')} at={at} until={until} {...sl.docs} />);
      else if (p.type === 'bigwords') out.push(<BigWords key={key} text={String(p.text || '')} at={at} until={until} dark={dark} />);
      else if ((p.type === 'map' || p.type === 'steps' || p.type === 'icons') && gfx(W, H, v, layout)) {
        const g = gfx(W, H, v, layout);
        if (p.type === 'map') out.push(<RouteMap key={key} from={String(p.from || '')} to={String(p.to || '')} minutes={p.minutes ? String(p.minutes) : ''} at={at} until={until} {...g} dark={dark} />);
        else if (p.type === 'steps') out.push(<Steps key={key} steps={(p.steps || []).slice(0, 4).map(String)} at={at} until={until} {...g} dark={dark} />);
        else out.push(<Icons key={key} items={(p.items || []).slice(0, 4).map((x) => ({ icon: ICON_NAMES.includes(x.icon) ? x.icon : 'check', label: String(x.label || '') }))} at={at} until={until} {...g} dark={dark} />);
      }
    });
  });
  return (
    <Kit>
      <Canvas keys={CANVAS} />
      {out}
      <Face keys={FACE} focus={props.focus || '50% 35%'} />
      <Captions words={props.words || []} faceKeys={FACE} canvasKeys={CANVAS} accents={props.accents || []} plain={props.plain || []} />
    </Kit>
  );
};

const P = getInputProps();
setBrand(P.brand);
registerRoot(() => (
  <Composition id="Scene" component={Scene} defaultProps={P}
    durationInFrames={Math.max(1, P.durationInFrames || 30)} fps={P.fps || 30} width={P.width || 1080} height={P.height || 1920} />
));
