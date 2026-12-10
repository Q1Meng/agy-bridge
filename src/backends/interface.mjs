/**
 * AgentBackend contract.
 * Different backends (agy-acp, openai-compat, etc.) implement this interface
 * so the bridge core stays completely decoupled from any specific agent runtime.
 */
export class AgentBackend {
  get name() {
    return 'abstract';
  }

  /**
   * @param {{ key: string, systemPrompt?: string, policySeed?: string, text: string, images?: any[], owner?: boolean, onToolActivity?: Function, onQueued?: Function }} req
   * @returns {Promise<string>}
   */
  async prompt(_req) {
    throw new Error('AgentBackend.prompt() not implemented');
  }

  async rotate(_key) {
    return false;
  }

  async listModels() {
    return [];
  }

  stats() {
    return [];
  }

  async reapIdle() {
    return [];
  }

  async close() {}
}
