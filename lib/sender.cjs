// Pengirim balasan Hashchat. Dipanggil HANYA oleh web review setelah Rikku menekan Kirim.
// Bentuk request meniru klien web chat.hashmicro.com (bundle publik): POST /api/send-message, Authorization: Bearer,
// body JSON {conversation_id, message_type:"text", message, reply_id, ticket_id}, semua nilai string.
// Yang BELUM terbukti: bentuk respons sukses. Karena itu sendiri tidak menyimpulkan sukses dari HTTP 200 saja
// (lihat verify()): pesan harus muncul di arsip collector dengan sender 3286 dan reply_id yang benar.
const fs = require('node:fs');
const path = require('node:path');
const { decode } = require('./protocol.cjs');

const BASE = 'https://chat.hashmicro.com';
const MAX_LEN = 20000; // batas klien web

function readJsonl(f) { const o = []; for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l) { try { o.push(JSON.parse(l)); } catch {} } return o; }

// Pesan tujuan balasan harus ada di arsip grup yang diizinkan; reply_id dan ticket_id diturunkan dari arsip, bukan dari input web.
function resolveTarget(dataDir, allowedGroups, draft) {
  const conv = String(draft.conversation_id);
  if (!allowedGroups.includes(conv)) throw new Error(`grup ${conv} tidak diizinkan`);
  const files = fs.readdirSync(dataDir).filter(f => f.startsWith(`group-${conv}-`) && f.endsWith('.jsonl')).sort().slice(-14);
  for (const f of files.reverse()) for (const r of readJsonl(path.join(dataDir, f)))
    if (String(r.message_id) === String(draft.trigger_message_id)) return r;
  throw new Error(`pesan pemicu ${draft.trigger_message_id} tidak ada di arsip grup ${conv}`);
}

function buildPayload(draft, text, trigger) {
  const body = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!body) throw new Error('teks kosong');
  if (body.length > MAX_LEN) throw new Error(`teks melebihi ${MAX_LEN} karakter`);
  // Klien web menambahkan awalan "#<ticket> " bila membalas pesan bertiket; tiket resmi tim berpola 5 digit.
  const ticket = /^\d{5}$/.test(String(draft.ticket_id || '')) ? String(draft.ticket_id) : '';
  const message = ticket && !body.startsWith(`#${ticket} `) ? `#${ticket} ${body}` : body;
  const payload = { conversation_id: String(trigger.conversation_id), message_type: 'text', message, reply_id: String(trigger.message_id) };
  if (ticket) payload.ticket_id = ticket;
  return payload;
}

async function login(credentials) {
  const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email_id: credentials.email, password: credentials.password }), signal: AbortSignal.timeout(20000) });
  const j = decode(await r.json());
  if (j.needsVerification) throw new Error('login butuh OTP');
  if (!r.ok || !j.success || !j.token) throw new Error(`login gagal (HTTP ${r.status})`);
  return j.token;
}

async function post(token, payload) {
  const r = await fetch(BASE + '/api/send-message', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
  let body = null; try { body = decode(await r.json()); } catch {}
  return { http: r.status, ok: r.ok, body };
}

// Bukti kirim = pesan kita (3286) dengan reply_id tujuan muncul di arsip collector. Menunggu sampai timeoutMs.
async function verify(dataDir, conv, replyId, sinceIso, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const files = fs.readdirSync(dataDir).filter(f => f.startsWith(`group-${conv}-`) && f.endsWith('.jsonl')).sort().slice(-2);
    for (const f of files) for (const r of readJsonl(path.join(dataDir, f)))
      if (r.sender_id === 3286 && String(r.reply_id) === String(replyId) && r.sent_at >= sinceIso) return r;
    await new Promise(res => setTimeout(res, 3000));
  }
  return null;
}

// ---- Pengiriman bersama (web DAN drafter) ----
// Kunci berbasis file (O_EXCL) berlaku lintas proses; kunci memori tidak cukup karena web dan drafter proses berbeda.
function takeLock(file, staleMs) {
  try { const fd = fs.openSync(file, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try { if (Date.now() - fs.statSync(file).mtimeMs > staleMs) { fs.unlinkSync(file); return takeLock(file, staleMs); } } catch {}
    return false;
  }
}
const release = file => { try { fs.unlinkSync(file); } catch {} };
function appendSent(dataDir, o) { fs.appendFileSync(path.join(dataDir, 'sent.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n', { mode: 0o600 }); }

// ctx: {dir, dataDir, draftDir, allowed:[conv], sendEnabled:()=>bool, log}. mode: 'manual' | 'auto'.
// sendEnabled adalah FUNGSI (dibaca dari control.json per kirim) supaya saklar web berlaku seketika tanpa restart.
async function sendDraft(ctx, id, text, mode) {
  const { dir, dataDir, draftDir, allowed, sendEnabled, log } = ctx;
  if (!/^\d+-\d+$/.test(id)) return { code: 400, message: 'id tidak valid' };
  const dp = path.join(draftDir, `${id}.json`);
  const read = () => JSON.parse(fs.readFileSync(dp, 'utf8'));
  const write = d => { fs.writeFileSync(dp + '.tmp', JSON.stringify(d, null, 1), { mode: 0o640 }); fs.renameSync(dp + '.tmp', dp); };
  let d; try { d = read(); } catch { return { code: 404, message: 'draf tidak ada' }; }
  if (['sent', 'sending', 'unverified'].includes(d.status)) return { code: 409, message: `draf berstatus ${d.status}, tidak dikirim ulang` };
  const globalLock = path.join(dataDir, '.send.lock'), draftLock = path.join(draftDir, `${id}.lock`);
  if (!takeLock(globalLock, 5 * 60_000)) return { code: 429, message: 'ada pengiriman lain berjalan' };
  if (!takeLock(draftLock, 5 * 60_000)) { release(globalLock); return { code: 409, message: 'draf sedang diproses' }; }
  try {
    d = read(); // baca ulang di dalam kunci: proses lain bisa saja sudah mengirimnya
    if (['sent', 'sending', 'unverified'].includes(d.status)) return { code: 409, message: `draf berstatus ${d.status}, tidak dikirim ulang` };
    const trigger = resolveTarget(dataDir, allowed, d);
    const payload = buildPayload(d, text, trigger);
    d.draf_edited = payload.message;
    if (!sendEnabled()) {
      d.status = 'dry_run'; d.dry_run_payload = payload; write(d);
      log(`dry-run(${mode}) ${id}`);
      return { code: 200, message: 'DRY-RUN: tidak ada yang dikirim. Payload: ' + JSON.stringify(payload) };
    }
    // 'sending' ditulis SEBELUM request: crash atau klik ganda tidak boleh membuat kirim kedua.
    d.status = 'sending'; d.sending_at = new Date().toISOString(); d.send_mode = mode; write(d);
    const cred = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
    const token = await login(cred);
    const r = await post(token, payload);
    appendSent(dataDir, { id, mode, http: r.http, ok: r.ok, payload_len: payload.message.length, conversation_id: payload.conversation_id, reply_id: payload.reply_id });
    if (!r.ok) { d.status = 'failed'; d.sent_info = { http: r.http, body_keys: Object.keys(r.body || {}) }; write(d); return { code: 502, message: `Hashchat menolak (HTTP ${r.http}). Tidak ada pesan terkirim.` }; }
    const seen = await verify(dataDir, payload.conversation_id, payload.reply_id, d.sending_at);
    d.status = seen ? 'sent' : 'unverified';
    d.sent_info = { http: r.http, message_id: seen?.message_id || null, verified: !!seen, at: new Date().toISOString() };
    write(d);
    return { code: 200, message: seen ? `Terkirim dan terverifikasi (pesan ${seen.message_id}).` : 'HTTP sukses tetapi pesan belum terlihat di arsip. Cek Hashchat sebelum mencoba lagi.' };
  } catch (e) {
    try { const c = read(); if (c.status === 'sending') { c.status = 'failed'; c.sent_info = { error: String(e.message).slice(0, 200) }; write(c); } } catch {}
    return { code: 500, message: 'Gagal: ' + e.message };
  } finally { release(draftLock); release(globalLock); }
}

module.exports = { resolveTarget, buildPayload, login, post, verify, sendDraft, MAX_LEN };
