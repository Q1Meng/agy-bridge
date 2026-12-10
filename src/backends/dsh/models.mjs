export function normalizeDshModelConfig(cfg = {}) {
  return {
    provider: String(cfg.provider || '').trim(),
    model: String(cfg.model || '').trim(),
    reasoningEffort: String(cfg.reasoningEffort || '').trim(),
  };
}

export async function fetchDshModels(rpc) {
  const val = await rpc.callUnary('session/models', {});
  return Array.isArray(val?.models) ? val.models : [];
}
