/* Casino Tax Ledger — Web Worker: decompression + parsing off the main thread.
 * Same-origin only (importScripts), no network, no storage. */
importScripts('parsers.js');
var CL = self.CasinoLedger;

self.onmessage = async function (ev) {
  var msg = ev.data || {};
  var started = performance.now();
  try {
    if (msg.type === 'parse-files') {
      var files = msg.files || [];
      var all = [];
      var perFile = [];
      var needsMapping = [];
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var t0 = performance.now();
        try {
          var payloads = await CL.expandFile({ name: f.name, buffer: f.buffer });
          var fileBets = 0, rows = 0, bad = 0, skipped = 0, skippedReasons = { pending: 0, void: 0, cancelled: 0 }, fmt = '', mapping = null, headers = null, platform = '';
          for (var p = 0; p < payloads.length; p++) {
            var pl = payloads[p];
            var lower = pl.name.toLowerCase();
            if (lower.endsWith('.csv')) {
              var head = CL.parseCSVText(pl.text).headers;
              var m = CL.detectMapping(head);
              if (!CL.mappingComplete(m)) {
                var sample = CL.parseCSVText(pl.text).rows.slice(0, 4);
                needsMapping.push({ name: pl.name, headers: head, sample: sample, text: pl.text });
                continue;
              }
            }
            var r = CL.parseTextToBets(pl.name, pl.text, { defaultCurrency: msg.defaultCurrency || 'USDT' });
            all = all.concat(r.bets);
            fileBets += r.bets.length; rows += r.stats.rows; bad += r.stats.invalid || 0;
            skipped += r.stats.skipped || 0;
            if (r.stats.skippedReasons) {
              skippedReasons.pending += r.stats.skippedReasons.pending || 0;
              skippedReasons.void += r.stats.skippedReasons.void || 0;
              skippedReasons.cancelled += r.stats.skippedReasons.cancelled || 0;
            }
            fmt = r.stats.format;
            if (r.bets.length && r.bets[0].platform) platform = r.bets[0].platform;
            if (r.stats.mapping) { mapping = r.stats.mapping; headers = r.stats.headers; }
          }
          perFile.push({ name: f.name, payloads: payloads.length, rows: rows, bets: fileBets, invalid: bad, skipped: skipped, skippedReasons: skippedReasons, format: fmt, platform: platform, headers: headers, mapping: mapping, ms: Math.round(performance.now() - t0) });
        } catch (err) {
          perFile.push({ name: f.name, error: String(err && err.message || err) });
        }
      }
      self.postMessage({ type: 'parsed', bets: all, perFile: perFile, needsMapping: needsMapping, ms: Math.round(performance.now() - started) });
      return;
    }
    if (msg.type === 'parse-csv') {
      var mapping = msg.mapping;
      var rc = CL.csvToBets(msg.text, mapping, msg.defaultCurrency || 'USDT', 'csv');
      self.postMessage({ type: 'parsed', bets: rc.bets, perFile: [{ name: msg.name, rows: rc.stats.rows, bets: rc.stats.valid, invalid: rc.stats.invalid, skipped: 0 }], needsMapping: [], ms: Math.round(performance.now() - started) });
      return;
    }
    if (msg.type === 'expand-only') {
      var out = await CL.expandFile({ name: msg.name, buffer: msg.buffer });
      self.postMessage({ type: 'expanded', payloads: out, ms: Math.round(performance.now() - started) });
      return;
    }
    throw new Error('Unknown message type');
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err && err.message || err), ms: Math.round(performance.now() - started) });
  }
};
