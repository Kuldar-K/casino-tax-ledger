/* Casino Tax Ledger — shared parser + tax engine (no DOM, no network).
 * Loaded as a classic <script> in the page, via importScripts() in the worker,
 * and via require() in Node for the test suite. Zero dependencies.
 */
(function (root) {
  'use strict';
  var CL = {};

  /* ---------------------------------------------------------------- utils */

  CL.VERSION = '1.0.0';

  function toNum(v) {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v;
    var s = String(v).trim().replace(/,/g, '').replace(/\s/g, '');
    if (!s) return NaN;
    var n = Number(s);
    return n;
  }
  function round(n, dp) {
    var f = Math.pow(10, dp === undefined ? 8 : dp);
    return Math.round(n * f) / f;
  }
  function hashStr(s) {
    var h1 = 0x811c9dc5, h2 = 0x1000193;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = (h1 ^ c) * 16777619 >>> 0;
      h2 = ((h2 << 5) - h2 + c) >>> 0;
    }
    return ('0000000' + h1.toString(16)).slice(-8) + ('0000000' + h2.toString(16)).slice(-8);
  }
  CL.hashStr = hashStr;

  function parseTs(v) {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number' && isFinite(v)) return v < 1e11 ? v * 1000 : v;
    if (typeof v === 'string' && /^\d{10,16}$/.test(v.trim())) {
      var n = Number(v.trim());
      return n < 1e11 ? n * 1000 : n;
    }
    var s = String(v).trim();
    // "2026-03-01 12:00:00" (no zone) -> treat as UTC
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(s);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    var p = Date.parse(s);
    return isNaN(p) ? NaN : p;
  }
  CL.parseTs = parseTs;

  function pad(n, w) { n = String(n); while (n.length < (w || 2)) n = '0' + n; return n; }

  function fmtDateUTC(ts, withSeconds) {
    var d = new Date(ts);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
      ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + (withSeconds === false ? '' : ':' + pad(d.getUTCSeconds()));
  }
  CL.fmtDateUTC = fmtDateUTC;

  function dateKeyUTC(ts) {
    var d = new Date(ts);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }
  CL.dateKeyUTC = dateKeyUTC;

  /** Amount string for exports: at least 2 decimals, up to 8, no exponent. */
  function fmtAmount(n) {
    if (!isFinite(n)) return '0.00';
    var neg = n < 0; n = Math.abs(n);
    var s = n.toFixed(8).replace(/0+$/, '');
    var dot = s.indexOf('.');
    if (dot === -1) s += '.00';
    else if (s.length - dot - 1 < 2) s = s.padEnd(dot + 3, '0');
    return (neg && Number(s) !== 0 ? '-' : '') + s;
  }
  CL.fmtAmount = fmtAmount;

  /** Human display amount per currency. */
  CL.fmtMoney = function (currency, n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var a = Math.abs(n);
    if (a !== 0 && a < 1) {
      return (n < 0 ? '-' : '') + a.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00');
    }
    var dp = currency === 'BTC' || currency === 'ETH' ? 6 : 2;
    if (a >= 1000) dp = 2;
    return (n < 0 ? '-' : '') + a.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  };

  /* ------------------------------------------------------------------ CSV */

  /** RFC-4180 style parser (quotes, embedded commas/newlines, CRLF). */
  CL.parseCSVText = function (text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var rows = [], row = [], field = '', inQ = false, i = 0, c;
    for (; i < text.length; i++) {
      c = text[i];
      if (inQ) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
        } else field += c;
      } else if (c === '"') { if (field === '') inQ = true; else field += c; }
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else field += c;
    }
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
    if (!rows.length) return { headers: [], rows: [] };
    var headers = rows.shift().map(function (h) { return String(h).trim(); });
    return { headers: headers, rows: rows };
  };

  var HEADER_PATTERNS = {
    date: /^(date|datetime|date ?time|time|created|created ?at|createdat|timestamp|ts|placed|settled|bet ?time|start)/i,
    wager: /^(amount|wager|stake|bet|bet ?amount|betamount|bet ?size|risk|cost|sum ?bet)/i,
    payout: /^(payout|payout ?amount|win|winnings|return|returns|returned|payouts|total ?return|credit|won)/i,
    currency: /^(currency|coin|asset|ticker|token|symbol)/i,
    game: /^(game|game ?name|gamename|provider|slot|market|event|title|description|desc|details|note)/i,
    id: /^(id|bet ?id|betid|bet_id|game ?id|transaction|tx|txid|hash|round ?id|external ?id)/i
  };

  var IDLIKE = /(^|[\s_\-])(id|ref|hash|tx|txid|no|num|number)([\s_\-]|$)/i;

  function findCol(headers, key) {
    var i, h, tries, hh;
    for (tries = 0; tries < 2; tries++) {
      for (i = 0; i < headers.length; i++) {
        h = headers[i]; hh = h.toLowerCase();
        if (tries === 1) { h = hh; }
        // never treat identifier columns as numbers or dates
        if ((key === 'wager' || key === 'payout') && IDLIKE.test(hh)) continue;
        if (key === 'payout' && /(profit|net|p&l|pnl)/.test(hh)) continue;
        if (key === 'wager' && /(profit|payout|win|return)/.test(hh)) continue;
        if (key === 'date' && IDLIKE.test(hh)) continue;
        if (HEADER_PATTERNS[key].test(h)) return i;
      }
    }
    return -1;
  }

  CL.detectMapping = function (headers) {
    var m = {
      date: findCol(headers, 'date'),
      wager: findCol(headers, 'wager'),
      payout: findCol(headers, 'payout'),
      currency: findCol(headers, 'currency'),
      game: findCol(headers, 'game'),
      id: findCol(headers, 'id')
    };
    return m;
  };

  CL.mappingComplete = function (m) {
    return !!m && m.date >= 0 && m.wager >= 0 && m.payout >= 0;
  };

  CL.csvToBets = function (text, mapping, defaultCurrency, source) {
    var p = CL.parseCSVText(text), out = [], bad = 0, missingId = 0;
    var H = p.headers;
    for (var r = 0; r < p.rows.length; r++) {
      var row = p.rows[r];
      if (!row.length || (row.length === 1 && !row[0])) continue;
      var ts = parseTs(row[mapping.date]);
      var wager = toNum(row[mapping.wager]);
      var payout = toNum(row[mapping.payout]);
      var cur2 = (mapping.currency >= 0 && String(row[mapping.currency] || '').trim())
        ? String(row[mapping.currency]).trim().toUpperCase() : String(defaultCurrency || 'USDT').toUpperCase();
      if (!isFinite(ts) || !isFinite(wager) || wager < 0) { bad++; continue; }
      if (!isFinite(payout) || payout < 0) payout = 0;
      var game = mapping.game >= 0 ? String(row[mapping.game] || '').trim().slice(0, 120) : '';
      var id = mapping.id >= 0 ? String(row[mapping.id] || '').trim() : '';
      if (!id) { id = 'csv-' + hashStr([ts, cur2, wager, payout, game, mapping.id >= 0 ? '' : r].join('|')); missingId++; }
      out.push({
        id: id, ts: ts, currency: cur2, wager: round(wager, 8), payout: round(payout, 8),
        game: game || 'Unknown', source: source || 'csv'
      });
    }
    return { bets: out, stats: { rows: p.rows.length, valid: out.length, invalid: bad, missingId: missingId, headers: H } };
  };

  /* -------------------------------------------------------- Stake archive */

  function pick() {
    for (var i = 0; i < arguments.length; i++) {
      if (arguments[i] !== undefined && arguments[i] !== null && arguments[i] !== '') return arguments[i];
    }
    return undefined;
  }

  /**
   * Stake / Stake.us Game Archive: array of
   * { id, store_id, user_id, data: { id, gameName, amount, payout, createdAt, currency, ... } }
   * Tolerates NDJSON, wrapped objects and flat shapes.
   */
  CL.stakeJsonToBets = function (json, defaultCurrency, source) {
    var arr = json;
    if (!Array.isArray(arr)) {
      if (arr && Array.isArray(arr.bets)) arr = arr.bets;
      else if (arr && Array.isArray(arr.data)) arr = arr.data;
      else if (arr && typeof arr === 'object') arr = [arr];
      else return { bets: [], stats: { rows: 0, valid: 0, invalid: 0, missingId: 0 } };
    }
    var out = [], bad = 0, missingId = 0;
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i];
      if (!b || typeof b !== 'object') { bad++; continue; }
      var d = (b.data && typeof b.data === 'object') ? b.data : b;
      var ts = parseTs(pick(d.createdAt, d.created_at, d.date, d.time, b.createdAt, b.created_at));
      var wager = toNum(pick(d.amount, d.wager, d.betAmount, d.bet_amount, b.amount));
      var payout = toNum(pick(d.payout, d.win, d.return, d.payoutAmount));
      var cur = String(pick(d.currency, b.currency, d.coin, defaultCurrency, 'USDT')).toUpperCase();
      var game = String(pick(d.gameName, d.game_name, d.game, d.provider, 'Unknown')).slice(0, 120);
      var id = pick(d.id, b.id, d.betId, b.betId);
      if (!isFinite(ts) || !isFinite(wager) || wager < 0) { bad++; continue; }
      if (!isFinite(payout) || payout < 0) payout = 0;
      if (id === undefined || id === null || String(id).trim() === '') {
        id = 'stk-' + hashStr([ts, cur, wager, payout, game, i].join('|')); missingId++;
      } else id = String(id).trim();
      out.push({
        id: id, ts: ts, currency: cur, wager: round(wager, 8), payout: round(payout, 8),
        game: game || 'Unknown', source: source || 'stake'
      });
    }
    return { bets: out, stats: { rows: arr.length, valid: out.length, invalid: bad, missingId: missingId } };
  };

  /** Parse any text payload we understand into raw bets (no dedupe yet). */
  CL.parseTextToBets = function (name, text, opts) {
    opts = opts || {};
    var lower = String(name).toLowerCase();
    var trimmed = text.replace(/^\uFEFF/, '').trimStart();
    if (lower.endsWith('.json') || lower.endsWith('.ndjson') || trimmed[0] === '[' || trimmed[0] === '{') {
      var json;
      try { json = JSON.parse(trimmed); } catch (e) {
        // NDJSON fallback
        var lines = trimmed.split(/\r?\n/), acc = [], parseErr = 0;
        for (var i = 0; i < lines.length; i++) {
          if (!lines[i].trim()) continue;
          try { acc.push(JSON.parse(lines[i])); } catch (e2) { parseErr++; }
        }
        if (!acc.length) throw new Error('Not valid JSON (' + parseErr + ' unparsed lines)');
        json = acc;
      }
      var r = CL.stakeJsonToBets(json, opts.defaultCurrency || 'USDT', opts.source);
      r.stats.format = 'stake-json';
      return r;
    }
    // CSV path
    var mapping = opts.mapping || (function () {
      var head = CL.parseCSVText(trimmed).headers;
      var m = CL.detectMapping(head);
      m._headers = head;
      return m;
    })();
    var rb = CL.csvToBets(text, mapping, opts.defaultCurrency || 'USDT', opts.source || 'csv');
    rb.stats.format = 'csv';
    rb.stats.mapping = mapping;
    return rb;
  };

  /* --------------------------------------------------- compression / zip */

  CL.hasDecompressionStream = function () {
    return typeof DecompressionStream !== 'undefined';
  };

  var _rawSupported = null;
  function rawSupported() {
    if (_rawSupported !== null) return _rawSupported;
    try { new DecompressionStream('deflate-raw'); _rawSupported = true; } catch (e) { _rawSupported = false; }
    return _rawSupported;
  }

  /* ---- pure-JS raw DEFLATE (RFC 1951) fallback: browsers without 'deflate-raw' ---- */
  var LBASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  var LEXT = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  var DBASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  var DEXT = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  var CLORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  function buildHuff(lengths, n) {
    var count = new Array(16).fill(0), i;
    for (i = 0; i < n; i++) if (lengths[i] > 0) count[lengths[i]]++;
    var offs = new Array(16).fill(0);
    for (i = 1; i < 15; i++) offs[i + 1] = offs[i] + count[i];
    var symbol = new Array(n).fill(0);
    for (i = 0; i < n; i++) if (lengths[i] > 0) symbol[offs[lengths[i]]++] = i;
    return { count: count, symbol: symbol };
  }

  CL.inflateRawJS = function (src) {
    var pos = 0, bitBuf = 0, bitCnt = 0, out = [], outLen = 0;
    function grow() { if (outLen === out.length) { var n = new Uint8Array(out.length ? out.length * 2 : 1 << 16); n.set(out); out = n; } }
    function bits(n) {
      while (bitCnt < n) {
        if (pos >= src.length) throw new Error('deflate: unexpected end of stream');
        bitBuf |= src[pos++] << bitCnt; bitCnt += 8;
      }
      var v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n; bitCnt -= n;
      return v;
    }
    function decode(h) {
      var code = 0, first = 0, index = 0;
      for (var len = 1; len <= 15; len++) {
        code |= bits(1);
        var c = h.count[len];
        if (code - first < c) return h.symbol[index + (code - first)];
        index += c; first += c; first <<= 1; code <<= 1;
      }
      throw new Error('deflate: invalid Huffman code');
    }
    function put(b) { grow(); out[outLen++] = b; }
    function copy(dist, len) {
      if (dist > outLen) throw new Error('deflate: distance beyond output');
      var start = outLen - dist;
      for (var i = 0; i < len; i++) put(out[start + i]);
    }
    var fixedLit = null, fixedDist = null;
    function codes(lit, dist) {
      for (;;) {
        var sym = decode(lit);
        if (sym < 256) { put(sym); continue; }
        if (sym === 256) return;
        sym -= 257;
        if (sym >= 29) throw new Error('deflate: bad length symbol');
        var len = LBASE[sym] + bits(LEXT[sym]);
        var dsym = decode(dist);
        if (dsym >= 30) throw new Error('deflate: bad distance symbol');
        var d = DBASE[dsym] + bits(DEXT[dsym]);
        copy(d, len);
      }
    }
    var last = 0;
    while (!last) {
      last = bits(1);
      var type = bits(2);
      if (type === 0) {
        bitBuf = 0; bitCnt = 0;
        var len = src[pos] | (src[pos + 1] << 8); pos += 4;
        for (var i = 0; i < len; i++) put(src[pos++]);
      } else if (type === 1) {
        if (!fixedLit) {
          var fl = new Array(288), fd = new Array(30), k;
          for (k = 0; k < 144; k++) fl[k] = 8;
          for (; k < 256; k++) fl[k] = 9;
          for (; k < 280; k++) fl[k] = 7;
          for (; k < 288; k++) fl[k] = 8;
          for (k = 0; k < 30; k++) fd[k] = 5;
          fixedLit = buildHuff(fl, 288); fixedDist = buildHuff(fd, 30);
        }
        codes(fixedLit, fixedDist);
      } else if (type === 2) {
        var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4, j;
        var clens = new Array(19).fill(0);
        for (j = 0; j < hclen; j++) clens[CLORDER[j]] = bits(3);
        var ch = buildHuff(clens, 19);
        var lens = new Array(hlit + hdist).fill(0), idx = 0;
        while (idx < hlit + hdist) {
          var s = decode(ch);
          if (s < 16) lens[idx++] = s;
          else if (s === 16) { var prev = lens[idx - 1], r = 3 + bits(2); while (r--) lens[idx++] = prev; }
          else if (s === 17) { var r2 = 3 + bits(3); while (r2--) lens[idx++] = 0; }
          else { var r3 = 11 + bits(7); while (r3--) lens[idx++] = 0; }
        }
        codes(buildHuff(lens.slice(0, hlit), hlit), buildHuff(lens.slice(hlit), hdist));
      } else throw new Error('deflate: invalid block type');
    }
    return out.subarray(0, outLen);
  };

  async function inflate(bytes, format) {
    if (format === 'deflate-raw' && !rawSupported()) return CL.inflateRawJS(bytes);
    try {
      var ds = new DecompressionStream(format);
      var stream = new Blob([bytes]).stream().pipeThrough(ds);
      var buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) {
      if (format === 'deflate-raw') return CL.inflateRawJS(bytes);
      throw e;
    }
  }
  CL.inflate = inflate;

  CL.gunzip = async function (buffer) {
    return inflate(new Uint8Array(buffer), 'gzip');
  };

  /** Minimal ZIP reader: central directory, methods 0 (stored) and 8 (deflate). */
  CL.readZip = async function (buffer) {
    var u8 = new Uint8Array(buffer), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var eocd = -1;
    for (var i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP: end-of-central-directory not found');
    var count = dv.getUint16(eocd + 10, true);
    var cdOffset = dv.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
    var p = cdOffset, entries = [];
    for (var n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP: bad central directory entry at ' + p);
      var method = dv.getUint16(p + 10, true);
      var compSize = dv.getUint32(p + 20, true);
      var nameLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var localOff = dv.getUint32(p + 42, true);
      var name = new TextDecoder('utf-8').decode(u8.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;
      if (dv.getUint32(localOff, true) !== 0x04034b50) throw new Error('ZIP: bad local header for ' + name);
      var lNameLen = dv.getUint16(localOff + 26, true);
      var lExtraLen = dv.getUint16(localOff + 28, true);
      var start = localOff + 30 + lNameLen + lExtraLen;
      var raw = u8.subarray(start, start + compSize);
      var data;
      if (method === 0) data = raw;
      else if (method === 8) data = await inflate(raw, 'deflate-raw');
      else throw new Error('ZIP: unsupported compression method ' + method + ' for ' + name);
      entries.push({ name: name, data: data });
    }
    return entries;
  };

  /**
   * Expand one uploaded file into text payloads.
   * Input: { name, buffer: ArrayBuffer|Uint8Array }
   * Output: [{ name, text }]
   */
  CL.expandFile = async function (file) {
    var name = file.name || 'file';
    var u8 = file.buffer instanceof Uint8Array ? file.buffer : new Uint8Array(file.buffer);
    var lower = name.toLowerCase();
    if (lower.endsWith('.zip')) {
      var entries = await CL.readZip(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
      var out = [];
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i], en = e.name.toLowerCase();
        if (en.endsWith('/') || /(^|\/)(__MACOSX|\.[^/]+)/.test(e.name)) continue;
        if (en.endsWith('.json')) {
          out.push({ name: e.name, text: new TextDecoder('utf-8').decode(e.data) });
        } else if (en.endsWith('.json.gz') || en.endsWith('.gz')) {
          var gun = await inflate(e.data, 'gzip');
          out.push({ name: e.name.replace(/\.gz$/i, ''), text: new TextDecoder('utf-8').decode(gun) });
        } else if (en.endsWith('.csv')) {
          out.push({ name: e.name, text: new TextDecoder('utf-8').decode(e.data) });
        }
      }
      return out;
    }
    if (lower.endsWith('.gz')) {
      var dec = await CL.gunzip(u8);
      return [{ name: name.replace(/\.gz$/i, ''), text: new TextDecoder('utf-8').decode(dec) }];
    }
    if (lower.endsWith('.json') || lower.endsWith('.ndjson') || lower.endsWith('.csv') || lower.endsWith('.txt')) {
      return [{ name: name, text: new TextDecoder('utf-8').decode(u8) }];
    }
    // unknown extension: sniff
    if (u8[0] === 0x50 && u8[1] === 0x4b) return CL.expandFile({ name: name + '.zip', buffer: u8 });
    if (u8[0] === 0x1f && u8[1] === 0x8b) return CL.expandFile({ name: name + '.gz', buffer: u8 });
    var t = new TextDecoder('utf-8').decode(u8);
    return [{ name: name, text: t }];
  };

  /* -------------------------------------------------------------- dedupe */

  /** Strict dedupe on id (keeps first occurrence, preserving input order). */
  CL.dedupeBets = function (bets) {
    var seen = new Set(), out = [], dup = 0;
    for (var i = 0; i < bets.length; i++) {
      var id = bets[i].id;
      if (seen.has(id)) { dup++; continue; }
      seen.add(id); out.push(bets[i]);
    }
    return { bets: out, duplicates: dup };
  };

  /* --------------------------------------------------------------- engine */

  function isGC(b) { return String(b.currency).toUpperCase() === 'GC'; }

  function sessionize(sorted, gapMode, gapMinutes) {
    var sessions = [], cur = null;
    for (var i = 0; i < sorted.length; i++) {
      var b = sorted[i];
      var startNew;
      if (!cur) startNew = true;
      else if (gapMode === 'day') startNew = dateKeyUTC(b.ts) !== dateKeyUTC(cur.lastTs);
      else startNew = (b.ts - cur.lastTs) > gapMinutes * 60000;
      if (startNew) {
        cur = { start: b.ts, end: b.ts, lastTs: b.ts, bets: 0, wagered: 0, payouts: 0, year: new Date(b.ts).getUTCFullYear() };
        sessions.push(cur);
      }
      cur.bets++;
      cur.wagered += b.wager;
      cur.payouts += b.payout;
      cur.end = b.ts; cur.lastTs = b.ts;
    }
    for (var j = 0; j < sessions.length; j++) {
      var s = sessions[j];
      s.net = round(s.payouts - s.wagered, 8);
      s.wagered = round(s.wagered, 8);
      s.payouts = round(s.payouts, 8);
      s.result = s.net > 0 ? 'Win' : (s.net < 0 ? 'Loss' : 'Even');
    }
    return sessions;
  }

  /**
   * compute(bets, opts)
   * opts: { method:'session'|'perbet', gapMode:'gap'|'day', gapMinutes:30|60,
   *         excludeGC:true, includeGCWhenNoSC:false }
   */
  CL.compute = function (bets, opts) {
    opts = opts || {};
    var method = opts.method === 'perbet' ? 'perbet' : 'session';
    var gapMode = opts.gapMode === 'day' ? 'day' : 'gap';
    var gapMinutes = opts.gapMinutes === 60 ? 60 : 30;
    var excludeGC = opts.excludeGC !== false;

    var gcExcluded = 0, included = [], byKey = {}, currencies = {}, years = {};
    for (var i = 0; i < bets.length; i++) {
      var b = bets[i];
      if (excludeGC && isGC(b)) { gcExcluded++; continue; }
      included.push(b);
    }
    // group by currency → year
    var byCur = {};
    for (i = 0; i < included.length; i++) {
      b = included[i];
      var c = String(b.currency).toUpperCase();
      if (!byCur[c]) byCur[c] = [];
      byCur[c].push(b);
      currencies[c] = (currencies[c] || 0) + 1;
    }
    var groups = [], allSessions = [];
    Object.keys(byCur).sort().forEach(function (cur) {
      var list = byCur[cur];
      // sessions are computed on the currency's whole timeline, then split at year boundaries
      var sorted = list.slice().sort(function (a, b2) { return a.ts - b2.ts || (a.id < b2.id ? -1 : 1); });
      // force a session break at each UTC year boundary
      var segs = [], curSeg = null;
      for (var k = 0; k < sorted.length; k++) {
        var y = new Date(sorted[k].ts).getUTCFullYear();
        if (!curSeg || curSeg.year !== y) { curSeg = { year: y, bets: [] }; segs.push(curSeg); }
        curSeg.bets.push(sorted[k]);
      }
      segs.forEach(function (seg) {
        var sYear = seg.year;
        var sessions = sessionize(seg.bets, gapMode, gapMinutes);
        // per-bet gross
        var pbWins = 0, pbLoss = 0, wagered = 0, payouts = 0;
        for (var q = 0; q < seg.bets.length; q++) {
          var bb = seg.bets[q];
          var net = bb.payout - bb.wager;
          wagered += bb.wager; payouts += bb.payout;
          if (net > 0) pbWins += net; else pbLoss += -net;
        }
        var sWins = 0, sLoss = 0;
        for (var s = 0; s < sessions.length; s++) {
          if (sessions[s].net > 0) sWins += sessions[s].net; else sLoss += -sessions[s].net;
        }
        var grossW, grossL;
        if (method === 'session') { grossW = sWins; grossL = sLoss; }
        else { grossW = pbWins; grossL = pbLoss; }
        grossW = round(grossW, 8); grossL = round(grossL, 8);
        var netAll = round(payouts - wagered, 8);

        var ded2025 = round(Math.min(grossL, grossW), 8);
        var ded2026 = round(Math.max(0, Math.min(0.90 * grossL, grossW)), 8);
        var tax2025 = round(Math.max(0, grossW - ded2025), 8);
        var tax2026 = round(Math.max(0, grossW - ded2026), 8);
        var extra = round(tax2026 - tax2025, 8);

        // daily buckets for Koinly export
        var dayMap = {};
        for (q = 0; q < seg.bets.length; q++) {
          bb = seg.bets[q];
          var dk = dateKeyUTC(bb.ts);
          if (!dayMap[dk]) dayMap[dk] = { day: dk, net: 0, bets: 0, ts: bb.ts };
          dayMap[dk].net += (bb.payout - bb.wager);
          dayMap[dk].bets++;
          if (bb.ts > dayMap[dk].ts) dayMap[dk].ts = bb.ts;
        }
        var daily = Object.keys(dayMap).sort().map(function (k) {
          return { day: k, ts: dayMap[k].ts, net: round(dayMap[k].net, 8), bets: dayMap[k].bets };
        });

        var g = {
          year: sYear, currency: cur,
          totalBets: seg.bets.length,
          sessionCount: sessions.length,
          wagered: round(wagered, 8), payouts: round(payouts, 8), net: netAll,
          grossWinnings: grossW, grossLosses: grossL,
          sessionWinnings: round(sWins, 8), sessionLosses: round(sLoss, 8),
          perBetWinnings: round(pbWins, 8), perBetLosses: round(pbLoss, 8),
          deductible2025: ded2025, taxable2025: tax2025,
          deductible2026: ded2026, taxable2026: tax2026,
          extraTaxable2026: extra,
          phantom2026: netAll <= 0 && tax2026 > 0,
          daily: daily, sessions: sessions
        };
        groups.push(g);
        allSessions = allSessions.concat(sessions.map(function (ss, idx) {
          return { year: sYear, currency: cur, idx: idx + 1, start: ss.start, end: ss.end, bets: ss.bets, wagered: ss.wagered, payouts: ss.payouts, net: ss.net, result: ss.result };
        }));
        years[sYear] = true;
      });
    });

    groups.sort(function (a, b2) { return a.year - b2.year || (a.currency < b2.currency ? -1 : 1); });
    allSessions.sort(function (a, b2) { return a.year - b2.year || (a.currency < b2.currency ? -1 : (a.currency > b2.currency ? 1 : a.idx - b2.idx)); });

    var totals = { bets: 0, wagered: 0, payouts: 0, yearCount: {}, currencies: Object.keys(currencies).sort() };
    groups.forEach(function (g) { totals.bets += g.totalBets; totals.wagered += g.wagered; totals.payouts += g.payouts; totals.yearCount[g.year] = (totals.yearCount[g.year] || 0) + g.totalBets; });
    totals.wagered = round(totals.wagered, 8); totals.payouts = round(totals.payouts, 8);

    return {
      opts: { method: method, gapMode: gapMode, gapMinutes: gapMinutes, excludeGC: excludeGC },
      inputBets: bets.length, includedBets: included.length, gcExcluded: gcExcluded,
      groups: groups, sessions: allSessions, totals: totals,
      years: Object.keys(years).map(Number).sort(),
      currencies: totals.currencies
    };
  };

  /* -------------------------------------------------------------- exports */

  CL.KOINLY_HEADERS = ['Date', 'Sent Amount', 'Sent Currency', 'Received Amount', 'Received Currency', 'Fee Amount', 'Fee Currency', 'Tag', 'Description'];

  function csvEscape(v) {
    var s = String(v === null || v === undefined ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  CL.csvEscape = csvEscape;

  function csvRow(arr) { return arr.map(csvEscape).join(','); }

  /**
   * Koinly Universal CSV.
   * opts: { mode:'standard'|'taxfree', tagColumn:'Tag'|'Label', currencyMap:{SC:'USDT'}, aggregate:'day' }
   * Verified against Koinly's live Universal template (2026-12-27):
   *   Date,Sent Amount,Sent Currency,Received Amount,Received Currency,Fee Amount,Fee Currency,Tag,Description
   * Tag values (Koinly Universal template spec, support article 9489976, June 2026 revision):
   * the documented CSV Tag string for BOTH realized-profit deposits and realized-loss
   * withdrawals is "realized gain" — Koinly maps it to Realized P&L on import.
   * The June 2025 gambling article names the UI labels "Realized profit" / "Realized loss",
   * but those are UI labels, not documented CSV tag strings.
   * Tax-free country mode: losses tagged "lost", wins untagged (gambling article).
   */
  CL.buildKoinlyCSV = function (report, opts) {
    opts = opts || {};
    var mode = opts.mode === 'taxfree' ? 'taxfree' : 'standard';
    var tagCol = opts.tagColumn === 'Label' ? 'Label' : 'Tag';
    var cmap = opts.currencyMap || {};
    var headers = CL.KOINLY_HEADERS.slice();
    headers[7] = tagCol;
    var lines = [csvRow(headers)];
    var rows = 0;
    report.groups.forEach(function (g) {
      var cur = cmap[g.currency] || g.currency;
      g.daily.forEach(function (d) {
        if (Math.abs(d.net) < 1e-9) return;
        var date = fmtDateUTC(d.ts, true);
        var desc = (d.net > 0 ? 'Casino net win ' : 'Casino net loss ') + d.day +
          ' (' + d.bets + ' bets' + (g.sessionCount ? ', ' + g.sessionCount + ' sessions in year' : '') + ')';
        if (mode === 'taxfree') {
          if (d.net > 0) {
            lines.push(csvRow([date, '', '', fmtAmount(d.net), cur, '', '', '', desc]));
          } else {
            lines.push(csvRow([date, fmtAmount(-d.net), cur, '', '', '', '', 'lost', desc]));
          }
        } else {
          if (d.net > 0) {
            lines.push(csvRow([date, '', '', fmtAmount(d.net), cur, '', '', 'realized gain', desc]));
          } else {
            lines.push(csvRow([date, fmtAmount(-d.net), cur, '', '', '', '', 'realized gain', desc]));
          }
        }
        rows++;
      });
    });
    return { csv: lines.join('\r\n') + '\r\n', rows: rows, headers: headers, mode: mode, tagColumn: tagCol };
  };

  /** Detailed CSV: sessions (session method) or per-bet rows (per-bet method). */
  CL.buildDetailCSV = function (bets, report) {
    var lines = [];
    var method = report.opts.method;
    if (method === 'session') {
      lines.push(csvRow(['Year', 'Currency', 'Session #', 'Start (UTC)', 'End (UTC)', 'Bets', 'Wagered', 'Payouts', 'Net', 'Result']));
      report.sessions.forEach(function (s) {
        lines.push(csvRow([s.year, s.currency, s.idx, fmtDateUTC(s.start, true), fmtDateUTC(s.end, true), s.bets,
          fmtAmount(s.wagered), fmtAmount(s.payouts), fmtAmount(s.net), s.result]));
      });
    } else {
      lines.push(csvRow(['Year', 'Currency', 'Time (UTC)', 'Bet ID', 'Game', 'Wager', 'Payout', 'Net', 'Result', 'Source']));
      var inc = bets.filter(function (b) { return !(report.opts.excludeGC && isGC(b)); });
      inc.sort(function (a, b) { return a.ts - b.ts; });
      inc.forEach(function (b) {
        var net = round(b.payout - b.wager, 8);
        lines.push(csvRow([new Date(b.ts).getUTCFullYear(), b.currency, fmtDateUTC(b.ts, true), b.id, b.game,
          fmtAmount(b.wager), fmtAmount(b.payout), fmtAmount(net), net > 0 ? 'Win' : (net < 0 ? 'Loss' : 'Even'), b.source || '']));
      });
    }
    return lines.join('\r\n') + '\r\n';
  };

  /** Excel-friendly CSV (UTF-8 BOM). */
  CL.withBOM = function (csv) { return '\uFEFF' + csv; };

  CL.buildSummaryText = function (report) {
    var L = [];
    var o = report.opts;
    L.push('CASINO TAX LEDGER — SUMMARY (generated locally, no data uploaded)');
    L.push('Method: ' + (o.method === 'session' ? 'Session method, gap ' + (o.gapMode === 'day' ? 'daily UTC' : o.gapMinutes + ' min') : 'Per-bet method'));
    L.push('Bets analysed: ' + report.includedBets.toLocaleString('en-US') + ' unique (' + report.gcExcluded.toLocaleString('en-US') + ' Gold Coin play-money bets excluded)');
    L.push('');
    report.groups.forEach(function (g) {
      L.push(g.year + ' · ' + g.currency);
      L.push('  Wagered ' + CL.fmtMoney(g.currency, g.wagered) + ' · Payouts ' + CL.fmtMoney(g.currency, g.payouts) + ' · Net ' + CL.fmtMoney(g.currency, g.net));
      L.push('  Gross winnings (wins reported) ' + CL.fmtMoney(g.currency, g.grossWinnings));
      L.push('  Gross losses (losses reported)  ' + CL.fmtMoney(g.currency, g.grossLosses));
      L.push('  2025 rule: losses deductible ' + CL.fmtMoney(g.currency, g.deductible2025) + ' → taxable gambling income ' + CL.fmtMoney(g.currency, g.taxable2025));
      L.push('  2026 rule: 90% cap → losses deductible ' + CL.fmtMoney(g.currency, g.deductible2026) + ' → taxable gambling income ' + CL.fmtMoney(g.currency, g.taxable2026) +
        (g.extraTaxable2026 > 0 ? '  (+' + CL.fmtMoney(g.currency, g.extraTaxable2026) + ' vs 2025)' : ''));
      if (g.phantom2026) L.push('  ⚠ Phantom taxable income: you ended the year down ' + CL.fmtMoney(g.currency, Math.abs(g.net)) + ' but the 90% cap still leaves ' + CL.fmtMoney(g.currency, g.taxable2026) + ' taxable.');
      L.push('');
    });
    L.push('Educational estimate only — not tax or legal advice. Verify with a qualified CPA.');
    L.push('Rules: IRS Publication 529 (12/2026): gambling losses deductible only to 90% of losses and never more than winnings; winnings and losses must be reported separately.');
    return L.join('\n');
  };

  /* ---------------------------------------------------------------- sample */

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  CL.mulberry32 = mulberry32;

  /**
   * Deterministic synthetic dataset: USDT / BTC / SC / GC, 2025 + 2026,
   * realistic sessions, ~4% duplicate ids, and a deliberate 2026 USDT
   * "phantom tax" year: net negative, yet the 90% cap leaves income taxable.
   */
  CL.generateSample = function (seed) {
    var rnd = mulberry32(seed || 20261227);
    var bets = [], seq = 0;
    var GAMES = ['Dice', 'Plinko', 'Limbo', 'Keno', 'Mines', 'Crash', 'Sweet Bonanza', 'Gates of Olympus', 'Sugar Rush', 'Big Bass Bonanza', 'Sugar Rush 1000', 'Chaos Crew'];

    function one(currency, ts, wager, payout, game) {
      seq++;
      bets.push({
        id: 'sample-' + currency.toLowerCase() + '-' + seq,
        ts: ts, currency: currency, wager: round(wager, 8), payout: round(payout, 8),
        game: game || GAMES[Math.floor(rnd() * GAMES.length)], source: 'sample'
      });
    }
    function outcome(wager) {
      var r = rnd();
      if (r < 0.62) return 0;
      if (r < 0.93) return wager * (0.2 + rnd() * 2.4);
      if (r < 0.995) return wager * (3 + rnd() * 15);
      return wager * (20 + rnd() * 120);
    }
    /** Plays one sit-down; returns the session net so callers can shape a year. */
    function sessionBlock(currency, startTs, nBets, wagerFn, force) {
      var ts = startTs, net = 0;
      for (var i = 0; i < nBets; i++) {
        ts += Math.floor(2000 + rnd() * 45000);
        var w = wagerFn();
        var p = force === 'lose' ? 0 : outcome(w);
        one(currency, ts, w, p);
        net += p - w;
      }
      return { ts: ts, net: round(net, 8) };
    }

    // ---------------- 2025: USDT, BTC, SC ----------------
    var t2025 = Date.UTC(2025, 1, 10, 20, 0, 0), s;
    for (s = 0; s < 55; s++) {
      t2025 = sessionBlock('USDT', t2025 + Math.floor(rnd() * 3 * 86400000), 30 + Math.floor(rnd() * 40), function () { return round(0.5 + rnd() * 9, 2); }).ts;
    }
    var tB = Date.UTC(2025, 3, 2, 15, 0, 0);
    for (s = 0; s < 28; s++) {
      tB = sessionBlock('BTC', tB + Math.floor(rnd() * 5 * 86400000), 15 + Math.floor(rnd() * 25), function () { return round(0.0002 + rnd() * 0.0018, 6); }).ts;
    }
    var tS = Date.UTC(2025, 5, 1, 18, 0, 0);
    for (s = 0; s < 30; s++) {
      tS = sessionBlock('SC', tS + Math.floor(rnd() * 4 * 86400000), 20 + Math.floor(rnd() * 30), function () { return round(0.2 + rnd() * 2, 2); }).ts;
    }

    // ---------------- 2026 USDT: shaped so the 2026 90% cap bites ----------------
    // Step 1 — ordinary sessions, tracked exactly.
    var w1 = 0, l1 = 0, t2026 = Date.UTC(2026, 0, 12, 19, 30, 0);
    for (s = 0; s < 26; s++) {
      var res = sessionBlock('USDT', t2026 + Math.floor(rnd() * 4 * 86400000), 35 + Math.floor(rnd() * 35), function () { return round(0.5 + rnd() * 10, 2); });
      t2026 = res.ts;
      if (res.net > 0) w1 += res.net; else l1 += -res.net;
    }
    // Step 2 — four single-spin jackpot sessions, each netting exactly +2,000 USDT.
    for (s = 0; s < 4; s++) {
      var jts = Date.UTC(2026, 2 + s, 8 + s, 21, 0, 0);
      one('USDT', jts, 25, 2025);
      w1 += 2000;
    }
    // Step 3 — loss sessions worth exactly 1.04 x total winnings, so:
    //          net = -0.04W (< 0) and 2026 taxable = W - 0.9 x 1.04W = 0.064W (> 0).
    var W = round(w1, 8), Ltarget = W * 1.04, Ladd = Ltarget - l1;
    var nSess = 24, perSess = 18, wagerEach = Ladd / (nSess * perSess);
    var tl = Date.UTC(2026, 6, 3, 20, 0, 0);
    for (s = 0; s < nSess; s++) {
      tl += Math.floor(rnd() * 2 * 86400000) + 3600000;
      for (var q = 0; q < perSess; q++) {
        tl += Math.floor(3000 + rnd() * 30000);
        one('USDT', tl, round(wagerEach, 8), 0);
      }
      tl += 3600000; // guaranteed session break
    }

    // ---------------- 2026: BTC, SC, GC ----------------
    tB = Date.UTC(2026, 1, 5, 14, 0, 0);
    for (s = 0; s < 24; s++) {
      tB = sessionBlock('BTC', tB + Math.floor(rnd() * 6 * 86400000), 14 + Math.floor(rnd() * 22), function () { return round(0.0002 + rnd() * 0.0015, 6); }).ts;
    }
    tS = Date.UTC(2026, 2, 2, 17, 0, 0);
    for (s = 0; s < 26; s++) {
      tS = sessionBlock('SC', tS + Math.floor(rnd() * 4 * 86400000), 18 + Math.floor(rnd() * 26), function () { return round(0.25 + rnd() * 1.5, 2); }).ts;
    }
    // Stake.us Gold Coins — play money, excluded by default (wagers in hundreds of GC).
    var tG = Date.UTC(2026, 2, 4, 16, 0, 0);
    for (s = 0; s < 18; s++) {
      tG = sessionBlock('GC', tG + Math.floor(rnd() * 4 * 86400000), 12 + Math.floor(rnd() * 18), function () { return 100 + Math.floor(rnd() * 9) * 100; }).ts;
    }

    // free-spin row (zero wager) and ~4% duplicate records to prove dedupe
    one('USDT', Date.UTC(2026, 3, 1, 12, 0, 0), 0, 0.4, 'Daily Race Free Spin');
    var dups = [], dupCount = Math.floor(bets.length * 0.04);
    for (var d = 0; d < dupCount; d++) dups.push(bets[Math.floor(rnd() * bets.length)]);
    bets = bets.concat(dups);
    for (var k = bets.length - 1; k > 0; k--) {
      var r2 = Math.floor(rnd() * (k + 1)), tmp = bets[k]; bets[k] = bets[r2]; bets[r2] = tmp;
    }
    return bets;
  };

  root.CasinoLedger = CL;
  if (typeof module !== 'undefined' && module.exports) module.exports = CL;
})(typeof globalThis !== 'undefined' ? globalThis : this);
