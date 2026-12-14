// One frame from the parts rprframe wrote on several PCs (RadeonProRender, the "aihub-render" step).
// A part is "RPRF", width, height, then float32 RGBA: RGB is the sum of the samples, A how many, so
// parts simply add up, on any mix of graphics cards, as long as each had its own seed.
import fs from 'node:fs';
import zlib from 'node:zlib';

const HEAD = 12;

export function readPart(file) {
  const b = fs.readFileSync(file);
  const width = b.length >= HEAD ? b.readUInt32LE(4) : 0;
  const height = b.length >= HEAD ? b.readUInt32LE(8) : 0;
  if (b.toString('latin1', 0, 4) !== 'RPRF' || !width || !height || width > 8192 || height > 8192 || b.length !== HEAD + width * height * 16) throw new Error('not a part of a picture');
  return { width, height, data: new Float32Array(b.buffer.slice(b.byteOffset + HEAD, b.byteOffset + b.length)) };
}

function png(width, height, rgb) {
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) rgb.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type, data) => {
    const c = Buffer.alloc(data.length + 12);
    c.writeUInt32BE(data.length, 0);
    c.write(type, 4, 'latin1');
    data.copy(c, 8);
    c.writeUInt32BE(zlib.crc32(c.subarray(4, data.length + 8)), data.length + 8);
    return c;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // bits
  head[9] = 2; // RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** Writes out (a PNG) with the sum of the parts; parts of another size are refused. */
export function joinParts(out, files) {
  let width, height, total;
  for (const f of files) {
    const p = readPart(f);
    total ??= new Float64Array(p.data.length);
    width ??= p.width;
    height ??= p.height;
    if (p.width !== width || p.height !== height) throw new Error('the parts are not the same size');
    for (let i = 0; i < p.data.length; i++) total[i] += p.data[i];
  }
  if (!total) throw new Error('no parts to join');
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = ((height - 1 - y) * width + x) * 4; // the renderer's rows go up
      const n = total[s + 3] || 1;
      for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = Math.round(255 * Math.min(1, Math.max(0, total[s + c] / n) || 0) ** (1 / 2.2));
    }
  }
  fs.writeFileSync(out, png(width, height, rgb));
}
