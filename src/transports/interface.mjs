/**
 * TransportAdapter contract.
 * Decouples messaging platforms (OneBot v11, etc.) from core orchestration.
 */
export class TransportAdapter {
  async start() {}
  async stop() {}

  onMessage(_fn) {}
  onNotice(_fn) {}

  async sendText(_target, _text, _opts = {}) {
    throw new Error('TransportAdapter.sendText() not implemented');
  }

  async sendSegments(_target, _segments, _opts = {}) {
    throw new Error('TransportAdapter.sendSegments() not implemented');
  }

  async fetchHistory(_target, _opts = {}) {
    return [];
  }

  async getLoginInfo() {
    return { user_id: '', nickname: '' };
  }

  health() {
    return { connected: false, online: false };
  }
}
