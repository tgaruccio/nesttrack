/* NestTrack call/text consent line for landing pages.
   Adds an optional, unticked checkbox under every phone box. The wording comes from the
   worker (built from the agent's own name and brokerage), so what the visitor sees is exactly
   what gets saved. When a lead is sent with the box ticked, the consent, its exact wording,
   the page it came from and the time ride along with the lead. Nothing else on the page changes. */
(function () {
  'use strict';
  if (window.NTConsent) return;
  var W = 'https://app.tom-b52.workers.dev';
  var TEXT = '', AGENT = '', LOADING = '';
  var ticked = {};   // phone input id -> ticked, survives pages that redraw their form

  function cleanId(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9_-]/g, ''); }
  function urlAgent() {
    try { var a = new URLSearchParams(location.search).get('a'); return cleanId(a); } catch (e) { return ''; }
  }

  function css() {
    if (document.getElementById('nt-consent-css')) return;
    var s = document.createElement('style'); s.id = 'nt-consent-css';
    s.textContent = '.nt-consent{display:flex!important;gap:9px;align-items:flex-start;margin:8px 0 12px!important;padding:0!important;'
      + 'font-size:12.5px!important;line-height:1.45!important;font-weight:400!important;text-transform:none!important;letter-spacing:0!important;opacity:.82;cursor:pointer;text-align:left}'
      + '.nt-consent input{width:16px!important;height:16px!important;min-width:16px;margin:2px 0 0!important;padding:0!important;flex:0 0 auto;accent-color:currentColor;cursor:pointer}'
      + '.nt-consent span{flex:1 1 auto}';
    document.head.appendChild(s);
  }

  function attach(inp) {
    if (!TEXT || !inp || inp.getAttribute('data-nt-consent')) return;
    inp.setAttribute('data-nt-consent', '1');
    var key = inp.id || ('tel' + Math.random().toString(36).slice(2));
    var lab = document.createElement('label');
    lab.className = 'nt-consent';
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.setAttribute('data-for', key);
    cb.checked = !!ticked[key];
    cb.addEventListener('change', function () { ticked[key] = cb.checked; });
    var sp = document.createElement('span'); sp.textContent = TEXT;
    lab.appendChild(cb); lab.appendChild(sp);
    if (inp.nextSibling) inp.parentNode.insertBefore(lab, inp.nextSibling); else inp.parentNode.appendChild(lab);
  }
  function attachAll() {
    if (!TEXT) return;
    css();
    var list = document.querySelectorAll('input[type="tel"]');
    for (var i = 0; i < list.length; i++) attach(list[i]);
  }

  function load(agent) {
    agent = cleanId(agent);
    if (!agent || agent === AGENT || agent === LOADING) return;
    LOADING = agent;
    fetch(W + '/lk-consent?a=' + encodeURIComponent(agent))
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (LOADING !== agent) return;
        LOADING = '';
        if (!j || !j.ok || !j.text) return;
        AGENT = agent; TEXT = String(j.text);
        // A different agent's wording may already be on screen: redraw it.
        var old = document.querySelectorAll('.nt-consent span');
        for (var i = 0; i < old.length; i++) old[i].textContent = TEXT;
        attachAll();
      })
      .catch(function () { LOADING = ''; });
  }

  // Which box belongs to the phone being sent: the one under the phone box holding that number.
  function tickedFor(phone) {
    var digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return false;
    var list = document.querySelectorAll('input[type="tel"]');
    var any = false;
    for (var i = 0; i < list.length; i++) {
      var k = list[i].id || '';
      var on = k ? !!ticked[k] : false;
      if (!on) { var cb = list[i].parentNode && list[i].parentNode.querySelector('.nt-consent input[data-for="' + k + '"]'); on = !!(cb && cb.checked); }
      if (String(list[i].value || '').replace(/\D/g, '') === digits) return on;
      if (on) any = true;
    }
    return any;
  }

  var _fetch = window.fetch;
  if (typeof _fetch === 'function') {
    window.fetch = function (url, init) {
      var isLead = false;
      try {
        var h = init && init.headers, act = '';
        if (h) act = (typeof h.get === 'function') ? (h.get('X-Action') || '') : (h['X-Action'] || h['x-action'] || '');
        if (act === 'inbound-lead' && TEXT && init && typeof init.body === 'string') {
          var b = JSON.parse(init.body);
          if (b && typeof b === 'object' && !b.callConsent && b.phone && tickedFor(b.phone)) {
            b.callConsent = 'yes';
            b.consentText = TEXT;
            b.consentSource = 'Landing page \u00b7 ' + (document.title || location.pathname).slice(0, 80);
            b.consentAt = new Date().toISOString();
            init = Object.assign({}, init, { body: JSON.stringify(b) });
          }
          isLead = true;
        }
      } catch (e) {}
      var p = _fetch.call(this, url, init);
      // A lead that went through clears the boxes, so the next visitor on a shared screen (open
      // house sign-in) never inherits someone else's yes. A failed send keeps them for the retry.
      if (isLead) p.then(function (r) {
        if (!r || !r.ok) return;
        ticked = {};
        var cbs = document.querySelectorAll('.nt-consent input');
        for (var i = 0; i < cbs.length; i++) cbs[i].checked = false;
      }, function () {});
      return p;
    };
  }

  window.NTConsent = { setAgent: load };

  function start() {
    var a = urlAgent();
    if (a) load(a);
    try {
      new MutationObserver(function () { if (TEXT) attachAll(); }).observe(document.body, { childList: true, subtree: true });
    } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
