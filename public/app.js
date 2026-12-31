// Served as a same-origin file so the CSP can forbid inline scripts.
// Confirmation for risky actions: shown inside the page (not window.confirm, which some browsers, including the
// built-in browser pane, answer "Cancel" automatically). Forms opt in with data-confirm="question".
document.addEventListener('submit', function (e) {
  var f = e.target;
  if (!f || !f.dataset || !f.dataset.confirm) return;
  if (f.dataset.confirmed === '1') { f.dataset.confirmed = ''; return; } // second pass, after "Yes"
  e.preventDefault();
  var old = document.querySelector('.confirmbar'); if (old) old.remove();
  var submitter = e.submitter || null;
  var bar = document.createElement('div'); bar.className = 'confirmbar'; bar.setAttribute('role', 'alertdialog');
  var msg = document.createElement('span'); msg.textContent = f.dataset.confirm;
  var yes = document.createElement('button'); yes.type = 'button'; yes.className = 'btn primary'; yes.textContent = 'Yes, continue';
  var no = document.createElement('button'); no.type = 'button'; no.className = 'btn'; no.textContent = 'Cancel';
  yes.addEventListener('click', function () { bar.remove(); f.dataset.confirmed = '1'; if (f.requestSubmit) f.requestSubmit(submitter || undefined); else f.submit(); });
  no.addEventListener('click', function () { bar.remove(); });
  bar.appendChild(msg); bar.appendChild(yes); bar.appendChild(no);
  f.insertAdjacentElement('afterend', bar); yes.focus();
}, true);
// Page tabs (weekly meeting): all tabs belong to one form, so switching never loses what was typed. Without scripts every section shows.
(function () {
  var bar = document.querySelector('[data-tabs]'); if (!bar) return;
  var buttons = bar.querySelectorAll('[data-tab]');
  function show(key) {
    buttons.forEach(function (b) { var on = b.dataset.tab === key; b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    document.querySelectorAll('[data-panel]').forEach(function (p) { p.hidden = p.dataset.panel !== key; });
    document.querySelectorAll('input[name="tab"]').forEach(function (i) { i.value = key; });
    document.querySelectorAll('a[data-keep-tab]').forEach(function (a) { a.setAttribute('href', a.getAttribute('href').replace(/tab=[a-z]*/, 'tab=' + key)); });
  }
  buttons.forEach(function (b) { b.addEventListener('click', function () { show(b.dataset.tab); }); });
  show(bar.dataset.tabs);
})();
// Searchable drop-down of links (weekly meeting clients): typing hides the links, and team headings, that do not match.
// Enter opens the first match; Escape or a click elsewhere closes it. Without scripts it is still a drop-down of links.
(function () {
  var pick = document.querySelector('[data-picker]'); if (!pick) return;
  var box = pick.querySelector('[data-filter-list]'), list = pick.querySelector('.clientscroll');
  function filter() {
    var q = box.value.trim().toLowerCase();
    list.querySelectorAll('.clientgroup').forEach(function (g) {
      var any = false;
      g.querySelectorAll('a').forEach(function (a) { var hit = a.textContent.toLowerCase().indexOf(q) !== -1; a.hidden = !hit; any = any || hit; });
      g.hidden = !any;
    });
    pick.querySelector('[data-no-match]').hidden = !!list.querySelector('a:not([hidden])');
  }
  box.addEventListener('input', filter);
  box.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // never submit the week form from the search box
    var first = list.querySelector('a:not([hidden])'); if (first) first.click();
  });
  pick.addEventListener('toggle', function () {
    if (!pick.open) return;
    box.value = ''; filter(); box.focus();
    var on = list.querySelector('a.active'); if (on) list.scrollTop = Math.max(0, on.offsetTop - list.offsetTop - list.clientHeight / 2);
  });
  document.addEventListener('click', function (e) { if (pick.open && !pick.contains(e.target)) pick.open = false; });
  pick.addEventListener('keydown', function (e) { if (e.key === 'Escape') { pick.open = false; pick.querySelector('summary').focus(); } });
})();
// Side menu: can be hidden to give the page more room. The choice is remembered on this computer.
(function () {
  var btn = document.querySelector('[data-side-toggle]'); if (!btn) return;
  var shell = btn.closest('.shell');
  function apply(hidden) {
    shell.classList.toggle('nomenu', hidden);
    btn.textContent = hidden ? '»' : '« Hide menu';
    btn.title = hidden ? 'Show menu' : 'Hide menu';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', String(!hidden));
  }
  var saved = false;
  try { saved = localStorage.getItem('menuHidden') === '1'; } catch (e) { /* storage blocked: start open */ }
  apply(saved);
  btn.addEventListener('click', function () {
    var hidden = !shell.classList.contains('nomenu');
    apply(hidden);
    try { localStorage.setItem('menuHidden', hidden ? '1' : '0'); } catch (e) { /* not remembered */ }
  });
})();
// Client master: the delivery head follows the chosen team.
(function () {
  document.querySelectorAll('select[data-team-head]').forEach(function (team) {
    var out = team.form && team.form.querySelector('[data-head-output]'); if (!out) return;
    team.addEventListener('change', function () { var o = team.options[team.selectedIndex]; out.value = (o && o.getAttribute('data-head')) || ''; });
  });
})();
// Pick-several lists (clients on the joining set-up sheets): the closed box shows what is ticked, and the search box narrows the list.
(function () {
  document.querySelectorAll('[data-multi]').forEach(function (box) {
    var out = box.querySelector('[data-multi-summary]'); var search = box.querySelector('[data-multi-search]');
    box.addEventListener('change', function () {
      var on = Array.prototype.map.call(box.querySelectorAll('input[type="checkbox"]:checked'), function (i) { return i.value; });
      out.textContent = on.length ? on.join('; ') : 'Pick from the client master';
    });
    if (search) search.addEventListener('input', function () {
      var q = search.value.trim().toLowerCase();
      box.querySelectorAll('label.chk').forEach(function (l) { l.hidden = l.textContent.toLowerCase().indexOf(q) === -1; });
    });
  });
})();
// Choosing from a picker form (the client on the access matrix) shows the result straight away.
document.addEventListener('change', function (e) {
  var f = e.target.form; if (f && f.hasAttribute('data-auto-submit') && e.target.tagName === 'SELECT' && e.target.value) f.submit();
});
// Repeating blocks in a form (one per employee on the access matrix): "Add" puts in a blank block from the template and
// gives its fields the next number. Removing a block leaves a gap in the numbers, which the server skips.
(function () {
  var add = document.querySelector('[data-add-row]'); if (!add) return;
  var form = add.form, count = form.elements.rows, max = Number(add.dataset.max);
  function renumber() {
    var blocks = form.querySelectorAll('[data-row]');
    blocks.forEach(function (b, i) {
      var no = b.querySelector('[data-row-no]'), remove = b.querySelector('[data-remove-row]'); // people listed from the client master have neither
      if (no) no.textContent = i + 1;
      if (remove) remove.hidden = blocks.length === 1;
    });
  }
  add.addEventListener('click', function () {
    var next = Number(count.value); if (next >= max) return;
    var blank = form.querySelector('[data-row-template]'), copy = blank.content.firstElementChild.cloneNode(true);
    copy.querySelectorAll('[name]').forEach(function (f) { f.name = f.name.replace(/___$/, '_' + next); });
    blank.parentNode.insertBefore(copy, blank); count.value = next + 1; renumber();
    copy.querySelector('select').focus();
  });
  form.addEventListener('click', function (e) {
    var button = e.target.closest && e.target.closest('[data-remove-row]'); if (!button) return;
    if (form.querySelectorAll('[data-row]').length > 1) { button.closest('[data-row]').remove(); renumber(); }
  });
  renumber();
})();
// "Tick all" at the head of a column of checkboxes (access to remove on the client exit form).
document.addEventListener('change', function (e) {
  var all = e.target.getAttribute && e.target.getAttribute('data-tick-all'); if (!all || !e.target.form) return;
  e.target.form.querySelectorAll('input[type="checkbox"][name="' + all + '"]').forEach(function (b) { b.checked = e.target.checked; });
});
// Print buttons (the report pages).
document.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('[data-print]')) window.print(); });
