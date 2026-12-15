// Ekstraksi + unduh lampiran. Dibatasi origin/path Hashchat, tanpa redirect, streaming ke .part, SHA-256, jurnal append-only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ORIGIN = 'https://chat.hashmicro.com';
// Bucket OSS yang terbukti dipakai Hashchat untuk media (URL bertanda tangan). Satu host + satu prefix, bukan wildcard.
const OSS_ORIGIN = 'https://e2video.oss-ap-southeast-5.aliyuncs.com', OSS_PREFIX = '/hashchat/uploads/';
const MAX = 50 * 1024 * 1024, BUDGET = 5 * 1024 * 1024 * 1024, QUEUE_LIMIT = 500;
const TYPES = ['image', 'document', 'video', 'audio', 'gif', 'sticker'];
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function extractAttachments(m) {
  if (!TYPES.includes(m.message_type)) return [];
  return ['url', 'thumbnail_url'].filter(k => typeof m[k] === 'string' && m[k].trim())
    .map(k => ({ role: k === 'url' ? 'original' : 'thumbnail', url: m[k], file_name: typeof m.fileName === 'string' ? m.fileName : null, message_type: m.message_type }));
}

function approvedUrl(raw) {
  const u = new URL(raw.replace(/\\/g, '/'), ORIGIN + '/');
  // Hashchat kadang mengirim '//uploads/...'; path dinormalkan sebelum diperiksa prefix.
  u.pathname = u.pathname.replace(/\/{2,}/g, '/');
  const ok = (u.origin === ORIGIN && u.pathname.startsWith('/uploads/')) || (u.origin === OSS_ORIGIN && u.pathname.startsWith(OSS_PREFIX));
  if (!ok || u.username || u.password) throw Error('unsupported_attachment_origin_or_path');
  return u;
}

// Jurnal dibaca ulang saat start: lampiran 'downloaded' tidak diunduh lagi, 'failed' dicoba ulang.
function createDownloader(out, getToken, fetcher = fetch) {
  const root = path.join(out, 'attachments'); fs.mkdirSync(root, { recursive: true, mode: 0o750 });
  const journal = path.join(out, 'attachments.jsonl');
  const completed = new Set(); let used = 0, queued = 0, chain = Promise.resolve();
  const stats = { downloaded: 0, failed: 0 };
  if (fs.existsSync(journal)) for (const line of fs.readFileSync(journal, 'utf8').split('\n')) {
    try { const r = JSON.parse(line); if (r.status === 'downloaded') { completed.add(r.key); used += r.bytes; } } catch {}
  }
  const record = r => fs.appendFileSync(journal, JSON.stringify({ ...r, at: new Date().toISOString() }) + '\n', { mode: 0o640 });

  async function download(a, group, message, key) {
    const info = { key, conversation_id: group, message_id: message, role: a.role, file_name: a.file_name };
    let temp;
    try {
      const u = approvedUrl(a.url);
      if (used >= BUDGET) throw Error('storage_budget_reached');
      const options = { redirect: 'error', signal: AbortSignal.timeout(60000) };
      let res = await fetcher(u, options);
      // Bearer hanya untuk host Hashchat; jangan pernah dikirim ke bucket pihak ketiga.
      if ([401, 403].includes(res.status) && getToken() && u.origin === ORIGIN) { await res.body?.cancel(); res = await fetcher(u, { ...options, headers: { Authorization: `Bearer ${getToken()}` } }); }
      if (!res.ok) { await res.body?.cancel(); throw Error(`http_${res.status}`); }
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > MAX || used + declared > BUDGET) { await res.body?.cancel(); throw Error('size_limit'); }
      const type = (res.headers.get('content-type') || '').split(';')[0];
      if (type === 'text/html') { await res.body?.cancel(); throw Error('html_instead_of_attachment'); }
      const dir = path.join(root, group, message); fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      const file = path.join(dir, `${a.role}-${sha(a.url).slice(0, 16)}.bin`);
      temp = file + '.part'; let bytes = 0; const hash = crypto.createHash('sha256');
      const handle = fs.openSync(temp, 'w', 0o640);
      try { for await (const chunk of res.body) { bytes += chunk.length; if (bytes > MAX || used + bytes > BUDGET) throw Error('size_limit'); fs.writeFileSync(handle, chunk); hash.update(chunk); } } finally { fs.closeSync(handle); }
      if (bytes === 0) throw Error('empty_attachment');
      fs.renameSync(temp, file); used += bytes; completed.add(key); stats.downloaded++;
      record({ ...info, status: 'downloaded', relative_path: path.relative(out, file), bytes, content_type: type, sha256: hash.digest('hex') });
    } catch (e) {
      if (temp && fs.existsSync(temp)) fs.unlinkSync(temp);
      stats.failed++;
      const safe = /^(unsupported_attachment_origin_or_path|storage_budget_reached|size_limit|html_instead_of_attachment|empty_attachment|http_\d+)$/.test(e.message) ? e.message : 'download_failed';
      record({ ...info, status: 'failed', reason: safe });
    }
  }

  function enqueue(m) {
    const group = String(m.conversation_id), message = String(m.message_id);
    // ID dipakai sebagai nama folder: hanya digit, mencegah path traversal.
    if (!/^\d+$/.test(group) || !/^\d+$/.test(message)) return;
    for (const a of m.attachments || []) {
      const key = `${group}:${message}:${a.role}:${sha(a.url)}`;
      if (completed.has(key)) continue;
      if (queued >= QUEUE_LIMIT) { record({ key, conversation_id: group, message_id: message, role: a.role, status: 'failed', reason: 'queue_limit' }); continue; }
      queued++; chain = chain.then(() => download(a, group, message, key)).finally(() => { queued--; });
    }
  }
  // Untuk resume massal: menunggu antrean longgar, bukan menolak lampiran sebagai 'queue_limit'.
  async function enqueueAll(messages) {
    for (const m of messages) {
      while (queued >= QUEUE_LIMIT) await chain.catch(() => {}).then(() => new Promise(r => setTimeout(r, 50)));
      enqueue(m);
    }
  }
  return { enqueue, enqueueAll, drain: () => chain, stats };
}
module.exports = { extractAttachments, approvedUrl, createDownloader };
