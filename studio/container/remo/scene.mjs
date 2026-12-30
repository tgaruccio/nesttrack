// Render one animated scene. Usage: node scene.mjs <jobDir>
//   jobDir/props.json (input props, see src/index.jsx) and jobDir/src.mp4 (the clean footage) -> jobDir/scene.mp4
import { renderMedia, selectComposition } from '@remotion/renderer';
import fs from 'fs';
const here = new URL('.', import.meta.url).pathname;
const job = process.argv[2];
const props = JSON.parse(fs.readFileSync(job + '/props.json', 'utf8'));
// Each scene gets its own copy of the bundle with its footage beside the fonts (staticFile('src.mp4')).
const serve = job + '/bundle';
fs.cpSync(here + 'bundle', serve, { recursive: true });
fs.copyFileSync(job + '/src.mp4', serve + '/public/src.mp4');
const browserExecutable = process.env.CHROME_PATH || undefined;
const t = Date.now();
const composition = await selectComposition({ serveUrl: serve, id: 'Scene', inputProps: props, browserExecutable });
await renderMedia({ composition, serveUrl: serve, codec: 'h264', crf: 18, concurrency: Number(process.env.SCENE_CONCURRENCY || 1),   // one tab: less memory, and on 2 processors no slower
  outputLocation: job + '/scene.mp4', inputProps: props, browserExecutable, chromiumOptions: { gl: 'swangle' },
  // Remotion's frame caches default to about half of all memory; on the 8 GB editing server a heavy scene then ran out
  // of room and crashed ("Page crashed!"). Capped, the scene renders the same picture in far less memory.
  offthreadVideoCacheSizeInBytes: Number(process.env.SCENE_VIDEO_CACHE || 768 * 1024 * 1024),
  mediaCacheSizeInBytes: Number(process.env.SCENE_MEDIA_CACHE || 512 * 1024 * 1024) });
fs.rmSync(serve, { recursive: true, force: true });
console.log(JSON.stringify({ rendered: job + '/scene.mp4', seconds: (Date.now() - t) / 1000 }));
