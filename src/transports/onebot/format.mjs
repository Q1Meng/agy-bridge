/**
 * OneBot v11 message segment parsing, CQ escaping, and QQ-friendly text splitting.
 */

export function escapeCqText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;');
}

export function mdToPlain(s) {
  return String(s ?? '')
    .replace(/```[a-zA-Z]*\r?\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .trim();
}

/**
 * Split long QQ message into <= maxLen chunks while preserving URLs intact.
 */
export function splitForQQ(text, maxLen = 450) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  if (s.length <= maxLen) return [s];

  const urls = [];
  const placeholderText = s.replace(/https?:\/\/[^\s，。；、]+/g, (u) => {
    const idx = urls.length;
    urls.push(u);
    return `\u0000URL${idx}\u0000`;
  });

  const chunks = [];
  let cur = '';
  const sentences = placeholderText.split(/(?<=[。！？.!?\n])/);
  for (const part of sentences) {
    if ((cur + part).length <= maxLen) {
      cur += part;
    } else {
      if (cur.trim()) chunks.push(cur.trim());
      if (part.length <= maxLen) {
        cur = part;
      } else {
        for (let i = 0; i < part.length; i += maxLen) {
          chunks.push(part.slice(i, i + maxLen));
        }
        cur = '';
      }
    }
  }
  if (cur.trim()) chunks.push(cur.trim());

  return chunks.map((c) => c.replace(/\u0000URL(\d+)\u0000/g, (_, idx) => urls[Number(idx)] || ''));
}

/**
 * Parse OneBot v11 message segments (or string) into normalized text, mentions, reply id, and media.
 */
export function parseOneBotSegments(rawMessage, selfId = '') {
  const segs = Array.isArray(rawMessage)
    ? rawMessage
    : typeof rawMessage === 'string'
      ? [{ type: 'text', data: { text: rawMessage } }]
      : [];

  const textParts = [];
  const mentions = [];
  const images = [];
  const forwards = [];
  let replyToId = '';
  let mentionedSelf = false;

  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data || {};
    if (seg.type === 'text') {
      if (d.text) textParts.push(String(d.text));
    } else if (seg.type === 'at') {
      const qq = String(d.qq ?? '').trim();
      if (qq) {
        mentions.push(qq);
        if (selfId && qq === String(selfId)) mentionedSelf = true;
      }
    } else if (seg.type === 'reply') {
      if (d.id != null) replyToId = String(d.id);
    } else if (seg.type === 'image') {
      if (d.url || d.file) {
        images.push({ url: String(d.url || ''), file: String(d.file || ''), summary: String(d.summary || '') });
      }
    } else if (seg.type === 'forward') {
      if (d.id) forwards.push(String(d.id));
    }
  }

  return {
    text: textParts.join('').trim(),
    mentions,
    mentionedSelf,
    replyToId,
    images,
    forwards,
  };
}
