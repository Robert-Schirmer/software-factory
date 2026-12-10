/**
 * The feedback review page (served by feedback-admin.ts). Plain HTML and
 * JavaScript with no build step or outside requests. Everything from feedback
 * and conversations is inserted with textContent, never as HTML.
 */

export const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Feedback review</title>
<style>
:root {
  --bg: #f5f7fa; --panel: #fff; --ink: #1f2933; --muted: #616e7c; --line: #e4e7eb; --accent: #3e4c59;
  --pos: #1f7a4d; --pos-bg: #e3f4ea; --neg: #b42318; --neg-bg: #fde8e6; --warn: #8a5a00; --warn-bg: #fdf3d8;
  --sel: #e8eef5; --user: #e8eef5;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #111418; --panel: #1a1f25; --ink: #e6e9ed; --muted: #9aa5b1; --line: #2a313a; --accent: #c3ccd6;
    --pos: #5fd39a; --pos-bg: #173326; --neg: #ff8a80; --neg-bg: #3a1c1a; --warn: #f0c35a; --warn-bg: #352a12; --sel: #243040; --user: #243040; }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--bg); overflow: hidden; }
button, textarea, input { font: inherit; color: inherit; }
button { cursor: pointer; }
.hidden { display: none !important; }
.muted { color: var(--muted); }
.small { font-size: 12px; }

.login { max-width: 380px; margin: 15vh auto; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
.login h1 { font-size: 18px; margin: 0 0 6px; }
.login input { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); margin: 12px 0; }
.primary { background: var(--accent); color: var(--panel); border: 0; border-radius: 8px; padding: 7px 14px; }
.primary:disabled { opacity: 0.5; cursor: default; }

.app { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100dvh; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--panel); }
header h1 { font-size: 16px; margin: 0 8px 0 0; }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.seg button { border: 0; background: none; padding: 4px 10px; border-right: 1px solid var(--line); white-space: nowrap; }
.seg button:last-child { border-right: 0; }
.seg button[aria-pressed="true"] { background: var(--sel); font-weight: 600; }
.count { color: var(--muted); font-weight: 400; margin-left: 4px; }
.spacer { flex: 1; }
.link { border: 0; background: none; color: var(--muted); text-decoration: underline; padding: 0; }

.main { display: grid; grid-template-columns: minmax(260px, 360px) minmax(0, 1fr); min-height: 0; }
.list { overflow-y: auto; border-right: 1px solid var(--line); background: var(--panel); }
.row { display: grid; grid-template-columns: 22px minmax(0, 1fr); gap: 8px; width: 100%; text-align: left; border: 0; border-bottom: 1px solid var(--line); background: none; padding: 10px 12px; }
.row[aria-selected="true"] { background: var(--sel); }
.row .comment { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row .meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.empty { padding: 24px; color: var(--muted); }

.thumb { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 6px; }
.thumb.positive { color: var(--pos); background: var(--pos-bg); }
.thumb.negative { color: var(--neg); background: var(--neg-bg); }
.thumb.neutral { color: var(--muted); background: var(--line); }
.badge { font-size: 11px; border-radius: 999px; padding: 0 7px; border: 1px solid var(--line); white-space: nowrap; }
.badge.needs-review { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.badge.reviewed { color: var(--pos); background: var(--pos-bg); border-color: transparent; }
.badge.not-applicable { color: var(--muted); }

.detail { min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); }
.detail > .empty { grid-column: 1 / -1; }
/* Conversation scrolls on its own; the feedback and review panel stays put beside it. */
.conversation { overflow-y: auto; padding: 18px 22px 40px; min-height: 0; }
.side { overflow-y: auto; min-height: 0; padding: 18px 16px; border-left: 1px solid var(--line); background: var(--bg); display: flex; flex-direction: column; gap: 12px; }
.side .card { margin: 0; }
.jump { align-self: flex-start; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; margin-bottom: 14px; }
.card h2 { font-size: 15px; margin: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.facts { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 6px; }
.quote { margin: 10px 0 0; padding: 8px 12px; border-left: 3px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; }
.review .statuses { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
.review .statuses button { border: 1px solid var(--line); background: none; border-radius: 8px; padding: 4px 10px; }
.review .statuses button[aria-pressed="true"] { background: var(--sel); border-color: var(--accent); font-weight: 600; }
.review textarea { width: 100%; min-height: 110px; resize: vertical; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
.review .actions { display: flex; align-items: center; gap: 10px; margin-top: 8px; flex-wrap: wrap; }

.transcript { display: flex; flex-direction: column; gap: 10px; }
.msg { border-radius: 12px; padding: 8px 12px; max-width: 90%; overflow-wrap: anywhere; }
.msg.user { align-self: flex-end; background: var(--user); }
.msg.assistant { align-self: flex-start; background: var(--panel); border: 1px solid var(--line); }
.msg.rated { outline: 2px solid var(--accent); outline-offset: 2px; }
.msg.rated.positive { outline-color: var(--pos); }
.msg.rated.negative { outline-color: var(--neg); }
.msg .who { font-size: 12px; color: var(--muted); margin-bottom: 2px; display: flex; gap: 8px; flex-wrap: wrap; }
.msg .text { white-space: pre-wrap; }
.msg .text + .text { margin-top: 8px; }
details.tool { margin: 6px 0; font-size: 13px; border: 1px solid var(--line); border-radius: 8px; padding: 4px 8px; background: var(--bg); }
details.tool summary { cursor: pointer; color: var(--muted); }
details.tool pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 320px; overflow-y: auto; margin: 6px 0; font-size: 12px; }
.error { color: var(--neg); }
kbd { font-size: 11px; border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
@media (max-width: 1100px) {
  /* Narrower windows: the review panel docks at the bottom of the conversation. */
  .detail { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; }
  .side { border-left: 0; border-top: 1px solid var(--line); max-height: 45dvh; box-shadow: 0 -4px 14px rgba(0, 0, 0, 0.06); }
  .side .summary .quote { max-height: 5.5em; overflow-y: auto; }
}
@media (max-width: 760px) { .main { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); } .list { max-height: 30dvh; border-right: 0; border-bottom: 1px solid var(--line); } }
</style>
</head>
<body>
<form class="login hidden" id="login">
  <h1>Feedback review</h1>
  <p class="muted">Enter the admin token (FACTORY_ADMIN_TOKEN). It's kept in this tab only.</p>
  <input id="token" type="password" autocomplete="off" aria-label="Admin token" required>
  <button class="primary" type="submit">Open</button>
  <p class="error" id="login-error" role="alert"></p>
</form>

<div class="app hidden" id="app">
  <header>
    <h1>Feedback review</h1>
    <span class="seg" role="group" aria-label="Rating" id="rating-filter">
      <button data-value="all">All</button><button data-value="positive">Positive</button><button data-value="negative">Negative</button>
    </span>
    <span class="seg" role="group" aria-label="Review status" id="status-filter">
      <button data-value="needs-review">Needs review</button><button data-value="reviewed">Reviewed</button><button data-value="not-applicable">Not applicable</button><button data-value="all">All</button>
    </span>
    <span class="spacer"></span>
    <span class="muted small"><kbd>j</kbd>/<kbd>k</kbd> move · <kbd>r</kbd> reviewed · <kbd>n</kbd> not applicable · <kbd>u</kbd> needs review</span>
    <button class="link" id="refresh" type="button">Refresh</button>
    <button class="link" id="signout" type="button">Lock</button>
  </header>
  <div class="main">
    <nav class="list" id="list" aria-label="Feedback"></nav>
    <main class="detail" id="detail"><p class="empty">Select feedback to review it.</p></main>
  </div>
</div>
<script src="/factory-admin/feedback.js"></script>
</body>
</html>
`;

export const ADMIN_PAGE_JS = `(function () {
  'use strict';
  var TOKEN_KEY = 'factory-admin-token';
  var API = '/factory-admin/api/feedback';
  var STATUS_LABELS = { 'needs-review': 'Needs review', reviewed: 'Reviewed', 'not-applicable': 'Not applicable' };
  var state = { rating: 'all', status: 'needs-review', items: [], counts: null, selected: null, detail: null };

  function $(id) { return document.getElementById(id); }
  function token() { try { return sessionStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
  function setToken(value) { try { if (value) sessionStorage.setItem(TOKEN_KEY, value); else sessionStorage.removeItem(TOKEN_KEY); } catch (e) {} }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) for (var key in attrs) {
      var value = attrs[key];
      if (value === null || value === undefined || value === false) continue;
      if (key === 'text') node.textContent = value;
      else if (key === 'class') node.className = value;
      else if (key.slice(0, 2) === 'on') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    (children || []).forEach(function (child) { if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child); });
    return node;
  }

  function when(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';
  function thumb(rating) {
    var kind = rating || 'neutral';
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '14'); svg.setAttribute('height', '14'); svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    if (rating === 'negative') svg.style.transform = 'rotate(180deg)';
    ['M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3Z', 'M7 10l4-8a3 3 0 0 1 3 3v4h5.5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.1 21H7'].forEach(function (d) {
      var path = document.createElementNS(SVG_NS, 'path'); path.setAttribute('d', d); svg.appendChild(path);
    });
    var label = rating === 'positive' ? 'Positive' : rating === 'negative' ? 'Negative' : 'No rating';
    return el('span', { class: 'thumb ' + kind, title: label, 'aria-label': label, role: 'img' }, [svg]);
  }
  function badge(status) { return el('span', { class: 'badge ' + status, text: STATUS_LABELS[status] || status }); }

  async function call(path, options) {
    var response = await fetch(path, Object.assign({}, options, {
      headers: Object.assign({ authorization: 'Bearer ' + token() }, options && options.body ? { 'content-type': 'application/json' } : {}),
      cache: 'no-store',
    }));
    if (response.status === 401) { lock('That token was not accepted.'); throw new Error('Admin token required'); }
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status));
    return body;
  }

  // --- Sign-in ---------------------------------------------------------------
  function lock(message) {
    setToken(null);
    $('app').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('login-error').textContent = message || '';
    $('token').value = '';
    $('token').focus();
  }
  $('login').addEventListener('submit', function (event) {
    event.preventDefault();
    setToken($('token').value.trim());
    start();
  });
  $('signout').addEventListener('click', function () { lock(''); });
  $('refresh').addEventListener('click', function () { loadList(); });

  // --- Filters -----------------------------------------------------------------
  function setupFilter(id, key) {
    $(id).addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (!button) return;
      state[key] = button.getAttribute('data-value');
      loadList();
    });
  }
  setupFilter('rating-filter', 'rating');
  setupFilter('status-filter', 'status');

  function renderFilters() {
    var counts = state.counts || {};
    var countFor = { all: counts.total, positive: counts.positive, negative: counts.negative,
      'needs-review': counts['needs-review'], reviewed: counts.reviewed, 'not-applicable': counts['not-applicable'] };
    [['rating-filter', 'rating'], ['status-filter', 'status']].forEach(function (pair) {
      Array.prototype.forEach.call($(pair[0]).querySelectorAll('button'), function (button) {
        var value = button.getAttribute('data-value');
        button.setAttribute('aria-pressed', String(state[pair[1]] === value));
        var label = button.getAttribute('data-label') || button.textContent;
        button.setAttribute('data-label', label);
        button.textContent = label;
        if (countFor[value] !== undefined && !(pair[1] === 'status' && value === 'all')) button.appendChild(el('span', { class: 'count', text: String(countFor[value]) }));
      });
    });
  }

  // --- List --------------------------------------------------------------------
  async function loadList(keepSelection) {
    var params = new URLSearchParams({ rating: state.rating, status: state.status });
    try {
      var result = await call(API + '?' + params.toString());
      state.items = result.items;
      state.counts = result.counts;
    } catch (error) {
      $('list').replaceChildren(el('p', { class: 'empty error', text: error.message }));
      return;
    }
    renderFilters();
    renderList();
    var stillThere = state.items.some(function (item) { return item.feedbackId === state.selected; });
    if (!stillThere || !keepSelection) {
      if (state.items.length) select(stillThere ? state.selected : state.items[0].feedbackId);
      else { state.selected = null; $('detail').replaceChildren(el('p', { class: 'empty', text: 'Nothing here. Try another filter.' })); }
    }
  }

  function renderList() {
    var list = $('list');
    if (!state.items.length) { list.replaceChildren(el('p', { class: 'empty', text: 'No feedback matches these filters.' })); return; }
    list.replaceChildren.apply(list, state.items.map(function (item) {
      return el('button', {
        class: 'row', type: 'button', 'aria-selected': String(item.feedbackId === state.selected), 'data-id': item.feedbackId,
        onclick: function () { select(item.feedbackId); },
      }, [
        thumb(item.rating),
        el('span', null, [
          el('div', { class: 'comment' + (item.comment ? '' : ' muted'), text: item.comment || 'No comment' }),
          el('div', { class: 'meta small muted' }, [
            el('span', { text: when(item.timestamp) }),
            el('span', { text: item.userId || 'unknown user' }),
            badge(item.status),
            item.note ? el('span', { title: item.note, text: '✎ note' }) : null,
          ]),
        ]),
      ]);
    }));
  }

  function move(step) {
    if (!state.items.length) return;
    var index = state.items.findIndex(function (item) { return item.feedbackId === state.selected; });
    var next = state.items[Math.min(state.items.length - 1, Math.max(0, index + step))];
    if (next) select(next.feedbackId);
  }

  // --- Detail ------------------------------------------------------------------
  async function select(feedbackId) {
    state.selected = feedbackId;
    Array.prototype.forEach.call($('list').querySelectorAll('.row'), function (row) {
      var selected = row.getAttribute('data-id') === feedbackId;
      row.setAttribute('aria-selected', String(selected));
      if (selected) row.scrollIntoView({ block: 'nearest' });
    });
    $('detail').replaceChildren(el('p', { class: 'empty', text: 'Loading…' }));
    try {
      var detail = await call(API + '/' + encodeURIComponent(feedbackId));
      if (state.selected !== feedbackId) return;
      state.detail = detail;
      renderDetail(detail);
    } catch (error) {
      $('detail').replaceChildren(el('p', { class: 'empty error', text: error.message }));
    }
  }

  function renderDetail(detail) {
    var item = detail.item;
    var ratingWord = item.rating === 'positive' ? 'Helpful' : item.rating === 'negative' ? 'Not helpful' : 'Rating ' + item.value;
    var summary = el('section', { class: 'card summary' }, [
      el('h2', null, [thumb(item.rating), ratingWord, badge(item.status)]),
      el('div', { class: 'facts small muted' }, [
        el('span', { text: when(item.timestamp) }),
        el('span', { text: 'By ' + (item.userId || 'unknown') }),
        detail.model ? el('span', { text: 'Model: ' + detail.model }) : null,
        detail.thread && detail.thread.title ? el('span', { text: 'Chat: ' + detail.thread.title }) : null,
        detail.thread && detail.thread.hiddenAt ? el('span', { class: 'badge not-applicable', text: 'Deleted by the user ' + when(detail.thread.hiddenAt) + ' (still kept here)' }) : null,
        item.traceId ? el('a', { href: '/traces/' + encodeURIComponent(item.traceId), target: '_blank', rel: 'noopener', text: 'Open trace in Studio' }) : el('span', { text: 'No trace' }),
      ]),
      item.comment ? el('blockquote', { class: 'quote', text: item.comment }) : el('p', { class: 'muted', text: 'No comment.' }),
    ]);

    var status = item.status;
    var note = el('textarea', { 'aria-label': 'Review note', placeholder: 'Note: what happened, what to change, why it does not apply…', maxlength: '4000' });
    note.value = item.note || '';
    var saved = el('span', { class: 'small muted', role: 'status',
      text: item.reviewedAt ? 'Last updated ' + when(item.reviewedAt) + (item.reviewedBy ? ' by ' + item.reviewedBy : '') : '' });
    var statusButtons = ['reviewed', 'not-applicable', 'needs-review'].map(function (value) {
      return el('button', { type: 'button', 'data-value': value, 'aria-pressed': String(status === value), text: STATUS_LABELS[value],
        onclick: function () { status = value; statusButtons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === value)); }); } });
    });
    var save = el('button', { class: 'primary', type: 'button', text: 'Save', onclick: function () { saveReview(item.feedbackId, status, note.value, saved, save); } });
    note.addEventListener('keydown', function (event) { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save.click(); });
    var review = el('section', { class: 'card review' }, [
      el('h2', { text: 'Review' }),
      el('div', { class: 'statuses', role: 'group', 'aria-label': 'Review status' }, statusButtons),
      note,
      el('div', { class: 'actions' }, [save, el('span', { class: 'small muted', text: '⌘/Ctrl+Enter saves' }), saved]),
    ]);

    var transcript = el('section', { class: 'transcript', 'aria-label': 'Conversation' });
    if (!detail.messages.length) transcript.appendChild(el('p', { class: 'muted', text: detail.thread ? 'This conversation has no messages.' : 'The conversation was deleted or is not linked to this feedback.' }));
    var rated = null;
    detail.messages.forEach(function (message) {
      var isRated = message.id === item.messageId;
      var node = el('article', { class: 'msg ' + message.role + (isRated ? ' rated ' + (item.rating || '') : '') }, [
        el('div', { class: 'who' }, [
          el('span', { text: message.role === 'user' ? 'User' : 'Site Manager' }),
          message.model ? el('span', { text: message.model }) : null,
          message.createdAt ? el('span', { text: when(message.createdAt) }) : null,
          isRated ? el('strong', { text: 'Rated reply' }) : null,
        ]),
      ].concat(message.parts.map(function (part) {
        if (part.kind === 'text') return el('div', { class: 'text', text: part.text });
        return el('details', { class: 'tool' }, [
          el('summary', { text: 'Tool: ' + part.name + (part.state && part.state !== 'result' ? ' (' + part.state + ')' : '') }),
          el('div', { class: 'small muted', text: 'Input' }), el('pre', { text: part.args || '(none)' }),
          part.result !== null ? el('div', { class: 'small muted', text: 'Result' }) : null,
          part.result !== null ? el('pre', { text: part.result }) : null,
        ]);
      })));
      if (isRated) rated = node;
      transcript.appendChild(node);
    });

    var conversation = el('div', { class: 'conversation' }, [el('h3', { class: 'small muted', text: 'CONVERSATION' }), transcript]);
    var jump = rated
      ? el('button', { class: 'link jump small', type: 'button', text: 'Jump to rated reply', onclick: function () { rated.scrollIntoView({ block: 'center', behavior: 'smooth' }); } })
      : null;
    var side = el('aside', { class: 'side', 'aria-label': 'Feedback and review' }, [summary, jump, review]);
    $('detail').replaceChildren(conversation, side);
    if (rated) setTimeout(function () { rated.scrollIntoView({ block: 'center' }); }, 0);
  }

  async function saveReview(feedbackId, status, note, savedLabel, button) {
    button.disabled = true;
    savedLabel.textContent = 'Saving…';
    try {
      var result = await call(API + '/' + encodeURIComponent(feedbackId) + '/triage', { method: 'PUT', body: JSON.stringify({ status: status, note: note }) });
      savedLabel.textContent = 'Saved' + (result.mirroredToMastra ? '' : ' (Studio status not updated)');
      var index = state.items.findIndex(function (item) { return item.feedbackId === feedbackId; });
      var stays = state.status === 'all' || state.status === status;
      var next = !stays && index >= 0 ? (state.items[index + 1] || state.items[index - 1]) : null;
      await loadList(true);
      if (!stays) {
        if (next && state.items.some(function (item) { return item.feedbackId === next.feedbackId; })) select(next.feedbackId);
        else if (state.items.length) select(state.items[0].feedbackId);
      } else if (state.detail && state.detail.item.feedbackId === feedbackId) {
        state.detail.item.status = status;
        state.detail.item.note = note;
      }
    } catch (error) {
      savedLabel.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  // --- Keyboard ----------------------------------------------------------------
  document.addEventListener('keydown', function (event) {
    var target = event.target;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
    if ($('app').classList.contains('hidden')) return;
    if (event.key === 'j') { move(1); event.preventDefault(); }
    else if (event.key === 'k') { move(-1); event.preventDefault(); }
    else if ((event.key === 'r' || event.key === 'n' || event.key === 'u') && state.detail) {
      var status = event.key === 'r' ? 'reviewed' : event.key === 'n' ? 'not-applicable' : 'needs-review';
      var note = document.querySelector('.review textarea');
      saveReview(state.detail.item.feedbackId, status, note ? note.value : state.detail.item.note, document.querySelector('.review [role=status]'), document.querySelector('.review .primary'));
      event.preventDefault();
    }
  });

  function start() {
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    renderFilters();
    loadList();
  }
  if (token()) start(); else lock('');
})();
`;
