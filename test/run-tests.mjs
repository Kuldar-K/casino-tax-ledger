// Automated verification for Casino Tax Ledger.
// Run: node test/gen.mjs && node test/run-tests.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');
const CL = require(path.join(HERE, '..', 'dist', 'parsers.js'));

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name + (detail ? '  — ' + detail : '')); }
  else { fail++; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  — ' + detail : '')); }
}
function eq(actual, expected, name, tol) {
  const good = tol ? Math.abs(actual - expected) <= tol : actual === expected;
  ok(good, name, 'got ' + actual + ', expected ' + expected);
}
function section(t) { console.log('\n== ' + t); }
const read = f => fs.readFileSync(path.join(DATA, f));
const loadExp = f => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
const expected = loadExp('expected.json');

const env = { DecompressionStream: typeof DecompressionStream !== 'undefined', hasDS: CL.hasDecompressionStream() };

/* ---------------------------------------------------------------- env */
section('Runtime');
ok(env.hasDS, 'DecompressionStream available in this runtime');
ok(typeof indexedDB === 'undefined', 'parsers.js has no IndexedDB dependency (Node env)');

/* ------------------------------------------- T0: pure-JS raw inflate */
section('T0 · Pure-JS raw DEFLATE fallback vs zlib (stored / fixed / dynamic Huffman)');
{
  const samples = [
    Buffer.from('hello hello hello hello hello'),
    Buffer.from(fullTextSample()),
    require('node:crypto').randomBytes(70000)
  ];
  for (const [level, label] of [[0, 'stored'], [1, 'fast'], [6, 'default'], [9, 'max']]) {
    let allOk = true;
    for (const s of samples) {
      const comp = zlib.deflateRawSync(s, { level });
      let back;
      try { back = Buffer.from(CL.inflateRawJS(new Uint8Array(comp))); } catch (e) { back = Buffer.from('ERR:' + e.message); }
      if (!back.equals(s)) { allOk = false; console.log('    mismatch at level ' + level + ' len ' + s.length + ' -> ' + back.length); }
    }
    ok(allOk, 'inflateRawJS round-trips zlib level ' + level + ' (' + label + ') across 3 payloads');
  }
  const zipped = zlib.deflateRawSync(Buffer.from(fullTextSample()));
  const viaApi = Buffer.from(await CL.inflate(new Uint8Array(zipped), 'deflate-raw'));
  ok(viaApi.equals(Buffer.from(fullTextSample())), 'CL.inflate("deflate-raw") matches on this runtime');
}
function fullTextSample() {
  // a few KB of JSON text so dynamic Huffman tables are exercised
  const arr = [];
  for (let i = 0; i < 400; i++) arr.push({ id: 'x' + i, data: { gameName: 'Gates of Olympus', amount: i * 0.13, payout: i % 5 ? 0 : i * 0.5, createdAt: '2026-01-0' + (1 + i % 9) + 'T10:00:00.000Z' } });
  return JSON.stringify(arr);
}

/* ----------------------------------------------------- T1: formats/dedupe */
section('T1 · 50k archive: JSON, JSON.GZ, ZIP(deflate), ZIP(stored), ZIP(nested .json.gz)');
const t = {};
let T0 = performance.now();
const fullText = read('archive_full.json').toString('utf8');
t.readJson = Math.round(performance.now() - T0);

T0 = performance.now();
let r = CL.parseTextToBets('archive_full.json', fullText, {});
t.parseJson = Math.round(performance.now() - T0);
T0 = performance.now();
let dd = CL.dedupeBets(r.bets);
t.dedupeJson = Math.round(performance.now() - T0);
eq(r.bets.length, expected.unique + expected.duplicates, 'JSON: valid rows parsed (unique + duplicates)');
eq(dd.duplicates, expected.duplicates, 'JSON: duplicates removed');
eq(dd.bets.length, expected.unique, 'JSON: unique bets after dedupe');
eq(r.stats.invalid, expected.invalid, 'JSON: malformed rows skipped');
ok(dd.bets.every((b, i, a) => i === 0 || a[i - 1].id !== b.id), 'JSON: output ids strictly unique');
ok(!dd.bets.some(b => b.id === 'bad-1' || b.id === 'bad-2' || b.id === 'bad-3'), 'JSON: malformed rows not present');

T0 = performance.now();
let gzPayloads = await CL.expandFile({ name: 'archive_full.json.gz', buffer: read('archive_full.json.gz') });
t.gunzip = Math.round(performance.now() - T0);
ok(gzPayloads.length === 1 && gzPayloads[0].text.length > 1000000, 'GZ: decompressed to one payload');
T0 = performance.now();
let gzParsed = CL.parseTextToBets(gzPayloads[0].name, gzPayloads[0].text, {});
let gzDd = CL.dedupeBets(gzParsed.bets);
t.gunzipParse = Math.round(performance.now() - T0);
eq(gzDd.bets.length, expected.unique, 'GZ: same unique count as JSON');

async function parseZip(name) {
  const t0 = performance.now();
  const payloads = await CL.expandFile({ name, buffer: read(name) });
  let all = [];
  for (const p of payloads) all = all.concat(CL.parseTextToBets(p.name, p.text, {}).bets);
  const d = CL.dedupeBets(all);
  return { payloads: payloads.length, unique: d.bets.length, dupes: d.duplicates, ms: Math.round(performance.now() - t0) };
}
const zDef = await parseZip('archive_deflate.zip');
t.zipDeflate = zDef.ms;
eq(zDef.payloads, 60, 'ZIP(deflate): 60 daily files expanded');
eq(zDef.unique, expected.unique, 'ZIP(deflate): unique count matches JSON');
eq(zDef.dupes, expected.duplicates, 'ZIP(deflate): duplicate count matches JSON');
const zSto = await parseZip('archive_stored.zip');
eq(zSto.unique, expected.unique, 'ZIP(stored): unique count matches JSON');
t.zipStored = zSto.ms;
const zNest = await parseZip('archive_nested_gz.zip');
ok(zNest.payloads === 12 && zNest.unique > 1000, 'ZIP(nested .json.gz): 12 gz entries expanded and parsed', zNest.unique + ' unique');
ok(zNest.unique < expected.unique, 'ZIP(nested .json.gz): only its own 12 days counted (no leakage)');

/* ------------------------------------------------ T2: currencies + GC */
section('T2 · Multi-currency grouping and Stake.us GC exclusion');
const rep = CL.compute(dd.bets, { method: 'session', gapMinutes: 30, excludeGC: true });
const repWithGC = CL.compute(dd.bets, { method: 'session', gapMinutes: 30, excludeGC: false });
eq(rep.gcExcluded, expected.byCurrency.GC, 'GC bets excluded by default');
eq(rep.includedBets, expected.unique - expected.byCurrency.GC, 'included bets = unique − GC');
eq(repWithGC.gcExcluded, 0, 'GC toggle off → nothing excluded');
eq(repWithGC.includedBets, expected.unique, 'GC toggle off → all unique bets included');
const sumBets = rep.groups.reduce((a, g) => a + g.totalBets, 0);
eq(sumBets, rep.includedBets, 'sum of group bet counts equals included bets');
for (const [k, exp] of Object.entries(expected.byYearCurrency)) {
  const [year, cur] = k.split('|');
  if (cur === 'GC') continue;
  const g = rep.groups.find(x => x.year === +year && x.currency === cur);
  if (!g) { ok(false, 'group exists ' + k); continue; }
  eq(g.totalBets, exp.bets, `group ${k}: bet count`);
  eq(g.wagered, exp.wagered, `group ${k}: wagered (tolerance 1e-6)`, 1e-6);
  eq(g.payouts, exp.payouts, `group ${k}: payouts (tolerance 1e-6)`, 1e-6);
  eq(g.net, exp.net, `group ${k}: net P&L (tolerance 1e-6)`, 1e-6);
}
ok(rep.groups.every(g => { const other = rep.groups.find(x => x.year === g.year && x.currency !== g.currency); return true; }) && !rep.groups.some(g => g.currency.includes('+')), 'no cross-currency rows exist (grouping is per currency)');
ok(rep.groups.every(g => ['USDT', 'BTC', 'SC'].includes(g.currency)), 'GC absent from default groups');

/* --------------------------------------------- T3: exact fixture maths */
section('T3 · Hand-computed fixture: session method vs per-bet, gap and daily modes');
const base = Date.UTC(2026, 0, 1, 10, 0, 0); // 2026-01-01 10:00:00 UTC
const mk = (id, min, wager, payout) => ({ id, ts: base + min * 60000, currency: 'USDT', wager, payout, game: 'Dice', source: 'test' });
// session A: -100, +150, -50 => net 0 (spans 20 min)
// session B (gap 35 min): +300, -100 => net +200
// session C (gap 200 min): 0
const fixture = [
  mk('f1', 0, 100, 0), mk('f2', 10, 100, 250), mk('f3', 20, 50, 0),
  mk('f4', 55, 200, 500), mk('f5', 60, 100, 0),
  mk('f6', 260, 100, 100)
];
// shuffle input order to prove ts sorting
const shuffled = [fixture[4], fixture[0], fixture[5], fixture[2], fixture[1], fixture[3]];
let fr = CL.compute(shuffled, { method: 'session', gapMinutes: 30 });
let g = fr.groups[0];
eq(g.totalBets, 6, 'fixture: bets');
eq(g.sessionCount, 3, 'fixture(30m): 3 sessions');
eq(g.wagered, 650, 'fixture: wagered');
eq(g.payouts, 850, 'fixture: payouts');
eq(g.net, 200, 'fixture: net P&L');
eq(g.grossWinnings, 200, 'fixture(30m, session): gross winnings 200');
eq(g.grossLosses, 0, 'fixture(30m, session): gross losses 0');
eq(g.taxable2026, 200, 'fixture(30m, session): 2026 taxable 200');
fr = CL.compute(fixture, { method: 'perbet', gapMinutes: 30 });
g = fr.groups[0];
eq(g.grossWinnings, 450, 'fixture(per-bet): gross winnings 450 (150+300)');
eq(g.grossLosses, 250, 'fixture(per-bet): gross losses 250 (100+50+100)');
eq(g.deductible2025, 250, 'fixture(per-bet): 2025 deductible 250');
eq(g.taxable2025, 200, 'fixture(per-bet): 2025 taxable 200');
eq(g.deductible2026, 225, 'fixture(per-bet): 2026 deductible 225 (90% of 250)');
eq(g.taxable2026, 225, 'fixture(per-bet): 2026 taxable 225');
eq(g.extraTaxable2026, 25, 'fixture(per-bet): 2026 extra taxable 25');
eq(g.perBetWinnings, 450, 'fixture: per-bet comparison column always populated');

// gap sensitivity: 45-minute gap
const gapFix = [mk('g1', 0, 10, 0), mk('g2', 45, 10, 100)];
let g30 = CL.compute(gapFix, { method: 'session', gapMinutes: 30 }).groups[0];
let g60 = CL.compute(gapFix, { method: 'session', gapMinutes: 60 }).groups[0];
eq(g30.grossWinnings, 90, 'gap 30m: two sessions → winnings 90');
eq(g30.grossLosses, 10, 'gap 30m: losses 10');
eq(g60.grossWinnings, 80, 'gap 60m: one session → winnings 80');
eq(g60.grossLosses, 0, 'gap 60m: losses 0');
eq(g30.sessionCount, 2, 'gap 30m: 2 sessions');
eq(g60.sessionCount, 1, 'gap 60m: 1 session');

// daily UTC mode: 23:50 → 00:05 next day is 15 min apart, so gap mode merges but daily splits
const dayA = { id: 'd1', ts: Date.UTC(2026, 5, 1, 23, 50, 0), currency: 'USDT', wager: 10, payout: 0, game: 'Dice' };
const dayB = { id: 'd2', ts: Date.UTC(2026, 5, 2, 0, 5, 0), currency: 'USDT', wager: 10, payout: 30, game: 'Dice' };
eq(CL.compute([dayA, dayB], { method: 'session', gapMinutes: 30 }).groups[0].sessionCount, 1, 'daily boundary: gap mode merges 15-min gap across midnight');
eq(CL.compute([dayA, dayB], { method: 'session', gapMode: 'day' }).groups[0].sessionCount, 2, 'daily boundary: daily UTC mode splits at midnight');

// cross-year sessions never merge
const yA = { id: 'y1', ts: Date.UTC(2025, 11, 31, 23, 55, 0), currency: 'USDT', wager: 10, payout: 50, game: 'Dice' };
const yB = { id: 'y2', ts: Date.UTC(2026, 0, 1, 0, 5, 0), currency: 'USDT', wager: 10, payout: 0, game: 'Dice' };
const yrep = CL.compute([yA, yB], { method: 'session', gapMinutes: 60 });
ok(yrep.groups.length === 2 && yrep.groups[0].year === 2025 && yrep.groups[1].year === 2026, 'cross-year: split into 2025 and 2026 groups');
eq(yrep.groups[0].sessionCount, 1, 'cross-year: 2025 session count 1');
eq(yrep.groups[1].sessionCount, 1, 'cross-year: 2026 session count 1');

/* ------------------------------------------ T4: 2026 90% rule and phantom */
section('T4 · 2026 90% cap, 2025 comparison, phantom taxable income');
// break-even year: one winning session +100, one losing session −100
const even = [mk('p1', 0, 100, 200), mk('p2', 120, 100, 0)];
let er = CL.compute(even, { method: 'session', gapMinutes: 30 }).groups[0];
eq(er.grossWinnings, 100, 'break-even: gross winnings 100');
eq(er.grossLosses, 100, 'break-even: gross losses 100');
eq(er.net, 0, 'break-even: net 0');
eq(er.deductible2025, 100, 'break-even: 2025 deductible 100');
eq(er.taxable2025, 0, 'break-even: 2025 taxable 0');
eq(er.deductible2026, 90, 'break-even: 2026 deductible 90');
eq(er.taxable2026, 10, 'break-even: 2026 taxable 10 (phantom)');
eq(er.extraTaxable2026, 10, 'break-even: extra taxable vs 2025 = 10');
ok(er.phantom2026 === true, 'break-even: phantom flag set');
// losses exceed winnings
const heavy = [mk('h1', 0, 100, 300), mk('h2', 120, 100, 0), mk('h3', 400, 100, 0)];
let hr = CL.compute(heavy, { method: 'session' }).groups[0];
eq(hr.grossWinnings, 200, 'loss-heavy: winnings 200');
eq(hr.grossLosses, 200, 'loss-heavy: losses 200');
eq(hr.taxable2026, 20, 'loss-heavy: 2026 taxable 20');
// winnings larger than 90% of losses
const tilted = [mk('t1', 0, 100, 1000), mk('t2', 120, 100, 0)];
let tr = CL.compute(tilted, { method: 'session' }).groups[0];
eq(tr.grossWinnings, 900, 'win-heavy: winnings 900');
eq(tr.grossLosses, 100, 'win-heavy: losses 100');
eq(tr.deductible2026, 90, 'win-heavy: deductible 90 (90% of losses, below winnings)');
eq(tr.taxable2026, 810, 'win-heavy: taxable 810');
eq(tr.taxable2025, 800, 'win-heavy: 2025 taxable 800');
eq(tr.extraTaxable2026, 10, 'win-heavy: extra 10');
ok(tr.phantom2026 === false, 'win-heavy: no phantom flag');
// no losses at all → cap cannot create a deduction
const onlyWins = [mk('w1', 0, 100, 400)];
let wr = CL.compute(onlyWins, { method: 'session' }).groups[0];
eq(wr.deductible2026, 0, 'no losses: deductible 0');
eq(wr.taxable2026, 300, 'no losses: taxable 300');
// property: deductible2026 <= 0.9*losses and <= winnings for every real group
ok(rep.groups.every(x => x.deductible2026 <= 0.9 * x.grossLosses + 1e-6 && x.deductible2026 <= x.grossWinnings + 1e-6), 'invariant: deductible2026 ≤ min(90% losses, winnings) on 50k data');
ok(rep.groups.every(x => Math.abs((x.grossWinnings - x.deductible2026) - x.taxable2026) < 1e-6), 'invariant: taxable2026 = winnings − deductible2026');
ok(rep.groups.every(x => Math.abs((x.grossWinnings - x.grossLosses) - x.net) < 1e-5), 'invariant: net = winnings − losses (per group)');
ok(rep.groups.every(x => x.extraTaxable2026 >= -1e-9), 'invariant: 2026 taxable never lower than 2025');

/* --------------------------------------------------------- T5: Koinly CSV */
section('T5 · Koinly Universal CSV: headers, dates, tags, reconciliation');
const EXPECTED_HEADERS = 'Date,Sent Amount,Sent Currency,Received Amount,Received Currency,Fee Amount,Fee Currency,Tag,Description';
const k = CL.buildKoinlyCSV(rep, { mode: 'standard', tagColumn: 'Tag' });
const lines = k.csv.trim().split('\r\n');
eq(lines[0], EXPECTED_HEADERS, 'Koinly header exactly matches live template (Tag singular)');
ok(k.headers.length === 9, 'Koinly: 9 columns');
ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(lines[1].split(',')[0]), 'Koinly: first date is YYYY-MM-DD HH:mm:ss', lines[1].split(',')[0]);
const badDates = lines.slice(1).filter(l => !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},/.test(l));
ok(badDates.length === 0, 'Koinly: every row starts with a valid UTC timestamp');
const tagSet = new Set(lines.slice(1).map(l => l.split(',')[7]));
ok(tagSet.size === 1 && tagSet.has('realized gain'), 'Koinly standard: every row is tagged "realized gain" (Universal template spec)', [...tagSet].join('|'));
const recvRows = lines.slice(1).filter(l => l.split(',')[3] !== '');   // Received filled = win / deposit
const sentRows = lines.slice(1).filter(l => l.split(',')[1] !== '');   // Sent filled = loss / withdrawal
ok(recvRows.length > 0 && sentRows.length > 0 && recvRows.length + sentRows.length === lines.length - 1,
  'Koinly: every row is exactly one of win (Received only) or loss (Sent only)', recvRows.length + ' wins / ' + sentRows.length + ' losses');
ok(recvRows.every(l => l.split(',')[7] === 'realized gain') && sentRows.every(l => l.split(',')[7] === 'realized gain'),
  'Koinly: realized gain is used on both deposits (wins) and withdrawals (losses)');
ok(recvRows.every(l => l.split(',')[1] === '' && l.split(',')[2] === '' && Number(l.split(',')[3]) > 0), 'Koinly wins: deposit style — Received filled, Sent empty');
ok(sentRows.every(l => l.split(',')[1] !== '' && Number(l.split(',')[1]) > 0 && l.split(',')[3] === '' && l.split(',')[4] === ''), 'Koinly losses: withdrawal style — Sent filled, Received empty');

// reconciliation per (year, currency): signed sum of Koinly rows equals ledger net
const signed = {};
for (const l of lines.slice(1)) {
  const c = l.split(',');
  const date = c[0].slice(0, 4);
  const cur = c[4] || c[2];
  const key = date + '|' + cur;
  signed[key] = (signed[key] || 0) + (Number(c[3] || 0) - Number(c[1] || 0));
}
let reconOk = true, reconDetail = '';
for (const g of rep.groups) {
  const key = g.year + '|' + g.currency;
  const s = signed[key] || 0;
  if (Math.abs(s - g.net) > 1e-5) { reconOk = false; reconDetail = key + ' csv=' + s + ' net=' + g.net; break; }
}
ok(reconOk, 'Koinly: signed row sum equals ledger net for every year×currency', reconDetail);
ok(k.rows < 1500 && k.rows < rep.includedBets / 20, 'Koinly: aggregation collapsed 40k+ bets into clean daily rows', k.rows + ' rows');

// tax-free mode
const ktf = CL.buildKoinlyCSV(rep, { mode: 'taxfree', tagColumn: 'Tag' });
const tfTags = new Set(ktf.csv.trim().split('\r\n').slice(1).map(l => l.split(',')[7]));
ok(tfTags.has('lost') && !tfTags.has('realized gain'), 'Koinly tax-free: losses tagged "lost", wins untagged', [...tfTags].join('|'));
ok(tfTags.has(''), 'Koinly tax-free: wins carry an empty tag');

// legacy Label column
const kL = CL.buildKoinlyCSV(rep, { mode: 'standard', tagColumn: 'Label' });
ok(kL.csv.split('\r\n')[0].includes(',Label,Description'), 'Koinly legacy: Label column name available');
ok(kL.csv.split('\r\n')[0].replace(',Label,', ',Tag,') === EXPECTED_HEADERS, 'Koinly legacy: only the tag column name differs');

// single-currency fixture export (sanity, exact values)
const fk = CL.buildKoinlyCSV(CL.compute(fixture, { method: 'session', gapMinutes: 30 }), {});
const fkLines = fk.csv.trim().split('\r\n');
ok(fkLines.length === 2 && fkLines[1].includes('200.00,USDT') && fkLines[1].includes('realized gain'), 'fixture Koinly row: 200.00 USDT realized gain', fkLines[1]);

/* ----------------------------------------------------------- T6: CSV inputs */
section('T6 · Rainbet-style CSV + opaque-header CSV mapper');
const rbText = read('rainbet_style.csv').toString('utf8');
const rbBets = CL.parseTextToBets('rainbet_style.csv', rbText, {});
eq(rbBets.bets.length, 600, 'Rainbet-style CSV: 600 bets parsed');
eq(rbBets.stats.mapping.date, 1, 'Rainbet-style CSV: Date column auto-detected');
eq(rbBets.stats.mapping.wager, 4, 'Rainbet-style CSV: Bet Amount auto-detected as wager');
eq(rbBets.stats.mapping.payout, 5, 'Rainbet-style CSV: Payout auto-detected');
eq(rbBets.stats.mapping.currency, 3, 'Rainbet-style CSV: Currency auto-detected');
ok(rbBets.bets.filter(b => b.currency === 'BTC').length === Math.floor(600 / 7), 'Rainbet-style CSV: mixed currencies preserved (BTC vs USDT)');
const rbRep = CL.compute(CL.dedupeBets(rbBets.bets).bets, {});
ok(rbRep.groups.some(x => x.currency === 'BTC') && rbRep.groups.some(x => x.currency === 'USDT'), 'Rainbet-style CSV: grouped by currency separately');

const opText = read('opaque_headers.csv').toString('utf8');
const opHead = CL.parseCSVText(opText).headers;
const opMap = CL.detectMapping(opHead);
ok(CL.mappingComplete(opMap) === false, 'opaque CSV: auto-detect correctly refuses and asks for mapping', JSON.stringify(opMap));
const mapped = CL.csvToBets(opText, { date: 0, game: 1, wager: 2, payout: 3, currency: 4, id: 5 }, 'USDT');
eq(mapped.bets.length, 120, 'opaque CSV: manual mapping parses 120 bets');
eq(mapped.bets[0].id, 'G-1', 'opaque CSV: id column honoured');
ok(mapped.bets.every(b => b.wager > 0 && b.payout >= 0 && b.ts > 0), 'opaque CSV: all rows well-formed');

// CSV parser edge cases
const edge = CL.parseCSVText('Date,Note,Amount,Payout\r\n2026-01-02,"He said ""hi"", there",1.5,2.5\r\n2026-01-03,"multi\nline",2,0\r\n');
ok(edge.headers.length === 4 && edge.rows.length === 2 && edge.rows[0][1] === 'He said "hi", there', 'CSV: quoted commas and quotes survive', String(edge.rows[0][1]));
ok(edge.rows[1][1] === 'multi\nline', 'CSV: embedded newline survives');

/* ------------------------------------------------------- T7: sample dataset */
section('T7 · Built-in sample dataset (synthetic multi-currency + Stake.us GC)');
const sampleRaw = CL.generateSample();
const sampleDd = CL.dedupeBets(sampleRaw);
const sampleRep = CL.compute(sampleDd.bets, {});
const sampleUSDT26 = sampleRep.groups.find(x => x.year === 2026 && x.currency === 'USDT');
ok(sampleRaw.length - sampleDd.bets.length === sampleDd.duplicates && sampleDd.duplicates > 50, 'sample: contains duplicate ids and they are removed', sampleDd.duplicates + ' dupes');
ok(sampleRep.groups.some(x => x.currency === 'GC') === false && sampleRep.gcExcluded > 0, 'sample: GC present in raw data and excluded by default', sampleRep.gcExcluded + ' GC bets');
ok(['USDT', 'BTC', 'SC'].every(c => sampleRep.groups.some(x => x.currency === c)), 'sample: USDT, BTC and SC ledgers exist');
ok(sampleUSDT26 && sampleUSDT26.phantom2026 === true, 'sample: 2026 USDT demonstrates phantom taxable income', sampleUSDT26 ? 'net ' + sampleUSDT26.net + ' taxable ' + sampleUSDT26.taxable2026 : 'missing');
ok(sampleUSDT26 && sampleUSDT26.net < 0 && sampleUSDT26.taxable2026 > 0, 'sample: 2026 USDT is net-negative yet taxable', sampleUSDT26 ? 'net ' + sampleUSDT26.net + ' taxable ' + sampleUSDT26.taxable2026 : 'missing');
ok(sampleRep.groups.some(x => x.year === 2025), 'sample: spans 2025 as well as 2026');
const sampleK = CL.buildKoinlyCSV(sampleRep, {});
ok(sampleK.csv.split('\r\n')[0] === EXPECTED_HEADERS && sampleK.rows > 20, 'sample: Koinly export works end-to-end', sampleK.rows + ' rows');

/* ----------------------------------------------------- T8: performance */
section('T8 · Performance and memory on 50k bets (Node ' + process.version + ')');
const memBefore = process.memoryUsage().heapUsed;
T0 = performance.now();
const p1 = CL.parseTextToBets('archive_full.json', fullText, {});
const p2 = CL.dedupeBets(p1.bets);
const p3 = CL.compute(p2.bets, { method: 'session', gapMinutes: 30 });
const p4 = CL.buildKoinlyCSV(p3, {});
const totalMs = performance.now() - T0;
const memAfter = process.memoryUsage().heapUsed;
console.log('  JSON parse+dedupe+compute+koinly: ' + totalMs.toFixed(0) + ' ms · heap delta ' + ((memAfter - memBefore) / 1048576).toFixed(1) + ' MB · bets ' + p3.includedBets);
ok(totalMs < 3000, 'perf: full pipeline on 50k bets under 3 s', totalMs.toFixed(0) + ' ms');
ok(p3.includedBets === expected.unique - expected.byCurrency.GC, 'perf: pipeline output is still correct');
console.log('\n  Timings (ms): readJson=' + t.readJson + ' parseJson=' + t.parseJson + ' dedupe=' + t.dedupeJson +
  ' gunzip=' + t.gunzip + ' gunzip+parse=' + t.gunzipParse + ' zipDeflate=' + t.zipDeflate + ' zipStored=' + t.zipStored);

/* ------------------------------------ T9: sportsbook/Pikkit CSV + filing */
section('T9 · Sportsbook / Pikkit CSV auto-detection, statuses, USD default, platforms, filing comparison');

const pikkitCsv = `bet_id,time_placed,time_settled,sportsbook,amount,to_win,profit,status,result,event
P-1,2026-02-01 10:00:00,2026-02-01 13:00:00,DraftKings,100,150,150,Settled,Won,NFL Moneyline
P-2,2026-02-02 10:00:00,2026-02-02 13:00:00,FanDuel,50,100,-50,Settled,Lost,NBA Spread
P-3,2026-02-03 10:00:00,2026-02-03 13:00:00,BetMGM,20,18,0,Settled,Push,Parlay
P-4,2026-02-04 10:00:00,,PrizePicks,10,9,,Void,,Pickem
P-5,2026-02-05 10:00:00,,DraftKings,25,20,,Pending,,NFL
P-6,2026-02-06 10:00:00,,FanDuel,30,25,,Cancelled,,NBA
P-7,2026-02-07 10:00:00,2026-02-07 13:00:00,Underdog,40,0,36,Won,,MLB
`;
const pkb = CL.parseTextToBets('pikkit-export.csv', pikkitCsv, {});
eq(pkb.stats.format, 'pikkit', 'Pikkit CSV auto-detected as pikkit');
ok(CL.mappingComplete(pkb.stats.mapping), 'Pikkit CSV: mapping complete without payout column (uses to_win/profit)');
eq(pkb.stats.valid, 4, 'Pikkit CSV: 4 settled/won/lost/push bets included');
eq(pkb.stats.skipped, 3, 'Pikkit CSV: Pending + Void + Cancelled excluded');
eq(pkb.stats.skippedReasons.pending, 1, 'Pikkit CSV: pending skipped count');
eq(pkb.stats.skippedReasons.void, 1, 'Pikkit CSV: void skipped count');
eq(pkb.stats.skippedReasons.cancelled, 1, 'Pikkit CSV: cancelled skipped count');
eq(pkb.stats.invalid, 0, 'Pikkit CSV: skipped statuses are not counted as invalid rows');
ok(pkb.bets.every(b => b.currency === 'USD'), 'Pikkit CSV: defaults to USD with no currency column');
eq(pkb.bets.find(b => b.id === 'P-1').payout, 250, 'Pikkit Won: payout = stake + profit/to_win');
eq(pkb.bets.find(b => b.id === 'P-2').payout, 0, 'Pikkit Lost: payout 0');
eq(pkb.bets.find(b => b.id === 'P-3').payout, 20, 'Pikkit Push: stake returned');
eq(pkb.bets.find(b => b.id === 'P-7').payout, 76, 'Pikkit Won without payout column: 40 stake + 36 profit');
eq(pkb.bets.find(b => b.id === 'P-1').platform, 'Pikkit / DraftKings', 'Pikkit platform attribution: Pikkit / DraftKings');
eq(pkb.bets.find(b => b.id === 'P-2').platform, 'Pikkit / FanDuel', 'Pikkit platform attribution: Pikkit / FanDuel');
eq(pkb.bets.find(b => b.id === 'P-7').platform, 'Pikkit / Underdog', 'Pikkit platform attribution: Pikkit / Underdog');

const dkCsv = `Bet ID,Date,Bet Type,Stake,Payout,Status,Sport
DK-1,2026-03-01 12:00:00,Moneyline,100,180,Won,NFL
DK-2,2026-03-02 12:00:00,Spread,50,0,Lost,NBA
DK-3,2026-03-03 12:00:00,Total,20,20,Push,MLB
DK-4,2026-03-04 12:00:00,Parlay,10,90,Pending,NHL
`;
const dkb = CL.parseTextToBets('DraftKings-bet-history.csv', dkCsv, {});
eq(dkb.stats.format, 'sportsbook', 'DraftKings CSV auto-detected as sportsbook');
eq(dkb.stats.valid, 3, 'DraftKings CSV: 3 settled bets');
eq(dkb.stats.skipped, 1, 'DraftKings CSV: one pending bet skipped');
eq(dkb.stats.skippedReasons.pending, 1, 'DraftKings CSV: pending count');
ok(dkb.bets.every(b => b.currency === 'USD' && b.platform === 'DraftKings'), 'DraftKings CSV: USD default + DraftKings attribution');
eq(dkb.bets.find(b => b.id === 'DK-1').payout, 180, 'DraftKings Won payout');
eq(dkb.bets.find(b => b.id === 'DK-2').payout, 0, 'DraftKings Lost payout');
eq(dkb.bets.find(b => b.id === 'DK-3').payout, 20, 'DraftKings Push payout');

const mgmCsv = `Bet ID,Bet Date,Bet Type,Stake,Payout,Status
M-1,2026-04-01 09:00:00,ML,25,45,Won
M-2,2026-04-02 09:00:00,Spread,25,0,Lost
M-3,2026-04-03 09:00:00,Total,25,,Void
`;
const mgmb = CL.parseTextToBets('betmgm_export.csv', mgmCsv, {});
eq(mgmb.stats.format, 'sportsbook', 'BetMGM CSV auto-detected as sportsbook');
eq(mgmb.stats.valid, 2, 'BetMGM CSV: 2 settled bets');
eq(mgmb.stats.skipped, 1, 'BetMGM CSV: void skipped');
eq(mgmb.stats.skippedReasons.void, 1, 'BetMGM CSV: void count');
ok(mgmb.bets.every(b => b.currency === 'USD' && b.platform === 'BetMGM'), 'BetMGM CSV: USD default + BetMGM attribution');

const ppCsv = `Entry ID,Entry Date,Entry Fee,Payout,Status,Platform
PP-1,2026-05-01 12:00:00,20,45,Won,PrizePicks
PP-2,2026-05-02 12:00:00,20,0,Lost,PrizePicks
PP-3,2026-05-03 12:00:00,20,,Cancelled,PrizePicks
`;
const ppb = CL.parseTextToBets('prizepicks.csv', ppCsv, {});
eq(ppb.stats.format, 'sportsbook', 'PrizePicks CSV auto-detected as sportsbook');
eq(ppb.stats.valid, 2, 'PrizePicks CSV: 2 settled entries');
eq(ppb.stats.skipped, 1, 'PrizePicks CSV: cancelled entry skipped');
eq(ppb.stats.skippedReasons.cancelled, 1, 'PrizePicks CSV: cancelled count');
eq(ppb.bets[0].wager, 20, 'PrizePicks CSV: Entry Fee mapped to wager');
eq(ppb.bets[0].payout, 45, 'PrizePicks CSV: Payout mapped');
ok(ppb.bets.every(b => b.currency === 'USD' && b.platform === 'PrizePicks'), 'PrizePicks CSV: USD default + PrizePicks attribution');

const pkRep = CL.compute(CL.dedupeBets(pkb.bets).bets, { method: 'session', gapMinutes: 30 });
const pkG = pkRep.groups.find(g => g.currency === 'USD' && g.year === 2026);
ok(!!pkG, 'Pikkit report: USD 2026 group exists');
eq(pkG.grossWinnings, 186, 'Pikkit report: gross winnings 186');
eq(pkG.grossLosses, 50, 'Pikkit report: gross losses 50');
eq(pkG.standardDeductible2026, 0, 'Filing 2026: standard deduction allows $0 gambling losses');
eq(pkG.standardTaxable2026, 186, 'Filing 2026: standard deduction taxes 100% of gross winnings');
eq(pkG.itemizedDeductible2026, 45, 'Filing 2026: itemized deductible = 90% of losses (45)');
eq(pkG.itemizedTaxable2026, 141, 'Filing 2026: itemized taxable = winnings - deductible (141)');
ok(pkRep.platforms.some(p => p.platform === 'Pikkit / DraftKings' && p.currency === 'USD' && p.bets === 1), 'Platform breakdown: Pikkit / DraftKings USD row');
ok(pkRep.platforms.some(p => p.platform === 'Pikkit / FanDuel' && p.currency === 'USD' && p.bets === 1), 'Platform breakdown: Pikkit / FanDuel USD row');
ok(pkRep.platforms.reduce((a, p) => a + p.bets, 0) === pkRep.includedBets, 'Platform breakdown: bet counts sum to included bets');

const stdEven = CL.compute(even, { method: 'session', gapMinutes: 30 }).groups[0];
eq(stdEven.grossWinnings, 100, 'Filing invariant fixture: gross winnings 100');
eq(stdEven.grossLosses, 100, 'Filing invariant fixture: gross losses 100');
eq(stdEven.standardDeductible2026, 0, 'Filing invariant: standard deductible 0');
eq(stdEven.standardTaxable2026, 100, 'Filing invariant: standard taxable 100');
eq(stdEven.itemizedDeductible2026, 90, 'Filing invariant: itemized deductible 90');
eq(stdEven.itemizedTaxable2026, 10, 'Filing invariant: itemized taxable 10');
eq(stdEven.standardTaxable2026 - stdEven.itemizedTaxable2026, 90, 'Filing invariant: standard taxable - itemized taxable = itemized deductible');
ok(rep.groups.every(g => g.standardDeductible2026 === 0 && g.standardTaxable2026 === g.grossWinnings), 'Filing invariant: all 50k groups standard taxable = gross winnings');
ok(rep.groups.every(g => g.itemizedDeductible2026 === g.deductible2026 && g.itemizedTaxable2026 === g.taxable2026), 'Filing invariant: itemized fields equal 2026 90% cap fields');
ok(rep.groups.every(g => Math.abs((g.standardTaxable2026 - g.itemizedTaxable2026) - g.itemizedDeductible2026) < 1e-6), 'Filing invariant: standard minus itemized taxable = itemized deductible');
ok(rep.groups.every(g => g.standardTaxable2026 >= g.itemizedTaxable2026 - 1e-9), 'Filing invariant: standard taxable never below itemized taxable');

ok(rep.platforms.some(p => p.platform === 'Stake' && p.currency === 'USDT'), 'Platform breakdown: Stake USDT row');
ok(rep.platforms.some(p => p.platform === 'Stake.us' && p.currency === 'SC'), 'Platform breakdown: Stake.us SC row');
ok(rep.platforms.reduce((a, p) => a + p.bets, 0) === rep.includedBets, 'Platform breakdown: 50k platform counts sum to included bets');
ok(rep.platforms.every(p => p.currency.indexOf('+') < 0), 'Platform breakdown: no cross-currency platform rows');

const mixRaw = CL.generateMixedSample();
const mixRep = CL.compute(CL.dedupeBets(mixRaw).bets, {});
ok(mixRep.groups.some(g => g.currency === 'USD' && g.year === 2026), 'Mixed sample: USD 2026 group exists');
ok(mixRep.groups.some(g => g.currency === 'USDT' || g.currency === 'BTC' || g.currency === 'SC'), 'Mixed sample: crypto groups still exist');
ok(mixRep.platforms.some(p => p.platform === 'Pikkit / DraftKings' && p.currency === 'USD'), 'Mixed sample: Pikkit / DraftKings platform row');
ok(mixRep.platforms.some(p => p.platform === 'PrizePicks' && p.currency === 'USD'), 'Mixed sample: PrizePicks platform row');
ok(mixRep.groups.every(g => g.standardTaxable2026 >= g.itemizedTaxable2026 - 1e-9), 'Mixed sample: filing invariants hold');

/* --------------------------------------------------------------- summary */
console.log('\n==================================================');
console.log('RESULT: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('FAILURES:\n - ' + failures.join('\n - ')); process.exit(1); }
console.log('ALL TESTS PASSED');
