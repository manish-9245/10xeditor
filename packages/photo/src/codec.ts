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
    if (pos >= text.length) throw new Error("Truncated PPM header");
    if (text[pos] === "#") { while (pos < text.length && text[pos] !== "\n") pos++; continue; }
    const start = pos;
    while (pos < text.length && !/\s/.test(text[pos]) && text[pos] !== "#") pos++;
    tokens.push(text.slice(start, pos));
  }
  const [magic, w, h, max] = [tokens[0], +tokens[1], +tokens[2], +tokens[3]];
  if (magic !== "P6" && magic !== "P3") throw new Error(`Unsupported PPM magic ${magic}`);
  if (!Number.isInteger(w) || !Number.isInteger(h) || !Number.isInteger(max) ||
      !(w > 0 && h > 0 && max > 0 && max <= 65535)) throw new Error("Invalid PPM header");
  // Exactly one whitespace separator follows maxval; CRLF counts as one.
  if (text[pos] === "\r" && text[pos + 1] === "\n") pos += 2;
  else if (pos < text.length && /\s/.test(text[pos])) pos++;
  else if (magic === "P6") throw new Error("Invalid PPM header: missing separator after maxval");
  const img = createImage(w, h);
  const scale = 255 / max;
  if (magic === "P6") {
    const bytesPer = max > 255 ? 2 : 1;
    const needed = w * h * 3 * bytesPer;
    if (bytes.length - pos < needed) {
      throw new Error(`Truncated PPM raster: need ${needed} bytes, got ${Math.max(0, bytes.length - pos)}`);
    }
    for (let px = 0; px < w * h; px++) for (let c = 0; c < 3; c++) {
      const o = pos + (px * 3 + c) * bytesPer;
      img.data[px * 4 + c] = (bytesPer === 2 ? (bytes[o] << 8) | bytes[o + 1] : bytes[o]) * scale;
    }
  } else {
    // Comments may appear anywhere whitespace may, including in the raster.
    const raster = text.slice(pos).replace(/#[^\r\n]*/g, " ").trim();
    const values = raster === "" ? [] : raster.split(/\s+/).map(Number);
    if (values.length < w * h * 3) {
      throw new Error(`Truncated PPM raster: need ${w * h * 3} samples, got ${values.length}`);
    }
    if (values.slice(0, w * h * 3).some((v) => !Number.isFinite(v))) {
      throw new Error("Invalid PPM raster: non-numeric sample");
    }
    for (let px = 0; px < w * h; px++) for (let c = 0; c < 3; c++)
      img.data[px * 4 + c] = values[px * 3 + c] * scale;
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
  const dibSize = v.getUint32(14, true);
  if (dibSize < 40) throw new Error(`Unsupported BMP DIB header size ${dibSize}`);
  const width = v.getInt32(18, true), rawHeight = v.getInt32(22, true);
  const bpp = v.getUint16(28, true);
  const compression = v.getUint32(30, true);
  if (bpp !== 24 && bpp !== 32) throw new Error(`Unsupported BMP bit depth ${bpp}`);
  if (!(width > 0) || rawHeight === 0) throw new Error(`Invalid BMP dimensions ${width}x${rawHeight}`);
  // BI_RGB (0): fixed BGR(A) layout, 4th byte reserved (not alpha).
  // BI_BITFIELDS (3): channel masks follow the 40-byte header (or sit inside
  // V4/V5 headers at the same offsets). Anything else (RLE etc.) is refused
  // rather than misdecoded.
  if (compression !== 0 && compression !== 3) {
    throw new Error(`Unsupported BMP compression ${compression}`);
  }
  let masks: [number, number, number, number] | null = null;
  if (compression === 3) {
    if (bytes.length < 66) throw new Error("Truncated BMP channel masks");
    // Alpha mask exists only in V4/V5 headers; with a 40-byte header the
    // bytes at 66 are pixel data, not a mask.
    const alphaMask = dibSize >= 108 && bytes.length >= 70 ? v.getUint32(66, true) : 0;
    masks = [v.getUint32(54, true), v.getUint32(58, true), v.getUint32(62, true), alphaMask];
    if (!masks[0] || !masks[1] || !masks[2]) throw new Error("Invalid BMP channel masks");
  }
  const channel = (value: number, mask: number): number => {
    if (!mask) return 255;
    let shift = 0;
    while (((mask >>> shift) & 1) === 0) shift++;
    let bits = 0;
    for (let m = mask >>> shift; m & 1; m >>>= 1) bits++;
    return (((value & mask) >>> shift) * 255) / ((1 << bits) - 1);
  };
  const height = Math.abs(rawHeight), topDown = rawHeight < 0;
  const rowBytes = Math.ceil((width * (bpp / 8)) / 4) * 4;
  if (dataOff > bytes.length || dataOff + rowBytes * height > bytes.length) {
    throw new Error("Truncated BMP raster");
  }
  const img = createImage(width, height);
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    for (let x = 0; x < width; x++) {
      const si = dataOff + srcY * rowBytes + x * (bpp / 8), di = (y * width + x) * 4;
      if (masks) {
        const value = bpp === 32
          ? v.getUint32(si, true)
          : bytes[si] | (bytes[si + 1] << 8) | (bytes[si + 2] << 16);
        img.data[di] = channel(value, masks[0]);
        img.data[di + 1] = channel(value, masks[1]);
        img.data[di + 2] = channel(value, masks[2]);
        img.data[di + 3] = masks[3] ? channel(value, masks[3]) : 255;
      } else {
        img.data[di] = bytes[si + 2]; img.data[di + 1] = bytes[si + 1]; img.data[di + 2] = bytes[si];
        img.data[di + 3] = 255; // BI_RGB: 4th byte is reserved, image is opaque
      }
    }
  }
  return img;
}
