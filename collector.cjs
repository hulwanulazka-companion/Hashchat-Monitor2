// Hashchat collector, instance mandiri: pesan + reply/mention + attachment + backfill berhalaman + pemulihan gap.
// Engine.IO v4 / Socket.IO subset hasil pengamatan frontend (bukan SDK penuh). Tanpa dependency npm.
const fs = require('node:fs');
const path = require('node:path');
const { decode, senderName, groupFileName } = require('./lib/protocol.cjs');
const { makeRelations } = require('./lib/relations.cjs');
const { extractAttachments, createDownloader } = require('./lib/attachments.cjs');

const base = 'https://chat.hashmicro.com';
const here = __dirname;
const cfg = JSON.parse(fs.readFileSync(process.env.HASHCHAT_CONFIG || path.join(here, 'config.json'), 'utf8'));
const instance = String(cfg.instance || 'monitor2');
const out = path.resolve(here, cfg.data_dir || 'data');
const groups = JSON.parse(fs.readFileSync(path.resolve(here, cfg.groups_file || 'monitored-groups.json'), 'utf8'));
const allowed = new Map(groups.map(g => [Number(g.conversation_id), g]));
const extractRelations = makeRelations({ targetId: cfg.target_sender_id ?? null, roster: cfg.roster || [] });
const PAGE = Number(cfg.history_page_size) || 50;
const MAX_PAGES = Number(cfg.history_max_pages_per_group) || 200;
const PAGE_TIMEOUT_MS = 20000;
const selfTest = process.argv.includes('--self-test');

if (!selfTest) fs.mkdirSync(out, { recursive: true, mode: 0o750 });
const statusFile = path.join(out, 'status.json');
const checkpointFile = path.join(out, 'checkpoints.json');
const state = { instance, phase: 'waiting_credentials', messages: 0, history_batches: 0, started_at: new Date().toISOString(), attachment_capture: cfg.attachments !== false, gap_recovery_verified: false };
const status = (extra = {}) => { Object.assign(state, extra); if (!selfTest) fs.writeFileSync(statusFile, JSON.stringify(state, null, 2)); };

// checkpoint per grup: {complete: backfill sampai pesan terlama selesai, newest_at: waktu pesan terbaru yang tersimpan}
const checkpoints = (() => { try { return JSON.parse(fs.readFileSync(checkpointFile, 'utf8')); } catch { return {}; } })();
const saveCheckpoints = () => fs.writeFileSync(checkpointFile, JSON.stringify(checkpoints, null, 2));

const seen = new Set(), senderIndex = new Map();
let socket, pingTimer, retryTimer, chatListTimer, stopped = false, attempts = 0, token = '', downloader = null;
let chatListReceived = false; // per koneksi; server kadang diam atau membalas dua kali (terbukti 2026-12-15)
const CHATLIST_RETRY_MS = 8000, CHATLIST_MAX_TRIES = 5;
const pending = new Map(); // conversation_id -> resolver halaman riwayat

function loadSeen() {
  for (const name of fs.readdirSync(out).filter(n => /^group-\d+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))) {
    for (const line of fs.readFileSync(path.join(out, name), 'utf8').split('\n')) {
      try { const m = JSON.parse(line); seen.add(`${m.conversation_id}:${m.message_id}`); senderIndex.set(`${m.conversation_id}:${m.message_id}`, m.sender_id); } catch {}
    }
  }
}

// Antre ulang lampiran dari pesan yang sudah tersimpan; downloader melewati yang sudah 'downloaded' di jurnal.
// Ini yang membuat lampiran gagal (mis. validasi URL lama) dicoba lagi setelah restart.
function resumeAttachments() {
  if (!downloader) return 0;
  const todo = [];
  for (const name of fs.readdirSync(out).filter(f => /^group-\d+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))) {
    for (const line of fs.readFileSync(path.join(out, name), 'utf8').split('\n')) {
      if (!line) continue;
      try { const m = JSON.parse(line); if (m.attachments?.length) todo.push({ conversation_id: m.conversation_id, message_id: m.message_id, attachments: m.attachments }); } catch {}
    }
  }
  // Jalan di latar belakang agar socket/monitor realtime tidak menunggu ribuan unduhan.
  void downloader.enqueueAll(todo).catch(() => status({ attachments_resume_error: true }));
  return todo.reduce((n, m) => n + m.attachments.length, 0);
}

function saveMessage(m, kind) {
  if (!m || !Number.isSafeInteger(Number(m.conversation_id)) || !m.message_id || m.message_type === 'date') return false;
  const cid = Number(m.conversation_id);
  if (!allowed.has(cid)) return false;
  const id = `${cid}:${m.message_id}`;
  if (seen.has(id)) return false;
  seen.add(id);
  const attachments = extractAttachments(m);
  const record = {
    source: 'hashchat', instance, event: kind, conversation_id: cid, group_name: allowed.get(cid).group_name,
    message_id: m.message_id, sender_id: m.senderId ?? m.senderData?.user_id ?? null, sender_name: senderName(m),
    text: m.message ?? null, message_type: m.message_type, sent_at: m.createdAt, received_at: new Date().toISOString(),
    is_deleted: Boolean(m.is_deleted ?? m.isDeleted ?? false), attachments
  };
  Object.assign(record, extractRelations(m, rid => senderIndex.get(`${cid}:${rid}`) ?? null));
  senderIndex.set(id, record.sender_id);
  if (senderIndex.size > 100000) senderIndex.delete(senderIndex.keys().next().value);
  // Tulis pesan dulu, lalu antre unduhan: gagal unduh tidak boleh menghilangkan pesan.
  fs.appendFileSync(path.join(out, groupFileName(cid, record.sent_at ? new Date(record.sent_at) : new Date())), JSON.stringify(record) + '\n', { mode: 0o640 });
  const cp = (checkpoints[cid] ||= {});
  if (record.sent_at && (!cp.newest_at || record.sent_at > cp.newest_at)) cp.newest_at = record.sent_at;
  if (downloader && attachments.length) downloader.enqueue({ conversation_id: cid, message_id: m.message_id, attachments });
  status({
    messages: state.messages + 1, metadata_version: 3,
    attachments_seen: (state.attachments_seen || 0) + attachments.length,
    reply_messages: (state.reply_messages || 0) + (record.reply_id ? 1 : 0),
    replies_to_target: (state.replies_to_target || 0) + (record.reply_to_target === true ? 1 : 0),
    unresolved_replies: (state.unresolved_replies || 0) + (record.reply_to_target === null && record.reply_id ? 1 : 0),
    explicit_mentions_target: (state.explicit_mentions_target || 0) + (record.mention_target_text ? 1 : 0)
  });
  return true;
}

const emit = (name, data) => { if (socket?.readyState === WebSocket.OPEN) socket.send('42' + JSON.stringify([name, data])); };

// Satu halaman riwayat; resolve dengan {rows, totalPages} atau null saat timeout (grup dilewati, dicoba ulang di putaran berikutnya).
function requestPage(cid, page) {
  return new Promise(resolve => {
    const timer = setTimeout(() => { pending.delete(cid); resolve(null); }, PAGE_TIMEOUT_MS);
    pending.set(cid, payload => { clearTimeout(timer); pending.delete(cid); resolve(payload); });
    emit('messageReceived', { conversation_id: cid, user_timezone: 'Asia/Jakarta', page, per_page_message: PAGE, show_internal_logs: false, lite_payload: false });
  });
}

// Backfill: halaman 1 = terbaru. Berhenti saat halaman habis, batas halaman, atau (grup yang sudah complete)
// saat satu halaman penuh sudah dikenal semua -> berarti gap sudah tertutup.
let syncing = false;
async function syncHistory(reason) {
  if (syncing) return; syncing = true;
  status({ phase: 'syncing_history', sync_reason: reason, sync_started_at: new Date().toISOString() });
  let incomplete = 0;
  try {
    for (const cid of allowed.keys()) {
      if (stopped || socket?.readyState !== WebSocket.OPEN) { incomplete++; break; }
      const cp = (checkpoints[cid] ||= {});
      let page = 1, ok = true;
      for (; page <= MAX_PAGES; page++) {
        const payload = await requestPage(cid, page);
        if (!payload) { ok = false; break; }
        const rows = (Array.isArray(payload.MessageList) ? payload.MessageList : []).filter(r => Number(r.conversation_id) === cid && r.message_type !== 'date');
        const fresh = rows.reduce((n, r) => n + (saveMessage(r, 'history') ? 1 : 0), 0);
        status({ history_batches: state.history_batches + 1 });
        const totalPages = Number(payload.totalPages) || page;
        if (page >= totalPages) { cp.complete = true; break; }
        if (cp.complete && rows.length && fresh === 0) break;
      }
      if (!ok || page > MAX_PAGES) incomplete++;
      cp.last_sync_at = new Date().toISOString(); cp.last_sync_ok = ok; saveCheckpoints();
    }
  } finally {
    syncing = false;
    status({ phase: stopped ? state.phase : 'monitoring', gap_recovery_verified: incomplete === 0, sync_incomplete_groups: incomplete, last_sync_finished_at: new Date().toISOString() });
  }
}

function finish(phase) {
  stopped = true; clearInterval(pingTimer); clearTimeout(retryTimer); clearInterval(chatListTimer);
  status({ phase, socket_connected: false, finished_at: new Date().toISOString() });
  socket?.close();
  Promise.resolve(downloader?.drain()).finally(() => process.exit());
}
process.on('SIGINT', () => finish('stopped_by_user'));
process.on('SIGTERM', () => finish('stopped_by_service'));
if (!selfTest) setInterval(() => { if (!stopped) status({ heartbeat_at: new Date().toISOString() }); }, 30000).unref();

function connect() {
  if (stopped) return;
  status({ phase: 'connecting_socket', socket_connected: false });
  socket = new WebSocket(base.replace('https:', 'wss:') + '/socket/?' + new URLSearchParams({ token, EIO: '4', transport: 'websocket' }));
  const handshakeTimer = setTimeout(() => { if (!state.socket_connected) socket.close(); }, 20000);
  socket.addEventListener('error', () => status({ phase: 'socket_error' }));
  socket.addEventListener('close', () => {
    clearTimeout(handshakeTimer); clearInterval(pingTimer); clearInterval(chatListTimer);
    for (const r of pending.values()) r(null);
    if (stopped) return;
    status({ phase: 'reconnecting', socket_connected: false, disconnected_at: new Date().toISOString(), gap_recovery_verified: false });
    retryTimer = setTimeout(connect, Math.min(1000 * 2 ** Math.min(attempts++, 5), 30000));
  });
  socket.addEventListener('message', event => {
    try {
      const frame = String(event.data);
      if (frame[0] === '0') { socket.send('40' + JSON.stringify({ sessionId: '' })); return; }
      if (frame[0] === '2') { socket.send('3' + frame.slice(1)); return; }
      if (frame.startsWith('40')) {
        clearTimeout(handshakeTimer); attempts = 0;
        status({ phase: 'listening', socket_connected: true, connected_at: new Date().toISOString() });
        pingTimer = setInterval(() => emit('__client_ping', Date.now()), 20000);
        chatListReceived = false;
        const askChatList = () => emit('ChatList', { usePagination: false, limit: 25, offset: 0, filter: 'all', forceRefresh: false, skipCache: false });
        askChatList();
        let tries = 1;
        clearInterval(chatListTimer);
        chatListTimer = setInterval(() => {
          if (chatListReceived || stopped) { clearInterval(chatListTimer); return; }
          if (tries >= CHATLIST_MAX_TRIES) { // tidak dibalas: sambung ulang, retry koneksi ada di handler 'close'
            clearInterval(chatListTimer); status({ phase: 'chatlist_unanswered', chatlist_tries: tries }); socket.close(); return;
          }
          tries++; status({ chatlist_tries: tries }); askChatList();
        }, CHATLIST_RETRY_MS);
        return;
      }
      if (frame.startsWith('44')) { finish('socket_auth_failed'); return; }
      if (!frame.startsWith('42')) return;
      const [name, raw] = JSON.parse(frame.slice(2));
      if (!['ChatList', 'messageReceived', 'errorMessage'].includes(name)) return;
      const payload = decode(raw);
      if (name === 'errorMessage') { status({ server_error: true }); return; }
      if (name === 'ChatList') {
        if (chatListReceived) return;
        chatListReceived = true; clearInterval(chatListTimer);
        const list = (payload.chatList || []).filter(g => g.is_group === true || g.is_group === 1).map(g => ({ conversation_id: g.conversation_id, group_name: g.group_name }));
        fs.writeFileSync(path.join(out, 'groups.json'), JSON.stringify(list, null, 2));
        const available = new Set(list.map(g => Number(g.conversation_id)));
        status({ group_count: list.length, chatlist_received: true, configured_group_count: allowed.size, available_group_count: groups.filter(g => available.has(Number(g.conversation_id))).length, missing_group_ids: groups.filter(g => !available.has(Number(g.conversation_id))).map(g => g.conversation_id) });
        void syncHistory(state.history_batches === 0 ? 'initial_backfill' : 'reconnect_gap_recovery');
        return;
      }
      if (Array.isArray(payload.MessageList)) {
        const cid = Number(payload.MessageList.find(r => r.conversation_id)?.conversation_id ?? payload.conversation_id);
        const waiter = pending.get(cid);
        if (waiter) waiter(payload); else payload.MessageList.forEach(r => saveMessage(r, 'history'));
      } else {
        saveMessage(payload, 'realtime'); status({ realtime_events: (state.realtime_events || 0) + 1 });
      }
    } catch { status({ phase: 'payload_decode_error' }); }
  });
}

async function run(credentials) {
  status({ phase: 'logging_in' });
  const response = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email_id: credentials.email, password: credentials.password }), signal: AbortSignal.timeout(20000) });
  credentials.password = '';
  const login = decode(await response.json());
  if (login.needsVerification) { status({ phase: 'otp_required' }); console.error('Login membutuhkan OTP; berhenti.'); process.exitCode = 1; return; }
  if (!response.ok || !login.success || !login.token) { status({ phase: 'login_failed', http_status: response.status }); console.error('Login gagal.'); process.exitCode = 1; return; }
  token = login.token;
  loadSeen();
  if (cfg.attachments !== false) downloader = createDownloader(out, () => token);
  status({ login_success: true, attachments_resumed: resumeAttachments() });
  connect();
}

if (selfTest) {
  const { key } = require('./lib/protocol.cjs');
  const crypto = require('node:crypto');
  const assert = require('node:assert');
  const iv = crypto.randomBytes(16), c = crypto.createCipheriv('aes-256-cbc', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify({ MessageList: [{ message: 'uji' }] })), c.final()]);
  assert.equal(decode({ encrypted: true, data: iv.toString('base64') + ':' + data.toString('base64') }).MessageList[0].message, 'uji');
  assert.equal(senderName({ senderData: { first_name: 'Ayu', last_name: 'Support' } }), 'Ayu Support');
  assert.equal(groupFileName(1594, new Date('2026-10-29T16:59:59.999Z')), 'group-1594-2026-10-29.jsonl');
  assert.equal(groupFileName(1594, new Date('2026-10-29T17:00:00.000Z')), 'group-1594-2026-10-30.jsonl');
  const rel = makeRelations({ targetId: 7, roster: [[7, 'Ayu Support'], [8, 'Budi']] });
  assert.equal(typeof rel, 'function');
  const r = rel({ message: 'tolong @Ayu Support cek ya', reply_id: 5, replyMessage: { message_id: 5, senderId: 7, message: 'x' } });
  assert.equal(r.reply_to_target, true); assert.equal(r.mention_target_text, true); assert.deepEqual(r.mentioned_roster_ids, [7]);
  assert.equal(rel({ message: 'halo', reply_id: 9 }).reply_to_target, null); // pengirim tidak diketahui -> null, bukan false
  const { extractAttachments: ex, approvedUrl } = require('./lib/attachments.cjs');
  assert.equal(ex({ message_type: 'image', url: '/uploads/a.png', thumbnail_url: '/uploads/t.png', fileName: 'a.png' }).length, 2);
  assert.equal(ex({ message_type: 'text', url: '/uploads/a.png' }).length, 0);
  assert.throws(() => approvedUrl('https://evil.example/uploads/a.png'));
  assert.throws(() => approvedUrl('/etc/passwd'));
  console.log('Self-test: dekripsi, nama file WIB, reply/mention, attachment: OK');
} else {
  const credentialPath = process.env.CREDENTIALS_DIRECTORY ? path.join(process.env.CREDENTIALS_DIRECTORY, 'hashchat.json') : path.resolve(here, process.env.HASHCHAT_CREDENTIAL_FILE || cfg.credential_file || '.credentials.json');
  let credentials;
  try {
    credentials = JSON.parse(fs.readFileSync(credentialPath, 'utf8'));
    if (!credentials.email || !credentials.password) throw Error('credential_format');
  } catch { status({ phase: 'credential_read_failed' }); console.error('Credential tidak terbaca/tidak valid. Jalankan: python3 set-credential.py'); process.exit(1); }
  run(credentials).catch(() => { status({ phase: 'request_failed' }); process.exitCode = 1; console.error('Request gagal; detail sensitif dihilangkan.'); });
}
