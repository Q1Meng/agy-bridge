#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';

const sandbox = process.argv.includes('--sandbox');
const sessions = new Set();

function send(obj) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let m;
  try { m = JSON.parse(line); } catch { return; }

  if (m.method === 'initialize') {
    send({ id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === 'session/new') {
    const sid = randomUUID();
    sessions.add(sid);
    send({ id: m.id, result: { sessionId: sid } });
  } else if (m.method === 'session/load') {
    if (sessions.has(m.params?.sessionId)) {
      send({ id: m.id, result: { loaded: true } });
    } else {
      send({ id: m.id, error: { code: -32001, message: 'Session not found' } });
    }
  } else if (m.method === 'session/set_config_option') {
    send({ id: m.id, result: { ok: true } });
  } else if (m.method === 'session/prompt') {
    const sid = m.params?.sessionId;
    const text = String(m.params?.prompt?.[0]?.text || '');
    if (text.includes('__TOOL__')) {
      send({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCall: { title: 'run_command', args: { command: 'ls' } } } },
      });
    }
    const replyText = text.includes('__TRAILING__')
      ? '{"reply":"收到啦","actions":[]}\n\n（额外说明文本 } ）'
      : JSON.stringify({
          reply: text.includes('__SKIP__') ? null : `echo:${sandbox ? 'sandbox' : 'owner'}:${sid.slice(0, 6)}`,
          actions: [],
        });

    send({
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } },
    });
    send({
      id: m.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 20, cachedReadTokens: 60 } },
    });
  }
});
