/**
 * Structured logger with automatic secret redaction.
 */

const BASE_SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9_./+-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bghp_[A-Za-z0-9]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?/g,
];

/**
 * Create a secret-redacting logger.
 * @param {{ knownSecrets?: () => string[], stream?: NodeJS.WritableStream, tag?: string }} [opts]
 */
export function createLogger(opts = {}) {
  const getSecrets = typeof opts.knownSecrets === 'function' ? opts.knownSecrets : () => [];
  const stream = opts.stream || process.stdout;
  const tag = opts.tag || 'agy-bridge';

  function redact(input) {
    let out = String(input ?? '');
    for (const re of BASE_SECRET_PATTERNS) {
      out = out.replace(re, (m) => (m.toLowerCase().startsWith('bearer ') ? 'Bearer [REDACTED]' : '[REDACTED]'));
    }
    for (const sec of getSecrets()) {
      if (typeof sec === 'string' && sec.length >= 6 && out.includes(sec)) {
        out = out.split(sec).join('[REDACTED]');
      }
    }
    return out;
  }

  function formatArgs(args) {
    return args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object' && a !== null) {
          try { return JSON.stringify(a); } catch { return String(a); }
        }
        return String(a);
      })
      .join(' ');
  }

  function write(level, ...args) {
    const ts = new Date().toISOString();
    const msg = redact(formatArgs(args));
    stream.write(`${ts} [${tag}] [${level}] ${msg}\n`);
  }

  return {
    redact,
    info: (...args) => write('INFO', ...args),
    warn: (...args) => write('WARN', ...args),
    error: (...args) => write('ERROR', ...args),
    debug: (...args) => {
      if (process.env.AGY_BRIDGE_DEBUG === '1') write('DEBUG', ...args);
    },
  };
}
