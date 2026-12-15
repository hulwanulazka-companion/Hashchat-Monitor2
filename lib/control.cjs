// Pengaturan agent. Sumber kebenaran tunggal: data/control.json, dibaca drafter dan web tiap dibutuhkan (tanpa restart).
// Gagal aman: file hilang/rusak = semua mati. Default semua mati; Rikku mengatur dari web.
// Semua nilai divalidasi di SERVER (batas, tipe, daftar putih); UI hanya cermin.
const fs = require('node:fs');
const path = require('node:path');

// Model yang boleh dipilih dari web, beserta level thinking yang SAH per model (dari `omp models --json`, 2026-12-15).
// Web tidak boleh menyuruh drafter memakai model sembarang; level di luar daftar model itu ditolak/diturunkan ke 'low'.
// Model NVIDIA berbiaya 0 (gratis) tetapi panggilannya tetap dibatasi gerbang frekuensi, dan keduanya menerima gambar.
const MODEL_THINKING = Object.freeze({
  'anthropic/claude-sonnet-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'anthropic/claude-haiku-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'anthropic/claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'nvidia/minimaxai/minimax-m3.1-flash': ['minimal', 'low', 'medium', 'high', 'xhigh'],
  'nvidia/stepfun-ai/step-5-preview': ['minimal', 'low', 'medium', 'high', 'xhigh']
});
// Catatan terukur 2026-12-15 pada prompt drafter nyata (kasus kasir hang): claude ±15 dtk; minimax-m3.1-flash ±280 dtk total uji;
// step-5-preview 3m17s per draf (thinking minimal pun sama) dan menyalin klaim hasil cek dari konteks. Batas waktu per model, bukan konstanta.
const MODEL_INFO = Object.freeze({
  'anthropic/claude-sonnet-5-5': { label: 'claude sonnet 5.5', timeout_s: 240, note: 'cepat (±15 dtk), berbayar' },
  'anthropic/claude-haiku-5-5': { label: 'claude haiku 5.5', timeout_s: 240, note: 'cepat dan murah' },
  'anthropic/claude-opus-4-6': { label: 'claude opus 4.6', timeout_s: 300, note: 'paling mahal' },
  'nvidia/minimaxai/minimax-m3.1-flash': { label: 'nvidia minimax m3.1 flash', timeout_s: 300, note: 'gratis; terukur menghasilkan draf sah' },
  'nvidia/stepfun-ai/step-5-preview': { label: 'nvidia step 5 preview', timeout_s: 600, note: 'gratis tetapi LAMBAT (±3 menit/draf) dan cenderung menyalin klaim dari konteks' }
});
const MODELS = Object.freeze(Object.keys(MODEL_THINKING));
const THINKING = Object.freeze([...new Set(Object.values(MODEL_THINKING).flat())]);
// Level yang sah untuk model itu; bila level lama tidak sah di model baru, turun ke 'low' (sah di semua model di atas).
const thinkingFor = (model, level) => (MODEL_THINKING[model] || MODEL_THINKING[Object.keys(MODEL_THINKING)[0]]).includes(level) ? level : 'low';

const DEFAULT = Object.freeze({
  auto_check: false,            // drafter membuat draf untuk pesan baru
  auto_reply: false,            // draf yang memenuhi syarat dikirim sendiri
  send_enabled: false,          // kirim nyata ke Hashchat; false = dry-run (tidak ada yang dikirim)
  auto_reply_groups: ['9753'],  // daftar putih auto reply; awalnya hanya grup uji Shifting Project
  auto_reply_per_hour: 5,       // batas kirim otomatis per jam
  check_groups: ['2670', '12435', '1128', '9753'],
  model: 'anthropic/claude-sonnet-5-5',
  thinking: 'low',
  max_daily_cost: 3,            // USD per hari (WIB)
  broadcast_mentions: 4,        // pesan yang menandai >= N orang roster dianggap pengumuman, bukan pemicu
  skip_answered: true,          // lewati pemicu yang sudah dijawab Azka (kecuali jawabannya hanya "sedang dicek")
  updated_at: null, updated_by: null
});

const file = dataDir => path.join(dataDir, 'control.json');
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const strList = (v, d) => (Array.isArray(v) ? v.map(String) : d);

function normalize(j) {
  const o = {
    auto_check: j.auto_check === true,
    send_enabled: j.send_enabled === true,
    auto_reply_groups: strList(j.auto_reply_groups, DEFAULT.auto_reply_groups),
    auto_reply_per_hour: clamp(j.auto_reply_per_hour, 1, 30, DEFAULT.auto_reply_per_hour),
    check_groups: strList(j.check_groups, DEFAULT.check_groups),
    model: MODELS.includes(j.model) ? j.model : DEFAULT.model,
    thinking: DEFAULT.thinking,
    max_daily_cost: clamp(j.max_daily_cost, 0.1, 20, DEFAULT.max_daily_cost),
    broadcast_mentions: Math.round(clamp(j.broadcast_mentions, 2, 12, DEFAULT.broadcast_mentions)),
    skip_answered: j.skip_answered !== false,
    updated_at: j.updated_at || null, updated_by: j.updated_by || null
  };
  o.thinking = thinkingFor(o.model, THINKING.includes(j.thinking) ? j.thinking : DEFAULT.thinking);
  // Aturan turunan: auto reply butuh auto cek DAN kirim nyata; tanpa salah satunya tidak boleh menyala sendirian.
  o.auto_reply = j.auto_reply === true && o.auto_check && o.send_enabled;
  return o;
}

function load(dataDir) {
  try { return normalize(JSON.parse(fs.readFileSync(file(dataDir), 'utf8'))); } catch { return { ...DEFAULT }; }
}

// Kunci yang boleh diubah dari web. Grup hanya boleh dipilih DARI `known` (allowlist collector), tidak bisa ditambah bebas.
function save(dataDir, patch, by, known = []) {
  const cur = load(dataDir);
  const next = { ...cur };
  for (const k of ['auto_check', 'auto_reply', 'send_enabled', 'skip_answered']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
  if (patch.auto_reply_per_hour != null) next.auto_reply_per_hour = clamp(patch.auto_reply_per_hour, 1, 30, cur.auto_reply_per_hour);
  if (patch.max_daily_cost != null) next.max_daily_cost = clamp(patch.max_daily_cost, 0.1, 20, cur.max_daily_cost);
  if (patch.broadcast_mentions != null) next.broadcast_mentions = Math.round(clamp(patch.broadcast_mentions, 2, 12, cur.broadcast_mentions));
  if (MODELS.includes(patch.model)) next.model = patch.model;
  if (patch.thinking != null && !(MODEL_THINKING[next.model] || []).includes(patch.thinking)) throw Object.assign(new Error(`thinking '${patch.thinking}' tidak sah untuk model ${next.model} (sah: ${(MODEL_THINKING[next.model] || []).join(', ')})`), { code: 'BAD_THINKING' });
  if (patch.thinking != null) next.thinking = patch.thinking;
  next.thinking = thinkingFor(next.model, next.thinking); // ganti model saja tanpa thinking: level lama diturunkan bila tak sah
  // Grup di luar allowlist collector = permintaan ditolak seluruhnya (bukan diterapkan separuh).
  const pick = v => { const l = [...new Set(v.map(String))]; const bad = l.filter(g => !known.includes(g)); if (bad.length) throw Object.assign(new Error(`grup tidak dikenal: ${bad.join(', ')}`), { code: 'BAD_GROUP' }); return l; };
  if (Array.isArray(patch.check_groups)) next.check_groups = pick(patch.check_groups);
  if (Array.isArray(patch.auto_reply_groups)) next.auto_reply_groups = pick(patch.auto_reply_groups);
  next.auto_reply_groups = next.auto_reply_groups.filter(g => next.check_groups.includes(g)); // auto reply hanya di grup yang diperiksa
  if (!next.auto_check) next.auto_reply = false;      // mematikan cek ikut mematikan balas otomatis
  if (!next.send_enabled) next.auto_reply = false;    // dan begitu pula mematikan kirim nyata
  next.updated_at = new Date().toISOString(); next.updated_by = by || 'web';
  const f = file(dataDir);
  fs.writeFileSync(f + '.tmp', JSON.stringify(next, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f);
  return load(dataDir);
}

// Jumlah kirim otomatis dalam 60 menit terakhir, dari audit sent.jsonl (sumber yang sama dengan bukti kirim).
function autoSentLastHour(dataDir, now = Date.now()) {
  let n = 0;
  try {
    for (const l of fs.readFileSync(path.join(dataDir, 'sent.jsonl'), 'utf8').split('\n')) {
      if (!l) continue;
      try { const r = JSON.parse(l); if (r.mode === 'auto' && r.ok && now - new Date(r.at).getTime() < 3600_000) n++; } catch {}
    }
  } catch {}
  return n;
}

// Boleh kirim otomatis? Mengembalikan {ok, reason}. Dipanggil drafter SEBELUM mengirim.
function canAutoReply(ctl, draft, dataDir) {
  if (!ctl.auto_check) return { ok: false, reason: 'auto cek mati' };
  if (!ctl.send_enabled) return { ok: false, reason: 'kirim nyata mati (dry-run)' };
  if (!ctl.auto_reply) return { ok: false, reason: 'auto reply mati' };
  if (!ctl.auto_reply_groups.includes(String(draft.conversation_id))) return { ok: false, reason: 'grup tidak ada di daftar putih auto reply' };
  if (draft.perlu_balasan === false) return { ok: false, reason: 'model menilai tidak perlu dibalas' };
  if (!String(draft.draf_balasan || '').trim()) return { ok: false, reason: 'draf kosong' };
  if (/^tinggi/i.test(String(draft.urgensi || ''))) return { ok: false, reason: 'urgensi tinggi: wajib ditinjau manusia' };
  if (autoSentLastHour(dataDir) >= ctl.auto_reply_per_hour) return { ok: false, reason: `batas ${ctl.auto_reply_per_hour}/jam tercapai` };
  return { ok: true, reason: '' };
}

module.exports = { load, save, canAutoReply, autoSentLastHour, DEFAULT, MODELS, THINKING, MODEL_THINKING, MODEL_INFO, thinkingFor };
