/* briffetools — saisie d'adresse avec suggestions de la Base Adresse Nationale (BAN, géocodage IGN Géoplateforme).
   BriffeAdresse.attach(input, { onPick(feature) }) : propose jusqu'à 6 adresses pendant la frappe ;
   le texte libre reste toujours accepté (aucune obligation de choisir une suggestion).
   Clavier : flèches haut/bas, Entrée pour choisir, Échap pour fermer. */
(function () {
  var URLS = ['https://data.geopf.fr/geocodage/search?autocomplete=1&limit=6&q=', 'https://api-adresse.data.gouv.fr/search/?autocomplete=1&limit=6&q='];
  var css = '.ba-drop{position:absolute;left:0;right:0;top:100%;z-index:80;background:#fff;color:#1f1d1a;border:1px solid #d9d0b0;border-radius:6px;box-shadow:0 10px 30px rgba(0,0,0,.15);margin-top:2px;max-height:260px;overflow:auto;font:12px "DM Mono",ui-monospace,monospace;text-transform:none;letter-spacing:0}' +
    '.ba-drop .it{padding:7px 9px;cursor:pointer;border-top:1px solid #f0ead4}.ba-drop .it:first-child{border-top:none}.ba-drop .it.on,.ba-drop .it:hover{background:#f6f2e1}' +
    '.ba-drop .ct{color:#8a8574;font-size:11px}.ba-drop .ft{padding:6px 9px;color:#8a8574;font-size:10.5px;border-top:1px solid #f0ead4}';
  function style() { if (document.getElementById('ba-adr-css')) return; var s = document.createElement('style'); s.id = 'ba-adr-css'; s.textContent = css; document.head.appendChild(s); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  async function search(q) {
    for (var i = 0; i < URLS.length; i++) {
      try { var r = await fetch(URLS[i] + encodeURIComponent(q)); if (!r.ok) continue; var j = await r.json(); return (j && j.features) || []; } catch (e) {}
    }
    return null;
  }
  function attach(input, opts) {
    if (!input || input._ban) return; input._ban = true; opts = opts || {}; style();
    input.setAttribute('autocomplete', 'off');
    var wrap = input.parentNode; if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
    var drop = document.createElement('div'); drop.className = 'ba-drop'; drop.style.display = 'none'; wrap.appendChild(drop);
    var list = [], sel = -1, timer = null, seq = 0;
    function close() { drop.style.display = 'none'; sel = -1; }
    function pick(i) { var f = list[i]; if (!f) return; input.value = f.properties.label; close(); input.dispatchEvent(new Event('input', { bubbles: true })); if (opts.onPick) opts.onPick(f); }
    function paint() {
      if (!list.length) { close(); return; }
      drop.innerHTML = list.map(function (f, i) { var p = f.properties || {};
        return '<div class="it' + (i === sel ? ' on' : '') + '" data-i="' + i + '">' + esc(p.name || p.label) + (p.postcode || p.city ? ' <span class="ct">' + esc([p.postcode, p.city].filter(Boolean).join(' ')) + '</span>' : '') + '</div>'; }).join('') +
        '<div class="ft">Base Adresse Nationale — tu peux aussi garder ton texte libre</div>';
      drop.style.display = 'block';
      [].forEach.call(drop.querySelectorAll('.it'), function (el) { el.onmousedown = function (e) { e.preventDefault(); pick(+el.getAttribute('data-i')); }; });
    }
    input.addEventListener('input', function (e) {
      if (e.isTrusted === false) return;
      var q = input.value.trim(); clearTimeout(timer);
      if (q.length < 4) { list = []; close(); return; }
      timer = setTimeout(async function () { var my = ++seq; var r = await search(q); if (my !== seq) return; list = r || []; sel = -1; paint(); }, 250);
    });
    input.addEventListener('keydown', function (e) {
      if (drop.style.display === 'none') return;
      if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(list.length - 1, sel + 1); paint(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(-1, sel - 1); paint(); }
      else if (e.key === 'Enter' && sel >= 0) { e.preventDefault(); pick(sel); }
      else if (e.key === 'Escape') close();
    });
    input.addEventListener('blur', function () { setTimeout(close, 150); });
  }
  window.BriffeAdresse = { attach: attach, search: search };
})();
