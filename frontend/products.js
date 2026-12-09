/* Other products: engine oil (2T, 15W40, 20W40, brake fluid) and battery water.
   Opened from the chooser that follows "Pump details Admin" (owner) and the Employee button.
   Gas cylinders only show a "coming soon" box for now. */
(function () {
  var root = document.getElementById('opApp');
  var role = null, view = 'chooser', group = null, tab = null, monthIx = 2, openId = null, adding = false;
  var items = [], report = null;
  var GROUPS = { oil: ['Engine oil', '2T oil, 15W40, 20W40 and brake fluid'], water: ['Battery water', '1000 ml and 5000 ml'] };
  var TABS = { employee: [['sales', 'Sales'], ['recv', 'Stock received']], owner: [['summary', 'Summary'], ['stock', 'Stock'], ['rates', 'Rates'], ['sales', 'Sales'], ['analysis', 'Analysis']] };

  function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; }
  function txt(tag, cls, t) { var e = el(tag, cls); e.textContent = t; return e; }
  function money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 }); }
  function num(v) { var x = parseFloat(String(v).replace(/,/g, '')); return isNaN(x) ? 0 : Math.max(0, Math.floor(x)); }
  function today() { return typeof todayStr === 'function' ? todayStr() : new Date().toISOString().slice(0, 10); }
  function toast(m) { if (typeof showFcToast === 'function') showFcToast(m); }
  function remember(k, v) { try { if (v !== undefined) localStorage.setItem(k, v); else return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  async function call(method, path, body, owner) {
    var h = owner ? ownerHeaders() : { 'Content-Type': 'application/json' };
    var res = await fetch('/api/op' + path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) { var d = ''; try { d = (await res.json()).detail || ''; } catch (e) { } throw new Error(typeof d === 'string' && d ? d : 'Request failed (' + res.status + ')'); }
    return res.json();
  }
  function show() { root.classList.remove('hidden'); document.getElementById('roleScreen').classList.add('hidden'); var m = document.getElementById('mgrApp'); if (m) m.classList.add('hidden'); document.getElementById('appWrap').classList.add('hidden'); window.scrollTo(0, 0); }
  function leave() { root.classList.add('hidden'); if (role === 'owner' && typeof window.openOwnerMenu === 'function') window.openOwnerMenu(); else if (typeof renderRoleScreen === 'function') renderRoleScreen(); }

  /* ---------- chooser ---------- */
  window.openPumpChooser = function (r) { role = r; view = 'chooser'; show(); render(); };
  function chooser() {
    root.innerHTML = '';
    var w = el('div', 'role-screen'), inn = el('div', 'role-screen-inner');
    inn.appendChild(el('div', 'role-brand', (role === 'owner' ? 'Owner' : 'Employee') + '<small>What do you want to open?</small>'));
    var d = el('div', 'role-cards');
    function card(title, sub, cls, go) {
      var b = el('button', 'role-card ' + (cls || ''), '<div class="role-card-title"></div><div class="role-card-sub"></div>');
      b.children[0].textContent = title; b.children[1].textContent = sub; b.onclick = go; d.appendChild(b); return b;
    }
    card('Petrol / Diesel', 'Meter readings, tank stock, rates and margins', 'op-fuel', function () { root.classList.add('hidden'); enterApp(role); });
    card('Engine oil', GROUPS.oil[1] + ': stock, sales and profit', '', function () { openGroup('oil'); });
    card('Gas cylinders', 'Full and empty cylinders by size', '', soon);
    card('Battery water', 'Stock, sales and profit', '', function () { openGroup('water'); });
    inn.appendChild(d);
    var back = txt('button', 'op-link', role === 'owner' ? '← Back to owner menu' : '← Switch');
    back.onclick = leave; inn.appendChild(back);
    w.appendChild(inn); root.appendChild(w);
  }
  function soon() {
    if (document.getElementById('opSoon')) return;
    var o = el('div', 'op-overlay'); o.id = 'opSoon';
    var b = el('div', 'op-dialog', '<b>Gas cylinders</b><p>Gas cylinder records are coming soon in a future update.</p><button class="op-save">OK</button>');
    b.setAttribute('role', 'dialog'); b.setAttribute('aria-modal', 'true');
    o.appendChild(b); document.body.appendChild(o);
    var close = function () { o.remove(); }; b.querySelector('button').onclick = close; o.onclick = function (e) { if (e.target === o) close(); }; b.querySelector('button').focus();
  }

  /* ---------- a group ---------- */
  async function openGroup(g) {
    group = g; view = 'group'; tab = TABS[role][0][0]; openId = null; adding = false; monthIx = 2; render();
  }
  async function load() {
    root.querySelector('.op-body').innerHTML = '<p class="op-note">Loading…</p>';
    try {
      if (role === 'owner') report = await call('GET', '/report?group=' + group, undefined, true);
      var r = await call('GET', '/items?group=' + group); items = r.items;
    } catch (e) { root.querySelector('.op-body').innerHTML = ''; root.querySelector('.op-body').appendChild(txt('p', 'op-note op-err', 'Could not load. ' + e.message)); return false; }
    return true;
  }
  function header(title, sub, backLabel, back) {
    var h = el('header', 'op-head', '<div><b></b><small></small></div>');
    h.querySelector('b').textContent = title; h.querySelector('small').textContent = sub;
    var b = txt('button', 'op-ghost', backLabel); b.onclick = back; h.appendChild(b); return h;
  }
  async function render() {
    if (view === 'chooser') return chooser();
    root.innerHTML = '';
    root.appendChild(header(GROUPS[group][0], (role === 'owner' ? 'Owner' : 'Employee'), '← Back', function () { view = 'chooser'; render(); }));
    var tabs = el('div', 'op-tabs');
    TABS[role].forEach(function (t) {
      var b = txt('button', 'op-tab' + (tab === t[0] ? ' on' : ''), t[1]);
      b.onclick = function () { tab = t[0]; openId = null; adding = false; render(); }; tabs.appendChild(b);
    });
    root.appendChild(tabs);
    var body = el('div', 'op-body'); root.appendChild(body);
    if (!(await load())) return;
    body.innerHTML = '';
    var fn = role === 'owner' ? { summary: vSummary, stock: vStock, rates: vRates, sales: vSales, analysis: vAnalysis }[tab] : { sales: vSalesEntry, recv: vRecv }[tab];
    fn(body);
  }
  function byField() {
    var w = el('div', 'op-field', '<label>Entered by</label><input id="op_by" placeholder="Your name" maxlength="80" autocomplete="off">');
    w.querySelector('input').value = remember('op_by'); return w;
  }
  function itemCard(it, inner) {
    var c = el('div', 'op-card');
    var h = el('div', 'op-row', '<div class="op-nm"><span></span><small></small></div><div class="op-qty"></div>');
    h.querySelector('span').textContent = it.name; h.querySelector('small').textContent = it.size;
    var q = h.querySelector('.op-qty'); q.textContent = it.stock + ' in stock'; if (it.isLow) q.classList.add('low');
    c.appendChild(h); if (inner) c.appendChild(inner); return c;
  }
  function field(label, id, ph, ro) {
    var f = el('div', 'op-field', '<label></label><input inputmode="numeric" placeholder="">');
    f.querySelector('label').textContent = label; var i = f.querySelector('input'); i.placeholder = ph || '0'; i.dataset.k = id; if (ro !== undefined) { i.readOnly = true; i.value = ro; }
    return f;
  }
  function status(box, t, bad) { var s = box.querySelector('.op-msg') || box.appendChild(el('div', 'op-msg')); s.textContent = t; s.className = 'op-msg' + (bad ? ' op-err' : ' op-ok'); }

  /* ---------- employee ---------- */
  function vSalesEntry(m) {
    m.appendChild(el('div', 'op-field', '<label>Date</label><input type="date" id="op_date">')).querySelector('input').value = today();
    m.appendChild(txt('div', 'op-label', GROUPS[group][0] + ' sold today'));
    var rows = [];
    items.forEach(function (it) {
      var g = el('div', 'op-two');
      g.appendChild(field('Selling price', 'p', '', it.priceSet ? money(it.price) : 'Not set'));
      var f = field('Sold today', 'q'); g.appendChild(f); rows.push([it, f.querySelector('input')]);
      m.appendChild(itemCard(it, g));
    });
    m.appendChild(txt('p', 'op-note', 'Stock on hand goes down when you save.'));
    m.appendChild(byField());
    var save = txt('button', 'op-save', 'Save today’s sales'); m.appendChild(save);
    save.onclick = async function () {
      var lines = rows.map(function (r) { return { item: r[0].id, qty: num(r[1].value) }; }).filter(function (l) { return l.qty; });
      var by = document.getElementById('op_by').value.trim();
      if (!lines.length) return status(m, 'Enter what was sold.', true);
      if (!by) return status(m, 'Enter your name.', true);
      save.disabled = true;
      try { await call('POST', '/sales', { date: document.getElementById('op_date').value, by: by, lines: lines }); remember('op_by', by); toast('Sales saved'); render(); }
      catch (e) { status(m, e.message, true); } save.disabled = false;
    };
  }
  function vRecv(m) {
    m.appendChild(el('div', 'op-field', '<label>Date</label><input type="date" id="op_date">')).querySelector('input').value = today();
    m.appendChild(txt('div', 'op-label', GROUPS[group][0] + ' received'));
    var rows = [];
    items.forEach(function (it) {
      var g = el('div', 'op-two'), a = field('Received today', 'r'), b = field('Counted in shop (optional)', 'c', '');
      g.appendChild(a); g.appendChild(b); rows.push([it, a.querySelector('input'), b.querySelector('input')]);
      m.appendChild(itemCard(it, g));
    });
    m.appendChild(el('div', 'op-field', '<label>Note (optional)</label><input id="op_note" placeholder="e.g. supplier invoice number" maxlength="80">'));
    m.appendChild(byField());
    var save = txt('button', 'op-save', 'Save stock'); m.appendChild(save);
    save.onclick = async function () {
      var lines = rows.map(function (r) { return { item: r[0].id, qty: num(r[1].value), count: r[2].value === '' ? null : num(r[2].value) }; })
        .filter(function (l) { return l.qty || l.count !== null; });
      var by = document.getElementById('op_by').value.trim();
      if (!lines.length) return status(m, 'Enter something to save.', true);
      if (!by) return status(m, 'Enter your name.', true);
      save.disabled = true;
      try { await call('POST', '/receive', { date: document.getElementById('op_date').value, by: by, note: document.getElementById('op_note').value, lines: lines }); remember('op_by', by); toast('Stock saved'); render(); }
      catch (e) { status(m, e.message, true); } save.disabled = false;
    };
    addItemBox(m);
  }

  /* ---------- add a new item (employee Stock received tab and owner Stock tab) ---------- */
  function addItemBox(m) {
    var wrap = el('div', 'op-card op-add');
    if (!adding) {
      var b = txt('button', 'op-dashed', '+ Add a new item or brand'); b.onclick = function () { adding = true; render(); };
      wrap.appendChild(b); wrap.appendChild(txt('p', 'op-note', 'Selling something new in ' + GROUPS[group][0] + '? Add it here and it appears on every screen.'));
      return m.appendChild(wrap);
    }
    wrap.appendChild(txt('h3', '', 'Add a new item'));
    var f = {};
    [['n', 'Brand or name', 'e.g. Castrol, Servo', 'text'], ['s', 'Size', 'e.g. 500 ml', 'text']].forEach(function (x) {
      var d = el('div', 'op-field', '<label></label><input maxlength="80" autocomplete="off">'); d.children[0].textContent = x[1]; d.children[1].placeholder = x[2]; f[x[0]] = d.children[1]; wrap.appendChild(d);
    });
    var g1 = el('div', 'op-two'), g2 = el('div', 'op-two');
    [['c', 'Buying price', g1], ['p', 'Selling price', g1], ['t', 'In stock now', g2], ['l', 'Warn me when it falls to', g2]].forEach(function (x) {
      var d = field(x[1], x[0], x[0] === 'l' ? '5' : '0'); f[x[0]] = d.querySelector('input'); x[2].appendChild(d);
    });
    wrap.appendChild(g1); wrap.appendChild(g2);
    wrap.appendChild(byField());
    var row = el('div', 'op-btns'), cancel = txt('button', 'op-ghost', 'Cancel'), ok = txt('button', 'op-save', 'Add item');
    cancel.onclick = function () { adding = false; render(); };
    ok.onclick = async function () {
      var by = document.getElementById('op_by').value.trim();
      if (!f.n.value.trim() || !f.s.value.trim()) return status(wrap, 'Enter the brand or name and the size.', true);
      if (!by) return status(wrap, 'Enter your name.', true);
      ok.disabled = true;
      try {
        await call('POST', '/items', { group: group, name: f.n.value, size: f.s.value, cost: num(f.c.value), price: num(f.p.value), opening: num(f.t.value), low: f.l.value === '' ? 5 : num(f.l.value), by: by });
        remember('op_by', by); adding = false; toast('Item added'); render();
      } catch (e) { status(wrap, e.message, true); } ok.disabled = false;
    };
    row.appendChild(cancel); row.appendChild(ok); wrap.appendChild(row); m.appendChild(wrap);
  }

  /* ---------- owner ---------- */
  function monthChips(m) {
    var c = el('div', 'op-chips');
    report.months.forEach(function (k, i) {
      var d = new Date(k + '-01T00:00:00'), lab = d.toLocaleDateString('en-IN', { month: 'long' });
      var b = txt('button', 'op-chip' + (monthIx === i ? ' on' : ''), lab); b.onclick = function () { monthIx = i; render(); }; c.appendChild(b);
    }); m.appendChild(c);
  }
  function sum(f) { return report.items.reduce(function (a, i) { return a + f(i); }, 0); }
  function vSummary(m) {
    monthChips(m);
    var rev = sum(function (i) { return i.value[monthIx]; }), profit = sum(function (i) { return i.profit[monthIx]; });
    var g = el('div', 'op-kpis');
    [['Units sold', sum(function (i) { return i.sold[monthIx]; })], ['Sales', money(rev)], ['Net profit', money(profit)], ['Stock at cost', money(sum(function (i) { return Math.max(0, i.stock) * i.cost; }))]]
      .forEach(function (x) { g.appendChild(el('div', 'op-kpi', '<small>' + x[0] + '</small><b>' + x[1] + '</b>')); });
    m.appendChild(g);
    var c = el('div', 'op-card'); c.appendChild(txt('h3', '', 'Needs reordering'));
    var low = report.items.filter(function (i) { return i.isLow; });
    if (!low.length) c.appendChild(txt('p', 'op-note', 'Nothing is low right now.'));
    low.forEach(function (i) { var r = el('div', 'op-row', '<div class="op-nm"><span></span><small></small></div><div class="op-qty low"></div>'); r.querySelector('span').textContent = i.name + ' · ' + i.size; r.querySelector('small').textContent = 'Reorder at ' + i.low; r.querySelector('.op-qty').textContent = i.stock + ' left'; c.appendChild(r); });
    m.appendChild(c);
    if (report.items.some(function (i) { return !i.priceSet; })) m.appendChild(txt('p', 'op-note op-err', 'Some items have no selling price yet. Set it in the Stock tab so sales and profit are correct.'));
  }
  function vStock(m) {
    m.appendChild(txt('div', 'op-label', 'Stock on hand'));
    report.items.forEach(function (i) {
      var c = el('div', 'op-card'), b = el('button', 'op-hrow', '<div class="op-nm"><span></span><small></small></div><div class="op-qty"></div>');
      b.querySelector('span').textContent = i.name + ' · ' + i.size;
      b.querySelector('small').textContent = (i.priceSet ? money(i.price) + ' each' : 'Price not set') + (i.isLow ? ' · Low, reorder at ' + i.low : '');
      var q = b.querySelector('.op-qty'); q.textContent = i.stock + ' in stock'; if (i.isLow) q.classList.add('low');
      b.onclick = function () { openId = openId === i.id ? null : i.id; render(); }; c.appendChild(b);
      if (openId === i.id) c.appendChild(itemEditor(i));
      m.appendChild(c);
    });
    addItemBox(m);
  }
  function itemEditor(i) {
    var w = el('div', 'op-edit'), f = {};
    var g = el('div', 'op-two');
    [['p', 'Selling price', i.price], ['c', 'Buying price', i.cost]].forEach(function (x) { var d = field(x[1], x[0]); d.querySelector('input').value = x[2]; f[x[0]] = d.querySelector('input'); g.appendChild(d); });
    w.appendChild(g);
    var d = field('Warn me when it falls to', 'l'); d.querySelector('input').value = i.low; f.l = d.querySelector('input'); w.appendChild(d);
    var row = el('div', 'op-btns'), rm = txt('button', 'op-ghost op-danger', 'Remove item'), sv = txt('button', 'op-save', 'Save changes');
    sv.onclick = async function () { try { await call('PUT', '/items/' + i.id, { price: num(f.p.value), cost: num(f.c.value), low: num(f.l.value) }, true); toast('Saved'); render(); } catch (e) { status(w, e.message, true); } };
    rm.onclick = function () { if (rm.dataset.sure) { call('DELETE', '/items/' + i.id, undefined, true).then(function () { openId = null; toast('Item removed'); render(); }).catch(function (e) { status(w, e.message, true); }); } else { rm.dataset.sure = '1'; rm.textContent = 'Tap again to remove'; } };
    row.appendChild(rm); row.appendChild(sv); w.appendChild(row);
    var hist = el('div', 'op-hist'); hist.appendChild(txt('small', '', 'Recent entries'));
    w.appendChild(hist);
    call('GET', '/moves?item=' + i.id, undefined, true).then(function (r) {
      if (!r.moves.length) hist.appendChild(txt('p', 'op-note', 'No entries yet.'));
      r.moves.slice(0, 12).forEach(function (mv) {
        var line = el('div', 'op-mv', '<span></span><button class="op-x" aria-label="Remove this entry">×</button>');
        var kind = mv.kind === 'sale' ? 'Sold ' + mv.qty : mv.kind === 'recv' ? 'Received ' + mv.qty : 'Count correction ' + (mv.qty > 0 ? '+' : '') + mv.qty;
        line.querySelector('span').textContent = mv.date.slice(5) + ' · ' + kind + ' · ' + mv.by;
        line.querySelector('button').onclick = function () { call('DELETE', '/moves/' + mv.id, undefined, true).then(function () { toast('Entry removed'); render(); }).catch(function (e) { toast(e.message); }); };
        hist.appendChild(line);
      });
    }).catch(function () { });
    return w;
  }
  function table(head, rows, total) {
    var t = '<table class="op-tbl"><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr>';
    var wrap = el('div', 'op-card'); var tb = el('table', 'op-tbl'); tb.innerHTML = '<tr>' + head.map(function (h) { return '<th></th>'; }).join('') + '</tr>';
    tb.querySelectorAll('th').forEach(function (th, i) { th.textContent = head[i]; });
    rows.concat(total ? [total] : []).forEach(function (r, ri) {
      var tr = document.createElement('tr'); if (total && ri === rows.length) tr.className = 'tot';
      r.forEach(function (c) { var td = document.createElement('td'); td.textContent = c; tr.appendChild(td); }); tb.appendChild(tr);
    });
    wrap.appendChild(tb); return wrap;
  }
  function vRates(m) {
    m.appendChild(txt('div', 'op-label', 'Selling and buying price for each item'));
    var rows = [];
    report.items.forEach(function (i) {
      var g = el('div', 'op-two');
      var a = field('Selling price', 'p'), b = field('Buying price', 'c');
      a.querySelector('input').value = i.price || ''; b.querySelector('input').value = i.cost || '';
      g.appendChild(a); g.appendChild(b); rows.push([i, a.querySelector('input'), b.querySelector('input')]);
      var c = itemCard(i, g), q = c.querySelector('.op-qty'); q.textContent = i.priceSet ? '' : 'Price not set'; if (!i.priceSet) q.classList.add('low'); m.appendChild(c);
    });
    m.appendChild(txt('p', 'op-note', 'A new price applies to sales entered from now on. Sales already saved keep the price they were entered at.'));
    var save = txt('button', 'op-save', 'Save rates'); m.appendChild(save);
    save.onclick = async function () {
      var bad = rows.find(function (r) { return !num(r[1].value) && r[0].priceSet; });
      if (bad) return status(m, 'The selling price for ' + bad[0].name + ' ' + bad[0].size + ' cannot be empty.', true);
      save.disabled = true;
      try {
        var r = await call('PUT', '/rates', { rates: rows.map(function (x) { return { item: x[0].id, price: num(x[1].value), cost: num(x[2].value) }; }) }, true);
        toast(r.changed ? 'Rates saved for ' + r.changed + ' item' + (r.changed > 1 ? 's' : '') : 'No rates changed'); render();
      } catch (e) { status(m, e.message, true); } save.disabled = false;
    };
  }
  function vSales(m) {
    monthChips(m);
    m.appendChild(table(['Item', 'Sold', 'Sales'], report.items.map(function (i) { return [i.name + ' ' + i.size, i.sold[monthIx], money(i.value[monthIx])]; }),
      ['Total', sum(function (i) { return i.sold[monthIx]; }), money(sum(function (i) { return i.value[monthIx]; }))]));
    m.appendChild(txt('p', 'op-note', 'Each sale is counted at the selling price it was entered with.'));
  }
  function vAnalysis(m) {
    monthChips(m);
    m.appendChild(table(['Item', 'Cost', 'Price', 'Profit'], report.items.map(function (i) { return [i.name + ' ' + i.size, money(i.cost), money(i.price), money(i.profit[monthIx])]; }),
      ['Total', '', '', money(sum(function (i) { return i.profit[monthIx]; }))]));
  }
})();
