// Dekripsi envelope Hashchat + helper pesan. Tanpa dependency; kunci = konstanta bundle frontend publik, bukan password akun.
const crypto = require('node:crypto');
const key = Buffer.from('hashmicro@password'.padEnd(32, ' '));
const CIPHER_RE = /^[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]+=*$/;

function decrypt(value) {
  const [iv, data, ...rest] = value.split(':');
  if (rest.length || !iv || !data) throw Error('cipher_format');
  const d = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(iv, 'base64'));
  const text = Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  try { return JSON.parse(text); } catch { return text; }
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== 'object') return value;
  if (value.encrypted === true && typeof value.data === 'string') return decode(decrypt(value.data));
  const result = { ...value };
  for (const [k, v] of Object.entries(result)) {
    if (['message', 'last_message'].includes(k) && typeof v === 'string' && CIPHER_RE.test(v)) result[k] = decrypt(v);
    else if (v && typeof v === 'object') result[k] = decode(v);
  }
  return result;
}

function senderName(message) {
  const s = message.senderData;
  if (!s || typeof s !== 'object') return null;
  const full = [s.first_name, s.last_name].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()).join(' ');
  return full || (typeof s.user_name === 'string' && s.user_name.trim()) || (typeof s.username === 'string' && s.username.trim()) || null;
}

function localDate(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}`;
}

const groupFileName = (id, date = new Date()) => `group-${Number(id)}-${localDate(date)}.jsonl`;

module.exports = { decrypt, decode, senderName, localDate, groupFileName, key };
