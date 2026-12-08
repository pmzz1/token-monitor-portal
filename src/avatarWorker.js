'use strict';

const { parentPort } = require('node:worker_threads');
const zlib = require('node:zlib');

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 160;
const MAX_INPUT_BYTES = 262_144; // 256 KiB
const MAX_OUTPUT_BYTES = 262_144; // 256 KiB
const MAX_CHUNKS = 64;

// Precomputed standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const body = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decompresses a single zlib stream while strictly asserting:
 * 1. Exact inflated byte length === expectedLength
 * 2. 100% of compressed input bytes consumed (zero trailing compressed bytes after Z_STREAM_END)
 */
function inflateStrictSingleStream(compressedBuf, expectedLength) {
  return new Promise((resolve, reject) => {
    const inf = zlib.createInflate({ maxOutputLength: expectedLength });
    const chunks = [];
    let totalOut = 0;
    let settled = false;

    function fail(code) {
      if (settled) return;
      settled = true;
      try { inf.destroy(); } catch (_) {}
      reject(new Error(code));
    }

    inf.on('data', (chunk) => {
      totalOut += chunk.length;
      if (totalOut > expectedLength) {
        return fail('png_inflated_overflow');
      }
      chunks.push(chunk);
    });

    inf.on('error', () => fail('png_invalid_zlib'));

    inf.on('end', () => {
      if (settled) return;
      // Check BOTH exact output byte length AND complete consumption of compressed input!
      if (totalOut !== expectedLength) {
        return fail('png_inflated_length_mismatch');
      }
      if (inf.bytesWritten !== compressedBuf.length) {
        return fail('png_trailing_compressed_bytes');
      }
      settled = true;
      resolve(Buffer.concat(chunks, totalOut));
    });

    inf.end(compressedBuf);
  });
}

function unfilterScanlines(rawScanlines, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y += 1) {
    const rowInStart = y * (stride + 1);
    const filterType = rawScanlines[rowInStart];
    if (filterType > 4) {
      throw new Error('png_invalid_filter');
    }
    const rowOutStart = y * stride;
    const prevOutStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const filt = rawScanlines[rowInStart + 1 + x];
      const a = x >= bpp ? out[rowOutStart + x - bpp] : 0;
      const b = y > 0 ? out[prevOutStart + x] : 0;
      const c = (x >= bpp && y > 0) ? out[prevOutStart + x - bpp] : 0;

      let recon;
      if (filterType === 0) recon = filt;
      else if (filterType === 1) recon = (filt + a) & 0xff;
      else if (filterType === 2) recon = (filt + b) & 0xff;
      else if (filterType === 3) recon = (filt + ((a + b) >>> 1)) & 0xff;
      else recon = (filt + paethPredictor(a, b, c)) & 0xff;

      out[rowOutStart + x] = recon;
    }
  }
  return out;
}

async function canonicalizePng(inputBuf) {
  if (!Buffer.isBuffer(inputBuf)) throw new Error('png_not_buffer');
  if (inputBuf.length < 33 || inputBuf.length > MAX_INPUT_BYTES) {
    throw new Error(inputBuf.length > MAX_INPUT_BYTES ? 'png_too_large' : 'png_too_small');
  }
  if (!inputBuf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('png_bad_signature');
  }

  let offset = 8;
  let chunkCount = 0;
  let ihdr = null;
  let plte = null;
  let trns = null;
  let sawIdat = false;
  let endedIdat = false;
  let sawIend = false;
  const idatChunks = [];
  let idatTotalBytes = 0;

  while (offset < inputBuf.length) {
    if (sawIend) {
      throw new Error('png_trailing_bytes_after_iend');
    }
    chunkCount += 1;
    if (chunkCount > MAX_CHUNKS) {
      throw new Error('png_too_many_chunks');
    }
    if (offset + 12 > inputBuf.length) {
      throw new Error('png_truncated_chunk_header');
    }
    const len = inputBuf.readUInt32BE(offset);
    if (len > MAX_INPUT_BYTES || offset + 12 + len > inputBuf.length) {
      throw new Error('png_chunk_out_of_bounds');
    }
    const typeBuf = inputBuf.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new Error('png_invalid_chunk_type');
    }
    const data = inputBuf.subarray(offset + 8, offset + 8 + len);
    const expectedCrc = inputBuf.readUInt32BE(offset + 8 + len);
    const actualCrc = crc32(inputBuf.subarray(offset + 4, offset + 8 + len));
    if (actualCrc !== expectedCrc) {
      throw new Error('png_bad_crc');
    }
    offset += 12 + len;

    const isCritical = (typeBuf[0] & 0x20) === 0;

    if (chunkCount === 1) {
      if (type !== 'IHDR' || len !== 13) {
        throw new Error('png_missing_first_ihdr');
      }
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      const interlace = data[12];
      if (width < 1 || width > MAX_DIMENSION || height < 1 || height > MAX_DIMENSION) {
        throw new Error('png_invalid_dimensions');
      }
      if (bitDepth !== 8 || ![2, 3, 6].includes(colorType) || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error('png_unsupported_profile');
      }
      ihdr = { width, height, bitDepth, colorType };
      continue;
    }

    if (type === 'IHDR') {
      throw new Error('png_duplicate_ihdr');
    }

    if (type === 'IDAT') {
      if (endedIdat) throw new Error('png_non_contiguous_idat');
      sawIdat = true;
      idatTotalBytes += len;
      if (idatTotalBytes > MAX_INPUT_BYTES) throw new Error('png_idat_too_large');
      idatChunks.push(data);
      continue;
    }

    if (sawIdat) {
      endedIdat = true;
    }

    if (type === 'PLTE') {
      if (plte || sawIdat || trns) throw new Error('png_invalid_plte_order');
      if (len < 3 || len > 768 || (len % 3) !== 0) throw new Error('png_invalid_plte_length');
      plte = data;
      continue;
    }

    if (type === 'tRNS') {
      if (trns || sawIdat) throw new Error('png_invalid_trns_order');
      if (ihdr.colorType === 6) throw new Error('png_trns_forbidden_for_rgba');
      if (ihdr.colorType === 3) {
        if (!plte) throw new Error('png_trns_before_plte');
        const plteEntries = plte.length / 3;
        if (len < 1 || len > plteEntries) throw new Error('png_invalid_trns_length');
      } else if (ihdr.colorType === 2) {
        if (len !== 6) throw new Error('png_invalid_trns_rgb_length');
      }
      trns = data;
      continue;
    }

    if (type === 'IEND') {
      if (len !== 0 || !sawIdat) throw new Error('png_invalid_iend');
      sawIend = true;
      continue;
    }

    if (isCritical) {
      throw new Error('png_unknown_critical_chunk');
    }
    // All ancillary chunks (eXIf, tEXt, zTXt, iTXt, iCCP, etc.) are discarded!
  }

  if (!ihdr || !sawIdat || !sawIend) {
    throw new Error('png_incomplete_stream');
  }
  if (ihdr.colorType === 3 && !plte) {
    throw new Error('png_missing_plte');
  }

  const bpp = ihdr.colorType === 6 ? 4 : (ihdr.colorType === 2 ? 3 : 1);
  const expectedScanlineBytes = ihdr.height * (1 + ihdr.width * bpp);
  const compressed = Buffer.concat(idatChunks, idatTotalBytes);

  // Strict single-stream inflate (exact length + 100% compressed input consumed)
  const rawScanlines = await inflateStrictSingleStream(compressed, expectedScanlineBytes);

  // Unfilter ALL 5 PNG filter types FIRST before validating palette indices!
  const pixels = unfilterScanlines(rawScanlines, ihdr.width, ihdr.height, bpp);

  // Convert to uniform canonical 8-bit RGBA
  const rgba = Buffer.alloc(ihdr.width * ihdr.height * 4);
  if (ihdr.colorType === 6) {
    pixels.copy(rgba);
  } else if (ihdr.colorType === 2) {
    const keyR = trns ? trns.readUInt16BE(0) : -1;
    const keyG = trns ? trns.readUInt16BE(2) : -1;
    const keyB = trns ? trns.readUInt16BE(4) : -1;
    const totalPixels = ihdr.width * ihdr.height;
    for (let i = 0; i < totalPixels; i += 1) {
      const r = pixels[i * 3];
      const g = pixels[i * 3 + 1];
      const b = pixels[i * 3 + 2];
      const isTransparentKey = trns !== null && r === keyR && g === keyG && b === keyB;
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = isTransparentKey ? 0 : 255;
    }
  } else if (ihdr.colorType === 3) {
    const paletteEntries = plte.length / 3;
    const totalPixels = ihdr.width * ihdr.height;
    for (let i = 0; i < totalPixels; i += 1) {
      const idx = pixels[i];
      if (idx >= paletteEntries) {
        throw new Error('png_palette_index_out_of_bounds');
      }
      rgba[i * 4] = plte[idx * 3];
      rgba[i * 4 + 1] = plte[idx * 3 + 1];
      rgba[i * 4 + 2] = plte[idx * 3 + 2];
      rgba[i * 4 + 3] = (trns && idx < trns.length) ? trns[idx] : 255;
    }
  }

  // Re-encode fresh canonical RGBA PNG (filter=0, colorType=6, bitDepth=8, zero metadata)
  const outStride = ihdr.width * 4;
  const outScanlines = Buffer.alloc(ihdr.height * (1 + outStride));
  for (let y = 0; y < ihdr.height; y += 1) {
    outScanlines[y * (1 + outStride)] = 0; // Filter None
    rgba.copy(outScanlines, y * (1 + outStride) + 1, y * outStride, (y + 1) * outStride);
  }
  const outIdat = zlib.deflateSync(outScanlines, { level: 6 });
  const outIhdr = Buffer.alloc(13);
  outIhdr.writeUInt32BE(ihdr.width, 0);
  outIhdr.writeUInt32BE(ihdr.height, 4);
  outIhdr[8] = 8; // bitDepth
  outIhdr[9] = 6; // RGBA
  outIhdr[10] = 0;
  outIhdr[11] = 0;
  outIhdr[12] = 0;

  const canonical = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', outIhdr),
    makeChunk('IDAT', outIdat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);

  if (canonical.length > MAX_OUTPUT_BYTES) {
    throw new Error('png_output_too_large');
  }

  return { png: canonical, width: ihdr.width, height: ihdr.height };
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    const { id, buffer } = msg;
    try {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const result = await canonicalizePng(buf);
      parentPort.postMessage({ id, ok: true, png: result.png, width: result.width, height: result.height });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: err.message || 'png_invalid' });
    }
  });
}

module.exports = { canonicalizePng, crc32, makeChunk, PNG_SIG };
