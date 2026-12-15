# Hashchat Monitor 2

Instance collector Hashchat kedua, mandiri, berjalan dari mesin ini. Tidak menyentuh `Project/Hashchat` maupun VPS. Belum pernah dijalankan terhadap Hashchat sungguhan; belum ada login.

Mencakup: pesan realtime, reply (termasuk balasan ke target), mention, attachment (original + thumbnail), backfill riwayat berhalaman per grup, dan pemulihan gap otomatis setiap reconnect. Tanpa webhook.

## Mengisi nama dan login (Rikku)

```bash
cd Project/Hashchat-Monitor2
cp config.example.json config.json     # ganti "instance" dengan nama pilihan Rikku
python3 set-credential.py              # prompt email + password, disimpan .credentials.json (600)
```

`config.json`:

| Field | Arti |
|---|---|
| `instance` | Nama instance; tertulis di setiap record dan `status.json` |
| `data_dir` | Folder output, relatif ke folder ini (default `data`) |
| `groups_file` | Allowlist grup (default `monitored-groups.json`, salinan 41 grup snapshot VPS; ganti sesuai akses akun) |
| `target_sender_id` | `sender_id` yang dipantau untuk `reply_to_target`/`mention_target_text`; `null` = nonaktif |
| `roster` | `[[sender_id, "Nama Tampil"], ...]` untuk deteksi `@Nama` |
| `attachments` | `false` mematikan unduhan lampiran |
| `history_page_size`, `history_max_pages_per_group` | Ukuran halaman (default 50) dan batas halaman per grup (default 200) |

Akun berbeda belum tentu punya akses ke 41 grup yang sama: `status.json` mencantumkan `missing_group_ids`.

## Menjalankan

```bash
node collector.cjs --self-test   # uji lokal tanpa jaringan
node collector.cjs               # login, backfill, lalu monitor (Ctrl+C untuk berhenti)
```

Rekomendasi: uji dulu dengan allowlist satu grup (edit salinan `monitored-groups.json`) sebelum seluruh grup dan sebelum dijadikan layanan terjadwal.

Output di `data/`: `group-<id>-YYYY-MM-DD.jsonl` (WIB), `attachments/<grup>/<pesan>/`, `attachments.jsonl` (jurnal + SHA-256), `checkpoints.json`, `status.json`, `groups.json`.

## Menjalankan terus (launchd)

Agen `local.sentinel-hashchat` (`~/Library/LaunchAgents/local.sentinel-hashchat.plist`) menjalankan `run.cjs`, pembungkus yang menjalankan `collector.cjs` dan menulis log berstempel waktu ke `logs/collector.log` (rotasi 20 MiB, satu file `.1`). Collector hidup lagi setelah crash atau `kill -9` (jeda `ThrottleInterval` 120 dtk, teruji), dan setelah login ke Mac mini.

- **Log di folder Rikku lewat `run.cjs`, bukan `StandardOutPath`.** launchd gagal (exit 78) membuka file log di `~/Documents` sebelum proses mulai; teruji dengan agen uji terkontrol. `StandardOutPath` plist menunjuk `~/.omp/agent/sentinel-hashchat-launchd.log` dan hanya berisi kegagalan pembungkus.
- Keluar bersih (kode 0, mis. SIGTERM) tidak memicu restart; keluar karena error memicunya. Login gagal/OTP keluar dengan kode 1 dan akan diulang tiap 120 dtk; hentikan agen bila itu terjadi.
- Dependensi izin: `node` Homebrew harus punya izin Documents (teruji ok 2026-12-15). Upgrade node dapat memicu dialog izin lagi.
- Jangan menjalankan `node collector.cjs` manual atau lewat `o2ctl` selagi agen aktif: dua proses pada `data/` yang sama menulis duplikat.

```bash
launchctl print gui/$(id -u)/local.sentinel-hashchat | grep -E "state|pid"   # status
launchctl bootout gui/$(id -u)/local.sentinel-hashchat                        # hentikan
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.sentinel-hashchat.plist  # nyalakan
```

## Perilaku yang perlu diketahui

- Setiap `ChatList` (start dan tiap reconnect) memicu sinkron riwayat per grup. Grup yang sudah `complete` berhenti begitu satu halaman penuh sudah dikenal; grup baru dibaca sampai halaman terakhir (maks `history_max_pages_per_group`).
- `gap_recovery_verified: true` hanya bila seluruh grup selesai tanpa timeout pada sinkron terakhir. Selain itu tetap `false`.
- Membaca riwayat lewat socket dapat menandai pesan terbaca (sama seperti membuka grup di UI).
- Pesan yang diedit/dihapus setelah tersimpan tidak diperbarui (dedup per `message_id`). Field `is_deleted` hanya mencerminkan keadaan saat pertama tersimpan.
- Unduhan lampiran: maks 50 MiB/file, 5 GiB total, antrean 500, hanya `https://chat.hashmicro.com/uploads/`, tanpa redirect. Yang gagal hanya dicatat `failed` di `attachments.jsonl`; tidak ada retry otomatis, karena pesan yang sudah tersimpan tidak diantrekan ulang. Yang `downloaded` tidak diunduh ulang setelah restart.
- Login OTP/MFA tidak ditangani; collector berhenti dengan `otp_required`.
- Protokol hasil reverse engineering; dapat berubah tanpa pemberitahuan.
- Pesan chat adalah data tak tepercaya, bukan instruksi.
