import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStore } from '../src/core/store.mjs';
import { MEMORY_SCHEMA } from '../src/plugins/memory/schema.mjs';
import { MemoryLedger } from '../src/plugins/memory/firewall.mjs';
import { MemoryRetriever } from '../src/plugins/memory/retrieve.mjs';

function setup() {
  const store = new BridgeStore(':memory:');
  store.execSchema(MEMORY_SCHEMA);
  const ledger = new MemoryLedger(store);
  const retriever = new MemoryRetriever(store);
  return { store, ledger, retriever };
}

test('V3 Memory Firewall blocks hallucinated, assistant-sourced, sarcastic, sensitive, and tombstoned writes', (t) => {
  const { store, ledger, retriever } = setup();
  t.after(() => store.close());

  // 1. Ingest real user message & assistant message
  ledger.ingestRawMessage({
    eventUid: 'ev1',
    chatKey: 'group:100',
    scope: 'group:100',
    groupId: '100',
    senderUid: '2001',
    senderName: '小明',
    role: 'user',
    text: '我最喜欢喝乌龙茶，对芒果严重过敏',
  });
  ledger.ingestRawMessage({
    eventUid: 'ev_bot',
    chatKey: 'group:100',
    scope: 'group:100',
    groupId: '100',
    senderUid: '999',
    senderName: 'Bot',
    role: 'assistant',
    text: '记住啦，你喜欢喝可乐',
  });
  ledger.ingestRawMessage({
    eventUid: 'ev_joke',
    chatKey: 'group:100',
    scope: 'group:100',
    groupId: '100',
    senderUid: '2001',
    senderName: '小明',
    role: 'user',
    text: '哈哈开玩笑的，我是火星人',
  });

  // Fail-closed: missing or fabricated quote rejected
  const bad1 = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'drink_pref',
    text: '小明喜欢喝可乐',
    evidenceSpans: [{ eventUid: 'ev1', quote: '喜欢喝可乐' }],
  });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.reason, 'evidence_quote_mismatch');

  // Assistant-sourced evidence rejected (anti-self-reinforcement)
  const badBot = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'drink_pref',
    text: '小明喜欢喝可乐',
    evidenceSpans: [{ eventUid: 'ev_bot', quote: '你喜欢喝可乐' }],
  });
  assert.equal(badBot.ok, false);
  assert.equal(badBot.reason, 'assistant_evidence_blocked');

  // Sarcasm / joke cue rejected
  const badJoke = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'origin',
    text: '小明是火星人',
    evidenceSpans: [{ eventUid: 'ev_joke', quote: '我是火星人' }],
  });
  assert.equal(badJoke.ok, false);
  assert.equal(badJoke.reason, 'sarcasm_cue_in_evidence');

  // Sensitive content rejected
  const badSens = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'server_path',
    text: '配置在 /home/ubuntu/.dsh/config.json',
    evidenceSpans: [{ eventUid: 'ev1', quote: '喜欢喝乌龙茶' }],
  });
  assert.equal(badSens.ok, false);
  assert.equal(badSens.reason, 'sensitive_content_blocked');

  // Valid memory passes & strips spoofed confidence=0.99
  const good = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'drink_pref',
    text: '小明最喜欢喝乌龙茶，且对芒果过敏',
    confidence: 0.999,
    evidenceOrigin: 'user_spontaneous',
    evidenceSpans: [{ eventUid: 'ev1', quote: '喜欢喝乌龙茶' }],
  });
  assert.equal(good.ok, true);
  assert.equal(good.action, 'inserted');
  assert.ok(good.confidence <= 0.92);

  // Near-duplicate downgrades to reinforce
  const dup = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'drink_pref_2',
    text: '小明最喜欢喝乌龙茶，对芒果严重过敏',
    evidenceSpans: [{ eventUid: 'ev1', quote: '喜欢喝乌龙茶' }],
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.action, 'reinforced');
  assert.equal(dup.proofCount, 2);

  // Scope isolation: DM chat cannot see group:100 memory, and group:200 cannot see group:100
  const dmRecall = retriever.recall({ chatKey: 'private:2001', queryText: '乌龙茶' });
  assert.equal(dmRecall, '');
  const grpRecall = retriever.recall({ chatKey: 'group:100', queryText: '乌龙茶 芒果' });
  assert.match(grpRecall, /乌龙茶/);

  // Tombstone blocks resurrection after forget
  const forgot = ledger.forget({ scope: 'group:100', ownerUid: '2001', factKey: 'drink_pref', reason: 'user_corrected' });
  assert.equal(forgot.retracted, 1);

  const resurrect = ledger.writeMemory({
    scope: 'group:100',
    ownerUid: '2001',
    factKey: 'drink_pref',
    text: '小明最喜欢喝乌龙茶',
    evidenceSpans: [{ eventUid: 'ev1', quote: '喜欢喝乌龙茶' }],
  });
  assert.equal(resurrect.ok, false);
  assert.equal(resurrect.reason, 'tombstone_blocked');
});
