import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isPrivateOrLoopbackIp } from '../../core/net.mjs';

const SUPPORTED_DOMAINS = [
  'bilibili.com', 'b23.tv', 'douyin.com', 'iesdouyin.com',
  'xiaohongshu.com', 'xhslink.com', 'kuaishou.com',
  'youtube.com', 'youtu.be', 'x.com', 'twitter.com', 'tiktok.com',
  'weibo.com', 'acfun.cn', 'nicovideo.jp', 'twitch.tv', 'vimeo.com',
];

const PROXY_DOMAINS = ['youtube.com', 'youtu.be', 'x.com', 'twitter.com', 'tiktok.com'];

function hostMatches(hostname, list) {
  const h = String(hostname || '').toLowerCase();
  return list.some((d) => h === d || h.endsWith(`.${d}`));
}

export function shouldProxyVideoDomain(hostname) {
  return hostMatches(hostname, PROXY_DOMAINS);
}

export function extractSupportedVideoUrl(text) {
  const urls = String(text || '').match(/https?:\/\/[^\s<>'"]+/gi) || [];
  for (const raw of urls) {
    try {
      const u = new URL(raw);
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) continue;
      if (net.isIP(host) && isPrivateOrLoopbackIp(host)) continue;
      if (hostMatches(host, SUPPORTED_DOMAINS) || /\.(mp4|mov|webm|mkv)$/i.test(u.pathname || '')) {
        return u.toString();
      }
    } catch { /* ignore invalid url */ }
  }
  return '';
}

function defaultYtDlpDownload(url, outDir, { ytdlpBin = '/usr/local/bin/yt-dlp', proxyUrl = '', timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const env = { ...process.env };
    if (shouldProxyVideoDomain(u.hostname) && proxyUrl) {
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
    } else {
      delete env.HTTP_PROXY;
      delete env.HTTPS_PROXY;
      delete env.http_proxy;
      delete env.https_proxy;
    }

    const outTpl = path.join(outDir, 'raw.%(ext)s');
    const child = spawn(ytdlpBin, [
      '--no-playlist',
      '--no-warnings',
      '--restrict-filenames',
      '--max-filesize', '35M',
      '-f', 'best[ext=mp4][filesize<25M]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720]/best',
      '--merge-output-format', 'mp4',
      '-o', outTpl,
      url,
    ], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    let stderr = '';
    child.stderr?.on('data', (c) => { stderr = (stderr + c.toString('utf8')).slice(-2048); });

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('yt-dlp timed out'));
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`yt-dlp exited ${code}: ${stderr.slice(-200)}`));
        return;
      }
      const files = fs.readdirSync(outDir).filter((f) => /\.(mp4|mov|webm|mkv)$/i.test(f));
      if (!files.length) {
        reject(new Error('yt-dlp produced no video file'));
        return;
      }
      resolve(path.join(outDir, files[0]));
    });
  });
}

/**
 * M9 Plugin: Group Video Link Extractor (yt-dlp + selective proxy + SSRF & cooldown guards).
 */
export function createVideoExtractPlugin({ downloadFn = defaultYtDlpDownload } = {}) {
  const groupCooldowns = new Map();
  const urlDedup = new Map();
  const activeGroups = new Set();
  let globalActive = 0;

  return {
    name: 'video-extract',

    async onInbound(event, ctx) {
      if (event.kind !== 'group' || event.isSelf) return;
      const url = extractSupportedVideoUrl(event.text);
      if (!url) return;

      const cfg = ctx.getConfig()?.plugins?.['video-extract'] || {};
      const cooldownMs = Math.max(1000, Number(cfg.cooldownMs ?? 20_000));
      const dedupMs = Math.max(1000, Number(cfg.dedupMs ?? 300_000));
      const maxGlobal = Math.max(1, Number(cfg.maxConcurrent ?? 2));
      const gid = event.targetId;
      const now = Date.now();

      if (now - (groupCooldowns.get(gid) || 0) < cooldownMs) return;
      const dedupKey = `${gid}|${url}`;
      if (now - (urlDedup.get(dedupKey) || 0) < dedupMs) return;
      if (activeGroups.has(gid) || globalActive >= maxGlobal) return;

      groupCooldowns.set(gid, now);
      urlDedup.set(dedupKey, now);
      activeGroups.add(gid);
      globalActive += 1;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vid-'));
      try {
        const videoFile = await downloadFn(url, tmpDir, {
          ytdlpBin: cfg.ytdlpBin || '/usr/local/bin/yt-dlp',
          proxyUrl: ctx.getConfig()?.proxy?.url || '',
          timeoutMs: Number(cfg.timeoutMs ?? 90_000),
        });
        const maxBytes = Math.max(1024, Number(cfg.maxBytes ?? 28 * 1024 * 1024));
        const stat = fs.statSync(videoFile);
        if (stat.size > maxBytes) {
          ctx.logger?.warn(`[video-extract] skipped oversized video (${stat.size}B) for ${event.chatKey}`);
          return;
        }
        const buf = fs.readFileSync(videoFile);
        await ctx.transport.sendSegments(
          { kind: 'group', id: gid },
          [{ type: 'video', data: { file: `base64://${buf.toString('base64')}` } }],
          { timeoutMs: 60_000 },
        );
      } catch (err) {
        ctx.logger?.warn(`[video-extract] failed (${event.chatKey}): ${err.message}`);
      } finally {
        activeGroups.delete(gid);
        globalActive = Math.max(0, globalActive - 1);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    },
  };
}
