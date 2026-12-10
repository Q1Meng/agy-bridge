import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionRegistry, extractFirstJsonObject, parseDecision, salvagePlainReply } from '../src/core/protocol.mjs';

test('extractFirstJsonObject tracks strings and escaped braces accurately', () => {
  const raw = '{"reply":"笑死 {真的} \\"} 哈哈","actions":[]} trailing } prose';
  const ext = extractFirstJsonObject(raw);
  assert.ok(ext);
  const parsed = JSON.parse(ext.jsonText);
  assert.equal(parsed.reply, '笑死 {真的} "} 哈哈');
  assert.equal(ext.trailing.trim(), 'trailing } prose');
});

test('parseDecision handles trailing prose, consecutive JSONs, [SKIP], and dynamic actions', () => {
  const reg = new ActionRegistry();
  reg.register({
    name: 'draw',
    validate(a) {
      if (typeof a.prompt !== 'string' || !a.prompt.trim()) throw new TypeError('missing prompt');
      if (a.output_format && !['gif', 'png'].includes(a.output_format)) throw new TypeError('bad format');
    },
  });

  // Trailing prose (reproduces 12-10 decision-parse failure)
  const d1 = parseDecision('{"reply":"你好呀","actions":[]}\n\n（注：已回复用户 } ）', reg);
  assert.equal(d1.reply, '你好呀');
  assert.deepEqual(d1.actions, []);

  // Consecutive JSON objects merge reply
  const d2 = parseDecision('{"reply":"第一句","actions":[]}\n{"reply":"第二句","actions":[]}', reg);
  assert.deepEqual(d2.reply, ['第一句', '第二句']);

  // Dynamic action schema
  const d3 = parseDecision('{"reply":"画着呢","actions":[{"type":"draw","prompt":"小猫","output_format":"gif"}]}', reg);
  assert.equal(d3.actions.length, 1);
  assert.equal(d3.actions[0].output_format, 'gif');

  // Unknown action rejected
  assert.throws(() => parseDecision('{"reply":null,"actions":[{"type":"evil"}]}', reg), /Unknown action/);

  // [SKIP]
  assert.deepEqual(parseDecision('[SKIP]', reg), { reply: null, actions: [] });
});

test('salvagePlainReply extracts reply from malformed JSON without leaking raw JSON', () => {
  assert.equal(salvagePlainReply('{"reply":"救回来了"} extra'), '救回来了');
  assert.equal(salvagePlainReply('{"bad":123}'), null);
  assert.equal(salvagePlainReply('普通纯文本回复'), '普通纯文本回复');
});
