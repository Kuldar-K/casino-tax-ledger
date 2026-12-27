// Deterministic fixture generator for Casino Tax Ledger tests.
// Produces: 50,000-bet archive as .json, .json.gz, .zip (deflate), .zip (stored),
// .zip of .json.gz entries, plus Rainbet-style CSV, a header-less generic CSV,
// and expected.json with reference counts computed independently of the engine.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');
fs.mkdirSync(DATA, { recursive: true });

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(50123);
const GAMES = ['Dice', 'Plinko', 'Limbo', 'Keno', 'Mines', 'Crash', 'Sweet Bonanza', 'Gates of Olympus', 'Sugar Rush', 'Big Bass Bonanza', 'Chaos Crew', 'Sugar Rush 1000'];

const TARGET = 50000;
const currencies = [
  { code: 'USDT', weight: 0.55, wager: () => +(0.2 + rnd() * 12).toFixed(2) },
  { code: 'BTC', weight: 0.20, wager: () => +(0.0001 + rnd() * 0.002).toFixed(6) },
  { code: 'SC', weight: 0.15, wager: () => +(0.1 + rnd() * 2).toFixed(2) },
  { code: 'GC', weight: 0.10, wager: () => 100 * (1 + Math.floor(rnd() * 20)) }
];

// 2025 + 2026 timeline in ms
const T0 = Date.UTC(2025, 0, 5, 9, 0, 0);
const T1 = Date.UTC(2026, 11, 20, 22, 0, 0);

const bets = [];
let seq = 0;
function pickCurrency() {
  let r = rnd(), acc = 0;
  for (const c of currencies) { acc += c.weight; if (r <= acc) return c; }
  return currencies[0];
}
function outcome(wager) {
  const r = rnd();
  if (r < 0.62) return 0;
  if (r < 0.93) return +(wager * (0.2 + rnd() * 2.4)).toFixed(6);
  if (r < 0.995) return +(wager * (3 + rnd() * 15)).toFixed(6);
  return +(wager * (20 + rnd() * 120)).toFixed(6);
}

// generate in session clusters per currency so session logic is exercised
const curCounters = { USDT: 0, BTC: 0, SC: 0, GC: 0 };
let tsCursor = T0;
while (bets.length < TARGET - 40) {
  const cur = pickCurrency();
  if (curCounters[cur.code]++ % 3 === 0) tsCursor = T0 + Math.floor(rnd() * (T1 - T0));
  const nBets = 8 + Math.floor(rnd() * 34);
  let ts = tsCursor;
  for (let i = 0; i < nBets && bets.length < TARGET - 40; i++) {
    ts += 1500 + Math.floor(rnd() * 70000); // 1.5–71.5 s; sometimes crosses the session gap
    const wager = cur.wager();
    seq++;
    bets.push({
      id: 'bet-' + cur.code.toLowerCase() + '-' + seq,
      store_id: 'store-' + (seq % 7),
      user_id: 'user-synthetic',
      data: {
        id: 'bet-' + cur.code.toLowerCase() + '-' + seq,
        gameName: GAMES[Math.floor(rnd() * GAMES.length)],
        amount: wager,
        payout: outcome(wager),
        createdAt: new Date(ts).toISOString(),
        currency: cur.code
      }
    });
  }
}
// duplicates: reuse 2,000 existing records verbatim
for (let i = 0; i < 2000; i++) bets.push(bets[Math.floor(rnd() * bets.length)]);
// malformed rows the parser must skip
bets.push({ id: 'bad-1', data: { amount: 'abc', payout: 1, createdAt: new Date(T0).toISOString(), currency: 'USDT', gameName: 'Dice' } });
bets.push({ id: 'bad-2', data: { amount: 1, payout: 1, createdAt: 'not-a-date', currency: 'USDT', gameName: 'Dice' } });
bets.push({ id: 'bad-3', data: { amount: -5, payout: 0, createdAt: new Date(T0).toISOString(), currency: 'USDT', gameName: 'Dice' } });
for (let i = 0; i < 37; i++) bets.push(bets[Math.floor(rnd() * bets.length)]);

const json = JSON.stringify(bets);
fs.writeFileSync(path.join(DATA, 'archive_full.json'), json);
fs.writeFileSync(path.join(DATA, 'archive_full.json.gz'), zlib.gzipSync(Buffer.from(json), { level: 9 }));

/* ---------------- reference expectation (independent of the engine) ---------------- */
const seen = new Set();
const uniq = [];
let dupes = 0, badRef = 0;
for (const b of bets) {
  const d = b.data || b;
  const ts = Date.parse(d.createdAt);
  const wager = Number(d.amount);
  if (!Number.isFinite(ts) || !Number.isFinite(wager) || wager < 0) { badRef++; continue; }
  const id = String(d.id ?? b.id);
  if (seen.has(id)) { dupes++; continue; }
  seen.add(id);
  uniq.push({ id, ts, currency: String(d.currency).toUpperCase(), wager, payout: Number.isFinite(Number(d.payout)) ? Number(d.payout) : 0, year: new Date(ts).getUTCFullYear() });
}
const ref = { totalRows: bets.length, unique: uniq.length, duplicates: dupes, invalid: badRef, byCurrency: {}, byYearCurrency: {} };
for (const b of uniq) {
  ref.byCurrency[b.currency] = (ref.byCurrency[b.currency] || 0) + 1;
  const k = b.year + '|' + b.currency;
  const o = ref.byYearCurrency[k] || (ref.byYearCurrency[k] = { bets: 0, wagered: 0, payouts: 0, net: 0 });
  o.bets++; o.wagered += b.wager; o.payouts += b.payout; o.net += b.payout - b.wager;
}
for (const k of Object.keys(ref.byYearCurrency)) {
  const o = ref.byYearCurrency[k];
  o.wagered = +o.wagered.toFixed(8); o.payouts = +o.payouts.toFixed(8); o.net = +o.net.toFixed(8);
}
fs.writeFileSync(path.join(DATA, 'expected.json'), JSON.stringify(ref, null, 2));

/* ---------------- minimal ZIP writer ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function makeZip(entries) { // entries: [{name, data:Buffer, method:0|8}]
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const method = e.method === 0 ? 0 : 8;
    const comp = method === 0 ? e.data : zlib.deflateRawSync(e.data, { level: 6 });
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

// 60 daily files split by index; every 5th file is also emitted as .json.gz inside the mixed zip
const DAYS = 60;
const per = Math.ceil(bets.length / DAYS);
const dayJsons = [];
for (let d = 0; d < DAYS; d++) dayJsons.push(Buffer.from(JSON.stringify(bets.slice(d * per, (d + 1) * per))));
const zipDeflate = makeZip(dayJsons.map((b, i) => ({ name: `archive/day-${String(i + 1).padStart(2, '0')}.json`, data: b, method: 8 })));
fs.writeFileSync(path.join(DATA, 'archive_deflate.zip'), zipDeflate);
const zipStored = makeZip(dayJsons.map((b, i) => ({ name: `day-${String(i + 1).padStart(2, '0')}.json`, data: b, method: 0 })));
fs.writeFileSync(path.join(DATA, 'archive_stored.zip'), zipStored);
const zipNested = makeZip(dayJsons.slice(0, 12).map((b, i) => ({ name: `nested/day-${i + 1}.json.gz`, data: zlib.gzipSync(b), method: i % 2 })));
fs.writeFileSync(path.join(DATA, 'archive_nested_gz.zip'), zipNested);

// Rainbet-style CSV (headers the mapper should auto-detect)
const csvRows = [['Bet ID', 'Date', 'Game', 'Currency', 'Bet Amount', 'Payout']];
for (let i = 1; i <= 600; i++) {
  const w = +(0.5 + rnd() * 5).toFixed(2);
  const p = rnd() < 0.6 ? 0 : +(w * (0.5 + rnd() * 4)).toFixed(2);
  const ts = new Date(T0 + Math.floor(rnd() * (T1 - T0))).toISOString().replace('T', ' ').slice(0, 19);
  csvRows.push(['R-' + i, ts, GAMES[i % GAMES.length], i % 7 === 0 ? 'BTC' : 'USDT', String(w), String(p)]);
}
fs.writeFileSync(path.join(DATA, 'rainbet_style.csv'), csvRows.map(r => r.join(',')).join('\r\n') + '\r\n');

// generic CSV with opaque headers (forces the column mapper)
const gRows = [['when', 'what', 'how much in', 'how much out', 'coin', 'ref']];
for (let i = 1; i <= 120; i++) {
  const w = +(1 + rnd() * 9).toFixed(2);
  gRows.push([new Date(T0 + i * 86400000).toISOString().slice(0, 10), 'Plinko', String(w), String(rnd() < 0.55 ? 0 : +(w * 2).toFixed(2)), 'USDT', 'G-' + i]);
}
fs.writeFileSync(path.join(DATA, 'opaque_headers.csv'), gRows.map(r => r.join(',')).join('\n') + '\n');

console.log(JSON.stringify({
  rows: bets.length, unique: ref.unique, duplicates: ref.duplicates, invalid: ref.invalid, byCurrency: ref.byCurrency,
  files: fs.readdirSync(DATA).map(f => f + ' ' + (fs.statSync(path.join(DATA, f)).size / 1024).toFixed(1) + 'KB')
}, null, 2));
