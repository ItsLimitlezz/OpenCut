// Makes the raster icons from ctd-edit-studio.svg: node assets/branding/build-icons.mjs
// The brand's master is a full-bleed square. Windows, Linux and browsers apply no corner mask, so theirs is
// rounded here, and the one for macOS also has the margin that its icons have.
import { readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const SIZE = 1024;
const source = await readFile(new URL('ctd-edit-studio.svg', import.meta.url));
const square = await sharp(source).resize(SIZE, SIZE).png().toBuffer();

async function rounded(body, radius) {
  const mask = Buffer.from(`<svg width="${body}" height="${body}"><rect width="${body}" height="${body}" rx="${radius}"/></svg>`);
  const inner = await sharp(square).resize(body, body).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  const margin = (SIZE - body) / 2;
  return sharp(inner).extend({ top: margin, bottom: margin, left: margin, right: margin, background: '#0000' }).png().toBuffer();
}

const app = await rounded(SIZE, 200);
for (const path of ['../../public/openchatcut-icon.png', '../../skills/openchatcut/assets/openchatcut-icon.png']) {
  await writeFile(new URL(path, import.meta.url), await sharp(app).resize(512, 512).png({ compressionLevel: 9 }).toBuffer());
}

const mac = await rounded(824, 185);
const entries = [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024]];
const chunks = await Promise.all(entries.map(async ([type, size]) => {
  const png = await sharp(mac).resize(size, size).png({ compressionLevel: 9 }).toBuffer();
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(png.length + 8, 4);
  return Buffer.concat([head, png]);
}));
const body = Buffer.concat(chunks);
const head = Buffer.alloc(8);
head.write('icns', 0, 'latin1');
head.writeUInt32BE(body.length + 8, 4);
await writeFile(new URL('openchatcut-icon.icns', import.meta.url), Buffer.concat([head, body]));
