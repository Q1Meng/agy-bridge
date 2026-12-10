import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Check if an IPv4/IPv6 address is loopback, private, link-local, or reserved.
 */
export function isPrivateOrLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '::' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) {
    return true;
  }
  const v4 = s.startsWith('::ffff:') ? s.slice(7) : s;
  if (!net.isIPv4(v4)) return net.isIPv6(s) ? false : true;
  const parts = v4.split('.').map(Number);
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Validate external URL against SSRF (blocks non-HTTP(S), localhost, and private DNS resolutions).
 */
export async function assertSafeExternalUrl(rawUrl, { lookup = dns.lookup } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    throw new Error('Invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Disallowed protocol: ${u.protocol}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Blocked host: ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) throw new Error(`Blocked IP: ${host}`);
    return u;
  }
  const addrs = await lookup(host, { all: true });
  if (!Array.isArray(addrs) || !addrs.length) throw new Error(`DNS resolution empty: ${host}`);
  for (const a of addrs) {
    if (isPrivateOrLoopbackIp(a.address)) {
      throw new Error(`Blocked resolved IP for ${host}`);
    }
  }
  return u;
}

/**
 * SSRF-safe external binary downloader with hop-by-hop redirect validation and size cap.
 */
export async function safeFetchBuffer(
  rawUrl,
  {
    maxBytes = 10 * 1024 * 1024,
    timeoutMs = 15_000,
    maxRedirects = 3,
    fetchImpl = fetch,
    lookup = dns.lookup,
  } = {},
) {
  let cur = String(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertSafeExternalUrl(cur, { lookup });
    const res = await fetchImpl(cur, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`Redirect without location (${res.status})`);
      cur = new URL(loc, cur).toString();
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const cl = Number(res.headers.get('content-length'));
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`Response exceeds maxBytes (${cl} > ${maxBytes})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Body exceeds maxBytes (${buf.length} > ${maxBytes})`);
    }
    return {
      buffer: buf,
      contentType: res.headers.get('content-type') || '',
      url: cur,
    };
  }
  throw new Error('Too many redirects');
}

/**
 * Resolve proxy URL for non-loopback targets.
 */
export function resolveProxyForUrl(targetUrl, configuredProxy = '') {
  try {
    const u = new URL(String(targetUrl));
    const h = u.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') {
      return '';
    }
  } catch {
    return '';
  }
  return String(configuredProxy || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || '').trim();
}
