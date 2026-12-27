/* Casino Tax Ledger — UI controller. Runs entirely in the page; no network. */
(function () {
  'use strict';
  var CL = window.CasinoLedger;
  var $ = function (id) { return document.getElementById(id); };

  /* ---- network call counter (proof of "0 bytes uploaded") ---- */
  var netCalls = 0;
  var _fetch = window.fetch;
  if (_fetch) window.fetch = function () { netCalls++; bumpNet(); return _fetch.apply(this, arguments); };
  var _xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function () { netCalls++; bumpNet(); return _xhrOpen.apply(this, arguments); };
  function bumpNet() { var el = $('netBadge'); if (el) el.textContent = 'Network calls by this tool: ' + netCalls; }

  /* ---- state ---- */
  var state = {
    bets: [],            // deduped, all currencies
    rawRows: 0,
    duplicates: 0,
    fileMeta: [],
    parseMs: 0,
    source: null,        // 'sample' | 'files' | null
    report: null,
    pendingCsv: null
  };

  var worker = new Worker('worker.js');
  worker.onmessage = onWorkerMessage;
  worker.onerror = function (e) { setStatus('Worker error: ' + (e.message || 'unknown'), true); };

  /* ---- settings ---- */
  function settings() {
    return {
      method: $('mPerBet').getAttribute('aria-checked') === 'true' ? 'perbet' : 'session',
      gapMode: $('gapSel').value === 'day' ? 'day' : 'gap',
      gapMinutes: $('gapSel').value === '60' ? 60 : 30,
      excludeGC: $('gcToggle').checked
    };
  }

  /* ---- worker plumbing ---- */
  function sendFiles(files) {
    var payload = [];
    for (var i = 0; i < files.length; i++) payload.push({ name: files[i].name, buffer: files[i].buffer });
    worker.postMessage({ type: 'parse-files', files: payload, defaultCurrency: 'USDT' });
    setStatus('Reading ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' in a Web Worker…');
  }

  function onWorkerMessage(ev) {
    var msg = ev.data || {};
    if (msg.type === 'error') { setStatus('Could not parse: ' + msg.error, true); return; }
    if (msg.type !== 'parsed') return;

    var before = state.bets.length;
    var merged = state.bets.concat(msg.bets || []);
    var dd = CL.dedupeBets(merged);
    var added = dd.bets.length - before;
    state.bets = dd.bets;
    state.duplicates += (msg.bets || []).length - added;
    state.rawRows += (msg.bets || []).length;
    state.parseMs += msg.ms || 0;
    state.fileMeta = state.fileMeta.concat(msg.perFile || []);
    if (state.source !== 'sample') state.source = 'files';

    renderFileStatus();
    if (msg.needsMapping && msg.needsMapping.length && state.pendingCsv === null) {
      showMapper(msg.needsMapping[0]);
    }
    runCompute();
  }

  /* ---- mapping UI ---- */
  var MAP_FIELDS = [
    ['date', 'Date / time', true], ['wager', 'Wager (amount bet)', true], ['payout', 'Payout (amount returned)', true],
    ['currency', 'Currency', false], ['game', 'Game / market', false], ['id', 'Bet ID', false]
  ];

  function showMapper(info) {
    state.pendingCsv = info;
    var grid = $('mapperGrid');
    grid.innerHTML = '';
    MAP_FIELDS.forEach(function (f) {
      var wrap = document.createElement('label');
      wrap.textContent = f[1] + (f[2] ? ' *' : '');
      var sel = document.createElement('select');
      sel.id = 'map_' + f[0];
      var none = document.createElement('option');
      none.value = '-1'; none.textContent = '— none —';
      sel.appendChild(none);
      info.headers.forEach(function (h, i) {
        var o = document.createElement('option');
        o.value = String(i); o.textContent = h || ('column ' + (i + 1));
        sel.appendChild(o);
      });
      var dm = CL.detectMapping(info.headers);
      if (dm[f[0]] >= 0) sel.value = String(dm[f[0]]);
      wrap.appendChild(sel);
      grid.appendChild(wrap);
    });
    $('mapperFile').textContent = 'Heads up: "' + info.name + '" has no obvious date + wager + payout headers. Pick the columns (preview of the first rows below).';
    var oldPre = document.getElementById('mapperPreview');
    if (oldPre) oldPre.remove();
    var pre = document.createElement('pre');
    pre.id = 'mapperPreview';
    pre.className = 'summarybox';
    pre.textContent = (info.headers || []).join(' , ') + '\n' + (info.sample || []).map(function (r) { return r.join(' , '); }).join('\n');
    grid.parentNode.insertBefore(pre, grid);
    $('mapper').hidden = false;
  }

  $('applyMapping').addEventListener('click', function () {
    if (!state.pendingCsv) return;
    var m = {};
    MAP_FIELDS.forEach(function (f) { m[f[0]] = Number($('map_' + f[0]).value); });
    if (m.date < 0 || m.wager < 0 || m.payout < 0) { setStatus('Pick the date, wager and payout columns to continue.', true); return; }
    worker.postMessage({ type: 'parse-csv', name: state.pendingCsv.name, text: state.pendingCsv.text, mapping: m, defaultCurrency: ($('mapDefaultCurrency').value || 'USDT').trim() || 'USDT' });
    $('mapper').hidden = true;
    state.pendingCsv = null;
    setStatus('Parsing mapped CSV…');
  });

  /* ---- compute + render ---- */
  function runCompute() {
    var t0 = performance.now();
    state.report = CL.compute(state.bets, settings());
    state.report.duplicatesRemoved = state.duplicates;
    render(state.report, Math.round(performance.now() - t0));
    if ($('saveToggle').checked) idbSave(state.bets);
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function render(r, computeMs) {
    var res = $('results');
    if (!r.groups.length) { res.hidden = true; return; }
    res.hidden = false;

    // phantom banner
    var ph = r.groups.filter(function (g) { return g.phantom2026; });
    var banner = $('phantomBanner');
    if (ph.length) {
      banner.hidden = false;
      banner.innerHTML = '';
      banner.appendChild(el('strong', null, 'Phantom taxable income detected (2026 rule): '));
      var txt = ph.map(function (g) {
        return g.year + ' ' + g.currency + ' — you finished down ' + CL.fmtMoney(g.currency, Math.abs(g.net)) +
          ', yet the 90% cap still leaves ' + CL.fmtMoney(g.currency, g.taxable2026) + ' taxable';
      }).join(' · ');
      banner.appendChild(document.createTextNode(txt + '. Under 2025 rules this would have been ' +
        ph.map(function (g) { return CL.fmtMoney(g.currency, g.taxable2025) + ' (' + g.currency + ')'; }).join(', ') + '.'));
    } else banner.hidden = true;

    // cards
    var cards = $('summaryCards');
    cards.innerHTML = '';
    function card(k, vNode, sub, cls) {
      var c = el('div', 'card' + (cls ? ' ' + cls : ''));
      c.appendChild(el('div', 'k', k));
      c.appendChild(vNode);
      if (sub) c.appendChild(el('div', 's', sub));
      cards.appendChild(c);
    }
    card('Bets analysed', el('div', 'v', r.includedBets.toLocaleString('en-US')),
      r.duplicatesRemoved ? (r.duplicatesRemoved.toLocaleString('en-US') + ' duplicates removed · ' + r.gcExcluded.toLocaleString('en-US') + ' GC excluded') :
        (r.gcExcluded.toLocaleString('en-US') + ' Gold Coin bets excluded'));
    card('Year × currency ledgers', el('div', 'v', String(r.groups.length)),
      r.years.join(', ') + ' · ' + r.currencies.join(', '));
    var netDiv = el('div', 'v');
    netDiv.style.fontSize = '15px'; netDiv.style.lineHeight = '1.45';
    r.currencies.forEach(function (c) {
      var n = 0;
      r.groups.forEach(function (g) { if (g.currency === c) n += g.net; });
      netDiv.appendChild(el('div', null, CL.fmtMoney(c, n) + ' ' + c));
    });
    card('Net P&L, all years', netDiv, 'Grouped by currency — never summed across coins');
    var t26Div = el('div', 'v');
    t26Div.style.fontSize = '15px'; t26Div.style.lineHeight = '1.45';
    var any26 = false;
    r.groups.forEach(function (g) {
      if (g.year !== 2026) return;
      any26 = true;
      t26Div.appendChild(el('div', null, CL.fmtMoney(g.currency, g.taxable2026) + ' ' + g.currency));
    });
    if (!any26) t26Div.textContent = '—';
    card('2026 taxable gambling income', t26Div, 'After 90% loss cap, per currency', any26 ? 'warn' : '');
    card('Phantom-tax warnings', el('div', 'v', String(ph.length)), ph.length ? 'Net down but still taxed in 2026' : 'None', ph.length ? 'bad' : '');

    // ledger table
    var body = $('ledgerBody');
    body.innerHTML = '';
    r.groups.forEach(function (g) {
      var tr = el('tr', g.phantom2026 ? 'phantom' : '');
      function td(v, cls) { var c = el('td', cls, v); tr.appendChild(c); return c; }
      td(String(g.year));
      td(g.currency, 'cur');
      td(g.totalBets.toLocaleString('en-US'), 'num');
      td(g.sessionCount.toLocaleString('en-US'), 'num');
      td(CL.fmtMoney(g.currency, g.wagered), 'num');
      td(CL.fmtMoney(g.currency, g.payouts), 'num');
      td(CL.fmtMoney(g.currency, g.net), 'num ' + (g.net > 0 ? 'pos' : (g.net < 0 ? 'neg' : '')));
      td(CL.fmtMoney(g.currency, g.grossWinnings), 'num');
      td(CL.fmtMoney(g.currency, g.grossLosses), 'num');
      td(CL.fmtMoney(g.currency, g.deductible2026), 'num');
      td(CL.fmtMoney(g.currency, g.taxable2026), 'num ' + (g.taxable2026 > 0 ? 'warnv' : ''));
      td(g.extraTaxable2026 > 0 ? '+' + CL.fmtMoney(g.currency, g.extraTaxable2026) : CL.fmtMoney(g.currency, g.extraTaxable2026), 'num ' + (g.extraTaxable2026 > 0 ? 'warnv' : ''));
      td(CL.fmtMoney(g.currency, g.deductible2025), 'num');
      td(CL.fmtMoney(g.currency, g.taxable2025), 'num');
      body.appendChild(tr);
    });
    $('ledgerFoot').textContent = 'Gross winnings = the sum of winning session nets (or winning bets in per-bet mode); gross losses = the sum of losing results. ' +
      'Deductible 2025 = min(gross losses, gross winnings). Deductible 2026 = min(90% of gross losses, gross winnings). ' +
      'Per IRS Pub. 529, winnings and losses are reported separately and losses are an itemised deduction — this table is an estimate, not a return.';

    var o = r.opts;
    $('methodNote').textContent = 'Active method: ' + (o.method === 'session'
      ? 'Session method — a new session starts after ' + (o.gapMode === 'day' ? 'a UTC day change' : o.gapMinutes + ' minutes of inactivity') + ', and sessions never cross a calendar year.'
      : 'Per-bet method — every bet is counted individually (payout minus wager), which inflates both gross winnings and gross losses.') +
      ' Duplicates are removed on bet ID before any maths.';

    // compare table
    var cb = $('compareBody');
    cb.innerHTML = '';
    r.groups.forEach(function (g) {
      var tr = el('tr');
      function td(v, cls) { tr.appendChild(el('td', cls, v)); }
      td(String(g.year)); td(g.currency, 'cur');
      td(CL.fmtMoney(g.currency, g.sessionWinnings), 'num');
      td(CL.fmtMoney(g.currency, g.sessionLosses), 'num');
      td(CL.fmtMoney(g.currency, g.perBetWinnings), 'num');
      td(CL.fmtMoney(g.currency, g.perBetLosses), 'num');
      var infl = g.perBetWinnings - g.sessionWinnings;
      td(CL.fmtMoney(g.currency, infl), 'num ' + (infl > 0 ? 'warnv' : ''));
      cb.appendChild(tr);
    });

    // platform breakdown + filing method comparison
    renderPlatforms(r);
    renderFilingCompare(r);

    // print statement + summary
    renderPrint(r);
    $('summaryBox').textContent = CL.buildSummaryText(r);
    $('runMeta').textContent = 'Parsed ' + state.rawRows.toLocaleString('en-US') + ' raw bet rows from ' + state.fileMeta.length.toLocaleString('en-US') +
      ' payload' + (state.fileMeta.length === 1 ? '' : 's') + ' · ' + state.duplicates.toLocaleString('en-US') + ' duplicates removed · ' +
      r.gcExcluded.toLocaleString('en-US') + ' GC excluded · parse ' + state.parseMs.toLocaleString('en-US') + ' ms · maths ' + (computeMs || 0) + ' ms' +
      (state.source === 'sample' ? ' · sample dataset' : '');
    bumpNet();
    setStatus('Ledger ready — ' + r.groups.length + ' year × currency group' + (r.groups.length === 1 ? '' : 's') + ' × ' + r.includedBets.toLocaleString('en-US') + ' unique bets.');
  }

  function renderPlatforms(r) {
    var body = $('platformBody');
    if (!body) return;
    body.innerHTML = '';
    (r.platforms || []).forEach(function (p) {
      var tr = el('tr');
      function td(v, cls) { tr.appendChild(el('td', cls, v)); }
      td(p.platform);
      td(p.currency, 'cur');
      td(p.bets.toLocaleString('en-US'), 'num');
      td(CL.fmtMoney(p.currency, p.wagered), 'num');
      td(CL.fmtMoney(p.currency, p.payouts), 'num');
      td(CL.fmtMoney(p.currency, p.net), 'num ' + (p.net > 0 ? 'pos' : (p.net < 0 ? 'neg' : '')));
      body.appendChild(tr);
    });
  }

  function renderFilingCompare(r) {
    var body = $('filingCompareBody');
    if (!body) return;
    body.innerHTML = '';
    r.groups.forEach(function (g) {
      var zero = g.currency === 'USD' ? '$0' : '0 ' + g.currency;
      var tr = el('tr');
      function td(v, cls) { tr.appendChild(el('td', cls, v)); }
      td(String(g.year)); td(g.currency, 'cur');
      td('Standard deduction (Schedule 1, Line 8b)', null);
      td(zero, 'num');
      td(CL.fmtMoney(g.currency, g.standardTaxable2026), 'num warnv');
      body.appendChild(tr);
      tr = el('tr');
      td(String(g.year)); td(g.currency, 'cur');
      td('Itemize — Schedule A, Line 16 (90% cap)', null);
      td(CL.fmtMoney(g.currency, g.itemizedDeductible2026), 'num');
      td(CL.fmtMoney(g.currency, g.itemizedTaxable2026), 'num ' + (g.itemizedTaxable2026 > 0 ? 'warnv' : ''));
      body.appendChild(tr);
    });
    var note = $('filingCompareNote');
    if (note) note.textContent = 'Standard deduction: gambling losses are not deductible, so taxable gambling income is 100% of gross winnings (Schedule 1, Line 8b). ' +
      'Itemizing: deductible losses = min(90% × gross losses, gross winnings) under the 2026 rule, reported on Schedule A, Line 16. ' +
      'Itemizing only beats the standard deduction when total itemized deductions exceed the taxpayer’s standard deduction. ' +
      'USD groups can be compared directly; crypto groups are shown in their own currency — convert to USD at the applicable rate first. ' +
      'For 2026, the Form W-2G reporting threshold for non-slot wagers rose to $2,000 (300× wager rule); all gambling winnings remain taxable even without a W-2G.';
  }

  /* ---- printable statement ---- */
  function renderPrint(r) {
    var root = $('printStatement');
    root.innerHTML = '';
    root.appendChild(el('h1', null, 'Gambling Win/Loss Statement (estimated)'));
    root.appendChild(el('p', 'ps-sub', 'Generated locally from the player\u2019s own casino archive · ' + new Date().toISOString().slice(0, 10) +
      ' · Method: ' + (r.opts.method === 'session' ? 'session (gap ' + (r.opts.gapMode === 'day' ? 'daily UTC' : r.opts.gapMinutes + ' min') + ')' : 'per-bet') +
      ' · Bets: ' + r.includedBets.toLocaleString('en-US') + ' unique' + (r.gcExcluded ? ' · ' + r.gcExcluded.toLocaleString('en-US') + ' Gold Coin bets excluded' : '')));

    r.groups.forEach(function (g) {
      var b = el('div', 'ps-block');
      b.appendChild(el('h2', null, g.year + ' · ' + g.currency));
      var t = el('table');
      var rows = [
        ['Bets', g.totalBets.toLocaleString('en-US')], ['Sessions', g.sessionCount.toLocaleString('en-US')],
        ['Total wagered', CL.fmtMoney(g.currency, g.wagered)], ['Total payouts', CL.fmtMoney(g.currency, g.payouts)],
        ['Net profit / (loss)', CL.fmtMoney(g.currency, g.net)],
        ['Gross winnings (reported separately)', CL.fmtMoney(g.currency, g.grossWinnings)],
        ['Gross losses (reported separately)', CL.fmtMoney(g.currency, g.grossLosses)],
        ['2025 rule — deductible loss: min(losses, winnings)', CL.fmtMoney(g.currency, g.deductible2025)],
        ['2025 rule — taxable gambling income', CL.fmtMoney(g.currency, g.taxable2025)],
        ['2026 rule — deductible loss: min(90% of losses, winnings)', CL.fmtMoney(g.currency, g.deductible2026)],
        ['2026 rule — taxable gambling income', CL.fmtMoney(g.currency, g.taxable2026)],
        ['2026 extra taxable vs 2025', CL.fmtMoney(g.currency, g.extraTaxable2026)]
      ];
      rows.forEach(function (rw) {
        var tr = el('tr');
        tr.appendChild(el('td', null, rw[0]));
        var v = el('td', 'num', rw[1]);
        v.style.textAlign = 'right';
        tr.appendChild(v);
        t.appendChild(tr);
      });
      b.appendChild(t);
      b.appendChild(el('h3', null, 'Filing Method Comparison (2026)'));
      var ft = el('table');
      var frows = [
        ['Filing method', 'Deductible gambling losses', 'Taxable gambling income'],
        ['Standard deduction (Schedule 1, Line 8b)', g.currency === 'USD' ? '$0' : '0 ' + g.currency, CL.fmtMoney(g.currency, g.standardTaxable2026)],
        ['Itemize — Schedule A, Line 16 (90% cap)', CL.fmtMoney(g.currency, g.itemizedDeductible2026), CL.fmtMoney(g.currency, g.itemizedTaxable2026)]
      ];
      frows.forEach(function (rw, ri) {
        var tr = el('tr');
        rw.forEach(function (cell, ci) {
          var c = el(ri === 0 ? 'th' : 'td', ci > 0 ? 'num' : null, cell);
          if (ci > 0) c.style.textAlign = 'right';
          tr.appendChild(c);
        });
        ft.appendChild(tr);
      });
      b.appendChild(ft);
      if (g.phantom2026) {
        b.appendChild(el('div', 'ps-phantom', 'Phantom taxable income: the year ended down ' + CL.fmtMoney(g.currency, Math.abs(g.net)) +
          ' but the 2026 90% limitation on the loss deduction leaves ' + CL.fmtMoney(g.currency, g.taxable2026) + ' of taxable gambling income.'));
      }
      root.appendChild(b);
    });

    if (r.platforms && r.platforms.length) {
      var pb = el('div', 'ps-block');
      pb.appendChild(el('h2', null, 'Platform breakdown (IRS recordkeeping)'));
      var pt = el('table');
      var prow = ['Platform', 'Currency', 'Bets', 'Wagered', 'Payouts', 'Net P&L'];
      var htr = el('tr');
      prow.forEach(function (h, i) { htr.appendChild(el('th', i >= 2 ? 'num' : null, h)); });
      pt.appendChild(htr);
      r.platforms.forEach(function (p) {
        var tr = el('tr');
        [p.platform, p.currency, p.bets.toLocaleString('en-US'), CL.fmtMoney(p.currency, p.wagered), CL.fmtMoney(p.currency, p.payouts), CL.fmtMoney(p.currency, p.net)].forEach(function (v, i) {
          var c = el('td', i >= 2 ? 'num' : null, v);
          if (i >= 2) c.style.textAlign = 'right';
          tr.appendChild(c);
        });
        pt.appendChild(tr);
      });
      pb.appendChild(pt);
      pb.appendChild(el('p', 'ps-note', 'Platform names are listed for IRS Publication 529 recordkeeping. Figures are grouped by year and currency; different currencies are never combined. ' +
        'For 2026, the Form W-2G reporting threshold for non-slot wagers rose to $2,000 (300× wager rule); all gambling winnings remain taxable even without a W-2G.'));
      root.appendChild(pb);
    }

    root.appendChild(el('p', 'ps-disc', 'EDUCATIONAL ESTIMATE — NOT TAX OR LEGAL ADVICE. Figures come from the player\u2019s own exported bet records and depend on how a qualified preparer applies the rules. ' +
      'Winnings are reported in full; gambling losses are an itemised deduction limited by IRC §165(d) as amended: for tax years beginning after 31 Dec 2025 the deduction is limited to 90% of losses and may not exceed winnings (IRS Publication 529, 12/2026). ' +
      'Itemizing only beats the standard deduction if total itemized deductions exceed the taxpayer\u2019s standard deduction; crypto figures must be converted to USD before comparison. ' +
      'Session grouping uses an inactivity gap and does not create a legal conclusion about what a “session” is. Verify with a CPA.'));
    var sign = el('div', 'ps-sign');
    sign.appendChild(el('span', null, 'Prepared by / date'));
    sign.appendChild(el('span', null, 'Reviewed by CPA / date'));
    root.appendChild(sign);
  }

  /* ---- file status ---- */
  function renderFileStatus() {
    var box = $('fileStatus');
    box.innerHTML = '';
    state.fileMeta.slice(-8).forEach(function (f) {
      var line = el('div');
      if (f.error) line.innerHTML = '<span class="err">' + escapeHtml(f.name) + ' — ' + escapeHtml(f.error) + '</span>';
      else {
        var text = f.name + ' → ' + (f.payloads > 1 ? f.payloads + ' daily files · ' : '') + (f.rows || 0).toLocaleString('en-US') + ' rows · ' + (f.bets || 0).toLocaleString('en-US') + ' parsed';
        if (f.invalid) text += ' · ' + f.invalid + ' invalid';
        if (f.skipped) {
          var sr = f.skippedReasons || {}, bits = [];
          if (sr.pending) bits.push('Pending ' + sr.pending);
          if (sr.void) bits.push('Void ' + sr.void);
          if (sr.cancelled) bits.push('Cancelled ' + sr.cancelled);
          text += ' · ' + f.skipped + ' skipped' + (bits.length ? ' (' + bits.join(', ') + ')' : '');
        }
        if (f.platform) text += ' · ' + f.platform;
        if (f.ms) text += ' · ' + f.ms + ' ms';
        line.textContent = text;
      }
      box.appendChild(line);
    });
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function setStatus(text, isErr) { var s = $('statusText'); s.textContent = text; s.style.color = isErr ? 'var(--bad)' : ''; }

  /* ---- IndexedDB (local save) ---- */
  var DB_NAME = 'casino-tax-ledger', STORE = 'bets';
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { var db = req.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' }); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbSave(bets) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite'), st = tx.objectStore(STORE);
        st.clear();
        var CH = 5000;
        for (var i = 0; i < bets.length; i += CH) {
          var chunk = bets.slice(i, i + CH);
          for (var j = 0; j < chunk.length; j++) st.put(chunk[j]);
        }
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    }).catch(function (e) { setStatus('Could not save locally: ' + (e && e.message || e), true); });
  }
  function idbLoad() {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readonly'), req = tx.objectStore(STORE).getAll();
        req.onsuccess = function () { db.close(); resolve(req.result || []); };
        req.onerror = function () { db.close(); reject(req.error); };
      });
    }).catch(function () { return []; });
  }
  function idbClear() {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).clear();
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); resolve(); };
      });
    }).catch(function () { });
  }

  $('saveToggle').addEventListener('change', function () {
    localStorage.setItem('ctl-save', this.checked ? '1' : '0');
    if (this.checked) { setStatus('Saving ' + state.bets.length.toLocaleString('en-US') + ' bets to this browser\u2019s IndexedDB…'); idbSave(state.bets).then(function () { setStatus('Saved locally in this browser only.'); }); }
    else { idbClear().then(function () { setStatus('Local copy deleted. Nothing is stored.'); }); }
  });
  $('wipeBtn').addEventListener('click', function () {
    idbClear().then(function () {
      state.bets = []; state.rawRows = 0; state.duplicates = 0; state.fileMeta = []; state.parseMs = 0; state.source = null; state.report = null; state.pendingCsv = null;
      $('saveToggle').checked = false; localStorage.setItem('ctl-save', '0');
      $('results').hidden = true; $('fileStatus').innerHTML = ''; $('mapper').hidden = true;
      setStatus('Local data wiped. Nothing is stored in this browser.');
    });
  });

  /* ---- files ---- */
  var fileInput = $('fileInput'), dropzone = $('dropzone');

  dropzone.addEventListener('click', function (e) { if (e.target.closest('button,label,input,select,a')) return; fileInput.click(); });
  dropzone.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  fileInput.addEventListener('change', function () { if (this.files && this.files.length) handleFileList(this.files); this.value = ''; });

  ['dragenter', 'dragover'].forEach(function (t) { dropzone.addEventListener(t, function (e) { e.preventDefault(); e.stopPropagation(); dropzone.classList.add('drag'); }); });
  ['dragleave', 'dragend'].forEach(function (t) { dropzone.addEventListener(t, function (e) { e.preventDefault(); dropzone.classList.remove('drag'); }); });
  dropzone.addEventListener('drop', function (e) {
    e.preventDefault(); e.stopPropagation(); dropzone.classList.remove('drag');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFileList(e.dataTransfer.files);
  });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });

  function handleFileList(fileList) {
    $('mapper').hidden = true; state.pendingCsv = null;
    var files = [];
    for (var i = 0; i < fileList.length; i++) files.push(fileList[i]);
    Promise.all(files.map(function (f) {
      return f.arrayBuffer().then(function (buf) { return { name: f.name, buffer: buf }; });
    })).then(function (payload) {
      sendFiles(payload);
    }).catch(function (err) { setStatus('Could not read file: ' + (err && err.message || err), true); });
  }

  /* ---- sample ---- */
  $('sampleBtn').addEventListener('click', function () {
    var t0 = performance.now();
    var raw = CL.generateSample();
    var dd = CL.dedupeBets(raw);
    state.bets = dd.bets;
    state.rawRows = raw.length;
    state.duplicates = dd.duplicates;
    state.parseMs = Math.round(performance.now() - t0);
    state.source = 'sample';
    state.fileMeta = [{ name: 'sample-dataset (synthetic Stake + Stake.us style archive)', rows: raw.length, bets: raw.length, payloads: 1, platform: 'Stake / Stake.us' }];
    $('mapper').hidden = true; state.pendingCsv = null;
    renderFileStatus();
    runCompute();
  });

  $('sampleMixBtn').addEventListener('click', function () {
    var t0 = performance.now();
    var raw = CL.generateMixedSample();
    var dd = CL.dedupeBets(raw);
    state.bets = dd.bets;
    state.rawRows = raw.length;
    state.duplicates = dd.duplicates;
    state.parseMs = Math.round(performance.now() - t0);
    state.source = 'sample';
    state.fileMeta = [{ name: 'sample-mix (synthetic Pikkit + sportsbook CSV + crypto archive)', rows: raw.length, bets: raw.length, payloads: 1, platform: 'USD sportsbook + crypto' }];
    $('mapper').hidden = true; state.pendingCsv = null;
    renderFileStatus();
    runCompute();
  });

  $('clearBtn').addEventListener('click', function () {
    state.bets = []; state.rawRows = 0; state.duplicates = 0; state.fileMeta = []; state.parseMs = 0; state.source = null; state.report = null;
    $('results').hidden = true; $('fileStatus').innerHTML = ''; $('mapper').hidden = true; state.pendingCsv = null;
    setStatus('Cleared. Waiting for a file — or press a sample button.');
  });

  /* ---- settings listeners ---- */
  function setMethod(m) {
    var isSession = m === 'session';
    $('mSession').classList.toggle('is-on', isSession);
    $('mPerBet').classList.toggle('is-on', !isSession);
    $('mSession').setAttribute('aria-checked', String(isSession));
    $('mPerBet').setAttribute('aria-checked', String(!isSession));
    $('gapSel').disabled = !isSession;
    runCompute();
  }
  $('mSession').addEventListener('click', function () { setMethod('session'); });
  $('mPerBet').addEventListener('click', function () { setMethod('perbet'); });
  ['gapSel', 'gcToggle'].forEach(function (id) { $(id).addEventListener('change', runCompute); });
  ['koinlyMode', 'tagCol'].forEach(function (id) { $(id).addEventListener('change', function () { /* applies at export */ }); });

  /* ---- exports ---- */
  function download(filename, text, mime) {
    var blob = new Blob([text], { type: (mime || 'text/csv') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
  }
  function yearTag(r) { var ys = r.years; return ys.length ? ys[0] + (ys.length > 1 ? '-' + ys[ys.length - 1] : '') : 'export'; }

  $('printBtn').addEventListener('click', function () {
    if (!state.report || !state.report.groups.length) { setStatus('Load a file first.', true); return; }
    renderPrint(state.report);
    window.print();
  });

  $('koinlyBtn').addEventListener('click', function () {
    if (!state.report || !state.report.groups.length) { setStatus('Load a file first.', true); return; }
    var out = CL.buildKoinlyCSV(state.report, { mode: $('koinlyMode').value, tagColumn: $('tagCol').value });
    download('koinly-gambling-' + yearTag(state.report) + '.csv', out.csv, 'text/csv');
    setStatus('Koinly CSV downloaded: ' + out.rows.toLocaleString('en-US') + ' rows, columns: ' + out.headers.join(', '));
  });

  $('detailBtn').addEventListener('click', function () {
    if (!state.report || !state.report.groups.length) { setStatus('Load a file first.', true); return; }
    var csv = CL.buildDetailCSV(state.bets, state.report);
    download('casino-ledger-' + state.report.opts.method + '-' + yearTag(state.report) + '.csv', CL.withBOM(csv), 'text/csv');
    setStatus('Detailed CSV downloaded (' + (state.report.opts.method === 'session' ? state.report.sessions.length.toLocaleString('en-US') + ' sessions' : state.report.includedBets.toLocaleString('en-US') + ' bets') + ').');
  });

  $('copyBtn').addEventListener('click', function () {
    if (!state.report || !state.report.groups.length) { setStatus('Load a file first.', true); return; }
    var text = CL.buildSummaryText(state.report);
    var box = $('summaryBox'); box.hidden = false; box.textContent = text;
    function fallback() {
      var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) { }
      ta.remove(); setStatus('Summary copied to clipboard.');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { setStatus('Summary copied to clipboard.'); }, fallback);
    else fallback();
  });

  /* ---- theme ---- */
  function applyTheme(t) { document.documentElement.setAttribute('data-theme', t); $('themeBtn').textContent = t === 'dark' ? 'Dark' : 'Light'; localStorage.setItem('ctl-theme', t); }
  $('themeBtn').addEventListener('click', function () { applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'); });
  applyTheme(localStorage.getItem('ctl-theme') || 'dark');

  /* ---- boot ---- */
  if (localStorage.getItem('ctl-save') === '1') {
    $('saveToggle').checked = true;
    idbLoad().then(function (saved) {
      if (saved && saved.length) {
        state.bets = saved; state.source = 'files';
        state.rawRows = saved.length;
        state.fileMeta = [{ name: 'restored from this browser (IndexedDB)', rows: saved.length, bets: saved.length, payloads: 1, ms: 0 }];
        renderFileStatus();
        runCompute();
        setStatus('Restored ' + saved.length.toLocaleString('en-US') + ' saved bets from this browser only.');
      }
    });
  }

  // expose a tiny read-only hook for automated QA (no behaviour change)
  window.__ctl = {
    state: state,
    netCalls: function () { return netCalls; },
    lastComputed: function () { return state.report; }
  };
})();
