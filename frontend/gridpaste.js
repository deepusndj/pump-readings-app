/* Owner Cost and Stock tables: select a block of cells, copy it, and paste a block
 * (from Excel, Google Sheets or another part of these tables) into many cells at once.
 * Loaded after app.js. Uses event delegation, so it survives the tables being redrawn. */
(function () {
  'use strict';

  var CELL = 'input.cost-cell, input.stock-cell';
  var anchor = null;          // {table, r, c} of the cell a range starts from
  var range = null;           // {table, r1, c1, r2, c2}
  var dragging = false, dragMoved = false;
  var pending = null;         // a paste waiting for "Apply"

  function tableOf(el) { return el && el.closest ? el.closest('table.cost-table, table.stock-table') : null; }
  function grid(table) {
    return [].map.call(table.querySelectorAll('tbody tr'), function (tr) { return [].slice.call(tr.querySelectorAll(CELL)); });
  }
  function posOf(input) {
    var table = tableOf(input); if (!table) return null;
    var g = grid(table);
    for (var r = 0; r < g.length; r++) { var c = g[r].indexOf(input); if (c > -1) return { table: table, r: r, c: c }; }
    return null;
  }
  function clearHighlight() { document.querySelectorAll('.gsel,.gpaste').forEach(function (e) { e.classList.remove('gsel', 'gpaste'); }); }
  function clearRange() { range = null; clearHighlight(); }
  function setRange(a, b) {
    clearHighlight();
    range = { table: a.table, r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
    var g = grid(a.table);
    for (var r = range.r1; r <= range.r2; r++) for (var c = range.c1; c <= range.c2; c++) if (g[r] && g[r][c]) g[r][c].classList.add('gsel');
  }
  function multi() { return range && (range.r1 !== range.r2 || range.c1 !== range.c2); }
  function msgEl(table) { var w = table.closest('div') && table.parentNode; var host = document.getElementById(table.classList.contains('cost-table') ? 'costTableMsg' : 'stockTableMsg'); return host; }
  function say(table, text, cls) {
    var el = msgEl(table); if (!el) return;
    var base = table.classList.contains('cost-table') ? 'cost-table-note' : 'stock-table-note';
    el.className = base + (cls ? ' ' + cls : ''); el.textContent = text;
  }

  /* ---------- selecting ---------- */
  document.addEventListener('mousedown', function (e) {
    var t = e.target;
    if (!(t.matches && t.matches(CELL))) { if (!(t.closest && t.closest('#gpBar'))) clearRange(); return; }
    var p = posOf(t); if (!p) return;
    if (e.shiftKey && anchor && anchor.table === p.table) { e.preventDefault(); setRange(anchor, p); return; }
    anchor = p; dragging = true; dragMoved = false; clearRange();
  });
  document.addEventListener('mouseover', function (e) {
    if (!dragging || !(e.buttons & 1)) { dragging = false; return; }
    var t = e.target; if (!(t.matches && t.matches(CELL))) return;
    var p = posOf(t); if (!p || !anchor || p.table !== anchor.table) return;
    if (p.r === anchor.r && p.c === anchor.c && !dragMoved) return;
    dragMoved = true; setRange(anchor, p);
    var sel = window.getSelection && window.getSelection(); if (sel && sel.removeAllRanges) sel.removeAllRanges();
  });
  document.addEventListener('mouseup', function () { dragging = false; });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { clearRange(); cancelPending(); }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C') && multi()) {
      e.preventDefault(); copyRange();
    }
  });

  /* ---------- copy ---------- */
  function copyRange() {
    var g = grid(range.table), lines = [];
    for (var r = range.r1; r <= range.r2; r++) {
      var row = [];
      for (var c = range.c1; c <= range.c2; c++) row.push(g[r] && g[r][c] ? g[r][c].value.trim() : '');
      lines.push(row.join('\t'));
    }
    var text = lines.join('\n');
    var done = function () { say(range.table, 'Copied ' + (range.r2 - range.r1 + 1) + ' rows × ' + (range.c2 - range.c1 + 1) + ' columns', 'ok'); };
    var fallback = function () {
      var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { say(range.table, 'Could not copy', 'err'); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
  }

  /* ---------- paste ---------- */
  function parseCell(raw) {
    var s = String(raw).replace(/[₹\s]/g, '');
    if (s === '' || s === '-' || s === '–' || s === '—') return { skip: true };
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
    var n = parseNum(s);
    return (isFinite(n) && /^-?[\d.,]+$/.test(s)) ? { value: n } : { bad: true };
  }
  function cancelPending() { pending = null; var bar = document.getElementById('gpBar'); if (bar) bar.remove(); document.querySelectorAll('.gpaste').forEach(function (e) { e.classList.remove('gpaste'); }); }

  document.addEventListener('paste', function (e) {
    var t = e.target; if (!(t.matches && t.matches(CELL))) return;
    var text = (e.clipboardData || window.clipboardData).getData('text');
    var p = posOf(t); if (!p) return;
    var one = !/[\t\n\r]/.test(text.replace(/[\r\n]+$/, ''));
    if (one) {
      // One copied value + several selected cells: fill every selected cell with it.
      if (!(range && range.table === p.table && multi())) return;   // otherwise a normal single paste
      e.preventDefault();
      var pv = parseCell(text.trim());
      if (!pv.value && pv.value !== 0) { say(p.table, 'The copied text is not a number, so nothing was pasted', 'err'); return; }
      var gg = grid(p.table), fills = [];
      for (var rr = range.r1; rr <= range.r2; rr++) for (var cc = range.c1; cc <= range.c2; cc++) if (gg[rr] && gg[rr][cc]) fills.push({ input: gg[rr][cc], value: pv.value });
      showBar(p.table, fills, 0, 0, 'Fill the ' + fills.length + ' selected cells with ' + pv.value + '?');
      return;
    }
    e.preventDefault();
    var start = (range && range.table === p.table && multi()) ? { r: range.r1, c: range.c1 } : { r: p.r, c: p.c };
    var rows = text.replace(/\r/g, '').split('\n'); while (rows.length && rows[rows.length - 1].trim() === '') rows.pop();
    var g = grid(p.table), changes = [], skipped = 0, bad = 0, outside = 0;
    rows.forEach(function (line, i) {
      line.split('\t').forEach(function (cell, j) {
        var r = start.r + i, c = start.c + j, input = g[r] && g[r][c];
        var v = parseCell(cell);
        if (v.skip) { skipped++; return; }
        if (!input) { outside++; return; }
        if (v.bad) { bad++; return; }
        changes.push({ input: input, value: v.value });
      });
    });
    cancelPending(); clearHighlight();
    if (!changes.length) { say(p.table, 'Nothing to paste: no numbers found' + (outside ? ' inside the table' : ''), 'err'); return; }
    showBar(p.table, changes, bad, outside);
  });

  function showBar(table, changes, bad, outside, question) {
    cancelPending();
    changes.forEach(function (ch) { ch.input.classList.add('gpaste'); });
    pending = { table: table, changes: changes };
    var bar = document.createElement('div'); bar.id = 'gpBar'; bar.className = 'gp-bar';
    var label = document.createElement('span');
    label.textContent = (question || ('Paste ' + changes.length + ' value' + (changes.length === 1 ? '' : 's') + ' into the highlighted cells?')) + ' They will replace what is there.' +
      (bad ? ' ' + bad + ' not a number, skipped.' : '') + (outside ? ' ' + outside + ' fall outside the table, skipped.' : '');
    var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'gp-ok'; ok.textContent = 'Apply'; ok.onclick = applyPending;
    var no = document.createElement('button'); no.type = 'button'; no.className = 'gp-no'; no.textContent = 'Cancel'; no.onclick = cancelPending;
    bar.appendChild(label); bar.appendChild(ok); bar.appendChild(no);
    var host = table.closest('.cost-table-wrap, .stock-table-wrap'); host.parentNode.insertBefore(bar, host);
  }

  async function pool(items, worker, size) {
    var i = 0, failed = 0;
    await Promise.all(new Array(size).fill(0).map(async function () {
      while (i < items.length) { var it = items[i++]; try { await worker(it); } catch (err) { failed++; } }
    }));
    return failed;
  }

  async function applyPending() {
    if (!pending) return;
    var job = pending, table = job.table, isCost = table.classList.contains('cost-table');
    document.querySelectorAll('#gpBar button').forEach(function (b) { b.disabled = true; });
    say(table, 'Saving ' + job.changes.length + ' values…', '');
    var items = job.changes.map(function (ch) { return { date: ch.input.dataset.date, key: ch.input.dataset.cat || ch.input.dataset.role, value: ch.value }; });
    var failed = 0;
    try {
      if (isCost) {
        // Cells of the same day are saved one after another (the server updates a whole day at a time,
        // so two saves for one day at once could overwrite each other); different days run side by side.
        var perDate = {};
        items.forEach(function (it) { (perDate[it.date] = perDate[it.date] || []).push(it); });
        failed = 0;
        await pool(Object.keys(perDate), async function (date) {
          for (var k = 0; k < perDate[date].length; k++) {
            var it = perDate[date][k];
            try { await api('PUT', '/costs/' + date + '/category', { category: it.key, amount: it.value, enteredBy: 'Owner (paste)' }, true); }
            catch (err) { failed++; }
          }
        }, 4);
        ownerCostCache = await api('GET', '/costs?limit=1000');
      } else {
        var byDate = {};
        items.forEach(function (it) { (byDate[it.date] = byDate[it.date] || []).push(it); });
        var rates = ratesCache || await getRates();
        failed = await pool(Object.keys(byDate), function (date) {
          var existing = (ownerStockCache || []).find(function (s) { return s.date === date; }) || {};
          var petrol = Object.assign({ dip: null, received: 0, note: '' }, existing.petrol || {});
          var diesel = Object.assign({ dip: null, received: 0, note: '' }, existing.diesel || {});
          byDate[date].forEach(function (it) {
            if (it.key === 'petrolDip') petrol.dip = it.value;
            if (it.key === 'petrolReceived') petrol.received = it.value || 0;
            if (it.key === 'dieselDip') diesel.dip = it.value;
            if (it.key === 'dieselReceived') diesel.received = it.value || 0;
          });
          var cost = (petrol.received || 0) * rates.purchaseCostPetrol + (diesel.received || 0) * rates.purchaseCostDiesel;
          return api('PUT', '/stock/' + date, { petrol: petrol, diesel: diesel, cost: cost, note: existing.note || '', enteredBy: existing.enteredBy || 'Owner (paste)' });
        }, 3);
        var both = await Promise.all([api('GET', '/stock?limit=1000'), api('GET', '/costs?limit=1000')]);
        ownerStockCache = both[0]; ownerCostCache = both[1];
      }
    } catch (err) { failed = failed || items.length; }
    pending = null; clearRange();
    if (isCost) drawOwnerCostTable(); else drawOwnerStockTable();
    var fresh = document.getElementById(isCost ? 'costTableMsg' : 'stockTableMsg');
    if (fresh) {
      fresh.className = (isCost ? 'cost-table-note ' : 'stock-table-note ') + (failed ? 'err' : 'ok');
      fresh.textContent = failed ? 'Pasted with ' + failed + ' problem' + (failed === 1 ? '' : 's') + '. Check the table and paste again if something is missing.' : 'Pasted ' + items.length + ' values';
    }
  }
})();
