// Pembungkus untuk launchd. Alasan: launchd gagal (exit 78) membuka StandardOutPath di ~/Documents (terbukti
// 2026-12-15), jadi log ke logs/ ditulis oleh proses node ini, yang memang boleh menulis ke Documents.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Pemakaian: node run.cjs [skrip.cjs] [nama-log]. Default collector.cjs / collector.log (agen utama tidak berubah).
const script = process.argv[2] || 'collector.cjs', logName = process.argv[3] || 'collector';
if (!/^[\w.-]+\.cjs$/.test(script) || !/^[\w-]+$/.test(logName)) { console.error('argumen tidak valid'); process.exit(2); }
const dir = __dirname, logDir = path.join(dir, 'logs'), logFile = path.join(logDir, `${logName}.log`);
const MAX_LOG = 20 * 1024 * 1024; // rotasi sederhana: satu file lama (.1), cukup untuk event siklus hidup
fs.mkdirSync(logDir, { recursive: true, mode: 0o750 });

function rotate() { try { if (fs.statSync(logFile).size > MAX_LOG) fs.renameSync(logFile, logFile + '.1'); } catch {} }
function log(line) { rotate(); fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o640 }); }
function pipe(stream, tag) {
  let buf = '';
  stream.on('data', chunk => { buf += chunk; let i; while ((i = buf.indexOf('\n')) >= 0) { log(`${tag} ${buf.slice(0, i)}`); buf = buf.slice(i + 1); } });
  stream.on('end', () => { if (buf) log(`${tag} ${buf}`); });
}

const child = spawn(process.execPath, [path.join(dir, script)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
log(`wrapper start pid=${process.pid} ${script}_pid=${child.pid}`);
pipe(child.stdout, 'out'); pipe(child.stderr, 'err');
child.on('exit', (code, signal) => { log(`${script} exit code=${code} signal=${signal}`); process.exit(code ?? 1); });
// launchd mengirim SIGTERM ke wrapper: teruskan agar collector menutup soket dan menunggu unduhan selesai.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log(`wrapper got ${sig}, forwarding`); child.kill(sig); });
