'use strict';
/* Public storefront client JS: price refresh (30 min + manual), pair expand,
   NEW-pair tap-to-signal, pair filter, unlock order form. */
(function () {
  const DECIMALS = {
    'EUR/USD': 4, 'USD/JPY': 3, 'GBP/USD': 4, 'USD/CHF': 4, 'AUD/USD': 4,
    'USD/CAD': 4, 'NZD/USD': 4, 'GBP/JPY': 3, 'AUD/JPY': 3, 'CHF/JPY': 3,
    'CAD/JPY': 3, 'EUR/AUD': 4, 'EUR/GBP': 4, 'EUR/JPY': 3, 'GBP/AUD': 4,
    'NZD/JPY': 3,
  };

  function sparklineSvg(points, up) {
    if (!points || points.length < 2) return '<span class="spark-empty">—</span>';
    const w = 90, h = 28, min = Math.min.apply(null, points), max = Math.max.apply(null, points);
    const range = max - min || 1;
    const step = w / (points.length - 1);
    const pts = points.map(function (v, i) {
      return (i * step).toFixed(1) + ',' + (h - 3 - ((v - min) / range) * (h - 6)).toFixed(1);
    }).join(' ');
    const color = up === null ? '#9aa4b2' : up ? '#22c55e' : '#ef4444';
    return '<svg class="spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">' +
      '<polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="1.5"/></svg>';
  }

  function fmt(pair, v) {
    if (typeof v !== 'number') return '—';
    return v.toFixed(DECIMALS[pair] || 4);
  }

  // Visitor counting beacon (aggregate counts only — no personal data).
  // Fires on chat opens and buy/checkout clicks; counting must never
  // break the page, so failures are swallowed silently.
  function trackEvent(event) {
    try {
      var payload = JSON.stringify({ event: event });
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/api/stats/event', new Blob([payload], { type: 'application/json' }));
      } else {
        fetch('/api/stats/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, keepalive: true });
      }
    } catch (e) { /* counting only */ }
  }

  async function refreshPrices() {
    try {
      const res = await fetch('/api/prices');
      if (!res.ok) return;
      const data = await res.json();
      const updated = document.getElementById('last-updated');
      if (updated && data.updatedAt) {
        updated.textContent = 'Last updated: ' + new Date(data.updatedAt).toLocaleString();
      }
      data.prices.forEach(function (p) {
        const row = document.querySelector('.pair-row[data-pair="' + p.pair + '"]');
        if (!row) return;
        const up = p.changePct == null ? null : p.changePct >= 0;
        const priceEl = row.querySelector('.pair-price');
        if (priceEl) priceEl.textContent = fmt(p.pair, p.price);
        const chEl = row.querySelector('.pair-change');
        if (chEl) {
          chEl.textContent = p.changePct == null ? '—'
            : (up ? '▲ ' : '▼ ') + Math.abs(p.changePct).toFixed(2) + '%';
          chEl.className = 'pair-change ' + (up === null ? '' : up ? 'up' : 'down');
        }
        const spark = row.querySelector('.spark, .spark-empty');
        if (spark) spark.outerHTML = sparklineSvg(p.sparkline, up);
        const livePrice = document.querySelector('[data-live-price="' + p.pair + '"]');
        if (livePrice) livePrice.textContent = fmt(p.pair, p.price);
        const liveChange = document.querySelector('[data-live-change="' + p.pair + '"]');
        if (liveChange) {
          liveChange.textContent = p.changePct == null ? '—'
            : (up ? '▲ ' : '▼ ') + Math.abs(p.changePct).toFixed(2) + '%';
          liveChange.className = 'pair-change ' + (up === null ? '' : up ? 'up' : 'down');
        }
        const detail = row.querySelector('.pair-detail');
        if (detail && p.price != null) {
          const spans = detail.querySelectorAll('span');
          if (spans[0]) spans[0].innerHTML = 'Open <b>' + fmt(p.pair, p.open) + '</b>';
          if (spans[1]) spans[1].innerHTML = 'High <b>' + fmt(p.pair, p.dayHigh) + '</b>';
          if (spans[2]) spans[2].innerHTML = 'Low <b>' + fmt(p.pair, p.dayLow) + '</b>';
          if (spans[3]) spans[3].innerHTML = 'Prev close <b>' + fmt(p.pair, p.prevClose) + '</b>';
        }
      });
    } catch (e) {
      console.error('Price refresh failed', e);
    }
  }

  // Matrix row / pair card: tapping a pair behaves exactly like tapping
  // its price row — a pair with a new signal today jumps straight to that
  // signal; any other pair opens its price details (open / high / low /
  // prev close, sparkline) in the Live prices list.
  document.addEventListener('click', function (e) {
    const jump = e.target.closest('.card-unlock, .log-unlock');
    if (jump) {
      scrollToPairSignal(jump.getAttribute('data-pair'));
      return;
    }
    const el = e.target.closest('.mx-row, .pair-card');
    if (!el) return;
    const pair = el.getAttribute('data-pair');
    if (el.getAttribute('data-new') === '1') {
      scrollToPairSignal(pair);
      return;
    }
    const row = document.querySelector('.pair-row[data-pair="' + pair + '"]');
    if (!row) return;
    row.classList.add('open');
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  // Matrix / Cards view toggle.
  document.querySelectorAll('.view-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.view-btn').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      const matrix = document.getElementById('matrix-view');
      const cards = document.getElementById('cards-view');
      const showCards = btn.getAttribute('data-view') === 'cards';
      if (matrix) matrix.hidden = showCards;
      if (cards) cards.hidden = !showCards;
      const target = showCards ? cards : matrix;
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });

  // Performance Log filters (by outcome: open / won / lost).
  document.querySelectorAll('.log-filters .pill').forEach(function (pill) {
    pill.addEventListener('click', function () {
      document.querySelectorAll('.log-filters .pill').forEach(function (p) { p.classList.remove('active'); });
      pill.classList.add('active');
      const f = pill.getAttribute('data-filter');
      document.querySelectorAll('.log-row').forEach(function (row) {
        row.style.display = (f === 'all' || row.getAttribute('data-status') === f) ? '' : 'none';
      });
    });
  });

  // Pair rows: tap a NEW pair to jump to its signal; otherwise expand day range.
  document.addEventListener('click', function (e) {
    const viewBtn = e.target.closest('.view-signal');
    if (viewBtn) {
      e.stopPropagation();
      scrollToPairSignal(viewBtn.getAttribute('data-pair'));
      return;
    }
    const row = e.target.closest('.pair-row');
    if (!row) return;
    if (e.target.closest('button, a, input, select')) return;
    if (row.getAttribute('data-new') === '1') {
      scrollToPairSignal(row.getAttribute('data-pair'));
    } else {
      row.classList.toggle('open');
    }
  });

  function scrollToPairSignal(pair) {
    const card = document.querySelector('.signal-card[data-pair="' + pair + '"][data-status="open"]');
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('flash-target');
    setTimeout(function () { card.classList.remove('flash-target'); }, 2500);
  }

  // Pair filter for signals.
  const filter = document.getElementById('pair-filter');
  if (filter) {
    filter.addEventListener('change', function () {
      const val = filter.value;
      document.querySelectorAll('.signal-card').forEach(function (card) {
        card.style.display = (val === 'All pairs' || card.getAttribute('data-pair') === val) ? '' : 'none';
      });
    });
  }

  // Unlock: show order form, then create a Stripe Checkout session.
  document.addEventListener('click', function (e) {
    const btn = e.target.closest('.unlock-btn');
    if (!btn) return;
    trackEvent('buy_click');
    const form = document.querySelector('.order-form[data-signal="' + btn.getAttribute('data-signal') + '"]');
    if (form) {
      form.hidden = false;
      btn.style.display = 'none';
      const first = form.querySelector('input');
      if (first) first.focus();
    }
  });

  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.order-form');
    if (!form) return;
    e.preventDefault();
    const signalId = form.getAttribute('data-signal');
    const name = form.querySelector('input[name="name"]').value.trim();
    const email = form.querySelector('input[name="email"]').value.trim();
    if (!name || !email || email.indexOf('@') < 0) {
      alert('Please enter your name and a valid email.');
      return;
    }
    trackEvent('buy_click');
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Starting secure checkout…';
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal_id: Number(signalId), name: name, email: email }),
      });
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        alert(data.error || 'Could not start checkout. Please try again.');
        btn.disabled = false;
        btn.textContent = 'Pay $20 with card';
      }
    } catch (err) {
      alert('Could not start checkout. Please try again.');
      btn.disabled = false;
      btn.textContent = 'Pay $20 with card';
    }
  });

  // Indicator purchase: same Stripe Checkout pattern as signals, one
  // session per product (FLR $149 / FBPI $199 / bundle $299).
  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.indicator-order-form');
    if (!form) return;
    e.preventDefault();
    const product = form.getAttribute('data-product');
    const name = form.querySelector('input[name="name"]').value.trim();
    const email = form.querySelector('input[name="email"]').value.trim();
    if (!name || !email || email.indexOf('@') < 0) {
      alert('Please enter your name and a valid email.');
      return;
    }
    trackEvent('buy_click');
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting secure checkout…';
    try {
      const res = await fetch('/api/indicator-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product: product, name: name, email: email }),
      });
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        alert(data.error || 'Could not start checkout. Please try again.');
        btn.disabled = false;
        btn.textContent = label;
      }
    } catch (err) {
      alert('Could not start checkout. Please try again.');
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  // Monthly subscription: same Stripe Checkout pattern as the signal
  // and indicator purchases — name + email, then a subscription-mode
  // Checkout session (POST /api/subscribe) and off to Stripe.
  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.subscribe-form');
    if (!form) return;
    e.preventDefault();
    const name = form.querySelector('input[name="name"]').value.trim();
    const email = form.querySelector('input[name="email"]').value.trim();
    if (!name || !email || email.indexOf('@') < 0) {
      alert('Please enter your name and a valid email.');
      return;
    }
    trackEvent('buy_click');
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting secure checkout…';
    try {
      const res = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, email: email }),
      });
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        alert(data.error || 'Could not start checkout. Please try again.');
        btn.disabled = false;
        btn.textContent = label;
      }
    } catch (err) {
      alert('Could not start checkout. Please try again.');
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', refreshPrices);

  // Course purchase: same Stripe Checkout pattern as the indicator
  // purchases — name + email, then a payment-mode Checkout session
  // (POST /api/course-orders) and off to Stripe.
  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.course-order-form');
    if (!form) return;
    e.preventDefault();
    const name = form.querySelector('input[name="name"]').value.trim();
    const email = form.querySelector('input[name="email"]').value.trim();
    if (!name || !email || email.indexOf('@') < 0) {
      alert('Please enter your name and a valid email.');
      return;
    }
    trackEvent('buy_click');
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting secure checkout…';
    try {
      const res = await fetch('/api/course-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, email: email }),
      });
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        alert(data.error || 'Could not start checkout. Please try again.');
        btn.disabled = false;
        btn.textContent = label;
      }
    } catch (err) {
      alert('Could not start checkout. Please try again.');
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  // Signal alert signup: the email option in the "Get signal alerts"
  // box. One alert per new signal — the email only ever says a new
  // signal was posted, never the signal itself.
  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.alert-email-form');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('input[name="email"]');
    const email = input.value.trim();
    const status = document.getElementById('alert-subscribe-status');
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    if (!email || email.indexOf('@') < 0 || email.indexOf('.') < 0) {
      status.textContent = 'Please enter a valid email address.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Signing up…';
    try {
      const res = await fetch('/api/alerts/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email }),
      });
      const data = await res.json();
      if (data.ok) {
        status.textContent = data.already
          ? "You're already signed up — we'll email you when a new signal posts."
          : "You're signed up — we'll email you when a new signal posts.";
        input.value = '';
      } else {
        status.textContent = data.error || 'Could not sign you up. Please try again.';
      }
    } catch (err) {
      status.textContent = 'Could not sign you up. Please try again.';
    }
    btn.disabled = false;
    btn.textContent = label;
  });
  setInterval(refreshPrices, 30 * 60 * 1000); // auto-refresh every 30 minutes

  // Beginner tutorial: the "Forex Tutorial" button on the page opens the
  // assistant and offers the choice (spoken walkthrough or written
  // steps). The "Start the spoken tutorial" button starts lesson 1 by
  // voice. The "Read the written steps" button opens the written lessons
  // printed in the tutorial section. The "Email me the tutorial" form
  // saves the visitor's email as a lead and emails the full tutorial
  // when email is configured; otherwise the lead is saved and our team
  // sends it.
  document.addEventListener('click', function (e) {
    var readBtn = e.target.closest('#tutorial-read-btn');
    if (readBtn) {
      var det = document.getElementById('tutorial-written');
      if (det) {
        det.open = true;
        det.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    var openBtn = e.target.closest('#tutorial-open-btn');
    var startBtn = e.target.closest('#tutorial-start-btn');
    var btn = openBtn || startBtn;
    if (!btn) return;
    var panel = document.getElementById('fp-agent-panel');
    var toggle = document.getElementById('fp-agent-toggle');
    var form = document.getElementById('fp-agent-form');
    var input = document.getElementById('fp-agent-input');
    if (!panel || !form || !input) return;
    if (panel.hidden && toggle) toggle.click();
    input.value = openBtn ? 'Start the beginner tutorial' : 'Listen to the spoken tutorial';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
  });

  document.addEventListener('submit', async function (e) {
    const form = e.target.closest('.tutorial-email-form');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('input[name="email"]');
    const email = input.value.trim();
    const status = document.getElementById('tutorial-email-status');
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    if (!email || email.indexOf('@') < 0 || email.indexOf('.') < 0) {
      status.textContent = 'Please enter a valid email address.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      const res = await fetch('/api/tutorial/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email }),
      });
      const data = await res.json();
      if (data.ok) {
        status.textContent = data.emailed
          ? 'The tutorial is on its way to your inbox — check your email.'
          : 'Thanks — we saved your email and our team will send you the tutorial shortly.';
        input.value = '';
      } else {
        status.textContent = data.error || 'Could not save that — please try again.';
      }
    } catch (err) {
      status.textContent = 'Could not save that — please try again.';
    }
    btn.disabled = false;
    btn.textContent = label;
  });

  // Landing-page assistant widget (public page only). Answers come from
  // POST /api/agent/chat, which serves public information only.
  (function () {
    var toggle = document.getElementById('fp-agent-toggle');
    var panel = document.getElementById('fp-agent-panel');
    var closeBtn = document.getElementById('fp-agent-close');
    var body = document.getElementById('fp-agent-body');
    var chips = document.getElementById('fp-agent-chips');
    var form = document.getElementById('fp-agent-form');
    var input = document.getElementById('fp-agent-input');
    if (!toggle || !panel || !body || !form || !input) return;

    // The greeting pitches the app ONCE per browser (owner rule
    // 2026-12-19: "once they hear it once, they shouldn't hear it
    // again"). The app line is included only when ALL of these hold:
    // the app is not installed, the page is not running inside the
    // installed app (standalone display mode), and this browser has
    // not already received the full greeting — the
    // 'fp-agent-app-line-heard' flag, set the moment the full
    // greeting is delivered (shown or spoken). Installed detection is
    // the same one the install banner uses: standalone mode, or the
    // 'fp-pwa-installed' flag the appinstalled event sets — the flag
    // is what covers a visitor who installed from the website and
    // later returns to the regular website in the same browser.
    var GREETING_BASE = 'Hi, I\'m your Forex Pulse Assistant. Forex Pulse offers real-time forex signals across all major pairs, live prices and daily D1 signals, $20 per signal. Get the Forex Pulse Profit Calculator — a $49 value — free when you purchase your first $20 signal.';
    var GREETING_APP_LINE = 'You can also get the Forex Pulse app for your phone or computer — just tap the install line at the top of the page.';
    var APP_LINE_HEARD_KEY = 'fp-agent-app-line-heard';
    function agentAppInstalled() {
      try {
        if ((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
          || window.navigator.standalone === true) return true;
        return window.localStorage.getItem('fp-pwa-installed') === '1';
      } catch (e) { return false; }
    }
    function agentAppLineHeard() {
      try { return window.localStorage.getItem(APP_LINE_HEARD_KEY) === '1'; } catch (e) { return false; }
    }
    function setAppLineHeard() {
      try { window.localStorage.setItem(APP_LINE_HEARD_KEY, '1'); } catch (e) { /* private mode */ }
    }
    function agentShowAppLine() {
      return !agentAppInstalled() && !agentAppLineHeard();
    }
    var GREETING_HAS_APP_LINE = agentShowAppLine();
    var GREETING = GREETING_HAS_APP_LINE ? GREETING_BASE + ' ' + GREETING_APP_LINE : GREETING_BASE;
    function markAppLineHeard() { if (GREETING_HAS_APP_LINE) setAppLineHeard(); }
    var CHIP_QUESTIONS = [
      'How much is a signal?',
      'What is a D1 signal?',
      'How do I unlock a signal?',
      'What is FLR?',
      'What is FBPI?',
      'What is the bundle?',
      'What is the MT4 Bridge?',
      'Start the beginner tutorial',
      'Listen to the spoken tutorial',
      'Read the written steps',
    ];
    var greeted = false;
    var greetingSpoken = false;
    // Listen-through (owner order 2026-12-29): the spoken tutorial
    // plays straight through from lesson 1 to lesson 9 — when one
    // lesson finishes speaking, the next is fetched automatically.
    // Any other message, closing the panel, or turning the voice off
    // ends the run.
    var listenThrough = false;
    var pendingNextLesson = 0;
    var listenTimer = null;
    var wasSpeaking = false;

    // --- Voice: paid ElevenLabs voice first, browser speech as fallback ---
    // Speech input (SpeechRecognition) is built into the browser. For
    // read-aloud, the assistant first tries the paid ElevenLabs voice
    // (Rachel) through POST /api/voice, which keeps the API key on the
    // server — the key never reaches the browser. If that fails for any
    // reason (key not configured, network error, playback blocked), it
    // falls back to the browser's own speechSynthesis voice, exactly as
    // before. The agent's answers and rules are unchanged — voice only
    // changes how the reply comes out. Text chat works exactly as before.
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    var synth = window.speechSynthesis || null;
    var micBtn = document.getElementById('fp-agent-mic');
    var voiceBtn = document.getElementById('fp-agent-voice');
    var testBtn = document.getElementById('fp-agent-test');
    var avatarWrap = document.getElementById('fp-agent-avatar-wrap');
    var stateEl = document.getElementById('fp-agent-state');
    var voiceOn = true; // read-aloud is on from the start — the visitor never has to find the button
    var recog = null;
    var listening = false;
    var speakQueued = false;

    // --- Voice: paid ElevenLabs voice first, browser speech as fallback.
    // The browser voice is a professional, clear female English voice,
    // steady and unhurried (rate 1.0, natural pitch) when the browser
    // offers one. It is only used when the paid voice is unavailable.
    //
    // Chrome loads its voices asynchronously, so getVoices() can be empty
    // on first call. Wait for them (once, with a timeout) before speaking.
    var FEMALE_VOICE_NAMES = /samantha|zira|aria|jenny|sonia|karen|moira|tessa|veena|fiona|serena|allison|ava|google us english/i;
    function voicesLoaded() {
      return !!(synth && synth.getVoices && synth.getVoices().length);
    }
    function waitForVoices(cb) {
      if (voicesLoaded() || !synth) { setTimeout(cb, 0); return; }
      var done = false;
      var finish = function () { if (!done) { done = true; cb(); } };
      try {
        if (typeof synth.addEventListener === 'function') {
          synth.addEventListener('voiceschanged', finish, { once: true });
        } else { synth.onvoiceschanged = finish; }
      } catch (err) {}
      setTimeout(finish, 1500); // never leave the visitor hanging
    }
    function pickVoice() {
      if (!synth || !synth.getVoices) return null;
      var vs = synth.getVoices() || [];
      if (!vs.length) return null;
      var i;
      // Most professional first: natural/neural female US English voices.
      for (i = 0; i < vs.length; i++) {
        if (/^en[-_]US/i.test(vs[i].lang || '') && FEMALE_VOICE_NAMES.test(vs[i].name || '') &&
            /natural|online|neural/i.test(vs[i].name || '')) return vs[i];
      }
      for (i = 0; i < vs.length; i++) {
        if (/^en[-_]US/i.test(vs[i].lang || '') && FEMALE_VOICE_NAMES.test(vs[i].name || '')) return vs[i];
      }
      for (i = 0; i < vs.length; i++) {
        if (/^en/i.test(vs[i].lang || '') && FEMALE_VOICE_NAMES.test(vs[i].name || '')) return vs[i];
      }
      for (i = 0; i < vs.length; i++) {
        if (/^en[-_]US/i.test(vs[i].lang || '')) return vs[i];
      }
      for (i = 0; i < vs.length; i++) {
        if (/^en/i.test(vs[i].lang || '')) return vs[i];
      }
      return vs[0];
    }

    function setSpeaking(on) {
      if (avatarWrap) avatarWrap.classList.toggle('speaking', !!on);
      if (stateEl) {
        stateEl.textContent = on ? 'Speaking…' : (listening ? 'Listening…' : 'Ready to help');
        stateEl.classList.toggle('speaking', !!on);
      }
      var was = wasSpeaking;
      wasSpeaking = !!on;
      if (was && !on) onSpeechEnded();
    }

    // A spoken reply just finished. In listen-through mode that is
    // the cue to fetch the next lesson, after a short breath.
    function onSpeechEnded() {
      if (!listenThrough || !pendingNextLesson) return;
      var next = pendingNextLesson;
      pendingNextLesson = 0;
      listenTimer = setTimeout(function () {
        listenTimer = null;
        if (listenThrough && !panel.hidden) send('lesson ' + next, { listen: true });
      }, 700);
    }

    function cancelListenThrough() {
      listenThrough = false;
      pendingNextLesson = 0;
      if (listenTimer) { clearTimeout(listenTimer); listenTimer = null; }
    }

    function setVoiceOn(on) {
      voiceOn = !!on;
      if (voiceBtn) {
        voiceBtn.setAttribute('aria-pressed', voiceOn ? 'true' : 'false');
        voiceBtn.textContent = voiceOn ? 'Voice on' : 'Voice off';
      }
      if (!voiceOn) stopSpeaking();
    }

    // Spoken form of a reply: the on-screen text stays exact, but the
    // voice hears words, not code. "A D1 signal" reads aloud as "A D one"
    // and runs together into "AD one", folder paths like
    // MQL4/Indicators are not words at all, and slash lists
    // ("high/low/close/open") come out with "slash" between every word.
    function speakText(text) {
      // Dollar amounts must be heard as words: "$20" on its own is read
      // aloud as just "twenty", with no "dollars" after it.
      var DOLLARS = {
        20: 'twenty dollars',
        49: 'forty-nine dollars',
        149: 'one hundred forty-nine dollars',
        199: 'one hundred ninety-nine dollars',
        299: 'two hundred ninety-nine dollars'
      };
      return String(text || '')
        .replace(/daily D1/g, 'daily')
        .replace(/\bD1\b/g, 'daily')
        .replace(/\bH4\b/g, 'four-hour')
        .replace(/\bH1\b/g, 'one-hour')
        .replace(/\bM30\b/g, 'thirty-minute')
        .replace(/\bM15\b/g, 'fifteen-minute')
        // "6:00 PM" reaches the voice as digits plus letters, and the
        // voice breaks the phrase apart ("six ... o'clock ... P M").
        // Spoken as plain words it flows as one phrase: "six o'clock".
        // (The 5 PM forms stay for market-close facts: the daily candle
        // still closes at 5 PM New York.)
        .replace(/6:00 PM/g, "six o'clock")
        .replace(/\b6 PM\b/g, "six o'clock")
        .replace(/5:00 PM/g, "five o'clock")
        .replace(/\b5 PM\b/g, "five o'clock")
        .replace(/\bFLR\b/g, 'F L R')
        .replace(/\bFBPI\b/g, 'F B P I')
        .replace(/high\/low\/close\/open/g, 'high, low, close and open')
        .replace(/ \(\$\d+ \+ \$\d+\)/g, '')
        .replace(/\$(\d+)/g, function (m, n) { return DOLLARS[Number(n)] || (n + ' dollars'); })
        .replace(/MT4 MQL4\/Indicators/g, 'M T 4 Indicators')
        .replace(/MQL4\/Indicators/g, 'M T 4 Indicators')
        .replace(/MQL4\/Presets/g, 'M T 4 Presets')
        .replace(/ \(\.set\)/g, '');
    }

    // Paid voice first: the assistant speaks with the ElevenLabs voice
    // through POST /api/voice (key stays on the server). Resolves true
    // when the paid audio is playing, false on ANY failure — no key
    // configured, network error, non-200, empty audio, or playback
    // blocked — in which case the caller falls back to the browser voice.
    var paidAudio = null; // ElevenLabs audio currently playing, if any

    function stopPaidAudio() {
      if (paidAudio) {
        try { paidAudio.pause(); } catch (err) {}
        paidAudio = null;
      }
    }

    function speakViaPaidVoice(text, force) {
      return fetch('/api/voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text }),
      }).then(function (res) {
        if (!res.ok) return false;
        var ct = res.headers.get('content-type') || '';
        if (ct.indexOf('audio/') !== 0) return false;
        return res.blob().then(function (blob) {
          if (!blob || !blob.size) return false;
          stopPaidAudio();
          try { if (synth) synth.cancel(); } catch (err) {} // never overlap the browser voice
          var url = URL.createObjectURL(blob);
          var audio = new Audio(url);
          paidAudio = audio;
          audio.onplay = function () { setSpeaking(true); };
          audio.onended = function () {
            setSpeaking(false);
            if (paidAudio === audio) paidAudio = null;
            URL.revokeObjectURL(url);
          };
          audio.onerror = function () {
            setSpeaking(false);
            if (paidAudio === audio) paidAudio = null;
            URL.revokeObjectURL(url);
          };
          var played = audio.play();
          if (played && played.catch) {
            played.catch(function () {
              // Playback blocked (e.g. autoplay policy) — browser voice instead.
              setSpeaking(false);
              if (paidAudio === audio) paidAudio = null;
              URL.revokeObjectURL(url);
              speakViaBrowser(text, force);
            });
          }
          return true;
        });
      }).catch(function () { return false; });
    }

    // Browser voice, exactly as before: the fallback when the paid voice
    // is unavailable for any reason.
    function speakViaBrowser(text, force) {
      if ((!voiceOn && !force) || !synth || !text) return false;
      if (!voicesLoaded()) {
        // Voices still loading — queue the line once for when they arrive.
        if (!speakQueued) {
          speakQueued = true;
          waitForVoices(function () {
            speakQueued = false;
            if (voicesLoaded()) speakViaBrowser(text, force);
          });
        }
        return true;
      }
      try {
        synth.cancel();
        try { synth.resume(); } catch (err) {} // Chrome can leave the synth paused
        var u = new SpeechSynthesisUtterance(speakText(text));
        u.lang = 'en-US';
        u.rate = 1; // steady, unhurried pace — not rushed, not robotic
        u.pitch = 1; // natural pitch
        var v = pickVoice();
        if (v) u.voice = v;
        u.onstart = function () { setSpeaking(true); };
        u.onend = function () { setSpeaking(false); };
        u.onerror = function () { setSpeaking(false); };
        synth.speak(u);
        return true;
      } catch (err) { setSpeaking(false); return false; }
    }

    function speak(text, force) {
      if ((!voiceOn && !force) || !text) return false;
      var spoken = speakText(text);
      speakViaPaidVoice(spoken, force).then(function (played) {
        if (!played) speakViaBrowser(text, force);
      });
      return true;
    }

    function stopSpeaking() {
      cancelListenThrough();
      stopPaidAudio();
      if (synth) { try { synth.cancel(); } catch (err) {} }
      setSpeaking(false);
    }

    // The spoken greeting, once only. Browsers will not let a page speak
    // before the visitor taps or presses a key, so the greeting plays on
    // the visitor's first tap or keypress anywhere on the page, or when
    // the panel opens — whichever comes first.
    function speakGreeting() {
      if (greetingSpoken) return;
      if (speak(GREETING)) { greetingSpoken = true; markAppLineHeard(); }
    }
    ['pointerdown', 'keydown'].forEach(function (ev) {
      document.addEventListener(ev, speakGreeting, { once: true });
    });

    if (voiceBtn) {
      if (!synth) {
        voiceBtn.disabled = true;
        voiceBtn.title = 'Read-aloud is not supported in this browser';
      }
      voiceBtn.addEventListener('click', function () {
        setVoiceOn(!voiceOn);
      });
    }

    // Test voice: speaks a short line on demand (a user gesture), so the
    // visitor — and Demetrius — can check sound. Also turns read-aloud on.
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        if (!synth) {
          addMsg('Read-aloud is not supported in this browser — you can still chat by typing.', 'agent');
          return;
        }
        setVoiceOn(true);
        waitForVoices(function () {
          if (!voicesLoaded()) {
            addMsg('I tried to speak, but this browser has no voice available. Check your sound is on and that the browser has a voice installed — the text chat still works.', 'agent');
            return;
          }
          speak('Hi, I\'m your Forex Pulse Assistant. You can hear me now.', true);
        });
      });
    }

    function setListening(on) {
      listening = on;
      if (micBtn) {
        micBtn.classList.toggle('listening', on);
        micBtn.textContent = on ? 'Listening…' : 'Mic';
        micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      if (stateEl) stateEl.textContent = on ? 'Listening…' : 'Ready to help';
    }

    if (micBtn) {
      if (!SR) {
        // Safari / iPhone: no speech recognition — mic stays disabled and
        // the visitor types instead. Text chat and read-aloud still work.
        micBtn.disabled = true;
        micBtn.title = 'Voice input is not supported in this browser — type your question instead';
      } else {
        micBtn.addEventListener('click', function () {
          if (listening) {
            try { recog.stop(); } catch (err) {}
            return;
          }
          // Speaking a question means the visitor wants a spoken answer.
          setVoiceOn(true);
          try {
            recog = new SR();
            recog.lang = 'en-US';
            recog.interimResults = false;
            recog.maxAlternatives = 1;
            recog.onresult = function (ev) {
              var heard = ev.results && ev.results[0] && ev.results[0][0]
                ? ev.results[0][0].transcript : '';
              setListening(false);
              if (heard && heard.trim()) send(heard.trim());
            };
            recog.onerror = function (ev) {
              setListening(false);
              var msg = 'Sorry — I couldn\'t hear that. Please try again or type your question.';
              if (ev && ev.error === 'not-allowed') {
                msg = 'Microphone access was blocked — allow the microphone in your browser, or type your question instead.';
              }
              addMsg(msg, 'agent');
              speak(msg);
            };
            recog.onend = function () { setListening(false); };
            recog.start();
            setListening(true);
          } catch (err) {
            setListening(false);
            addMsg('Sorry — voice input didn\'t start in this browser. Please type your question.', 'agent');
          }
        });
      }
    }

    function addMsg(text, who) {
      var el = document.createElement('div');
      el.className = 'fp-agent-msg ' + who;
      el.textContent = text; // textContent only — visitor input is never rendered as HTML
      body.appendChild(el);
      body.scrollTop = body.scrollHeight;
      return el;
    }

    function renderChips(list) {
      if (!chips) return;
      chips.innerHTML = '';
      (list || []).forEach(function (q) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'fp-agent-chip';
        b.textContent = q;
        b.addEventListener('click', function () { send(q); });
        chips.appendChild(b);
      });
    }

    function openPanel() {
      panel.hidden = false;
      trackEvent('chat_open');
      toggle.setAttribute('aria-expanded', 'true');
      if (!greeted) {
        greeted = true;
        addMsg(GREETING, 'agent');
        markAppLineHeard();
        speakGreeting();
        renderChips(CHIP_QUESTIONS);
      }
      input.focus();
    }

    function closePanel() {
      stopSpeaking();
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }

    toggle.addEventListener('click', function () {
      if (panel.hidden) openPanel(); else closePanel();
    });
    if (closeBtn) closeBtn.addEventListener('click', closePanel);

    async function send(text, opts) {
      var q = (text || '').trim();
      if (!q) return;
      // The spoken-tutorial start (chip, typed, or spoken into the
      // mic) turns listen-through on; a chained lesson fetch keeps it
      // on; anything else turns it off.
      var listenReq = !!((opts && opts.listen) || /spoken tutorial|spoken walkthrough/.test(q.toLowerCase()));
      if (listenReq) listenThrough = true; else cancelListenThrough();
      if (panel.hidden) openPanel();
      // A chained lesson fetch is the assistant continuing, not the
      // visitor typing — no "lesson N" bubble from the visitor's side.
      if (!(opts && opts.listen)) addMsg(q, 'user');
      input.value = '';
      var typing = addMsg('…', 'agent typing');
      try {
        var res = await fetch('/api/agent/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: q, appInstalled: agentAppInstalled(), appLineHeard: agentAppLineHeard(), listen: listenThrough }),
        });
        var data = await res.json();
        typing.remove();
        if (data.reply) {
          addMsg(data.reply, 'agent');
          // A typed "hello" can also deliver the full greeting from
          // the server — hearing the app line there counts too.
          if (data.reply.indexOf(GREETING_APP_LINE) !== -1) setAppLineHeard();
          // The assistant can ask the page to show something — the
          // tutorial "read the written steps" reply scrolls to the Learn
          // Forex section and opens the written lessons there.
          if (data.scrollTo) {
            var scrollTarget = document.querySelector(data.scrollTo);
            if (scrollTarget) scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
            var written = document.getElementById('tutorial-written');
            if (written) written.open = true;
          }
          var spokeReply = speak(data.reply);
          // Listen-through: arm the next lesson; onSpeechEnded fires
          // it when this lesson's voice finishes. Lesson 9 ends the run.
          if (listenThrough && data.tutorial && spokeReply) {
            if (data.tutorial.n < data.tutorial.total) pendingNextLesson = data.tutorial.n + 1;
            else listenThrough = false;
          }
        } else {
          var errMsg = data.error || 'Sorry — I couldn\'t answer that. Please try again.';
          addMsg(errMsg, 'agent');
          speak(errMsg);
        }
      } catch (err) {
        typing.remove();
        var failMsg = 'Sorry — I couldn\'t reach the assistant. Please try again.';
        addMsg(failMsg, 'agent');
        speak(failMsg);
      }
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      send(input.value);
    });

    // Lead capture (assistant panel): visitor leaves an email address or
    // Telegram handle so the owner can get back to them. Stored for the
    // Owner view only — never shown publicly. No signal is promised.
    (function () {
      var leadToggle = document.getElementById('fp-agent-lead-toggle');
      var leadForm = document.getElementById('fp-agent-lead-form');
      var leadInput = document.getElementById('fp-agent-lead-input');
      var leadReason = document.getElementById('fp-agent-lead-reason');
      var leadStatus = document.getElementById('fp-agent-lead-status');
      if (!leadToggle || !leadForm || !leadInput) return;
      leadToggle.addEventListener('click', function () {
        leadForm.hidden = !leadForm.hidden;
        if (!leadForm.hidden) leadInput.focus();
      });
      leadForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var contact = leadInput.value.trim();
        if (!contact) {
          if (leadStatus) leadStatus.textContent = 'Please enter your email address or Telegram handle.';
          return;
        }
        var btn = leadForm.querySelector('button[type="submit"]');
        if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
        fetch('/api/agent/lead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contact: contact, reason: leadReason ? leadReason.value : 'other' }),
        }).then(function (res) { return res.json(); }).then(function (data) {
          if (data.ok) {
            if (leadStatus) leadStatus.textContent = 'Thanks — your contact was saved. Our team will get back to you shortly.';
            leadInput.value = '';
            if (btn) btn.textContent = 'Saved';
          } else {
            if (leadStatus) leadStatus.textContent = data.error || 'Could not save that — please try again.';
            if (btn) { btn.disabled = false; btn.textContent = 'Leave contact'; }
          }
        }).catch(function () {
          if (leadStatus) leadStatus.textContent = 'Could not save that — please try again.';
          if (btn) { btn.disabled = false; btn.textContent = 'Leave contact'; }
        });
      });
    })();

    // Tech Support (public page): the problem picker shows answers that
    // are CUSTOMERS ONLY — the answers are never in the page; they come
    // from /api/support after an unlock with a purchase token (or on a
    // browser a subscriber already unlocked). The form itself (name +
    // email + question, saved for the Owner view via /api/support) is
    // open to everyone; the page promises a reply within 24 hours.
    (function () {
      var sToggle = document.getElementById('support-toggle');
      var sForm = document.getElementById('support-form');
      var sName = document.getElementById('support-name');
      var sEmail = document.getElementById('support-email');
      var sMsg = document.getElementById('support-message');
      var sStatus = document.getElementById('support-status');
      if (!sToggle || !sForm || !sName || !sEmail || !sMsg) return;
      var sPicker = document.getElementById('support-problem');
      var sAnswer = document.getElementById('support-answer');
      var sUnlockBox = document.getElementById('support-unlock');
      var sToken = document.getElementById('support-token');
      var sUnlockBtn = document.getElementById('support-unlock-btn');
      var sUnlockStatus = document.getElementById('support-unlock-status');
      var faqFlat = null; // answers by picker index, set on unlock
      function showAnswer() {
        if (!sPicker || !sAnswer) return;
        var v = sPicker.value;
        if (v === '') { sAnswer.hidden = true; sAnswer.textContent = ''; return; }
        sAnswer.hidden = false;
        if (faqFlat && faqFlat[Number(v)]) {
          sAnswer.textContent = faqFlat[Number(v)];
        } else {
          sAnswer.textContent = 'This answer is for customers. Unlock it with the token from your purchase email below — or leave your question in the form and we will get back to you within 24 hours.';
        }
      }
      function applyUnlock(faq) {
        faqFlat = [];
        (faq || []).forEach(function (g) {
          (g.items || []).forEach(function (it) { faqFlat.push(it.a); });
        });
        if (sUnlockBox) sUnlockBox.hidden = true;
        showAnswer();
      }
      if (sPicker) {
        sPicker.addEventListener('change', showAnswer);
        // Already unlocked on this browser (cookie)? Load the answers.
        fetch('/api/support/faq').then(function (res) { return res.ok ? res.json() : null; }).then(function (data) {
          if (data && data.ok) applyUnlock(data.faq);
        }).catch(function () { /* stays locked */ });
      }
      if (sUnlockBtn && sToken) {
        sUnlockBtn.addEventListener('click', function () {
          var token = sToken.value.trim();
          if (!token) {
            if (sUnlockStatus) sUnlockStatus.textContent = 'Paste your purchase token or the link from your purchase email.';
            return;
          }
          sUnlockBtn.disabled = true;
          sUnlockBtn.textContent = 'Checking…';
          fetch('/api/support/unlock', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: token }),
          }).then(function (res) { return res.json(); }).then(function (data) {
            if (data.ok) {
              if (sUnlockStatus) sUnlockStatus.textContent = 'Unlocked — choose your problem above.';
              applyUnlock(data.faq);
            } else {
              if (sUnlockStatus) sUnlockStatus.textContent = data.error || 'That token was not found.';
              sUnlockBtn.disabled = false;
              sUnlockBtn.textContent = 'Unlock the answers';
            }
          }).catch(function () {
            if (sUnlockStatus) sUnlockStatus.textContent = 'Could not check that — please try again.';
            sUnlockBtn.disabled = false;
            sUnlockBtn.textContent = 'Unlock the answers';
          });
        });
      }
      sToggle.addEventListener('click', function () {
        sForm.hidden = !sForm.hidden;
        if (!sForm.hidden) sName.focus();
      });
      sForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var name = sName.value.trim();
        var email = sEmail.value.trim();
        var message = sMsg.value.trim();
        if (!name || !email || !message) {
          if (sStatus) sStatus.textContent = 'Please fill in your name, your email and your question.';
          return;
        }
        var btn = sForm.querySelector('button[type="submit"]');
        if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
        var problem = '';
        if (sPicker && sPicker.value !== '' && sPicker.options[sPicker.selectedIndex]) {
          problem = sPicker.options[sPicker.selectedIndex].textContent;
        }
        fetch('/api/support', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name, email: email, message: message, problem: problem }),
        }).then(function (res) { return res.json(); }).then(function (data) {
          if (data.ok) {
            if (sStatus) sStatus.textContent = 'Got it — we\'ll get back to you within 24 hours.';
            sName.value = ''; sEmail.value = ''; sMsg.value = '';
            if (btn) btn.textContent = 'Sent';
          } else {
            if (sStatus) sStatus.textContent = data.error || 'Could not send that — please try again.';
            if (btn) { btn.disabled = false; btn.textContent = 'Send to Tech Support'; }
          }
        }).catch(function () {
          if (sStatus) sStatus.textContent = 'Could not send that — please try again.';
          if (btn) { btn.disabled = false; btn.textContent = 'Send to Tech Support'; }
        });
      });
    })();
  })();

  // --- Installable app (PWA): register the service worker and run the
  // install banner / button. The install elements exist only in the
  // homepage markup; on every other page this block finds nothing and
  // does nothing beyond the worker registration. The worker never
  // caches pages or /api/* data (see src/pwa.js).
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () { /* install is optional */ });
    });
  }

  (function initPwaInstall() {
    var banner = document.getElementById('pwa-banner');
    var bannerInstall = document.getElementById('pwa-banner-install');
    var bannerClose = document.getElementById('pwa-banner-close');
    var row = document.getElementById('pwa-install-row');
    var installBtn = document.getElementById('pwa-install-btn');
    var iosCard = document.getElementById('pwa-ios-card');
    var iosClose = document.getElementById('pwa-ios-close');
    if (!banner && !row) return; // not the homepage

    var DISMISS_KEY = 'fp-pwa-banner-dismissed';
    var INSTALLED_KEY = 'fp-pwa-installed';
    var deferredPrompt = null;

    function stored(key) {
      try { return window.localStorage.getItem(key) === '1'; } catch (e) { return false; }
    }
    function store(key) {
      try { window.localStorage.setItem(key, '1'); } catch (e) { /* private mode */ }
    }
    function isStandalone() {
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        || window.navigator.standalone === true;
    }
    function isIosSafari() {
      var ua = window.navigator.userAgent || '';
      return /iphone|ipad|ipod/i.test(ua) && /safari/i.test(ua) && !/crios|fxios|edgios/i.test(ua);
    }
    function isMobile() {
      return window.matchMedia && window.matchMedia('(max-width: 820px)').matches;
    }
    function hideAllInstallUi() {
      if (banner) banner.hidden = true;
      if (row) row.hidden = true;
      if (iosCard) iosCard.hidden = true;
    }
    function refresh() {
      if (isStandalone() || stored(INSTALLED_KEY)) { hideAllInstallUi(); return; }
      // The button is permanent (except installed / standalone).
      if (row) row.hidden = false;
      // The banner is a one-line nudge on every screen size, phones
      // and computers alike (owner order 2026-12-19): it shows when an
      // install is actually possible and it has not been dismissed.
      if (banner) {
        banner.hidden = !(!stored(DISMISS_KEY) && (deferredPrompt !== null || isIosSafari()));
      }
    }
    function showIosCard() {
      if (!iosCard) return;
      iosCard.hidden = false;
      if (typeof iosCard.scrollIntoView === 'function') iosCard.scrollIntoView({ block: 'nearest' });
    }
    function onInstallTap() {
      if (deferredPrompt) {
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then(function () { deferredPrompt = null; refresh(); });
      } else {
        // No native prompt (iOS Safari): show the manual steps.
        showIosCard();
      }
    }

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredPrompt = e;
      refresh();
    });
    window.addEventListener('appinstalled', function () {
      store(INSTALLED_KEY);
      deferredPrompt = null;
      hideAllInstallUi();
    });
    if (bannerInstall) bannerInstall.addEventListener('click', onInstallTap);
    if (installBtn) installBtn.addEventListener('click', onInstallTap);
    if (bannerClose) bannerClose.addEventListener('click', function () {
      store(DISMISS_KEY);
      if (banner) banner.hidden = true;
    });
    if (iosClose) iosClose.addEventListener('click', function () { iosCard.hidden = true; });
    refresh();
  })();

  // --- App install landing page (/app): the marketing link whose
  // only job is installing the app. Same machinery as the homepage
  // block above (captured install prompt, iOS instruction card,
  // installed / standalone detection, same localStorage installed
  // flag) pointed at the landing page's own elements. The homepage
  // block is untouched; on any other page this finds nothing.
  (function initAppLandingInstall() {
    var installBlock = document.getElementById('app-landing-install');
    var btn = document.getElementById('app-landing-install-btn');
    var iosCard = document.getElementById('app-landing-ios-card');
    var iosClose = document.getElementById('app-landing-ios-close');
    var installedBlock = document.getElementById('app-landing-installed');
    if (!installBlock || !btn || !installedBlock) return; // not the /app page

    var INSTALLED_KEY = 'fp-pwa-installed';
    var deferredPrompt = null;

    function stored(key) {
      try { return window.localStorage.getItem(key) === '1'; } catch (e) { return false; }
    }
    function store(key) {
      try { window.localStorage.setItem(key, '1'); } catch (e) { /* private mode */ }
    }
    function isStandalone() {
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        || window.navigator.standalone === true;
    }
    function refresh() {
      var installed = isStandalone() || stored(INSTALLED_KEY);
      installBlock.hidden = installed;
      installedBlock.hidden = !installed;
    }

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredPrompt = e;
    });
    window.addEventListener('appinstalled', function () {
      store(INSTALLED_KEY);
      deferredPrompt = null;
      refresh();
    });
    btn.addEventListener('click', function () {
      if (deferredPrompt) {
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then(function () { deferredPrompt = null; });
      } else if (iosCard) {
        // No native prompt (iOS Safari): show the manual steps,
        // exactly like the homepage install button.
        iosCard.hidden = false;
      }
    });
    if (iosClose) iosClose.addEventListener('click', function () { iosCard.hidden = true; });
    refresh();
  })();
})();
