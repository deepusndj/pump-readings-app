/* Phone view / Computer view switch. Only changes the layout (see view.css). */
(function () {
  'use strict';
  var KEY = 'pr-view', root = document.documentElement;
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function pref() { var v = saved(); return v === 'pc' || v === 'phone' ? v : (window.innerWidth >= 1100 ? 'pc' : 'phone'); }
  function apply() {
    var p = pref();
    root.classList.toggle('pc', p === 'pc' && window.innerWidth >= 900);
    [].forEach.call(document.querySelectorAll('.view-switch button'), function (b) {
      var on = b.dataset.view === p; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var hint = document.querySelector('.view-pick-hint');
    if (hint) hint.hidden = window.innerWidth >= 900;
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.view-switch button'); if (!b) return;
    try { localStorage.setItem(KEY, b.dataset.view); } catch (err) { /* still switches for this visit */ }
    if (!saved()) root.dataset.v = b.dataset.view;
    apply();
  });
  window.addEventListener('resize', apply);
  apply();
})();
