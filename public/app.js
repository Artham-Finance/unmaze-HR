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
