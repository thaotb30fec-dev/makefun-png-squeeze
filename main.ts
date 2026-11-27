// main.ts — entrypoint. Reads every screenshot under /input/<id>/image.png
// and writes the squeezed PNG to /output/<id>/image.png, creating the
// output directory for each instance. The directories come from
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR, defaulting to the harness's
// mounts /input and /output. One run answers the whole set.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { optimizePng } from './png.js';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const out = await optimizePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
