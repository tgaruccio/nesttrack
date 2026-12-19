// Build step (Docker): bundle the scene kit once, with its fonts, into ./bundle.
import { bundle } from '@remotion/bundler';
import fs from 'fs';
const here = new URL('.', import.meta.url).pathname;
fs.mkdirSync(here + 'public/fonts', { recursive: true });
fs.copyFileSync(here + 'node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2', here + 'public/fonts/serif-italic.woff2');
fs.copyFileSync(here + 'node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2', here + 'public/fonts/mono.woff2');
const out = await bundle({ entryPoint: here + 'src/index.jsx', publicDir: here + 'public', outDir: here + 'bundle' });
console.log('BUNDLED', out);
