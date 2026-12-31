/**
 * The public demo page (GET /demo, demo mode only): one self-contained document,
 * no build step, no external requests. Kept as a string, like the dashboard, so
 * tsc output is all a deployment needs.
 *
 * String.raw keeps backslashes in the page's own script intact. The page must not
 * contain backticks or dollar-brace.
 */
export const DEMO_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Webhook Delivery Service: live demo</title>
<meta name="description" content="Publish an event, break the receiver, and watch the service retry and recover.">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M1 3h14v10H1z' fill='%231f4fd8'/%3E%3Cpath d='M1 3l7 6 7-6' fill='none' stroke='white' stroke-width='1.5'/%3E%3C/svg%3E">
<style>
  :root {
    color-scheme: light dark;
    --bg: #f3f5f8; --panel: #ffffff; --ink: #17212b; --soft: #526070; --line: #ccd4dd;
    --accent: #1f4fd8; --on-accent: #ffffff; --tint: #e8eefc;
    --good: #17663a; --bad: #b0261d; --warn: #805300;
    --mono: ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #10161d; --panel: #18212b; --ink: #e6ebf1; --soft: #a3b0be; --line: #35424f;
      --accent: #8fb0ff; --on-accent: #0d1524; --tint: #1f2d47;
      --good: #6fd198; --bad: #ff9a90; --warn: #ecbd62;
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0; background: var(--bg); color: var(--ink);
    font: 1rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .wrap { max-width: 70rem; margin: 0 auto; padding: 0 1rem; }
  a { color: var(--accent); }
  h1, h2, h3, p, ol, ul { margin: 0; }
  h1 { font-size: 1.6rem; line-height: 1.2; letter-spacing: -.01em; }
  h2 { font-size: 1.05rem; }
  code, textarea, .mono { font-family: var(--mono); font-size: .875rem; }
  .soft { color: var(--soft); }
  .small { font-size: .875rem; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

  header { background: var(--panel); border-bottom: 1px solid var(--line); padding: 1.5rem 0; }
  header .lead { max-width: 44rem; margin: .5rem 0 .75rem; }
  header nav { display: flex; flex-wrap: wrap; gap: .25rem 1.25rem; }
  main.wrap { padding-top: 1.25rem; padding-bottom: 2.5rem; display: grid; gap: 1.25rem; }

  button {
    font: inherit; font-weight: 600; color: var(--ink); background: var(--panel);
    border: 1px solid var(--soft); border-radius: 6px; padding: .5rem .85rem; min-height: 2.75rem; cursor: pointer;
  }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
  /* The suggested next action: a double ring, so it does not depend on colour. */
  button.next:not(:focus-visible) { box-shadow: 0 0 0 2px var(--bg), 0 0 0 5px var(--accent); }
  .row { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; }

  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 1rem; }
  .panel > * + * { margin-top: .75rem; }
  #start-panel { border-color: var(--accent); }

  #message { border-left: 4px solid var(--accent); background: var(--tint); padding: .65rem .85rem; border-radius: 4px; }
  #message.error { border-left-color: var(--bad); }
  #message:empty { display: none; }

  .cols { display: grid; gap: 1.25rem; align-items: start; }
  .stack { display: grid; gap: 1.25rem; min-width: 0; }
  .stack > *, .cols > * { min-width: 0; }

  .steps { list-style: none; padding: 0; display: grid; gap: .15rem; }
  .steps li { display: grid; grid-template-columns: 1.75rem 1fr; gap: .5rem; padding: .35rem .5rem; border-radius: 6px; }
  .steps .mark {
    width: 1.6rem; height: 1.6rem; border-radius: 50%; border: 1px solid var(--soft);
    display: grid; place-items: center; font-size: .8rem; font-weight: 700;
  }
  .steps li.done .mark { background: var(--good); border-color: var(--good); color: var(--panel); }
  .steps li.current { background: var(--tint); }
  .steps li.current .mark { border: 2px solid var(--accent); }
  .steps li.current .title { font-weight: 700; }
  .tag { font-size: .75rem; font-weight: 700; border: 1px solid currentColor; border-radius: 4px; padding: 0 .35rem; margin-left: .35rem; }

  .modes { display: grid; grid-template-columns: 1fr 1fr; gap: .6rem; }
  .modes button { text-align: left; }
  .modes button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .modes button[aria-pressed="true"]::before { content: "\2713\00a0"; }

  label { font-weight: 600; display: block; }
  textarea {
    width: 100%; min-height: 7.5rem; padding: .6rem; resize: vertical; margin-top: .3rem;
    color: var(--ink); background: var(--bg); border: 1px solid var(--soft); border-radius: 6px;
  }
  textarea[aria-invalid="true"] { border: 2px solid var(--bad); }
  .problem { color: var(--bad); font-size: .875rem; }
  .problem:empty { display: none; }

  #deliveries { list-style: none; padding: 0; display: grid; gap: .85rem; }
  .delivery { border: 1px solid var(--line); border-left: 5px solid var(--soft); border-radius: 6px; padding: .75rem .85rem; }
  .delivery > * + * { margin-top: .5rem; }
  .delivery h3 { font-size: 1rem; display: flex; flex-wrap: wrap; gap: .15rem .6rem; align-items: baseline; }
  .delivery h3:focus { outline: none; }
  .delivery h3:focus-visible { outline: 3px solid var(--accent); }
  .delivery .meta { font-weight: 400; color: var(--soft); font-size: .875rem; }
  .is-succeeded { border-left-color: var(--good); } .is-succeeded .status { color: var(--good); }
  .is-dead, .is-failed { border-left-color: var(--bad); }
  .is-dead .status, .is-failed .status { color: var(--bad); }
  .is-pending { border-left-style: dashed; border-left-color: var(--warn); } .is-pending .status { color: var(--warn); }

  .run { border-top: 1px solid var(--line); padding-top: .5rem; }
  .run-title { font-size: .8rem; font-weight: 700; color: var(--soft); }
  .run + .run { border-top: 2px dashed var(--soft); margin-top: .75rem; }
  .attempts { list-style: none; padding: 0; margin-top: .25rem; }
  .attempts li { position: relative; padding: .15rem 0 .35rem 1.75rem; overflow-wrap: anywhere; }
  .attempts li::before { content: ""; position: absolute; left: .55rem; top: 0; bottom: 0; border-left: 2px solid var(--line); }
  .attempts li:first-child::before { top: .8rem; }
  .attempts li:last-child::before { bottom: calc(100% - .8rem); }
  .attempts .dot {
    position: absolute; left: 0; top: .2rem; width: 1.2rem; height: 1.2rem; border-radius: 50%;
    display: grid; place-items: center; font-size: .7rem; font-weight: 700; background: var(--panel); border: 2px solid var(--bad); color: var(--bad);
  }
  .attempts .ok .dot { border-color: var(--good); color: var(--good); }
  .attempts .skip .dot { border-color: var(--soft); border-style: dashed; color: var(--soft); }

  .flow { list-style: none; padding: 0; display: grid; gap: 1.5rem; }
  .flow li { position: relative; border: 1px solid var(--line); border-radius: 6px; padding: .6rem .75rem; background: var(--bg); }
  .flow li + li::before { content: "\2193"; position: absolute; top: -1.5rem; left: 0; right: 0; text-align: center; color: var(--soft); }
  .flow b { display: block; }
  dl { margin: 0; display: grid; gap: .5rem; }
  dt { font-weight: 700; } dd { margin: 0; max-width: 60rem; }

  /* Narrow screens only: messages and results are often off screen there. */
  #bar { display: none; }
  @media not all and (min-width: 54rem) {
    #bar {
      display: flex; gap: .75rem; align-items: center; justify-content: space-between;
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 1; padding: .6rem 1rem;
      background: var(--panel); border-top: 2px solid var(--accent); font-size: .875rem; line-height: 1.35;
    }
    #bar.error { border-top-color: var(--bad); }
    #bar button { flex: none; max-width: 45%; }
    #bar-text { min-width: 0; overflow-wrap: anywhere; }
    #bar-text > * { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 5; overflow: hidden; }
    #bar-message { font-weight: 600; }
    /* --bar is the bar's real height, kept up to date by the script. */
    body { padding-bottom: var(--bar, 0px); }
    html { scroll-padding: .75rem 0 calc(var(--bar, 0px) + .75rem); }
  }

  @media (min-width: 54rem) {
    .cols.live { grid-template-columns: 23rem 1fr; }
    .cols:not(.live) .steps { grid-template-columns: 1fr 1fr; }
    .flow { grid-template-columns: repeat(5, 1fr); }
    .flow li + li::before { content: "\2192"; top: 0; bottom: 0; left: -1.5rem; right: auto; width: 1.5rem; display: grid; place-items: center; }
    dl { grid-template-columns: 8rem 1fr; }
  }
  @media (prefers-reduced-motion: no-preference) {
    .delivery { animation: arrive .25s ease-out; }
    @keyframes arrive { from { opacity: 0; transform: translateY(-4px); } }
  }
</style>
</head>
<body>
<header>
  <div class="wrap">
    <h1>Webhook Delivery Service</h1>
    <p class="lead">When something happens in one app, this service tells another app about it over HTTP, and retries if the other app is down, so no message is silently lost.</p>
    <nav aria-label="Project links">
      <a href="https://github.com/aozzb/webhook-delivery-service">Source code on GitHub</a>
      <a href="/metrics">Live metrics (Prometheus)</a>
    </nav>
  </div>
</header>

<main class="wrap">
  <noscript><p class="panel">This demo needs JavaScript.</p></noscript>

  <section id="start-panel" class="panel" aria-labelledby="start-title">
    <h2 id="start-title">Break it, then watch it recover</h2>
    <p id="start-text">You get a private sandbox with a real receiver that you can break and fix. It takes about a minute, needs no sign-up, and is deleted after 24 hours.</p>
    <button id="start" class="primary" type="button" data-action>Start demo</button>
  </section>

  <div id="message" role="status"></div>
  <div id="announce" class="sr" role="status"></div>

  <div class="cols" id="cols">
    <div class="stack">
      <section class="panel" aria-labelledby="steps-title">
        <h2 id="steps-title">What to try</h2>
        <ol id="steps" class="steps"></ol>
      </section>

      <section class="panel" aria-labelledby="receiver-title" data-workspace hidden>
        <h2 id="receiver-title">Receiver</h2>
        <p class="small">The app being notified. Choose how it answers.</p>
        <div id="modes" class="modes" role="group" aria-labelledby="receiver-title"></div>
        <p id="mode-text" class="small"></p>
      </section>

      <section class="panel" aria-labelledby="publish-title" data-workspace hidden>
        <h2 id="publish-title">Publish an event</h2>
        <div>
          <label for="payload">Event data (JSON)</label>
          <textarea id="payload" spellcheck="false" autocomplete="off" aria-describedby="payload-problem"></textarea>
          <p id="payload-problem" class="problem" role="alert"></p>
        </div>
        <div class="row">
          <button id="publish" class="primary" type="button" data-action>Publish event</button>
          <button id="publish-twice" type="button" data-action>Send same event twice</button>
        </div>
        <p class="small soft">Sending twice uses one idempotency key, so the second request should not create a second event.</p>
      </section>
    </div>

    <section class="panel" aria-labelledby="deliveries-title" data-workspace hidden>
      <div class="row" style="justify-content: space-between">
        <h2 id="deliveries-title">Deliveries</h2>
        <button id="restart" type="button" data-action>New session</button>
      </div>
      <p id="summary" class="small"></p>
      <ul id="deliveries"></ul>
    </section>
  </div>

  <section class="panel" aria-labelledby="how-title">
    <h2 id="how-title">How it works</h2>
    <ol class="flow">
      <li><b>API</b><span class="small">Accepts the event</span></li>
      <li><b>Postgres</b><span class="small">Stores it: the source of truth</span></li>
      <li><b>Redis queue</b><span class="small">Holds the work to do</span></li>
      <li><b>Worker</b><span class="small">Signs and sends the request</span></li>
      <li><b>Receiver</b><span class="small">Checks the signature and answers</span></li>
    </ol>
    <dl>
      <dt>Signing</dt><dd>Every request carries an HMAC-SHA256 signature over its timestamp and body, so the receiver can reject forged, altered or old requests.</dd>
      <dt>Retries</dt><dd>Server errors, rate limits and timeouts are retried with growing, randomised waits. When the attempts run out, the delivery moves to the dead-letter queue.</dd>
      <dt>Idempotency</dt><dd>Publishing twice with the same key stores one event. Delivery is at least once, so each request also carries an event ID for the receiver to spot repeats.</dd>
      <dt>Recovery</dt><dd>If Redis loses its data or a process crashes, a background sweep finds pending deliveries in Postgres and queues them again.</dd>
    </dl>
  </section>
</main>

<!-- The text repeats the live region and the checklist, so hide it from screen readers. -->
<div id="bar" hidden>
  <div id="bar-text" aria-hidden="true"><div id="bar-message"></div><div id="bar-hint"></div></div>
  <button id="bar-go" type="button"></button>
</div>

<script>
(function () {
  'use strict';

  var STORE = 'webhook-demo-session';
  var POLL_MS = 1000;
  var OFFLINE_RETRY_MS = 5000;
  var MAX_BODY_BYTES = 10 * 1024;
  var MODES = [
    { id: '200', name: '200 OK', text: 'It accepts every request.' },
    { id: '500', name: '500 Error', text: 'It is broken: every request gets a server error.' },
    { id: '429', name: '429 Rate limited', text: 'It says it is too busy and to try again later.' },
    { id: 'timeout', name: 'Timeout', text: 'It never answers in time, so the worker gives up waiting.' }
  ];
  var STATUS = {
    pending: { icon: '\u2026', label: 'pending' },
    succeeded: { icon: '\u2713', label: 'succeeded' },
    failed: { icon: '\u2715', label: 'failed' },
    dead: { icon: '\u2715', label: 'dead' }
  };

  function $(id) { return document.getElementById(id); }

  /** Build an element. Strings always become text nodes, never markup. */
  function el(tag, props) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k in node) node[k] = props[k]; else node.setAttribute(k, props[k]);
    });
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) node.append(arguments[i]);
    return node;
  }

  // ---- State -------------------------------------------------------------

  var session = readSession(); // { api_key, token, mode, done: { step: true } } or null
  var details = new Map(); // delivery id -> GET /deliveries/:id
  var cards = new Map(); // delivery id -> { node, version, status }
  var busy = false;
  var offline = false;

  function readSession() {
    try { return JSON.parse(sessionStorage.getItem(STORE)); } catch (e) { return null; }
  }
  function saveSession() {
    try {
      if (session) sessionStorage.setItem(STORE, JSON.stringify(session));
      else sessionStorage.removeItem(STORE);
    } catch (e) { /* storage blocked: the session just won't survive a reload */ }
  }

  // ---- Requests ----------------------------------------------------------

  function problem(kind, message) {
    var err = new Error(message);
    err.kind = kind;
    return err;
  }

  // One request at a time: each waits for the previous one to settle.
  var lastRequest = Promise.resolve();
  function api(method, path, s, body) {
    var run = function () { return send(method, path, s, body); };
    var result = lastRequest.then(run);
    lastRequest = result.catch(function () {});
    return result;
  }

  async function send(method, path, s, body) {
    var headers = {};
    if (s) headers.authorization = 'Bearer ' + s.api_key;
    if (body !== undefined) headers['content-type'] = 'application/json';
    var res, data;
    try {
      res = await fetch(path, {
        method: method, headers: headers, body: body, cache: 'no-store',
        signal: AbortSignal.timeout(15000)
      });
      data = await res.json().catch(function () { return {}; });
    } catch (e) {
      throw problem('network', 'Could not reach the server. Check your connection and try again.');
    }
    if (res.ok) return data;
    if (s && (res.status === 401 || (res.status === 404 && path.indexOf('/demo/sessions/') === 0))) {
      throw problem('ended', '');
    }
    if (res.status === 429) {
      if (/^demo limit/.test(data.error || '')) {
        throw problem('limit', 'This session has reached its limit of ' + data.error.replace(/^demo limit of | reached$/g, '') + '. Choose New session to continue.');
      }
      throw problem('limit', 'Too many requests from your network. Try again ' + waitText(res.headers.get('retry-after')) + '.');
    }
    if (res.status === 503 && /^The demo is busy/.test(data.error || '')) throw problem('busy', data.error);
    if (res.status === 413) throw problem('input', 'That event is too large. The limit is 10 KB.');
    throw problem('server', 'The server could not do that (HTTP ' + res.status + (data.error ? ': ' + data.error : '') + ').');
  }

  function waitText(seconds) {
    var n = Number(seconds);
    if (!(n > 0)) return 'in a minute';
    return n < 90 ? 'in ' + Math.ceil(n) + ' seconds' : 'in ' + Math.ceil(n / 60) + ' minutes';
  }

  function say(text, isError) {
    var box = $('message');
    box.className = isError ? 'error' : '';
    box.textContent = (isError ? 'Problem: ' : '') + text;
    $('bar').className = box.className;
    $('bar-message').textContent = box.textContent;
  }

  function handle(err, s) {
    if (s !== session) return; // about a session we already left
    if (err.kind === 'ended') {
      setSession(null);
      say('');
      $('start-title').textContent = 'This demo session has ended';
      $('start-text').textContent = 'Sessions are deleted after 24 hours, along with their events. Start a new one to continue.';
      $('start').textContent = 'Start a new session';
      $('start').focus();
      return;
    }
    if (!err.kind) console.error(err);
    say(err.kind ? err.message : 'Something went wrong on this page. Reload to try again.', true);
  }

  /**
   * Run a button's work with every action button disabled. Disabling a focused
   * button drops its focus, so give it back, or to fallback() if the button is gone.
   */
  async function act(button, work, fallback) {
    if (busy) return;
    var s = session;
    setBusy(true);
    try {
      await work(s);
    } catch (err) {
      handle(err, s);
    } finally {
      setBusy(false);
      if (document.activeElement === document.body) {
        var target = button.isConnected ? button : fallback && fallback();
        // Not scrolling: the page may have just moved to the delivery.
        if (target) target.focus({ preventScroll: !wide.matches });
      }
    }
  }
  function setBusy(value) {
    busy = value;
    document.querySelectorAll('[data-action]').forEach(function (b) { b.disabled = value; });
  }

  // ---- Polling -----------------------------------------------------------

  var timer = null;
  var refreshing = null;
  var again = false;

  /** Reload deliveries. A call during a reload makes that one go round again. */
  function refresh() {
    if (refreshing) { again = true; return refreshing; }
    clearTimeout(timer);
    refreshing = (async function () {
      do {
        again = false;
        var s = session;
        if (!s) break;
        try {
          await loadDeliveries(s);
          if (offline) { offline = false; say('Connected again.'); }
        } catch (err) {
          if (s === session) offline = err.kind !== 'ended';
          handle(err, s);
        }
      } while (again);
    })().then(function () {
      // In then(), not above: with no session the loop ends before the assignment.
      refreshing = null;
      if (again) return refresh();
      schedule();
    });
    return refreshing;
  }

  async function loadDeliveries(s) {
    var list = (await api('GET', '/deliveries?limit=200', s)).deliveries;
    for (var i = 0; i < list.length; i++) {
      var known = details.get(list[i].id);
      if (known && known.updated_at === list[i].updated_at) continue;
      var full = await api('GET', '/deliveries/' + list[i].id, s);
      if (s !== session) return;
      details.set(full.id, full);
      render();
    }
    if (s === session) render();
  }

  function anyPending() {
    return Array.from(details.values()).some(function (d) { return d.status === 'pending'; });
  }
  function schedule() {
    clearTimeout(timer);
    if (!session || document.hidden || !(offline || anyPending())) return;
    timer = setTimeout(refresh, offline ? OFFLINE_RETRY_MS : POLL_MS);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) clearTimeout(timer);
    else if (session && (offline || anyPending())) refresh();
  });

  // ---- Scrolling ---------------------------------------------------------

  var wide = matchMedia('(min-width: 54rem)');
  var lessMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function scrollTo(node, block) {
    node.scrollIntoView({ behavior: lessMotion.matches ? 'auto' : 'smooth', block: block });
  }
  /** On narrow screens the deliveries are below the buttons that change them. */
  function showDelivery(d) {
    if (d && cards.has(d.id) && !wide.matches) scrollTo(cards.get(d.id).node, 'start');
  }

  // ---- Deliveries --------------------------------------------------------

  var REPLAYING = 'Replaying with a fresh set of attempts.';
  var replayingId = null; // the delivery that message is about

  var isSkip = function (a) { return a.error === 'circuit breaker open'; };
  var isOk = function (a) { return a.status_code >= 200 && a.status_code < 300; };

  /**
   * Split attempts into runs: numbering starts over at 1 after a replay. The API
   * orders by number, which mixes the runs, so order by time first.
   */
  function runsOf(d) {
    var runs = [];
    var sorted = d.attempts.slice().sort(function (a, b) {
      return new Date(a.created_at) - new Date(b.created_at) || a.attempt_number - b.attempt_number;
    });
    sorted.forEach(function (a) {
      if (runs.length === 0 || a.attempt_number === 1) runs.push([]);
      runs[runs.length - 1].push(a);
    });
    // Replayed, but nothing sent yet. (While a first attempt is being recorded the
    // count is also 0, but then the row is older than the attempt.)
    var last = sorted[sorted.length - 1];
    if (last && d.status === 'pending' && d.attempts_count === 0 && new Date(d.updated_at) > new Date(last.created_at)) runs.push([]);
    return runs;
  }

  function duration(ms) {
    return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
  }

  function attemptItem(a) {
    var kind = isOk(a) ? 'ok' : isSkip(a) ? 'skip' : 'bad';
    var title;
    if (isSkip(a)) title = 'Skipped: circuit breaker open';
    else if (isOk(a)) title = a.status_code + ' OK, delivered';
    else if (a.status_code) {
      var mode = MODES.find(function (m) { return m.id === String(a.status_code); });
      title = mode ? mode.name : 'HTTP ' + a.status_code;
    } else title = /timeout/i.test(a.error || '') ? 'Timed out' : 'No response';

    var note = '';
    if (isSkip(a)) note = 'The receiver kept failing, so the service stopped calling it for a while. No request was sent, but this still counts as an attempt.';
    else if (a.error) note = a.error;

    return el('li', { className: kind },
      el('span', { className: 'dot', 'aria-hidden': 'true' }, kind === 'ok' ? '\u2713' : kind === 'skip' ? '\u2013' : '\u2715'),
      el('div', {},
        el('span', { className: 'soft small' }, 'Attempt ' + a.attempt_number + ' '),
        el('strong', {}, title),
        isSkip(a) || a.latency_ms === null ? '' : el('span', { className: 'soft small' }, ' in ' + duration(a.latency_ms))),
      note && el('div', { className: 'soft small' }, note));
  }

  function statusNote(d, runs) {
    if (d.status === 'pending') return d.attempts_count > 0 ? 'retrying soon' : 'waiting for the worker';
    if (d.status === 'dead') return 'in the dead-letter queue';
    if (d.status === 'failed') return 'not worth retrying';
    var last = runs.length ? runs[runs.length - 1].length : 0;
    return last > 1 ? 'after ' + last + ' attempts' : '';
  }

  function buildCard(d) {
    var runs = runsOf(d);
    var note = statusNote(d, runs);
    var created = new Date(d.created_at);
    var card = el('li', { className: 'delivery is-' + d.status },
      el('h3', { tabIndex: -1 },
        el('span', { className: 'status' }, STATUS[d.status].icon + ' ' + STATUS[d.status].label),
        note && el('span', {}, note),
        el('span', { className: 'meta' },
          el('span', { className: 'mono' }, d.event_type), ' at ',
          el('time', { dateTime: d.created_at }, created.toLocaleTimeString()))));

    runs.forEach(function (attempts, i) {
      var name = i === 0 ? 'First run' : 'After replay' + (runs.length > 2 ? ' ' + i : '');
      card.append(el('div', { className: 'run' },
        runs.length > 1 ? el('div', { className: 'run-title' }, name) : '',
        attempts.length
          ? el('ol', { className: 'attempts' })
          : el('p', { className: 'small soft' }, 'Waiting for the worker.')));
      var list = card.lastChild.querySelector('ol');
      if (list) attempts.forEach(function (a) { list.append(attemptItem(a)); });
    });

    if (d.status === 'dead' || d.status === 'failed') {
      var replay = el('button', { type: 'button', disabled: busy, 'data-action': '', 'data-replay': d.status }, 'Replay');
      replay.setAttribute('aria-label', 'Replay ' + d.event_type + ' from ' + created.toLocaleTimeString());
      replay.addEventListener('click', function () {
        act(replay, async function (s) {
          await api('POST', '/deliveries/' + d.id + '/replay', s);
          replayingId = d.id;
          say(REPLAYING);
          await refresh();
          if (s === session) showDelivery(d);
        }, function () {
          var current = cards.get(d.id);
          return current && (current.node.querySelector('button') || current.node.querySelector('h3'));
        });
      });
      card.append(el('div', { className: 'row' }, replay,
        el('span', { className: 'small soft' }, session.mode === '200'
          ? 'Send it again from the start.'
          : 'The receiver is still broken, so fix it first.')));
    }
    return card;
  }

  function renderDeliveries() {
    var all = Array.from(details.values()).sort(function (a, b) {
      return new Date(b.created_at) - new Date(a.created_at);
    });
    var list = $('deliveries');
    all.forEach(function (d, i) {
      var old = cards.get(d.id);
      var version = d.updated_at + '/' + d.attempts.length + '/' + (session.mode === '200');
      if (!old || old.version !== version) {
        // Only changed cards are rebuilt, so polling never disturbs the others.
        var card = { node: buildCard(d), version: version, status: d.status };
        cards.set(d.id, card);
        if (old) {
          card.node.style.animation = 'none';
          var hadFocus = old.node.contains(document.activeElement);
          old.node.replaceWith(card.node);
          if (hadFocus) (card.node.querySelector('button:enabled') || card.node.querySelector('h3')).focus({ preventScroll: !wide.matches });
          if (d.id === replayingId && d.status === 'succeeded' && $('message').textContent === REPLAYING) {
            // Announced through the message, so not through #announce as well.
            replayingId = null;
            say('Replay succeeded. The receiver accepted the event.');
          } else if (old.status !== d.status) {
            $('announce').textContent = 'Delivery ' + STATUS[d.status].label + (d.status === 'dead' ? ', moved to the dead-letter queue' : '');
          }
        }
      }
      var node = cards.get(d.id).node;
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
    });

    var count = function (status) { return all.filter(function (d) { return d.status === status; }).length; };
    $('summary').textContent = all.length === 0
      ? 'Nothing yet. Publish an event and it will appear here.'
      : count('succeeded') + ' succeeded, ' + count('pending') + ' pending. Dead-letter queue: ' + count('dead') + '.';
  }

  // ---- Checklist ---------------------------------------------------------

  var MODE_NAME = function (id) { return MODES.find(function (m) { return m.id === id; }).name; };

  /** What has really happened, read from the deliveries and the receiver. */
  function facts() {
    var all = Array.from(details.values());
    var runs = new Map(all.map(function (d) { return [d, runsOf(d)]; }));
    var some = function (test) { return all.some(function (d) { return test(d, runs.get(d)); }); };
    return {
      broken: session.mode !== '200',
      published: all.length > 0,
      sawFailure: some(function (d) { return d.attempts.some(function (a) { return !isOk(a); }); }),
      retried: some(function (d, r) { return r.some(function (run) { return run.length > 1; }); }),
      dead: some(function (d) { return d.status === 'dead'; }),
      pending: some(function (d) { return d.status === 'pending'; }),
      recovered: some(function (d, r) { return d.status === 'succeeded' && r.length > 1; })
    };
  }

  // done: ticks the step. next: [hint, id of the button to press, if any].
  var STEPS = [
    { id: 'publish', title: 'Publish an event',
      done: function (f) { return f.published; },
      next: function () { return ['Press Publish event. It should arrive almost at once.', 'publish']; } },
    { id: 'break', title: 'Break the receiver',
      done: function (f) { return f.broken || f.sawFailure; },
      next: function () { return ['Choose 500 Error.', 'mode-500']; } },
    { id: 'retry', title: 'Publish again and watch it retry',
      done: function (f) { return f.retried; },
      next: function (f) {
        if (!f.broken) return ['The receiver works right now. Choose 500 Error first.', 'mode-500'];
        if (!f.pending) return ['Press Publish event.', 'publish'];
        return [f.sawFailure ? 'It failed once. The next attempt is coming.' : 'Wait for the first attempt.'];
      } },
    { id: 'dead', title: 'See it reach the dead-letter queue',
      done: function (f) { return f.dead; },
      next: function (f) {
        if (!f.broken) return ['The receiver works again, so nothing will run out of attempts. Choose 500 Error, then publish.', 'mode-500'];
        if (f.pending) return ['Wait for the attempts to run out. With 500 Error this usually takes less than a minute.'];
        return ['Press Publish event and leave the receiver broken.', 'publish'];
      } },
    { id: 'fix', title: 'Fix the receiver',
      done: function (f, done) { return !!done.dead && !f.broken; },
      next: function () { return ['Choose 200 OK.', 'mode-200']; } },
    { id: 'replay', title: 'Replay it and see it succeed',
      done: function (f) { return f.recovered; },
      next: function (f) {
        if (f.broken) return ['The receiver is broken again. Choose 200 OK first.', 'mode-200'];
        if (f.dead) return ['Press Replay on the dead delivery.', 'replay'];
        return ['On its way.'];
      } }
  ];

  function renderSteps() {
    var f = session && facts();
    var done = session ? session.done : {};
    if (session) {
      // Once seen, a step stays ticked, even after the receiver is fixed again.
      STEPS.forEach(function (step) { if (step.done(f, done)) done[step.id] = true; });
      saveSession();
    }
    var current = session && STEPS.find(function (step) { return !done[step.id]; });
    var hint = current ? current.next(f) : [];

    $('steps').replaceChildren.apply($('steps'), STEPS.map(function (step, i) {
      var isDone = !!done[step.id];
      var item = el('li', { className: isDone ? 'done' : step === current ? 'current' : '' },
        el('span', { className: 'mark', 'aria-hidden': 'true' }, isDone ? '\u2713' : String(i + 1)),
        el('div', {},
          el('span', { className: 'title' }, step.title),
          isDone ? el('span', { className: 'sr' }, ' (done)') : '',
          step === current ? el('span', { className: 'tag' }, 'Next') : '',
          step === current ? el('div', { className: 'small' }, hint[0]) : ''));
      if (step === current) item.setAttribute('aria-current', 'step');
      return item;
    }));
    if (session && !current) {
      $('steps').append(el('li', { className: 'current' },
        el('span', { className: 'mark', 'aria-hidden': 'true' }, '\u2605'),
        el('div', {}, el('strong', {}, 'That is the whole story.'),
          el('div', { className: 'small' }, 'An outage happened and no event was lost. Try Timeout, or send the same event twice.'))));
    }

    document.querySelectorAll('button.next').forEach(function (b) { b.classList.remove('next'); });
    var target = hint[1] === 'replay' ? document.querySelector('[data-replay="dead"]') : hint[1] && $(hint[1]);
    if (target) target.classList.add('next');

    $('bar').hidden = !session;
    $('bar-hint').textContent = current ? 'Next: ' + hint[0] : 'All six steps are done.';
    $('bar-go').textContent = target ? 'Go to ' + target.textContent : 'Newest delivery';
  }

  /** Go to the highlighted control or, with nothing to press, the newest delivery. */
  $('bar-go').addEventListener('click', function () {
    var target = document.querySelector('button.next');
    var heading = document.querySelector('#deliveries h3');
    if (target) scrollTo(target, 'center');
    else if (heading) scrollTo(heading.parentNode, 'start');
    if (target || heading) (target || heading).focus({ preventScroll: true });
  });
  new ResizeObserver(function () {
    document.documentElement.style.setProperty('--bar', $('bar').offsetHeight + 'px');
  }).observe($('bar'));

  // ---- Page --------------------------------------------------------------

  function renderModes() {
    MODES.forEach(function (m) {
      $('mode-' + m.id).setAttribute('aria-pressed', String(session.mode === m.id));
    });
    var mode = MODES.find(function (m) { return m.id === session.mode; });
    $('mode-text').replaceChildren('Now: ', el('strong', {}, mode.name), '. ' + mode.text);
  }

  function render() {
    $('start-panel').hidden = !!session;
    $('cols').classList.toggle('live', !!session);
    document.querySelectorAll('[data-workspace]').forEach(function (n) { n.hidden = !session; });
    if (session) {
      renderModes();
      renderDeliveries();
    }
    renderSteps();
  }

  function setSession(next) {
    session = next;
    offline = false;
    details.clear();
    cards.clear();
    $('deliveries').replaceChildren();
    saveSession();
    render();
  }

  async function newSession() {
    var created = await api('POST', '/demo/sessions');
    setSession({ api_key: created.api_key, token: created.token, mode: '200', done: {} });
    say('Your sandbox is ready. The highlighted button is always the next step.');
    $('steps-title').scrollIntoView({ block: 'nearest' });
    $('publish').disabled = false;
    $('publish').focus({ preventScroll: true });
  }

  /** The payload as an object, or null after showing what is wrong with it. */
  function readPayload() {
    var text = $('payload').value;
    var value = null;
    var wrong = '';
    try {
      value = JSON.parse(text);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        wrong = 'This must be a JSON object, like {"order_id": 1042}.';
      } else if (new TextEncoder().encode(eventBody(value, newKey())).length > MAX_BODY_BYTES) {
        wrong = 'This is too large. The limit is 10 KB.';
      }
    } catch (e) {
      wrong = 'This is not valid JSON: ' + e.message;
    }
    $('payload').setAttribute('aria-invalid', String(!!wrong));
    if ($('payload-problem').textContent !== wrong) $('payload-problem').textContent = wrong;
    return wrong ? null : value;
  }
  function eventBody(payload, key) {
    return JSON.stringify({ type: 'demo.event', payload: payload, idempotency_key: key });
  }
  function newKey() {
    // Not crypto.randomUUID(): that is missing on plain-HTTP pages.
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }

  function onPublish(times) {
    return function (ev) {
      var payload = readPayload();
      if (!payload) { $('payload').focus(); return; }
      act(ev.currentTarget, async function (s) {
        var body = eventBody(payload, newKey());
        var first = await api('POST', '/events', s, body);
        var text = 'Event published.';
        try {
          if (times === 2) {
            var second = await api('POST', '/events', s, body);
            text = second.idempotent_replay && second.event_id === first.event_id
              ? 'Sent twice, stored once. The second request was recognised as a duplicate and returned the same event ID (' + first.event_id.slice(0, 8) + ').'
              : 'The second request was not recognised as a duplicate.';
          }
          if (s === session) say(text);
        } finally {
          await refresh(); // the first event exists even if the second request failed
          if (s === session) {
            showDelivery(Array.from(details.values()).find(function (d) { return d.event_id === first.event_id; }));
          }
        }
      });
    };
  }

  MODES.forEach(function (m) {
    var button = el('button', { type: 'button', id: 'mode-' + m.id, 'data-action': '' }, m.name);
    button.addEventListener('click', function () {
      act(button, async function (s) {
        await api('PUT', '/demo/sessions/' + s.token + '/mode', s, JSON.stringify({ mode: m.id }));
        s.mode = m.id;
        saveSession();
        render();
        say('The receiver now answers: ' + MODE_NAME(m.id) + '.');
      });
    });
    $('modes').append(button);
  });
  $('payload').value = JSON.stringify({ order_id: 1042, status: 'paid' }, null, 2);
  $('payload').addEventListener('input', readPayload);
  $('publish').addEventListener('click', onPublish(1));
  $('publish-twice').addEventListener('click', onPublish(2));
  ['start', 'restart'].forEach(function (id) {
    $(id).addEventListener('click', function () { act($(id), newSession); });
  });

  render();
  refresh();
})();
</script>
</body>
</html>
`;
