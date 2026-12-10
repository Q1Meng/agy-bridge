/**
 * Sanitized fault projection for ACP diagnostics.
 * Never exposes private prompts, keys, or raw remote traces in categories.
 */

export class DirectFault extends Error {
  constructor(category, message = '', extra = {}) {
    super(message || `ACP fault: ${category}`);
    this.name = 'DirectFault';
    this.category = category;
    Object.assign(this, extra);
  }
}

/**
 * Map an ACP JSON-RPC error object into a safe DirectFault.
 */
export function rpcFault(errObj) {
  const msg = String(errObj?.message || errObj || '');
  const low = msg.toLowerCase();
  if (/quota|rate.?limit|429|exhausted|insufficient/i.test(low)) {
    return new DirectFault('quota', 'Upstream model quota or rate limit reached');
  }
  if (/unauth|not logged|oauth|token|401|403/i.test(low)) {
    return new DirectFault('auth', 'Antigravity authentication required');
  }
  if (/timeout|timed out|deadline/i.test(low)) {
    return new DirectFault('timeout', 'ACP turn timed out');
  }
  if (/unknown model/i.test(low)) {
    return new DirectFault('model', msg.slice(0, 120));
  }
  return new DirectFault('unknown', msg.slice(0, 160));
}
