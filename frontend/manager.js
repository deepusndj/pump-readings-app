/* Manager: Balance sheet + Creditors accounts.
 * Loaded after app.js. Talks to /api/bs/*. All server text is written with
 * textContent / .value, never innerHTML. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById('mgr_' + id); };
  var fmt = function (n) {
    var s = Math.abs(n).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (n < 0 ? '−' : '') + '₹' + s;
  };
  var num = function (v) { var n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };
  var DENOMS = [[500, '₹500'], [200, '₹200'], [100, '₹100'], [50, '₹50'], [20, '₹20'], [10, '₹10']];
  var SIMPLE = ['float', 's_petrol', 's_diesel', 's_gas', 's_oil', 's_bw', 's_card', 's_fleet',
    'tl_petrol', 'tl_diesel', 'tr_petrol', 'tr_diesel'];

  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function toast(msg, bad) {
    var t = $('toast');
    t.textContent = msg;
    t.style.background = bad ? 'var(--alert)' : 'var(--ok)';
    t.style.color = bad ? '#fff' : '#06231b';
    t.hidden = false;
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.hidden = true; }, 3200);
  }
  function goto(el) { try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { } }
  function dshort(d) {
    try { return new Date(d + 'T00:00:00').toLocaleDateString('en-NZ', { day: 'numeric', month: 'short' }); } catch (e) { return d; }
  }

  /* ---------------- API ---------------- */
  async function call(method, path, body) {
    var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    var res = await fetch('/api/bs' + path, opts);
    if (!res.ok) {
      var detail = '';
      try { detail = (await res.json()).detail || ''; } catch (e) { }
      var err = new Error(typeof detail === 'string' && detail ? detail : 'Request failed (' + res.status + ')');
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  /* ---------------- state ---------------- */
  var creditors = [];      // [{id,name,opening}] from /config
  var expNames = [], staffNames = [];
  var dayInfo = null;      // /day/{date} for the meter check
  var baseRates = { petrol: 0, diesel: 0 };
  var curKey = null;       // "date|shift"
  var prog = blankProg();
  var touched = false, touched1 = false;
  var S = {};
  var VIEW = 'menu', cameFromSheet = false;
  var loadToken = 0;

  async function loadConfig(skipDate, skipShift) {
    var c = await call('GET', '/config' + (skipDate && skipShift ? '?exclude_date=' + encodeURIComponent(skipDate) + '&exclude_shift=' + encodeURIComponent(skipShift) : ''));
    applyConfig(c);
  }
  function applyConfig(c) {
    creditors = c.creditors || [];
    expNames = c.expenseNames || [];
    staffNames = c.staffNames || [];
    lenders = c.lenders || [];
  }
  var lenders = [];   // [{name, owing}] from the server; owing leaves out the shift being edited
  function lenderNames() {
    var names = lenders.map(function (l) { return l.name; }), seen = {};
    names.forEach(function (n) { seen[n.toLowerCase()] = 1; });
    borrows.querySelectorAll('.exp').forEach(function (r) {   // a lender typed in this sheet is offered at once
      var n = r.querySelector('.b-d').value.trim().replace(/\s+/g, ' '), a = num(r.querySelector('.b-a').value);
      if (n && a > 0 && !seen[n.toLowerCase()]) { seen[n.toLowerCase()] = 1; names.push(n); }
    });
    return names;
  }
  function validLend(v) { v = String(v || '').trim().toLowerCase(); return !!v && lenderNames().some(function (n) { return n.toLowerCase() === v; }); }
  function crNames() { return creditors.map(function (c) { return c.name; }); }
  function validCr(v) {
    v = String(v || '').trim().toLowerCase();
    return !!v && crNames().some(function (n) { return n.toLowerCase() === v; });
  }

  /* ---------------- views ---------------- */
  var TITLES = { menu: ['Manager', 'Choose an option'], sheet: ['Manager', 'Balance sheet'], cred: ['Manager', 'Creditors accounts'], borr: ['Manager', 'Borrowings'], ownm: ['Owner', 'Choose an option'], obs: ['Owner', 'Balance sheet'], odr: ['Owner', 'Daily report'], cash: ['Manager', 'Cash management'] };
  var cashAdmin = false;
  function show(which) {
    if (VIEW === 'sheet' && which !== 'sheet') flush();
    ['menu', 'sheet', 'cred', 'borr', 'ownm', 'obs', 'odr', 'cash'].forEach(function (k) { $(k).hidden = (k !== which); });
    VIEW = which;
    $('backBtn').innerHTML = (which === 'menu' || which === 'ownm') ? '&larr; Switch' : ((which === 'cash' && cashAdmin) || which === 'obs' || which === 'odr') ? '&larr; Owner menu' : (which === 'cred' && cameFromSheet ? '&larr; Balance sheet' : '&larr; Manager');
    $('hTitle').textContent = (which === 'cash' && cashAdmin) ? 'Owner' : TITLES[which][0];
    $('hSub').textContent = (which === 'cash' && cashAdmin) ? 'Cash management Admin' : TITLES[which][1];
    cbClose();
    window.scrollTo(0, 0);
  }
  window.openManager = async function () {
    document.getElementById('roleScreen').classList.add('hidden');
    document.getElementById('appWrap').classList.add('hidden');
    document.getElementById('mgrApp').classList.remove('hidden');
    cameFromSheet = false; cashAdmin = false;
    show('menu');
    try { await loadConfig(); } catch (e) { toast('Could not load the lists. Check the connection.', true); }
  };
  function leaveManager() {
    flush();
    document.getElementById('mgrApp').classList.add('hidden');
    if (typeof renderRoleScreen === 'function') renderRoleScreen();
  }
  $('backBtn').onclick = function () {
    if (VIEW === 'menu' || VIEW === 'ownm') { if (VIEW === 'ownm' && typeof ownerPasswordMem !== 'undefined') ownerPasswordMem = null; leaveManager(); return; }
    if ((VIEW === 'cash' && cashAdmin) || VIEW === 'obs' || VIEW === 'odr') { show('ownm'); return; }
    if (VIEW === 'cred' && cameFromSheet) { cameFromSheet = false; openSheet(); return; }
    cameFromSheet = false;
    show('menu');
  };
  $('mgrBs').onclick = function () { openSheet(); };
  $('mgrCr').onclick = function () { cameFromSheet = false; openCred(); };
  $('mgrBr').onclick = function () { cameFromSheet = false; openBorr(); };
  $('mgrCash').onclick = function () { cashAdmin = false; cameFromSheet = false; openCash(); };

  /* ---------------- owner menu ---------------- */
  window.openOwnerMenu = function () {
    document.getElementById('roleScreen').classList.add('hidden');
    document.getElementById('appWrap').classList.add('hidden');
    document.getElementById('mgrApp').classList.remove('hidden');
    cashAdmin = false; cameFromSheet = false;
    show('ownm');
  };
  $('ownPump').onclick = function () {
    document.getElementById('mgrApp').classList.add('hidden');
    if (typeof window.openPumpChooser === 'function') window.openPumpChooser('owner');
    else if (typeof enterApp === 'function') enterApp('owner');
  };
  $('ownCash').onclick = function () { cashAdmin = true; openCash(); };

  /* ---------------- owner: balance sheet, cash in hand per day (view only) ---------------- */
  var obsDays = [], obsMonth = '';
  $('ownBs').onclick = async function () {
    show('obs'); obsMonth = today().slice(0, 7);
    $('obs_list').innerHTML = '<p class="note" style="margin:10px">Loading&hellip;</p>';
    try { obsDays = (await cashCall('GET', '/days')).days; } catch (e) { obsDays = []; toast('Could not load the balance sheet. ' + e.message, true); }
    if (obsDays.length && !obsDays.some(function (d) { return d.date.slice(0, 7) === obsMonth; })) obsMonth = obsDays[0].date.slice(0, 7);
    renderObs();
  };
  function shiftMonth(m, k) { var y = +m.slice(0, 4), n = +m.slice(5, 7) - 1 + k; y += Math.floor(n / 12); n = ((n % 12) + 12) % 12; return y + '-' + String(n + 1).padStart(2, '0'); }
  $('obs_prev').onclick = function () { obsMonth = shiftMonth(obsMonth, -1); renderObs(); };
  $('obs_next').onclick = function () { obsMonth = shiftMonth(obsMonth, 1); renderObs(); };
  function sdiff(n) { n = Math.round(n * 100) / 100; return n > 0.004 ? '+' + fmt(n) : n < -0.004 ? '\u2212' + fmt(-n) : fmt(0); }
  function tint(el, n) { el.style.color = n == null ? '' : n < -0.004 ? 'var(--alert)' : n > 0.004 ? '#5B8FC4' : ''; }
  function renderObs() {
    $('obs_month').textContent = monthLabel(obsMonth);
    $('obs_next').disabled = obsMonth >= today().slice(0, 7);
    var rows = obsDays.filter(function (d) { return d.date.slice(0, 7) === obsMonth; });
    $('obs_n').textContent = rows.length;
    var net = 0, sh = 0, ov = 0;
    rows.forEach(function (d) { net += d.diff; if (d.diff < -0.004) sh++; else if (d.diff > 0.004) ov++; });
    net = Math.round(net * 100) / 100;
    var nb = $('obs_last'); nb.textContent = rows.length ? sdiff(net) : '\u2014'; nb.style.color = net < -0.004 ? 'var(--alert)' : net > 0.004 ? '#5B8FC4' : '';
    $('obs_lastd').textContent = rows.length ? (net < -0.004 ? 'short overall' : net > 0.004 ? 'excess overall' : 'balanced') : '';
    $('obs_nd').textContent = rows.length ? sh + ' short \u00b7 ' + ov + ' excess' : '';
    var L = $('obs_list');
    if (!rows.length) { L.innerHTML = '<p class="note" style="margin:10px">No completed shifts in this month.</p>'; return; }
    L.innerHTML = '<div class="lg h"><span>Day</span><span>Morning</span><span>Afternoon</span><span>Day total</span></div>';
    rows.forEach(function (d) {
      var r = lgRow(), c = r.children;
      c[0].textContent = dshort(d.date);
      [[1, d.morning], [2, d.afternoon]].forEach(function (p) { c[p[0]].textContent = p[1] == null ? '\u2013' : sdiff(p[1]); tint(c[p[0]], p[1]); });
      c[3].textContent = sdiff(d.diff); c[3].style.fontWeight = '700'; tint(c[3], d.diff);
      var sm = document.createElement('small'); sm.textContent = d.diff < -0.004 ? 'short' : d.diff > 0.004 ? 'excess' : 'balanced'; c[3].appendChild(sm);
      L.appendChild(r);
      [['Morning', d.morning, d.reasonMorning], ['Afternoon', d.afternoon, d.reasonAfternoon]].forEach(function (p) {
        if (p[1] == null || Math.abs(p[1]) < 0.5) return;
        var ln = document.createElement('div'), rs = p[2] || {}, txt = [rs.cat, rs.note].filter(Boolean).join(' \u2013 ');
        ln.className = 'rsline' + (txt ? '' : ' none');
        ln.textContent = p[0] + ' ' + sdiff(p[1]) + ': ' + (txt || 'No reason given');
        L.appendChild(ln);
      });
    });
  }

  /* ---------------- owner: daily report ---------------- */
  var odrDays = [], odrMonth = '', odrOpen = {};
  $('ownDaily').onclick = async function () {
    show('odr'); odrMonth = today().slice(0, 7); await loadOdr();
  };
  $('odr_prev').onclick = function () { odrMonth = shiftMonth(odrMonth, -1); loadOdr(); };
  $('odr_next').onclick = function () { odrMonth = shiftMonth(odrMonth, 1); loadOdr(); };
  async function loadOdr() {
    $('odr_month').textContent = monthLabel(odrMonth);
    $('odr_next').disabled = odrMonth >= today().slice(0, 7);
    $('odr_list').innerHTML = '<p class="note" style="margin:10px">Loading&hellip;</p>';
    try {
      var res = await fetch('/api/bs/daily/' + odrMonth, { headers: ownerHeaders() });
      if (!res.ok) throw new Error('Request failed (' + res.status + ')');
      odrDays = (await res.json()).days;
    } catch (e) { odrDays = []; toast('Could not load the daily report. ' + e.message, true); }
    renderOdr();
  }
  function renderOdr() {
    var L = $('odr_list'); L.innerHTML = '';
    if (!odrDays.length) { L.innerHTML = '<p class="note" style="margin:10px">Nothing entered in this month.</p>'; return; }
    odrDays.forEach(function (d) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'dr-sum';
      var lit = d.litres ? d.litres.petrol + d.litres.diesel : null;
      var diffTxt = d.diff == null ? 'no count' : sdiff(d.diff);
      b.innerHTML = '<b></b><b class="df"></b><small></small><small class="df2"></small>';
      b.children[0].textContent = dshort(d.date);
      b.children[1].textContent = diffTxt; tint(b.children[1], d.diff);
      b.children[2].textContent = (lit == null ? 'No readings' : lit.toFixed(1) + ' L') + ' \u00b7 Sales ' + fmt(d.sales);
      b.children[3].textContent = d.diff == null ? '' : d.diff < -0.004 ? 'short' : d.diff > 0.004 ? 'excess' : 'balanced';
      b.onclick = function () { odrOpen[d.date] = !odrOpen[d.date]; renderOdr(); };
      L.appendChild(b);
      if (odrOpen[d.date]) {
        var x = document.createElement('div'); x.className = 'dr-det';
        function row(k, v) { var r = document.createElement('div'); r.innerHTML = '<span></span><b></b>'; r.children[0].textContent = k; r.children[1].textContent = v; x.appendChild(r); }
        row('Petrol litres', d.litres ? d.litres.petrol.toFixed(2) : '\u2013');
        row('Diesel litres', d.litres ? d.litres.diesel.toFixed(2) : '\u2013');
        row('Sales', fmt(d.sales));
        row('Costs (' + d.costItems + ' items)', fmt(d.costs));
        row('Stock dip entered', d.stock ? 'Yes' : 'No');
        row('Morning short/excess', d.morning == null ? '\u2013' : sdiff(d.morning));
        row('Afternoon short/excess', d.afternoon == null ? '\u2013' : sdiff(d.afternoon));
        row('Deposited to bank', fmt(d.deposits));
        (d.reasons || []).forEach(function (r) { row(r.shift + ' reason', [r.cat, r.note].filter(Boolean).join(' \u2013 ') || 'No reason given'); });
        L.appendChild(x);
      }
    });
  }

  /* ---------------- cash management ---------------- */
  function ownerHeaders() {
    var h = { 'Content-Type': 'application/json' };
    if (typeof ownerPasswordMem !== 'undefined' && ownerPasswordMem) h['X-Owner-Password'] = ownerPasswordMem;
    return h;
  }
  async function cashCall(method, path, body) {
    var res = await fetch('/api/bs/cash' + path, { method: method, headers: ownerHeaders(), body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) {
      var detail = ''; try { detail = (await res.json()).detail || ''; } catch (e) { }
      throw new Error(typeof detail === 'string' && detail ? detail : 'Request failed (' + res.status + ')');
    }
    return res.json();
  }
  function cashPanels() {
    [].forEach.call(document.querySelectorAll('#mgr_cash .mgr-adm'), function (el) { el.hidden = !cashAdmin; });
    [].forEach.call(document.querySelectorAll('#mgr_cash .mgr-mg'), function (el) { el.hidden = cashAdmin; });
  }
  async function openCash() {
    caOpen = {}; show('cash'); cashPanels();
    $('ca_date').value = today(); $('cb_date').value = today();
    $('ca_amt').value = ''; $('ca_note').value = ''; $('cb_amt').value = ''; $('cb_name').value = '';
    $('ca_err').hidden = true; $('cb_err').hidden = true;
    try { await loadConfig(); } catch (e) { }
    await renderCash();
  }
  function lgRow(cells) {
    var r = document.createElement('div'); r.className = 'lg'; r.innerHTML = '<span></span><span></span><span></span><span></span>';
    return r;
  }
  async function renderCash() {
    cashPanels();
    var L = $('ca_mine'), oldn = $('rmnote'); if (oldn) oldn.remove();
    try {
      if (cashAdmin) {
        var d = await cashCall('GET', '/summary');
        $('ca_in').textContent = fmt(d.received); $('ca_dep').textContent = fmt(d.deposited);
        var b = $('ca_bal'); b.textContent = fmt(d.inHand); b.style.color = d.inHand < -0.004 ? 'var(--alert)' : '';
        var parts = [];
        if (d.borrowedInSheets > 0) parts.push(fmt(d.borrowedInSheets) + ' borrowed through the balance sheet is already inside the counted cash, so it is not added again');
        if (d.borrowedCash > 0) parts.push(fmt(d.borrowedCash) + ' borrowed here as cash is included in cash received');
        var bn = $('ca_borrow'); bn.hidden = !parts.length; bn.textContent = parts.join('. ') + '.';
        renderMonths(d.movements);
        try { renderRemoved((await cashCall('GET', '/removed')).removed); } catch (e3) { }
      } else {
        var m = await cashCall('GET', '/entries');
        L.innerHTML = '<div class="lg h"><span>Date</span><span>Type</span><span>Amount</span><span></span></div>';
        m.entries.forEach(function (e) {
          var r = lgRow(), c = r.children;
          c[0].textContent = dshort(e.date); c[1].textContent = e.kind === 'deposit' ? 'Deposit' : 'Borrowed';
          var t = e.kind === 'deposit' ? e.note : e.name;
          if (t) { var sm = document.createElement('small'); sm.textContent = t; c[1].appendChild(sm); }
          c[2].textContent = fmt(e.amount);
          if (e.canRemove) c[3].appendChild(removeBtn('Remove this entry', function () { return cashCall('DELETE', (e.kind === 'deposit' ? '/deposit/' : '/borrow/') + e.id); }));
          L.appendChild(r);
        });
        if (!m.entries.length) L.innerHTML = '<p class="note" style="margin:10px">Nothing entered yet.</p>';
        else if (m.entries.some(function (e) { return e.canRemove; })) L.insertAdjacentHTML('afterend', '<p class="note mgr-mg" id="mgr_rmnote" style="margin-top:8px">Entered something wrong? Tap &times; within 24 hours to take it back. Older entries need the owner.</p>');
      }
    } catch (e) { toast('Could not load cash management. ' + e.message, true); }
  }
  function renderRemoved(list) {
    var box = $('ca_removed'); box.innerHTML = '';
    if (!list.length) return;
    var h = document.createElement('h2'); h.textContent = 'Removed entries'; box.appendChild(h);
    var w = document.createElement('div'); w.className = 'rmlog';
    list.slice(0, 20).forEach(function (x) {
      var r = document.createElement('div');
      r.textContent = (x.by || 'Someone') + ' removed ' + (x.kind === 'deposit' ? 'a deposit' : x.kind === 'online return' ? 'a UPI/online return' : 'borrowed cash') + ' of ' + fmt(x.amount) + (x.who ? ' (' + x.who + ')' : '') + ' dated ' + dshort(x.date) + ' on ' + dshort((x.removedAt || '').slice(0, 10)) + '.';
      w.appendChild(r);
    });
    box.appendChild(w);
  }
  var caOpen = {};
  function monthLabel(m) {
    try { return new Date(m + '-01T00:00:00').toLocaleDateString('en-NZ', { month: 'long', year: 'numeric' }); } catch (e) { return m; }
  }
  function renderMonths(movements) {   // movements arrive newest first, each with its running balance
    var box = $('ca_months'), order = [], months = {};
    box.innerHTML = '';
    movements.forEach(function (e) {
      var m = e.date.slice(0, 7);
      if (!months[m]) { months[m] = { rec: 0, dep: 0, close: e.balance, ev: [] }; order.push(m); }
      var g = months[m]; g.ev.push(e);
      if (e.kind === 'deposit') g.dep += e.amount; else g.rec += e.amount;
    });
    if (!order.length) { box.innerHTML = '<p class="note">No saved cash counts yet.</p>'; return; }
    order.forEach(function (m, mi) {
      var g = months[m], open = caOpen[m] === undefined ? mi === 0 : caOpen[m];
      var card = document.createElement('div'); card.className = 'ledger'; card.style.marginTop = '10px';
      var h = document.createElement('button'); h.type = 'button'; h.className = 'crrow';
      h.style.cssText = 'border:0;border-radius:0;margin:0;background:var(--surface)';
      h.innerHTML = '<span><span class="n"></span><span class="l"></span></span><span class="b"></span>';
      h.querySelector('.n').textContent = monthLabel(m);
      h.querySelector('.l').textContent = 'Received ' + fmt(g.rec) + ' \u00b7 Deposited ' + fmt(g.dep);
      var bb = h.querySelector('.b'); bb.textContent = fmt(g.close); if (g.close < -0.004) bb.style.color = 'var(--alert)';
      h.setAttribute('aria-expanded', open ? 'true' : 'false');
      h.onclick = function () { caOpen[m] = !open; renderCash(); };
      card.appendChild(h);
      if (open) {
        var hd = document.createElement('div'); hd.className = 'lg h'; hd.innerHTML = '<span>Date</span><span>Received</span><span>Deposited</span><span>In hand</span>'; card.appendChild(hd);
        g.ev.forEach(function (e) {
          var r = lgRow(), c = r.children, sm = document.createElement('small');
          c[0].textContent = dshort(e.date);
          if (e.kind === 'shift') {
            sm.textContent = e.shift + ' shift'; c[1].textContent = fmt(e.amount);
            if (e.float > 0) { var s2 = document.createElement('small'); s2.textContent = 'less ' + fmt(e.float) + ' float'; c[1].appendChild(s2); }
          } else if (e.kind === 'borrow') { sm.textContent = 'Borrowed from ' + e.name; c[1].textContent = fmt(e.amount); }
          else { sm.textContent = e.note || 'Bank deposit'; c[2].textContent = fmt(e.amount); }
          c[0].appendChild(sm);
          c[3].textContent = fmt(e.balance); if (e.balance < -0.004) c[3].style.color = 'var(--alert)';
          if (e.kind === 'deposit' || e.kind === 'borrow') c[0].appendChild(removeBtn('Remove this entry', function () { return cashCall('DELETE', (e.kind === 'deposit' ? '/deposit/' : '/borrow/') + e.id); }));
          card.appendChild(r);
        });
        var t = document.createElement('div'); t.className = 'lg'; t.style.cssText = 'background:var(--raised);font-weight:600';
        t.innerHTML = '<span>Month total</span><span></span><span></span><span></span>';
        t.children[1].textContent = fmt(g.rec); t.children[2].textContent = fmt(g.dep); t.children[3].textContent = fmt(g.close);
        card.appendChild(t);
      }
      box.appendChild(card);
    });
  }
  function removeBtn(label, run, after) {
    var x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '\u00d7';
    x.setAttribute('aria-label', label); x.style.padding = '0 4px';
    x.onclick = async function () {
      try { await run(); await (after || renderCash)(); toast('Removed'); } catch (e) { toast('Could not remove: ' + e.message, true); }
    };
    return x;
  }
  $('ca_save').onclick = async function () {
    var a = num($('ca_amt').value), d = $('ca_date').value, er = $('ca_err');
    if (!d) { er.textContent = 'Choose the date it was deposited.'; er.hidden = false; return; }
    if (!(a > 0)) { er.textContent = 'Enter the amount deposited.'; er.hidden = false; return; }
    er.hidden = true; this.disabled = true;
    try {
      await cashCall('POST', '/deposit', { date: d, amount: a, note: $('ca_note').value });
      $('ca_amt').value = ''; $('ca_note').value = ''; toast('Deposit saved.'); await renderCash();
    } catch (e) { er.textContent = e.message; er.hidden = false; }
    this.disabled = false;
  };
  $('cb_save').onclick = async function () {
    var a = num($('cb_amt').value), d = $('cb_date').value, n = $('cb_name').value.trim().replace(/\s+/g, ' '), er = $('cb_err');
    if (!d) { er.textContent = 'Choose the date it was borrowed.'; er.hidden = false; return; }
    if (!n) { er.textContent = 'Enter who it is from.'; er.hidden = false; return; }
    if (!(a > 0)) { er.textContent = 'Enter the amount borrowed.'; er.hidden = false; return; }
    er.hidden = true; this.disabled = true;
    try {
      await cashCall('POST', '/borrow', { date: d, name: n, amount: a });
      $('cb_amt').value = ''; $('cb_name').value = ''; toast('Saved. ' + n + ' now appears in Borrowings.');
      try { await loadConfig(); } catch (e2) { }
      await renderCash();
    } catch (e) { er.textContent = e.message; er.hidden = false; }
    this.disabled = false;
  };

  async function openSheet() {
    show('sheet');
    try { await loadConfig(); } catch (e) { toast('Could not load the creditor list.', true); }
    if (!$('date').value) $('date').value = today();
    await onPick(true);
  }

  /* ---------------- type-to-search picker (creditors / expense names / staff) ---------------- */
  var cbList = document.createElement('div');
  cbList.id = 'mgrCbList'; cbList.hidden = true; document.body.appendChild(cbList);
  var cbInput = null, cbActive = -1, cbItems = [], cbSkip = false, cbTimer = null, synth = false;
  function cbNamesFor(inp) {
    var k = inp.getAttribute('data-pick');
    var l = k === 'lend' ? lenderNames() : k === 'exp' ? expNames : k === 'staff' ? staffNames : crNames();
    return l.slice().sort(function (a, b) { return a.localeCompare(b); });
  }
  function cbClose() { cbList.hidden = true; cbActive = -1; }
  function cbPos() {
    if (!cbInput || cbList.hidden) return;
    var r = cbInput.getBoundingClientRect(), h = Math.min(cbList.scrollHeight, 240), below = window.innerHeight - r.bottom;
    var w = Math.min(Math.max(r.width, 270), window.innerWidth - 16), l = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    cbList.style.left = l + 'px'; cbList.style.width = w + 'px'; cbList.style.maxHeight = '240px';
    cbList.style.top = (below < h + 12 && r.top > h + 12) ? (r.top - h - 6) + 'px' : (r.bottom + 4) + 'px';
  }
  function cbPick(n) {
    var inp = cbInput; cbSkip = true; inp.value = n; inp.dispatchEvent(new Event('input', { bubbles: true })); cbSkip = false; cbClose();
    var ex = inp.closest('.exp'), a = ex && ex.querySelector('.a-a,.rp-a,.e-a,.s-a,.rt-a,.b-a'); if (!a && inp.id === 'mgr_cb_name') a = $('cb_amt'); if (a) a.focus();
  }
  function cbRender() {
    var q = cbInput.value.trim().toLowerCase(), all = cbNamesFor(cbInput);
    cbItems = q ? all.filter(function (n) { return n.toLowerCase().indexOf(q) === 0; })
      .concat(all.filter(function (n) { return n.toLowerCase().indexOf(q) > 0; })) : all;
    cbList.innerHTML = ''; cbList.hidden = false;
    cbItems.forEach(function (n, i) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'cb-item' + (i === cbActive ? ' on' : ''); b.textContent = n;
      b.onmousedown = function (e) { e.preventDefault(); }; b.onclick = function () { cbPick(n); }; cbList.appendChild(b);
    });
    if (!cbItems.length && !cbInput.hasAttribute('data-cr') && !cbInput.hasAttribute('data-lend')) { cbClose(); return; }
    if (!cbItems.length) {
      var d = document.createElement('div'); d.className = 'cb-none';
      if (cbInput.hasAttribute('data-lend')) {
        d.textContent = q ? 'No lender matches “' + cbInput.value.trim() + '”.' : 'No borrowings to return yet. Borrowed money you save in a balance sheet appears here.';
        cbList.appendChild(d); cbPos(); return;
      }
      d.textContent = q ? 'No creditor matches “' + cbInput.value.trim() + '”.' : 'No creditors yet.'; cbList.appendChild(d);
      var b2 = document.createElement('button'); b2.type = 'button'; b2.className = 'cb-item cb-add'; b2.textContent = '+ Add new creditor';
      var typed = cbInput.value.trim(); b2.onmousedown = function (e) { e.preventDefault(); };
      b2.onclick = function () { cbClose(); gotoAddCreditor(typed); }; cbList.appendChild(b2);
    }
    cbPos();
  }
  var PICKSEL = 'input[data-cr],input[data-pick]';
  function inPick(t) { return $('sheet').contains(t) || t.id === 'mgr_cb_name'; }
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (t.matches && t.matches(PICKSEL) && inPick(t)) { clearTimeout(cbTimer); cbInput = t; cbActive = -1; cbRender(); }
  });
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!cbSkip && t.matches && t.matches(PICKSEL) && inPick(t)) { cbInput = t; cbActive = -1; cbRender(); }
  });
  document.addEventListener('focusout', function (e) {
    var t = e.target;
    if (!(t.matches && t.matches(PICKSEL) && inPick(t))) return;
    t.dataset.blurred = '1';
    var v = t.value.trim().toLowerCase(), hit = cbNamesFor(t).filter(function (n) { return n.toLowerCase() === v; })[0];
    if (hit && t.value !== hit) { cbSkip = true; t.value = hit; t.dispatchEvent(new Event('input', { bubbles: true })); cbSkip = false; }
    else if (!hit) { synth = true; t.dispatchEvent(new Event('change', { bubbles: true })); synth = false; }
    cbTimer = setTimeout(cbClose, 180);
  });
  document.addEventListener('keydown', function (e) {
    if (cbList.hidden || !cbInput || e.target !== cbInput) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); if (!cbItems.length) return;
      cbActive = (cbActive + (e.key === 'ArrowDown' ? 1 : -1) + cbItems.length) % cbItems.length; cbRender();
      var on = cbList.querySelector('.on'); if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') { e.preventDefault(); if (cbActive > -1) cbPick(cbItems[cbActive]); else if (cbItems.length === 1) cbPick(cbItems[0]); }
    else if (e.key === 'Escape') cbClose();
  });
  window.addEventListener('scroll', cbPos, true); window.addEventListener('resize', cbPos);


  /* ---------------- borrowings ---------------- */
  var brLedgers = [], brSel = null, brFilter = 'owing';
  async function openBorr() {
    brSel = null; show('borr');
    $('brList').hidden = false; $('brDetail').hidden = true;
    try { await refreshBorr(); } catch (e) { toast('Could not load borrowings. Check the connection.', true); }
  }
  async function refreshBorr() {
    var r = await call('GET', '/borrowings');
    brLedgers = r.lenders || [];
    renderBorr();
  }
  function renderBorr() {
    var q = $('br_search').value.trim().toLowerCase(), total = 0, cnt = 0;
    brLedgers.forEach(function (c) { if (c.owing > 0.004) { total += c.owing; cnt++; } });
    $('br_total').textContent = fmt(total); $('br_count').textContent = cnt;
    [].forEach.call($('br_filter').children, function (b) {
      var on = b.dataset.f === brFilter;
      b.style.borderColor = on ? 'var(--gold)' : 'var(--line)'; b.style.background = on ? 'var(--raised)' : 'var(--bg)';
      b.style.color = on ? 'var(--text)' : 'var(--dim)'; b.style.fontWeight = on ? '600' : '400';
    });
    var box = $('br_rows'); box.innerHTML = '';
    brLedgers.filter(function (c) {
      if (q && c.name.toLowerCase().indexOf(q) < 0) return false;
      var settled = c.owing <= 0.004; return brFilter === 'all' || (brFilter === 'owing' ? !settled : settled);
    }).forEach(function (c) {
      var last = c.entries.length ? c.entries[c.entries.length - 1].date : '', settled = c.owing <= 0.004;
      var b = document.createElement('button'); b.className = 'crrow';
      b.innerHTML = '<span><span class="n"></span><span class="l"></span></span><span class="b"></span>';
      b.querySelector('.n').textContent = c.name;
      b.querySelector('.l').textContent = 'Borrowed ' + fmt(c.borrowed) + ' · returned ' + fmt(c.returned) + (last ? ' · last ' + dshort(last) : '');
      var bb = b.querySelector('.b'); bb.className = 'b ' + (settled ? 'clear' : 'owe');
      bb.textContent = settled ? (c.owing < -0.004 ? 'Over-returned ' + fmt(-c.owing) : (c.entries.length ? 'Returned' : 'No entries')) : fmt(c.owing);
      b.onclick = function () { brSel = c.name.toLowerCase(); showBorr(); }; box.appendChild(b);
    });
    if (!box.children.length) { var p = document.createElement('p'); p.className = 'note'; p.textContent = q ? 'No lender found.' : brFilter === 'owing' ? 'Nothing is waiting to be returned.' : 'Nothing here yet.'; box.appendChild(p); }
    if (brSel != null) showBorr();
  }
  function showBorr() {
    var c = brLedgers.filter(function (x) { return x.name.toLowerCase() === brSel; })[0];
    if (!c) { brSel = null; $('brList').hidden = false; $('brDetail').hidden = true; return; }
    $('brList').hidden = true; $('brDetail').hidden = false;
    $('bd_name').textContent = c.name; $('bd_in').textContent = fmt(c.borrowed); $('bd_out').textContent = fmt(c.returned);
    $('bd_owe').textContent = c.owing > 0.004 ? fmt(c.owing) : (c.owing < -0.004 ? 'Over-returned ' + fmt(-c.owing) : 'Returned in full');
    var L = $('bd_ledger');
    L.innerHTML = '<div class="lg h"><span>Date</span><span>Borrowed</span><span>Returned</span><span>Balance</span></div>';
    var bal = 0;
    c.entries.forEach(function (e) {
      bal += (e.type === 'in' ? e.amount : -e.amount);
      var r = document.createElement('div'); r.className = 'lg'; r.innerHTML = '<span></span><span></span><span></span><span></span>';
      var s = r.children; s[0].textContent = dshort(e.date);
      var sm = document.createElement('small'); sm.textContent = e.shift; s[0].appendChild(sm);
      s[1].textContent = e.type === 'in' ? fmt(e.amount) : ''; s[2].textContent = e.type === 'out' ? fmt(e.amount) : '';
      s[3].textContent = fmt(bal);
      if (e.online) {
        sm.textContent = e.shift + (e.note ? ' \u00b7 ' + e.note : '');
        if (e.canRemove) s[2].appendChild(removeBtn('Remove this return', function () { return cashCall('DELETE', '/lender-online/' + e.payId); }, refreshBorr));
      }
      L.appendChild(r);
    });
    if (!$('bo_date').value) $('bo_date').value = today();
  }
  $('bo_save').onclick = async function () {
    var a = num($('bo_amt').value), d = $('bo_date').value, er = $('bo_err');
    var c = brLedgers.filter(function (x) { return x.name.toLowerCase() === brSel; })[0];
    if (!c) return;
    if (!d) { er.textContent = 'Choose the date it was returned.'; er.hidden = false; return; }
    if (!(a > 0)) { er.textContent = 'Enter the amount returned.'; er.hidden = false; return; }
    if (a > c.owing + 0.004) { er.textContent = 'That is more than the ' + fmt(c.owing) + ' still owed.'; er.hidden = false; return; }
    er.hidden = true; this.disabled = true;
    try {
      await cashCall('POST', '/lender-online', { name: c.name, date: d, amount: a, mode: $('bo_mode').value, note: $('bo_note').value });
      $('bo_amt').value = ''; $('bo_note').value = '';
      await refreshBorr(); toast('Return saved');
    } catch (e) { er.textContent = e.message; er.hidden = false; }
    this.disabled = false;
  };
  $('brBack').onclick = function () { brSel = null; $('brList').hidden = false; $('brDetail').hidden = true; renderBorr(); };
  $('br_search').addEventListener('input', renderBorr);
  $('br_filter').addEventListener('click', function (e) { var b = e.target.closest('.chip'); if (!b) return; brFilter = b.dataset.f; renderBorr(); });

  /* ---------------- creditors accounts ---------------- */
  var ledgers = [], crSel = null, openTimer = null;
  async function openCred() {
    crSel = null; show('cred');
    $('crList').hidden = false; $('crDetail').hidden = true; $('cr_form').hidden = true;
    try { await refreshCred(); } catch (e) { toast('Could not load creditors. Check the connection.', true); }
  }
  async function refreshCred() {
    var r = await call('GET', '/creditors');
    ledgers = r.creditors || [];
    creditors = ledgers.map(function (c) { return { id: c.id, name: c.name, opening: c.opening }; });
    renderCred();
  }
  function renderCred() {
    var q = $('cr_search').value.trim().toLowerCase();
    var total = 0, cnt = 0;
    ledgers.forEach(function (c) { if (c.owing > 0) { total += c.owing; cnt++; } });
    $('cr_total').textContent = fmt(total); $('cr_count').textContent = cnt;
    var box = $('cr_rows'); box.innerHTML = '';
    ledgers.filter(function (c) { return !q || c.name.toLowerCase().indexOf(q) > -1; }).forEach(function (c) {
      var last = c.entries.length ? c.entries[c.entries.length - 1].date : '';
      var b = document.createElement('button'); b.className = 'crrow';
      b.innerHTML = '<span><span class="n"></span><span class="l"></span></span><span class="b"></span>';
      b.querySelector('.n').textContent = c.name;
      b.querySelector('.l').textContent = last ? 'Last entry ' + dshort(last) : 'No entries yet';
      var bb = b.querySelector('.b'); bb.className = 'b ' + (c.owing > 0 ? 'owe' : 'clear'); bb.textContent = c.owing > 0 ? fmt(c.owing) : 'Settled';
      b.onclick = function () { crSel = c.id; showCred(); }; box.appendChild(b);
    });
    if (!box.children.length) { var p = document.createElement('p'); p.className = 'note'; p.textContent = 'No creditor found.'; box.appendChild(p); }
    if (crSel != null) showCred();
  }
  function showCred() {
    var c = ledgers.filter(function (x) { return x.id === crSel; })[0];
    if (!c) { crSel = null; $('crList').hidden = false; $('crDetail').hidden = true; return; }
    $('crList').hidden = true; $('crDetail').hidden = false;
    $('cd_remove').hidden = !c.canRemove;
    $('cd_name').textContent = c.name;
    $('cd_given').textContent = fmt(c.given); $('cd_paid').textContent = fmt(c.paid);
    $('cd_owe').textContent = fmt(c.opening + c.given - c.paid);
    if (document.activeElement !== $('cd_open')) $('cd_open').value = c.opening ? String(c.opening) : '';
    var L = $('cd_ledger');
    L.innerHTML = '<div class="lg h"><span>Date</span><span>Charged</span><span>Paid back</span><span>Balance</span></div>';
    var bal = c.opening;
    if (c.opening) {
      var o = document.createElement('div'); o.className = 'lg'; o.innerHTML = '<span>Opening</span><span></span><span></span><span></span>';
      o.lastChild.textContent = fmt(bal); L.appendChild(o);
    }
    c.entries.forEach(function (e) {
      bal += (e.type === 'charge' ? e.amount : -e.amount);
      var r = document.createElement('div'); r.className = 'lg'; r.innerHTML = '<span></span><span></span><span></span><span></span>';
      var s = r.children;
      s[0].textContent = dshort(e.date);
      var sm = document.createElement('small'); sm.textContent = e.shift; s[0].appendChild(sm);
      s[1].textContent = e.type === 'charge' ? fmt(e.amount) : ''; s[2].textContent = e.type === 'repay' ? fmt(e.amount) : '';
      s[3].textContent = fmt(bal);
      if (e.payId) {
        sm.textContent = e.shift + (e.note ? ' \u00b7 ' + e.note : '');
        var x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '\u00d7';
        x.setAttribute('aria-label', 'Remove this repayment'); x.style.padding = '0 4px';
        x.onclick = async function () {
          try { await call('DELETE', '/creditors/payment/' + e.payId); await refreshCred(); toast('Repayment removed'); }
          catch (er) { toast('Could not remove: ' + er.message, true); }
        };
        s[2].appendChild(x);
      }
      L.appendChild(r);
    });
    if (!$('cp_date').value) $('cp_date').value = today();
  }
  $('cp_save').onclick = async function () {
    var a = num($('cp_amt').value), d = $('cp_date').value, er = $('cp_err');
    if (crSel == null) return;
    if (!d) { er.textContent = 'Choose the date it was received.'; er.hidden = false; return; }
    if (!(a > 0)) { er.textContent = 'Enter the amount repaid.'; er.hidden = false; return; }
    er.hidden = true; this.disabled = true;
    try {
      await call('POST', '/creditors/' + crSel + '/payment', { date: d, amount: a, mode: $('cp_mode').value, note: $('cp_note').value });
      $('cp_amt').value = ''; $('cp_note').value = '';
      await refreshCred(); toast('Repayment saved.');
    } catch (e) { er.textContent = e.message; er.hidden = false; }
    this.disabled = false;
  };
  function openAddCr(pre) {
    $('cr_form').hidden = false; $('cr_err').hidden = true;
    $('cr_name').value = typeof pre === 'string' ? pre : ''; $('cr_open').value = '';
    try { $('cr_name').focus(); } catch (e) { }
  }
  async function gotoAddCreditor(typed) {
    cameFromSheet = true;
    await openCred();
    openAddCr(typed);
  }
  $('cr_new').onclick = function () { openAddCr(''); };
  $('cr_cancel').onclick = function () { $('cr_form').hidden = true; };
  $('cr_save').onclick = async function () {
    var n = $('cr_name').value.trim().replace(/\s+/g, ' '), err = $('cr_err');
    if (!n) { err.textContent = 'Enter the creditor’s name.'; err.hidden = false; return; }
    if (crNames().some(function (x) { return x.toLowerCase() === n.toLowerCase(); })) { err.textContent = 'This creditor is already in the list.'; err.hidden = false; return; }
    try {
      await call('POST', '/creditors', { name: n, opening: Math.max(0, num($('cr_open').value)) });
      $('cr_form').hidden = true;
      await refreshCred();
      toast('Creditor added. It is now in the balance sheet drop-down.');
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  };
  var rmArmed = false;
  $('cd_remove').onclick = async function () {
    var b = this;
    if (!rmArmed) { rmArmed = true; b.textContent = 'Tap again to remove'; setTimeout(function () { rmArmed = false; b.textContent = 'Remove creditor'; }, 3500); return; }
    rmArmed = false; b.textContent = 'Remove creditor';
    try {
      await call('DELETE', '/creditors/' + crSel);
      crSel = null; $('crList').hidden = false; $('crDetail').hidden = true;
      await refreshCred(); toast('Creditor removed');
    } catch (e) { toast(e.message, true); }
  };
  $('crBack').onclick = function () { crSel = null; renderCred(); $('crList').hidden = false; $('crDetail').hidden = true; };
  $('cr_search').addEventListener('input', renderCred);
  $('cd_open').addEventListener('input', function () {
    var c = ledgers.filter(function (x) { return x.id === crSel; })[0]; if (!c) return;
    c.opening = Math.max(0, num(this.value)); showCred();
    var id = c.id, val = c.opening; clearTimeout(openTimer);
    openTimer = setTimeout(function () {
      call('PUT', '/creditors/' + id + '/opening', { opening: val }).catch(function () { toast('Could not save the opening balance.', true); });
    }, 600);
  });
  document.querySelectorAll('#mgrApp [data-newcr]').forEach(function (b) { b.onclick = function () { gotoAddCreditor(''); }; });

  /* ---------------- dynamic rows ---------------- */
  var accs = $('accs'), borrows = $('borrows'), rets = $('rets'), oths = $('oths'), exps = $('exps'), sals = $('sals'), osale = $('osale'), reps = $('reps');
  function row(box, cls, html, fill) {
    var r = document.createElement('div'); r.className = cls; r.innerHTML = html; fill(r);
    r.querySelector('.x').onclick = function () { r.remove(); if (!box.children.length) box._add(); edited(); };
    box.appendChild(r); return r;
  }
  var AMT = '<div class="money"><input class="@" inputmode="decimal" placeholder="0.00" aria-label="Amount"></div>';
  function addAcc(n, a) { row(accs, 'exp oth', '<input class="a-d" data-cr placeholder="Type or pick a creditor" autocomplete="off" aria-label="Creditor">' + AMT.replace('@', 'a-a') + '<button class="x" aria-label="Remove creditor" title="Remove">&times;</button>', function (r) { r.querySelector('.a-d').value = n || ''; r.querySelector('.a-a').value = a || ''; }); }
  function addBorrow(d, a) { row(borrows, 'exp oth', '<input class="b-d" data-pick="lend" placeholder="Who is it from? Pick or type a new name" autocomplete="off" aria-label="Who the borrowed money is from"><div class="money"><input class="b-a" data-recv inputmode="decimal" placeholder="0.00" aria-label="Borrowed amount"></div><button class="x" aria-label="Remove row" title="Remove">&times;</button>', function (r) { r.querySelector('.b-d').value = d || ''; r.querySelector('.b-a').value = a || ''; }); }
  function addOth(d, a) { row(oths, 'exp oth', '<input class="o-d" placeholder="Details (required)" aria-label="Details"><div class="money"><input class="o-a" data-recv inputmode="decimal" placeholder="0.00" aria-label="Amount"></div><button class="x" aria-label="Remove row" title="Remove">&times;</button>', function (r) { r.querySelector('.o-d').value = d || ''; r.querySelector('.o-a').value = a || ''; }); }
  function addRet(n, a) { return row(rets, 'exp oth', '<input class="rt-d" data-pick="lend" data-lend placeholder="Pick who it is returned to" autocomplete="off" aria-label="Lender">' + AMT.replace('@', 'rt-a') + '<button class="x" aria-label="Remove return" title="Remove">&times;</button>', function (r) { r.querySelector('.rt-d').value = n || ''; r.querySelector('.rt-a').value = a || ''; }); }
  rets._add = addRet; $('addRet').onclick = function () { addRet(); rets.lastChild.querySelector('.rt-d').focus(); };
  function addExp(d, a) { row(exps, 'exp oth', '<input class="e-d" data-pick="exp" placeholder="Type or pick an expense" autocomplete="off" aria-label="Expense description">' + AMT.replace('@', 'e-a') + '<button class="x" aria-label="Remove expense" title="Remove">&times;</button>', function (r) { r.querySelector('.e-d').value = d || ''; r.querySelector('.e-a').value = a || ''; }); }
  function addSal(n, t, a) { row(sals, 'exp', '<input class="s-d" data-pick="staff" placeholder="Type or pick a name (required)" autocomplete="off" aria-label="Staff name"><select class="s-t" aria-label="Salary or advance"><option>Salary</option><option>Advance</option></select>' + AMT.replace('@', 's-a') + '<button class="x" aria-label="Remove row" title="Remove">&times;</button>', function (r) { r.querySelector('.s-d').value = n || ''; r.querySelector('.s-t').value = t || 'Salary'; r.querySelector('.s-a').value = a || ''; }); }
  function addOs(d, a) { row(osale, 'exp oth', '<input class="os-d" placeholder="What is it? (required)" aria-label="What the other sale is"><div class="money"><input class="os-a" data-sum="sales" inputmode="decimal" placeholder="0.00" aria-label="Amount"></div><button class="x" aria-label="Remove row" title="Remove">&times;</button>', function (r) { r.querySelector('.os-d').value = d || ''; r.querySelector('.os-a').value = a || ''; }); }
  function addRp(n, a) { return row(reps, 'exp oth', '<input class="rp-d" data-cr placeholder="Type or pick a creditor" autocomplete="off" aria-label="Creditor"><div class="money"><input class="rp-a" data-recv inputmode="decimal" placeholder="0.00" aria-label="Amount repaid"></div><button class="x" aria-label="Remove repayment" title="Remove">&times;</button>', function (r) { r.querySelector('.rp-d').value = n || ''; r.querySelector('.rp-a').value = a || ''; }); }
  osale._add = addOs; reps._add = addRp; accs._add = addAcc; borrows._add = addBorrow; oths._add = addOth; exps._add = addExp; sals._add = addSal;
  $('addOs').onclick = function () { addOs(); osale.lastChild.querySelector('.os-d').focus(); };
  $('addRp').onclick = function () { addRp(); reps.lastChild.querySelector('.rp-d').focus(); };
  $('addAcc').onclick = function () { addAcc(); accs.lastChild.querySelector('.a-d').focus(); };
  $('addBorrow').onclick = function () { addBorrow(); borrows.lastChild.querySelector('.b-d').focus(); };
  $('addOth').onclick = function () { addOth(); oths.lastChild.querySelector('.o-d').focus(); };
  $('addExp').onclick = function () { addExp(); exps.lastChild.querySelector('.e-d').focus(); };
  $('addSal').onclick = function () { addSal(); sals.lastChild.querySelector('.s-d').focus(); };

  var cc = $('count');
  DENOMS.forEach(function (d, i) {
    var w = document.createElement('div'); w.className = 'cc';
    w.innerHTML = '<span class="d"></span><input inputmode="numeric" placeholder="0"><span class="v" id="mgr_cv' + i + '">₹0.00</span>';
    w.querySelector('.d').textContent = d[1];
    var inp = w.querySelector('input'); inp.dataset.d = d[0]; inp.setAttribute('aria-label', 'Number of ' + d[1] + ' notes');
    cc.appendChild(w);
  });
  var cw = document.createElement('div'); cw.className = 'cc';
  cw.innerHTML = '<span class="d">Coins</span><input inputmode="numeric" data-d="1" aria-label="Total rupees in coins below 10 rupees" placeholder="total ₹"><span class="v" id="mgr_cv' + DENOMS.length + '">₹0.00</span>';
  cc.appendChild(cw);

  /* ---------------- validation ---------------- */
  function missing(box, dSel, aSel) {
    var first = null;
    box.querySelectorAll('.exp').forEach(function (r) {
      var d = r.querySelector(dSel), val = d.value.trim(), isLend = d.hasAttribute('data-lend'), isCr = d.hasAttribute('data-cr') || isLend, ok = isLend ? validLend(val) : (isCr ? validCr(val) : !!val);
      var m = !ok && (num(r.querySelector(aSel).value) > 0 || (isCr && val !== '' && d.dataset.blurred === '1'));
      d.classList.toggle('bad', m); if (m && !first) first = d;
    });
    return first;
  }
  function accMissing() { return missing(accs, '.a-d', '.a-a'); }
  function borrowMissing() { return missing(borrows, '.b-d', '.b-a'); }
  function retMissing() { return missing(rets, '.rt-d', '.rt-a'); }
  function othMissing() { return missing(oths, '.o-d', '.o-a'); }
  function salMissing() { return missing(sals, '.s-d', '.s-a'); }
  function osMissing() { return missing(osale, '.os-d', '.os-a'); }
  function repMissing() { return missing(reps, '.rp-d', '.rp-a'); }
  function salesMissing() {
    var first = null;
    ['s_petrol', 's_diesel'].forEach(function (id) {
      var el = $(id), m = el.value.trim() === '' || !isFinite(parseFloat(el.value));
      el.classList.toggle('bad', m && touched1); if (m && !first) first = el;
    });
    return first;
  }
  function testMissing() {
    var first = null;
    ['petrol', 'diesel'].forEach(function (f) {
      var el = $('tl_' + f), m = el.value.trim() === '' || !isFinite(parseFloat(el.value));
      el.classList.toggle('bad', m && touched); if (m && !first) first = el;
    });
    return first;
  }

  /* ---------------- calculation ---------------- */
  function calc() {
    var sales = 0; document.querySelectorAll('#mgrApp [data-sum="sales"]').forEach(function (i) { sales += num(i.value); });
    $('os_msg').hidden = !osMissing(); $('rep_msg').hidden = !repMissing(); $('sales_msg').hidden = !(touched1 && salesMissing());
    var testVal = 0, changed = [];
    ['petrol', 'diesel'].forEach(function (f) {
      var v = num($('tl_' + f).value) * num($('tr_' + f).value); testVal += v; $('tv_' + f).textContent = fmt(v);
      if (baseRates[f] && Math.abs(num($('tr_' + f).value) - baseRates[f]) > 0.004) changed.push(f);
    });
    $('rateNote').textContent = changed.length
      ? 'New ' + changed.join(' and ') + ' rate will apply from ' + ($('date').value || 'this date') + ' onward. Earlier days keep their old rate.'
      : 'Rates are filled in from the last saved rate. You can edit them.';
    $('test_msg').hidden = !(touched && testMissing());
    var fuel = num($('s_petrol').value) + num($('s_diesel').value) + testVal;
    var accT = 0; accs.querySelectorAll('.a-a').forEach(function (i) { accT += num(i.value); });
    var notCash = num($('s_card').value) + accT + num($('s_fleet').value);
    $('acc_msg').hidden = !accMissing();
    var expAll = 0; exps.querySelectorAll('.e-a').forEach(function (i) { expAll += num(i.value); });
    var recv = 0; document.querySelectorAll('#mgrApp [data-recv]').forEach(function (i) { recv += num(i.value); });
    $('r_other_msg').hidden = !othMissing(); $('r_borrow_msg').hidden = !borrowMissing();
    var ret = 0; rets.querySelectorAll('.rt-a').forEach(function (i) { ret += num(i.value); });
    $('ret_msg').hidden = !retMissing();
    (function () {
      var by = {}, msg = '';
      rets.querySelectorAll('.exp').forEach(function (r) { var n = r.querySelector('.rt-d').value.trim().toLowerCase(), a = num(r.querySelector('.rt-a').value); if (n && a > 0) by[n] = (by[n] || 0) + a; });
      Object.keys(by).forEach(function (n) {
        var l = lenders.filter(function (x) { return x.name.toLowerCase() === n; })[0], owe = l ? l.owing : 0;
        borrows.querySelectorAll('.exp').forEach(function (r) { if (r.querySelector('.b-d').value.trim().toLowerCase() === n) owe += num(r.querySelector('.b-a').value); });   // borrowed in this same sheet
        if (!msg && by[n] > owe + 0.004) msg = (l ? l.name : n) + ': returning ' + fmt(by[n]) + ' is more than the ' + fmt(Math.max(0, owe)) + ' still owed.';
      });
      $('ret_over').textContent = msg; $('ret_over').hidden = !msg;
    })();
    var sal = 0; sals.querySelectorAll('.s-a').forEach(function (i) { sal += num(i.value); });
    $('sal_msg').hidden = !salMissing();
    var counted = 0, any = false;
    cc.querySelectorAll('input').forEach(function (i, k) {
      var n = Math.max(0, Math.floor(num(i.value))); if (i.value !== '') any = true;
      var v = n * parseFloat(i.dataset.d); counted += v; $('cv' + k).textContent = fmt(v);
    });
    var fl = num($('float').value);
    /* cash that should be in hand = total sales - (card/UPI + creditors + fleet app) - other expenses - testing fuel - salary/advances + other money received (+ opening float, if entered) */
    var expected = sales - notCash - expAll - testVal - sal + recv - ret + fl;   /* returning borrowed money takes cash out of the till */
    S = { ret: ret, sales: sales, notCash: notCash, recv: recv, test: testVal, exp: expAll, sal: sal, counted: counted, any: any, fl: fl, fuel: fuel };
    $('t_sales').textContent = fmt(sales); $('t_cashsales').textContent = fmt(notCash); $('t_recv').textContent = fmt(recv);
    $('t_test').textContent = fmt(testVal); $('t_exp').textContent = fmt(expAll); $('t_sal').textContent = fmt(sal); $('t_count').textContent = fmt(counted);
    $('y_sales').textContent = fmt(sales); $('y_notcash').textContent = fmt(-notCash); $('y_exp').textContent = fmt(-expAll); $('y_test').textContent = fmt(-testVal);
    $('y_sal').textContent = fmt(-sal); $('y_recv').textContent = fmt(recv); $('retLine').hidden = !ret; $('y_ret').textContent = fmt(-ret); $('floatLine').hidden = !fl; $('y_float').textContent = fmt(fl);
    $('y_expected').textContent = fmt(expected); $('y_counted').textContent = fmt(counted);
    var v = $('verdict'), diff = Math.round((counted - expected) * 100) / 100;
    if (!any) { v.className = 'verdict idle'; $('v_big').textContent = '—'; $('v_lbl').textContent = 'No cash count entered'; }
    else if (diff === 0) { v.className = 'verdict ok'; $('v_big').textContent = fmt(0); $('v_lbl').textContent = 'Balanced. The cash matches.'; }
    else if (diff > 0) { v.className = 'verdict over'; $('v_big').textContent = '+' + fmt(diff); $('v_lbl').textContent = 'Over. There is more cash than expected.'; }
    else { v.className = 'verdict short'; $('v_big').textContent = fmt(diff); $('v_lbl').textContent = 'Short. Cash is missing from the till.'; }
    var rb = $('reasonBox'); rb.hidden = !(any && diff !== 0); $('rs_word').textContent = diff > 0 ? 'over' : 'short';
    renderMeter(fuel);
  }

  /* pump-meter check: the Readings are per day, so compare the whole day's meters with both shifts' fuel sales + testing */
  function renderMeter(fuel) {
    var lab = $('m_label'), a = $('m_sales'), b = $('m_meter'), d = $('m_diff');
    var other = $('shift').value === 'Morning' ? 'Afternoon' : 'Morning';
    a.textContent = '—'; b.textContent = '—'; d.textContent = '—';
    if (!dayInfo) { lab.textContent = 'Pump meters for the day'; return; }
    if (!dayInfo.meter) { lab.textContent = 'No pump readings entered for this date yet'; a.textContent = fmt(fuel); return; }
    var o = dayInfo.shifts && dayInfo.shifts[other];
    b.textContent = fmt(dayInfo.meter.value);
    if (!o || !o.ready) {
      lab.textContent = 'This shift’s fuel sales + testing. The ' + other.toLowerCase() + ' shift is not saved yet, so the day’s meters cannot be matched.';
      a.textContent = fmt(fuel); return;
    }
    var total = fuel + o.fuel, diff = Math.round((total - dayInfo.meter.value) * 100) / 100;
    lab.textContent = 'Both shifts’ petrol + diesel sales + testing vs the day’s pump meters';
    a.textContent = fmt(total);
    d.textContent = diff === 0 ? 'matches' : (diff > 0 ? '+' : '') + fmt(diff);
  }
  async function refreshDay() {
    var date = $('date').value; if (!date) return;
    try { var r = await call('GET', '/day/' + date); if ($('date').value === date) { dayInfo = r; calc(); } } catch (e) { /* meter line stays blank */ }
  }

  /* ---------------- step flow ---------------- */
  function blankProg() { return { open: 1, s1: 1, s2: 1, done: { 1: false, 2: false, 3: false } }; }
  function nextOpen(n) { var i, k; for (i = 1; i <= 3; i++) { k = ((n - 1 + i) % 3) + 1; if (!prog.done[k]) return k; } return 0; }
  function leftNote() { var l = []; if (!prog.done[1]) l.push('Sales / income'); if (!prog.done[2]) l.push('Expenditure'); if (!prog.done[3]) l.push('Cash count'); return l.length ? ' Still to do: ' + l.join(', ') + '.' : ''; }
  function nextEl() { return prog.open ? $('st' + prog.open) : $('results'); }
  function render() {
    var ok = !!curKey; $('afterPick').hidden = !ok; $('pickNote').hidden = ok;
    for (var n = 1; n <= 3; n++) {
      var isDone = !!prog.done[n], isOpen = prog.open === n;
      $('st' + n).className = 'step' + (isDone ? ' done' : '') + (isOpen ? ' open' : '');
      $('sb' + n).hidden = !isOpen;
      var stage = n === 1 ? prog.s1 : n === 2 ? prog.s2 : 1, txt;
      if (isDone) txt = 'Done ✓ · ' + (n === 1 ? 'Sales ' + fmt(S.sales) : n === 2 ? 'Testing ' + fmt(S.test) + ', expenses ' + fmt(S.exp) + ', salary ' + fmt(S.sal) : 'Counted ' + fmt(S.counted)) + ' · tap to edit';
      else txt = (isOpen || stage > 1) ? 'In progress' : 'Tap to start';
      $('st' + n + 's').textContent = txt;
    }
    $('sub1b').hidden = prog.s1 < 2; $('sub1c').hidden = prog.s1 < 3; $('go1a').hidden = prog.s1 >= 2; $('go1b').hidden = prog.s1 >= 3;
    $('sub2b').hidden = prog.s2 < 2; $('sub2c').hidden = prog.s2 < 3; $('go2a').hidden = prog.s2 >= 2; $('go2b').hidden = prog.s2 >= 3;
    $('results').hidden = !(prog.done[1] && prog.done[2] && prog.done[3]);
  }
  ['1', '2', '3'].forEach(function (n) {
    $('st' + n + 'h').onclick = function () { var k = +n; prog.open = (prog.open === k) ? 0 : k; calc(); render(); };
  });
  function refresh() { calc(); render(); }

  /* ---------------- saving to the server ---------------- */
  var dirty = false, saveTimer = null, chain = Promise.resolve(), saveFailed = false;
  function setSaveState(t) { if (VIEW === 'sheet') $('hSub').textContent = t ? 'Balance sheet · ' + t : 'Balance sheet'; }
  function rowsOf(box, sels) { return [].map.call(box.children, function (r) { return sels.map(function (q) { return r.querySelector(q).value; }); }); }
  function snapshot() {
    var f = {}; SIMPLE.forEach(function (id) { f[id] = $(id).value; });
    return {
      f: f, counts: [].map.call(cc.querySelectorAll('input'), function (i) { return i.value; }),
      osale: rowsOf(osale, ['.os-d', '.os-a']), reps: rowsOf(reps, ['.rp-d', '.rp-a']), accs: rowsOf(accs, ['.a-d', '.a-a']),
      oths: rowsOf(oths, ['.o-d', '.o-a']), borrows: rowsOf(borrows, ['.b-d', '.b-a']), rets: rowsOf(rets, ['.rt-d', '.rt-a']), exps: rowsOf(exps, ['.e-d', '.e-a']), sals: rowsOf(sals, ['.s-d', '.s-t', '.s-a']),
      reason: { cat: $('rs_cat').value, note: $('rs_note').value },
      prog: JSON.parse(JSON.stringify(prog))
    };
  }
  /* Resolves true when the server has the latest entries (or nothing needed saving). */
  function flush() {
    clearTimeout(saveTimer);
    if (!dirty || !curKey) return chain.then(function () { return !saveFailed; });
    dirty = false;
    var key = curKey, parts = key.split('|'), data = snapshot();
    setSaveState('Saving…');
    chain = chain.then(function () {
      return call('PUT', '/shift/' + parts[0] + '/' + parts[1], { data: data }).then(function () {
        saveFailed = false; setSaveState('Saved ✓'); return true;
      }).catch(function (e) {
        saveFailed = true; dirty = true; setSaveState('Not saved');
        toast('Could not save: ' + e.message, true); return false;
      });
    });
    return chain;
  }
  function edited() { dirty = true; refresh(); clearTimeout(saveTimer); saveTimer = setTimeout(flush, 800); }

  /* ---------------- loading a date + shift ---------------- */
  function applyData(d) {
    d = d || {}; var f = d.f || {};
    SIMPLE.forEach(function (id) { $(id).value = f[id] != null ? f[id] : ''; });
    cc.querySelectorAll('input').forEach(function (i, k) { i.value = (d.counts && d.counts[k]) || ''; });
    function fill(box, rows, add) { box.innerHTML = ''; (rows || []).forEach(function (r) { add.apply(null, r); }); if (!box.children.length) add(); }
    fill(osale, d.osale, addOs); fill(reps, d.reps, addRp); fill(accs, d.accs, addAcc); fill(oths, d.oths, addOth);
    fill(borrows, (d.borrows && d.borrows.length) ? d.borrows : (num(f.r_borrow) > 0 ? [['', f.r_borrow]] : []), addBorrow); fill(exps, d.exps, addExp); fill(sals, d.sals, addSal); fill(rets, d.rets, addRet);
    if (d.prog) {
      prog = { open: d.prog.open, s1: d.prog.s1 || 1, s2: d.prog.s2 || 1, done: { 1: !!(d.prog.done && d.prog.done['1']), 2: !!(d.prog.done && d.prog.done['2']), 3: !!(d.prog.done && d.prog.done['3']) } };
      if (prog.done[1]) prog.s1 = 3; if (prog.done[2]) prog.s2 = 3;
    } else prog = blankProg();
    var rs = d.reason || {}; $('rs_cat').value = rs.cat || ''; $('rs_note').value = rs.note || '';
    touched = false; touched1 = false;
  }
  async function onPick(force) {
    var date = $('date').value, shift = $('shift').value;
    var k = (date && shift) ? date + '|' + shift : null;
    if (k === curKey && !force) return;
    var token = ++loadToken;
    if (curKey) await flush();
    if (token !== loadToken) return;
    curKey = null; dirty = false; dayInfo = null;
    if (!k) { applyData(null); refresh(); return; }
    var rec = null, rates = null;
    try {
      var got = await Promise.all([call('GET', '/shift/' + date + '/' + shift), call('GET', '/rates/' + date), call('GET', '/config?exclude_date=' + encodeURIComponent(date) + '&exclude_shift=' + encodeURIComponent(shift))]);
      rec = got[0]; rates = got[1]; applyConfig(got[2]);
    } catch (e) {
      toast('Could not load this shift. Check the connection and pick it again.', true);
      $('afterPick').hidden = true; $('pickNote').hidden = false; $('pickNote').textContent = 'Could not load. Pick the date or shift again.'; return;
    }
    if (token !== loadToken) return;
    $('pickNote').textContent = 'Choose a date and a shift to start.';
    baseRates = rates;
    applyData(rec.data);
    if (!$('tr_petrol').value) $('tr_petrol').value = Number(rates.petrol).toFixed(2);
    if (!$('tr_diesel').value) $('tr_diesel').value = Number(rates.diesel).toFixed(2);
    curKey = k; setSaveState(rec.data ? 'Saved ✓' : '');
    refresh(); refreshDay();
  }
  $('date').addEventListener('change', function () { onPick(false); });
  $('shift').addEventListener('change', function () { onPick(false); });

  /* editing anything inside a step: a saved step has to be saved again */
  function onEdit(e) {
    var t = e.target; if (!$('sheet').contains(t) || t.id === 'mgr_date' || t.id === 'mgr_shift' || !curKey) return;
    if (synth) { refresh(); return; }   // a name box losing focus only re-checks the field, it does not edit
    var body = (t.id === 'mgr_rs_cat' || t.id === 'mgr_rs_note') ? null : t.closest && t.closest('.st-body');
    if (body) { var n = +body.dataset.n; if (prog.done[n]) prog.done[n] = false; }
    edited();
  }
  document.addEventListener('input', onEdit); document.addEventListener('change', onEdit);

  async function saveStep(n, okMsg) {
    prog.done[n] = true; prog.open = nextOpen(n); dirty = true; refresh();
    var ok = await flush();
    if (!ok) { prog.done[n] = false; prog.open = n; dirty = true; refresh(); return false; }
    refreshDay();
    if (n === 1) { try { await loadConfig($('date').value, $('shift').value); } catch (e) { } }
    toast(okMsg(), false); goto(nextEl()); return true;
  }
  $('go1a').onclick = function () {
    touched1 = true; var sm = salesMissing(), om = osMissing();
    if (sm || om) { calc(); (sm || om).focus(); toast(sm ? 'Enter petrol and diesel sales (0 if none)' : 'Say what the other sale is for', true); return; }
    prog.s1 = 2; dirty = true; refresh(); goto($('sub1b')); flush();
  };
  $('go1b').onclick = function () {
    var m = accMissing(); if (m) { m.focus(); toast('Pick each creditor from the list', true); return; }
    prog.s1 = 3; dirty = true; refresh(); goto($('sub1c')); flush();
  };
  $('save1').onclick = function () {
    touched1 = true; var m = salesMissing() || osMissing() || accMissing() || repMissing() || borrowMissing() || retMissing() || othMissing();
    if (m) { calc(); m.focus(); toast('Fill in the missing name or details first', true); return; }
    saveStep(1, function () { return 'Sales / income saved.' + leftNote(); });
  };
  $('go2a').onclick = function () {
    touched = true; var m = testMissing(); if (m) { calc(); m.focus(); toast('Enter the litres tested for petrol and diesel (0 if none)', true); return; }
    prog.s2 = 2; dirty = true; refresh(); goto($('sub2b')); flush();
  };
  $('go2b').onclick = function () { prog.s2 = 3; dirty = true; refresh(); goto($('sub2c')); flush(); };
  $('save2').onclick = async function () {
    touched = true; var m = testMissing() || salMissing();
    if (m) { calc(); m.focus(); toast('Fill in the missing litres or name first', true); return; }
    var newE = collectNew('.e-d', expNames), newS = collectNew('.s-d', staffNames);
    var ok = await saveStep(2, function () {
      return 'Expenditure saved.' + (newE.length ? ' New expense remembered: ' + newE.join(', ') + '.' : '') + (newS.length ? ' New staff name remembered: ' + newS.join(', ') + '.' : '') + leftNote();
    });
    if (ok) {
      var jobs = newE.map(function (n) { return call('POST', '/names', { kind: 'exp', name: n }); })
        .concat(newS.map(function (n) { return call('POST', '/names', { kind: 'staff', name: n }); }));
      Promise.all(jobs).then(function (rs) { if (rs.length) { var r = rs[rs.length - 1]; expNames = r.expenseNames; staffNames = r.staffNames; } }).catch(function () { });
      baseRates = Object.assign({}, baseRates); // a changed rate now applies from this date; reload to pick it up
      call('GET', '/rates/' + $('date').value).then(function (r) { baseRates = r; calc(); }).catch(function () { });
    }
  };
  function collectNew(sel, known) {
    var added = [];
    $('sheet').querySelectorAll(sel).forEach(function (i) {
      var n = i.value.trim().replace(/\s+/g, ' ');
      if (n && !known.some(function (c) { return c.toLowerCase() === n.toLowerCase(); }) && !added.some(function (c) { return c.toLowerCase() === n.toLowerCase(); })) added.push(n);
    });
    return added;
  }
  $('save3').onclick = function () {
    if (!S.any) { toast('Enter the cash count first', true); return; }
    saveStep(3, function () { return 'Cash count saved.' + (prog.done[1] && prog.done[2] ? ' The final result is below.' : leftNote()); });
  };

  var armed = false;
  $('clear').onclick = async function () {
    var b = this;
    if (!armed) { armed = true; b.textContent = 'Tap again to clear this shift'; setTimeout(function () { armed = false; b.textContent = 'Clear this shift'; }, 3500); return; }
    armed = false; b.textContent = 'Clear this shift';
    if (!curKey) return;
    var p = curKey.split('|'); clearTimeout(saveTimer); dirty = false;
    try {
      await chain; await call('DELETE', '/shift/' + p[0] + '/' + p[1]);
      applyData(null);
      if (!$('tr_petrol').value) $('tr_petrol').value = Number(baseRates.petrol).toFixed(2);
      if (!$('tr_diesel').value) $('tr_diesel').value = Number(baseRates.diesel).toFixed(2);
      refresh(); refreshDay(); setSaveState(''); toast('This shift was cleared');
    } catch (e) { toast('Could not clear: ' + e.message, true); }
  };

  window.addEventListener('pagehide', function () { if (dirty) flush(); });

  /* ---------------- start ---------------- */
  $('date').value = today();
  var btn = document.getElementById('roleManagerBtn');
  if (btn) btn.onclick = function () { window.openManager(); };
})();
