/**
 * Model catalogue helper for AgyAcpBackend (zero surfcore dependency).
 */

export const DEFAULT_MODEL_CANDIDATES = [
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
];

export function listConfiguredModels(cfg) {
  const cur = cfg?.backend?.model || 'gemini-4-neon-low';
  const list = Array.isArray(cfg?.backend?.models) && cfg.backend.models.length
    ? cfg.backend.models
    : DEFAULT_MODEL_CANDIDATES;
  return {
    current: cur,
    thoughtLevel: cfg?.backend?.thoughtLevel || 'medium',
    models: [...new Set([cur, ...list])],
  };
}
