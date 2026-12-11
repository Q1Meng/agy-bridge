import { execFile } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { safeFetchBuffer } from './net.mjs';

const execFileAsync = promisify(execFile);

const ACCEPTED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/**
 * Identify an image by its magic header bytes (never trusting URL or filename).
 * @returns {string|null}
 */
export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const head6 = buf.toString('ascii', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Count image frames in a GIF87a/GIF89a buffer with strict bounds checking.
 */
export function countGifFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 13) return 0;
  const head6 = buf.toString('ascii', 0, 6);
  if (head6 !== 'GIF87a' && head6 !== 'GIF89a') return 0;

  let pos = 10;
  const packed = buf[pos];
  pos += 3; // packed, bgColor, pixelAspect
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }

  const skipSubBlocks = () => {
    while (pos < buf.length) {
      const len = buf[pos++];
      if (len === 0) break;
      pos += len;
    }
  };

  let frames = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    if (b === 0x3b) break; // Trailer
    if (b === 0x21) {
      if (pos >= buf.length) break;
      pos += 1; // Extension label
      skipSubBlocks();
    } else if (b === 0x2c) {
      frames += 1;
      if (frames >= 64) break;
      if (pos + 9 > buf.length) break;
      const imgPacked = buf[pos + 8];
      pos += 9;
      if (imgPacked & 0x80) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= buf.length) break;
      pos += 1; // LZW minimum code size
      skipSubBlocks();
    } else {
      break;
    }
  }
  return frames;
}

/**
 * Detect whether a WebP buffer is animated (VP8X animation flag or ANIM chunk).
 */
export function isAnimatedWebp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return false;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && (buf[20] & 0x02)) return true;
  return buf.includes(Buffer.from('ANIM', 'ascii'));
}

/**
 * Describe an inbound image segment in user-friendly Chinese.
 */
export function describeImageKind(seg) {
  const sub = Number(seg?.subType ?? seg?.sub_type ?? seg?.data?.sub_type ?? seg?.data?.subType);
  const summary = String(seg?.summary ?? seg?.data?.summary ?? '').trim();
  if (seg?.kind === 'sticker' || sub === 1) return '动画表情';
  if (sub === 7) return '表情';
  if (/\[动画表情\]|\[表情\]|\[商城表情\]/.test(summary)) return '表情';
  return '图片';
}

function pickEvenlySpaced(items, maxFrames) {
  if (items.length <= maxFrames) return items;
  const picked = [];
  for (let i = 0; i < maxFrames; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (maxFrames - 1));
    if (!picked.includes(items[idx])) picked.push(items[idx]);
  }
  return picked;
}

/**
 * Render up to `maxFrames` keyframes from an animated GIF/WebP into a single PNG storyboard.
 */
export async function extractAnimatedStoryboard(
  buf,
  ext = 'gif',
  { ffmpegBin = 'ffmpeg', maxFrames = 4, timeoutMs = 10_000 } = {},
) {
  let tmpDir = '';
  try {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-sb-'));
    const safeExt = ext === 'webp' ? 'webp' : 'gif';
    const inputPath = path.join(tmpDir, `input.${safeExt}`);
    await fsp.writeFile(inputPath, buf);

    const rawPattern = path.join(tmpDir, 'raw_%04d.png');
    await execFileAsync(
      ffmpegBin,
      [
        '-v', 'error',
        '-i', inputPath,
        '-fps_mode', 'passthrough',
        '-frames:v', '48',
        '-vf', "scale='min(480,iw)':-2:flags=lanczos",
        rawPattern,
      ],
      { timeout: timeoutMs, windowsHide: true },
    );

    const rawFiles = (await fsp.readdir(tmpDir))
      .filter((f) => /^raw_\d+\.png$/i.test(f))
      .sort();
    if (!rawFiles.length) return { ok: false, reason: 'no_frames' };
    if (rawFiles.length === 1) {
      const singleBuf = await fsp.readFile(path.join(tmpDir, rawFiles[0]));
      return { ok: true, buffer: singleBuf, mimeType: 'image/png', frameCount: 1 };
    }

    const chosen = pickEvenlySpaced(rawFiles, Math.max(2, Math.min(4, maxFrames)));
    for (let i = 0; i < chosen.length; i += 1) {
      await fsp.copyFile(path.join(tmpDir, chosen[i]), path.join(tmpDir, `sel_${String(i + 1).padStart(2, '0')}.png`));
    }

    const layout = chosen.length <= 2 ? '2x1' : '2x2';
    const outPath = path.join(tmpDir, 'storyboard.png');
    await execFileAsync(
      ffmpegBin,
      [
        '-v', 'error',
        '-i', path.join(tmpDir, 'sel_%02d.png'),
        '-vf', `tile=${layout}:padding=4:color=black`,
        '-frames:v', '1',
        outPath,
      ],
      { timeout: timeoutMs, windowsHide: true },
    );
    const outBuf = await fsp.readFile(outPath);
    if (!outBuf.length) return { ok: false, reason: 'empty_storyboard' };
    return { ok: true, buffer: outBuf, mimeType: 'image/png', frameCount: chosen.length };
  } catch (err) {
    return { ok: false, reason: String(err?.code || err?.message || err).slice(0, 80) };
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Materialize one parsed inbound image into `{ mimeType, data, label, animated, frameCount, sourceNote }`.
 */
export async function materializeInboundImage(
  parsedImage,
  {
    getImage = null,
    maxBytes = 8 * 1024 * 1024,
    timeoutMs = 12_000,
    fetchImpl = fetch,
    lookup = undefined,
    ffmpegBin = 'ffmpeg',
    convertAnimated = true,
  } = {},
) {
  const kind = describeImageKind(parsedImage);
  const summary = String(parsedImage?.summary || '').trim();
  const note = summary || kind;
  const sourceNote = String(parsedImage?.sourceNote || '').trim();

  if (typeof parsedImage?.data === 'string' && parsedImage.data.length > 0) {
    return {
      ok: true,
      image: {
        mimeType: String(parsedImage.mimeType || 'image/jpeg'),
        data: parsedImage.data,
        label: String(parsedImage.label || note),
        animated: Boolean(parsedImage.animated),
        frameCount: Number(parsedImage.frameCount || 1),
        sourceNote,
      },
      note,
    };
  }

  let url = String(parsedImage?.url || '').trim();
  let directBuf = null;
  let directCt = '';

  if (!url && parsedImage?.file && typeof getImage === 'function') {
    try {
      const gi = await getImage(parsedImage.file);
      if (gi?.url) {
        url = String(gi.url).trim();
      } else if (typeof gi?.base64 === 'string' && gi.base64) {
        directBuf = Buffer.from(gi.base64, 'base64');
      } else if (typeof gi?.file === 'string' && /^https?:\/\//i.test(gi.file)) {
        url = gi.file.trim();
      }
    } catch {
      // Fall through to no_url handling
    }
  }

  if (!url && !directBuf) {
    return { ok: false, reason: 'no_url', note };
  }

  let buffer = directBuf;
  let contentType = directCt;
  if (!buffer) {
    try {
      const res = await safeFetchBuffer(url, { maxBytes, timeoutMs, fetchImpl, lookup });
      buffer = res.buffer;
      contentType = res.contentType;
    } catch (err) {
      return {
        ok: false,
        reason: `fetch_failed:${String(err?.message || err).slice(0, 80)}`,
        note,
      };
    }
  }

  let mimeType = sniffImageMime(buffer);
  if (!mimeType) {
    return { ok: false, reason: `unknown_format(${contentType || 'no-ct'})`, note };
  }
  if (!ACCEPTED_MIME.has(mimeType)) {
    return { ok: false, reason: `unsupported_mime(${mimeType})`, note };
  }

  let animated = false;
  let frameCount = 1;
  const multiGif = mimeType === 'image/gif' && countGifFrames(buffer) >= 2;
  const animWebp = mimeType === 'image/webp' && isAnimatedWebp(buffer);
  if (multiGif || animWebp) {
    animated = true;
    if (convertAnimated) {
      const sb = await extractAnimatedStoryboard(buffer, multiGif ? 'gif' : 'webp', { ffmpegBin });
      if (sb.ok) {
        buffer = sb.buffer;
        mimeType = sb.mimeType;
        frameCount = sb.frameCount;
      }
    }
  }

  return {
    ok: true,
    image: {
      mimeType,
      data: buffer.toString('base64'),
      label: note,
      animated,
      frameCount,
      sourceNote,
    },
    note,
  };
}

/**
 * Resolve a batch of parsed images, keeping successes and describing failures.
 */
export async function materializeInboundImages(
  parsedImages,
  {
    maxImages = 4,
    maxTotalBase64Chars = 32 * 1024 * 1024,
    logger = null,
    ...rest
  } = {},
) {
  const images = [];
  const failures = [];
  const list = Array.isArray(parsedImages) ? parsedImages.slice(0, maxImages) : [];
  let totalChars = 0;

  for (const p of list) {
    const out = await materializeInboundImage(p, rest);
    if (!out.ok) {
      failures.push(out);
      logger?.warn?.(`inbound image skipped: ${out.reason} (${out.note})`);
      continue;
    }
    if (totalChars + out.image.data.length > maxTotalBase64Chars) {
      failures.push({ ok: false, reason: 'too_large', note: out.note });
      logger?.warn?.(`inbound image skipped: too_large (${out.note})`);
      continue;
    }
    totalChars += out.image.data.length;
    images.push(out.image);
  }
  return { images, failures };
}

export function describeImageFailures(failures) {
  const list = Array.isArray(failures) ? failures.filter(Boolean) : [];
  if (!list.length) return '';
  if (list.length === 1) {
    const f = list[0];
    return `刚才那张${f.note || '图片'}没打开（${humanReason(f.reason)}），我看不到里面的内容，你再说一遍或者换个方式发？`;
  }
  const labels = list.map((f) => f.note || '图片').join('、');
  return `刚才那 ${list.length} 张（${labels}）都没打开（${humanReason(list[0].reason)}），我看不到里面的内容，你再说一遍或者换个方式发？`;
}

function humanReason(reason) {
  const s = String(reason || '');
  if (s === 'no_url') return '这个表情没有可下载的地址';
  if (s.startsWith('fetch_failed')) return '下载超时或被拦截';
  if (s.startsWith('unknown_format')) return '文件格式认不出来';
  if (s.startsWith('unsupported_mime')) return '格式不支持';
  if (s === 'too_large') return '太大了，超出单轮能传的上限';
  return '读取失败';
}

export { ACCEPTED_MIME };
