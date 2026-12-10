/**
 * Mainstream TTS Provider Registry (8 built-in protocols + custom extension support):
 *   1. openai      - OpenAI /v1/audio/speech (and compatible relays)
 *   2. edge        - Edge-TTS HTTP gateway (/v1/audio/speech or /api/tts)
 *   3. azure       - Azure Cognitive Services Speech REST (/cognitiveservices/v1)
 *   4. elevenlabs  - ElevenLabs (/v1/text-to-speech/<voiceId>)
 *   5. fish        - Fish Audio / Fish Speech (/v1/tts)
 *   6. minimax     - MiniMax Speech (/v1/t2a_v2)
 *   7. volcengine  - Volcengine / Doubao OpenSpeech (/api/v1/tts)
 *   8. voxd        - Local voxd / GPT-SoVITS (/v1/speak/file)
 */

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractReadableError(rawText) {
  try {
    const j = JSON.parse(rawText);
    return (
      (typeof j?.detail === 'string' ? j.detail : '')
      || j?.error?.message
      || (typeof j?.error === 'string' ? j.error : '')
      || j?.base_resp?.status_msg
      || (typeof j?.message === 'string' ? j.message : '')
      || ''
    );
  } catch {
    return rawText.slice(0, 160);
  }
}

export class TtsProviderRegistry {
  constructor() {
    this._adapters = new Map();
    this._registerBuiltins();
  }

  register(name, adapter) {
    if (!name || typeof adapter !== 'function') throw new TypeError('TTS provider name and adapter function required');
    this._adapters.set(String(name).toLowerCase(), adapter);
  }

  has(name) {
    return this._adapters.has(String(name || '').toLowerCase());
  }

  list() {
    return [...this._adapters.keys()];
  }

  async synthesize(providerName, params, { fetchImpl = fetch } = {}) {
    const key = String(providerName || '').toLowerCase();
    const adapter = this._adapters.get(key);
    if (!adapter) throw new Error(`Unsupported TTS provider: ${providerName}`);
    return adapter(params, { fetchImpl });
  }

  _registerBuiltins() {
    // 1. OpenAI-compatible (/v1/audio/speech)
    this.register('openai', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || '').replace(/\/+$/, '');
      if (!base) throw new Error('TTS endpoint missing (apiUrl)');
      const reqUrl = /\/v1$/i.test(base) ? `${base}/audio/speech` : `${base}/v1/audio/speech`;
      const headers = { 'content-type': 'application/json' };
      if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
      const body = {
        model: p.model || 'tts-1',
        input: p.text,
        voice: p.voice || 'alloy',
        response_format: p.responseFormat || 'wav',
      };
      if (p.speed > 0) body.speed = p.speed;
      const res = await fetchImpl(reqUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeoutMs) });
      if (!res.ok) throw new Error(`TTS openai ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: Number(res.headers.get('x-duration-ms')) || 0 };
    });

    // 2. Edge-TTS HTTP gateway
    this.register('edge', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || '').replace(/\/+$/, '');
      if (!base) throw new Error('Edge-TTS gateway baseUrl/apiUrl missing');
      const reqUrl = /\/(speech|tts)$/i.test(base) ? base : `${base}/v1/audio/speech`;
      const headers = { 'content-type': 'application/json' };
      if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
      const body = {
        model: p.model || 'edge-tts',
        input: p.text,
        voice: p.voice || 'zh-CN-XiaoxiaoNeural',
        response_format: p.responseFormat || 'mp3',
        ...(p.speed > 0 ? { speed: p.speed } : {}),
      };
      const res = await fetchImpl(reqUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeoutMs) });
      if (!res.ok) throw new Error(`TTS edge ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: 0 };
    });

    // 3. Azure Speech REST
    this.register('azure', async (p, { fetchImpl }) => {
      const region = String(p.region || 'eastasia').trim();
      const base = String(p.baseUrl || `https://${region}.tts.speech.microsoft.com`).replace(/\/+$/, '');
      const reqUrl = /cognitiveservices\/v1$/i.test(base) ? base : `${base}/cognitiveservices/v1`;
      if (!p.apiKey) throw new Error('Azure TTS apiKey missing');
      const voice = p.voice || 'zh-CN-XiaoxiaoNeural';
      const format = p.responseFormat === 'wav' ? 'riff-24khz-16bit-mono-pcm' : 'audio-24khz-48kbitrate-mono-mp3';
      const ssml = `<speak version='1.0' xml:lang='zh-CN'><voice name='${escapeXml(voice)}'>${escapeXml(p.text)}</voice></speak>`;
      const res = await fetchImpl(reqUrl, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': p.apiKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': format,
        },
        body: ssml,
        signal: AbortSignal.timeout(p.timeoutMs),
      });
      if (!res.ok) throw new Error(`TTS azure ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: 0 };
    });

    // 4. ElevenLabs
    this.register('elevenlabs', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || 'https://api.elevenlabs.io').replace(/\/+$/, '');
      if (!p.apiKey) throw new Error('ElevenLabs apiKey missing');
      const voiceId = encodeURIComponent(p.voice || '21m00Tcm4TlvDq8ikWAM');
      const reqUrl = `${base}/v1/text-to-speech/${voiceId}`;
      const res = await fetchImpl(reqUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'xi-api-key': p.apiKey,
        },
        body: JSON.stringify({
          text: p.text,
          model_id: p.model || 'eleven_multilingual_v2',
        }),
        signal: AbortSignal.timeout(p.timeoutMs),
      });
      if (!res.ok) throw new Error(`TTS elevenlabs ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: 0 };
    });

    // 5. Fish Audio / Fish Speech
    this.register('fish', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || 'https://api.fish.audio').replace(/\/+$/, '');
      const reqUrl = /\/v1\/tts$/i.test(base) ? base : `${base}/v1/tts`;
      const headers = { 'content-type': 'application/json' };
      if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
      const body = {
        text: p.text,
        format: p.responseFormat || 'mp3',
        ...(p.voice ? { reference_id: p.voice } : {}),
      };
      const res = await fetchImpl(reqUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeoutMs) });
      if (!res.ok) throw new Error(`TTS fish ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: 0 };
    });

    // 6. MiniMax Speech (/v1/t2a_v2)
    this.register('minimax', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || 'https://api.minimax.chat').replace(/\/+$/, '');
      const reqUrl = /\/t2a_v2$/i.test(base) ? base : `${base}/v1/t2a_v2`;
      if (!p.apiKey) throw new Error('MiniMax apiKey missing');
      const res = await fetchImpl(reqUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({
          model: p.model || 'speech-02-hd',
          text: p.text,
          voice_setting: { voice_id: p.voice || 'female-shaonv', speed: p.speed > 0 ? p.speed : 1.0 },
          audio_setting: { format: p.responseFormat || 'mp3' },
        }),
        signal: AbortSignal.timeout(p.timeoutMs),
      });
      if (!res.ok) throw new Error(`TTS minimax ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      const j = await res.json();
      const rawAudio = j?.data?.audio;
      if (!rawAudio) throw new Error(`TTS minimax empty audio: ${j?.base_resp?.status_msg || 'unknown'}`);
      const isHex = /^[0-9a-f]+$/i.test(rawAudio);
      return { buffer: Buffer.from(rawAudio, isHex ? 'hex' : 'base64'), durationMs: Number(j?.extra_info?.audio_length) || 0 };
    });

    // 7. Volcengine / Doubao OpenSpeech
    this.register('volcengine', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || 'https://openspeech.bytedance.com').replace(/\/+$/, '');
      const reqUrl = /\/api\/v1\/tts$/i.test(base) ? base : `${base}/api/v1/tts`;
      if (!p.apiKey) throw new Error('Volcengine apiKey missing');
      const res = await fetchImpl(reqUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer;${p.apiKey}` },
        body: JSON.stringify({
          app: { appid: String(p.appId || ''), token: p.apiKey, cluster: String(p.cluster || 'volcano_tts') },
          user: { uid: 'agy-bridge' },
          audio: { voice_type: p.voice || 'BV001_streaming', encoding: p.responseFormat || 'mp3', speed_ratio: p.speed > 0 ? p.speed : 1.0 },
          request: { reqid: `${Date.now()}`, text: p.text, operation: 'query' },
        }),
        signal: AbortSignal.timeout(p.timeoutMs),
      });
      if (!res.ok) throw new Error(`TTS volcengine ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      const j = await res.json();
      if (!j?.data) throw new Error(`TTS volcengine error: ${j?.message || j?.code || 'empty data'}`);
      return { buffer: Buffer.from(j.data, 'base64'), durationMs: Number(j.addition?.duration) || 0 };
    });

    // 8. Local voxd / GPT-SoVITS (opt-in only)
    this.register('voxd', async (p, { fetchImpl }) => {
      const base = String(p.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
      const headers = { 'content-type': 'application/json' };
      if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
      const body = { text: p.text, format: 'wav', sr: 24000, cache: true };
      if (p.character) body.character = String(p.character);
      if (p.voice) body.voice = String(p.voice);
      const res = await fetchImpl(`${base}/v1/speak/file`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(p.timeoutMs),
      });
      if (!res.ok) throw new Error(`TTS voxd ${res.status}: ${extractReadableError(await res.text().catch(() => ''))}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), durationMs: Number(res.headers.get('x-duration-ms')) || 0 };
    });
  }
}
