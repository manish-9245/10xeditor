/** Pure PPM (P6/P3) and BMP (24/32-bit) encode/decode — test fixtures & interchange. */
import { assertImage, createImage, type RgbaImage } from "./image.ts";

export function encodePpm(img: RgbaImage): Uint8Array {
  assertImage(img);
  const header = new TextEncoder().encode(`P6\n${img.width} ${img.height}\n255\n`);
  const out = new Uint8Array(header.length + img.width * img.height * 3);
  out.set(header);
  for (let i = 0, j = header.length; i < img.data.length; i += 4, j += 3) {
    out[j] = img.data[i]; out[j + 1] = img.data[i + 1]; out[j + 2] = img.data[i + 2];
  }
  return out;
}

export function decodePpm(bytes: Uint8Array): RgbaImage {
  const text = new TextDecoder("latin1").decode(bytes);
  const tokens: string[] = [];
  let pos = 0;
  while (tokens.length < 4) {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === "#") { while (pos < text.length && text[pos] !== "\n") pos++; continue; }
    const start = pos;
    while (pos < text.length && !/\s/.test(text[pos])) pos++;
    tokens.push(text.slice(start, pos));
  }
  pos++; // single whitespace after maxval
  const [magic, w, h, max] = [tokens[0], +tokens[1], +tokens[2], +tokens[3]];
  if (magic !== "P6" && magic !== "P3") throw new Error(`Unsupported PPM magic ${magic}`);
  if (!(w > 0 && h > 0 && max > 0)) throw new Error("Invalid PPM header");
  const img = createImage(w, h);
  const scale = 255 / max;
  if (magic === "P6") {
    const bytesPer = max > 255 ? 2 : 1;
    for (let px = 0; px < w * h; px++) for (let c = 0; c < 3; c++) {
      const o = pos + (px * 3 + c) * bytesPer;
      img.data[px * 4 + c] = (bytesPer === 2 ? (bytes[o] << 8) | bytes[o + 1] : bytes[o]) * scale;
    }
  } else {
    const values = text.slice(pos).trim().split(/\s+/).map(Number);
    for (let px = 0; px < w * h; px++) for (let c = 0; c < 3; c++)
      img.data[px * 4 + c] = (values[px * 3 + c] ?? 0) * scale;
  }
  return img;
}

export function encodeBmp(img: RgbaImage): Uint8Array {
  assertImage(img);
  const rowBytes = Math.ceil((img.width * 3) / 4) * 4; // 24-bit, rows padded to 4
  const dataBytes = rowBytes * img.height;
  const out = new Uint8Array(54 + dataBytes);
  const v = new DataView(out.buffer);
  out[0] = 0x42; out[1] = 0x4d; // "BM"
  v.setUint32(2, out.length, true); v.setUint32(10, 54, true);
  v.setUint32(14, 40, true); v.setInt32(18, img.width, true); v.setInt32(22, img.height, true);
  v.setUint16(26, 1, true); v.setUint16(28, 24, true); v.setUint32(34, dataBytes, true);
  for (let y = 0; y < img.height; y++) { // BMP rows are bottom-up
    const srcY = img.height - 1 - y;
    for (let x = 0; x < img.width; x++) {
      const si = (srcY * img.width + x) * 4, di = 54 + y * rowBytes + x * 3;
      out[di] = img.data[si + 2]; out[di + 1] = img.data[si + 1]; out[di + 2] = img.data[si];
    }
  }
  return out;
}

export function decodeBmp(bytes: Uint8Array): RgbaImage {
  if (bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) throw new Error("Not a BMP file");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataOff = v.getUint32(10, true);
  const width = v.getInt32(18, true), rawHeight = v.getInt32(22, true);
  const bpp = v.getUint16(28, true);
  if (bpp !== 24 && bpp !== 32) throw new Error(`Unsupported BMP bit depth ${bpp}`);
  const height = Math.abs(rawHeight), topDown = rawHeight < 0;
  const rowBytes = Math.ceil((width * (bpp / 8)) / 4) * 4;
  const img = createImage(width, height);
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const si = dataOff + srcY * rowBytes + x * (bpp / 8), di = (y * width + x) * 4;
      img.data[di] = bytes[si + 2]; img.data[di + 1] = bytes[si + 1]; img.data[di + 2] = bytes[si];
      img.data[di + 3] = bpp === 32 ? bytes[si + 3] : 255;
    }
  }
  return img;
}
