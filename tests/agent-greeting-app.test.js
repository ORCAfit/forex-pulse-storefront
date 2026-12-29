'use strict';
// Assistant greeting app line (owner rule 2026-12-19): the greeting
// pitches the app ONCE per browser — "once they hear it once, they
// shouldn't hear it again." The app sentence is included only when
// the visitor has NOT installed the app, is NOT running inside the
// installed app (standalone), and has NOT already received the full
// greeting in this browser ('fp-agent-app-line-heard' flag).
// Server side: the client reports appInstalled / appLineHeard with
// each chat request and src/agent.js composes the greeting variant.
// Client side: public/app.js runs the same rule for the on-open
// greeting and sets the heard flag when the full greeting lands.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const agent = require('../src/agent');
const { GREETING_BASE, GREETING_APP_LINE, GREETING_FULL } = agent;

const APP_PHRASE = 'app for your phone or computer';
let ipSeq = 0;
const ip = () => '10.9.8.' + (++ipSeq); // distinct IPs: answer() rate-limits per IP

test('greeting composition: full = base + app line, base has no pitch', () => {
  assert.equal(GREETING_FULL, GREETING_BASE + ' ' + GREETING_APP_LINE);
  assert.ok(GREETING_APP_LINE.includes(APP_PHRASE), 'app line names phone or computer');
  assert.ok(GREETING_APP_LINE.includes('tap the install line at the top of the page'), 'app line directs to the install line');
  assert.ok(!GREETING_BASE.includes(APP_PHRASE), 'base greeting carries no app pitch');
  assert.ok(GREETING_FULL.endsWith(GREETING_APP_LINE), 'app line is appended at the very end');
});

test('first visit (no flags reported): greeting includes the app line', () => {
  const out = agent.answer('hello', ip());
  assert.equal(out.status, 200);
  assert.equal(out.reply, GREETING_FULL);
  assert.ok(out.reply.includes(APP_PHRASE));
});

test('first visit (both flags false): greeting includes the app line', () => {
  const out = agent.answer('hello', ip(), { appInstalled: false, appLineHeard: false });
  assert.equal(out.reply, GREETING_FULL);
});

test('installed / standalone visitor never hears the app line', () => {
  // The client collapses standalone mode and the 'fp-pwa-installed'
  // flag into appInstalled; either one suppresses the pitch.
  const out = agent.answer('hello', ip(), { appInstalled: true });
  assert.equal(out.reply, GREETING_BASE);
  assert.ok(!out.reply.includes(APP_PHRASE));
});

test('second visit in the same browser (heard flag set): no app line, even without installing', () => {
  const out = agent.answer('hello', ip(), { appInstalled: false, appLineHeard: true });
  assert.equal(out.reply, GREETING_BASE);
  assert.ok(!out.reply.includes(APP_PHRASE));
});

test('both flags set: greeting is the base text alone', () => {
  const out = agent.answer('good morning', ip(), { appInstalled: true, appLineHeard: true });
  assert.equal(out.reply, GREETING_BASE);
});

test('the rest of the greeting is identical in both variants', () => {
  const full = agent.answer('hello', ip()).reply;
  const base = agent.answer('hello', ip(), { appInstalled: true }).reply;
  assert.ok(full.startsWith(base), 'suppressed variant is an exact prefix of the full greeting');
});

test('flags change no other reply', () => {
  const plain = agent.answer('how much is a signal?', ip());
  const flagged = agent.answer('how much is a signal?', ip(), { appInstalled: true, appLineHeard: true });
  assert.equal(flagged.reply, plain.reply);
  assert.ok(!flagged.reply.includes(APP_PHRASE));
});

test('client: greeting logic checks standalone AND the installed flag AND the heard flag', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const block = src.slice(src.indexOf('GREETING_BASE'), src.indexOf('CHIP_QUESTIONS'));
  assert.ok(block.length > 0, 'client greeting block found');
  // Case 1: running inside the installed app.
  assert.ok(block.includes("(display-mode: standalone)"), 'standalone display-mode checked');
  assert.ok(block.includes('window.navigator.standalone === true'), 'iOS standalone checked');
  // Case 2: installed earlier from the website, now back on the
  // regular website in the same browser — covered by the flag the
  // appinstalled event sets.
  assert.ok(block.includes("localStorage.getItem('fp-pwa-installed') === '1'"), 'installed flag checked');
  // Heard-once flag: read for the decision, written on delivery.
  assert.ok(block.includes("'fp-agent-app-line-heard'"), 'heard flag key present');
  assert.ok(block.includes('localStorage.getItem(APP_LINE_HEARD_KEY)'), 'heard flag read');
  assert.ok(block.includes('localStorage.setItem(APP_LINE_HEARD_KEY'), 'heard flag written');
  // Inclusion rule: only when not installed and not heard.
  assert.ok(block.includes('return !agentAppInstalled() && !agentAppLineHeard();'),
    'app line shows only when not installed and not heard');
  assert.ok(block.includes('GREETING_HAS_APP_LINE ? GREETING_BASE + \' \' + GREETING_APP_LINE : GREETING_BASE'),
    'greeting composed conditionally');
  // Delivery of the full greeting marks it heard (panel open + spoken).
  assert.ok(block.includes('markAppLineHeard()'), 'delivery marks the line heard');
});

test('client: chat requests report both flags; a server-delivered app line marks heard', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(src.includes('appInstalled: agentAppInstalled(), appLineHeard: agentAppLineHeard()'),
    'send() reports installed + heard state');
  assert.ok(src.includes('data.reply.indexOf(GREETING_APP_LINE) !== -1) setAppLineHeard();'),
    'a typed-hello full greeting from the server also marks the line heard');
});

test('server: /api/agent/chat passes both client flags to the agent', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(src.includes('req.body.appInstalled === true'), 'appInstalled read from the request');
  assert.ok(src.includes('req.body.appLineHeard === true'), 'appLineHeard read from the request');
  assert.ok(src.includes('agent.answer(message, req.ip, { appInstalled, appLineHeard, listen })'),
    'both flags handed to agent.answer');
});

test('client: the assistant chips include the Bridge question (owner order 2026-12-29)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const block = src.slice(src.indexOf('CHIP_QUESTIONS'), src.indexOf('var greeted'));
  assert.ok(block.includes("'What is the MT4 Bridge?'"), 'Bridge chip present in the widget list');
  assert.ok(block.includes("'What is FLR?'") && block.includes("'What is FBPI?'"), 'indicator chips still present');
  assert.ok(agent.SUGGESTIONS.includes('What is the MT4 Bridge?'), 'server suggestions carry the Bridge question too');
  const out = agent.answer('what is the mt4 bridge', ip());
  assert.ok(out.reply.includes('4xPulse MT4 Bridge'), 'the assistant can explain the Bridge');
});

test('the Bridge introduction ends with the Stealth Mode line from the Bridge card (owner order 2026-12-29)', () => {
  const out = agent.answer('what is the mt4 bridge', ip());
  assert.ok(out.reply.endsWith('Stealth Mode: your stop loss and take-profit levels never reach your broker — the robot holds them and closes the trade itself. Add it for $99, or free with membership.'),
    'bridge reply ends with the card\'s Stealth Mode wording');
});

test('listen-through: spoken tutorial lessons carry no type-to-continue tail (owner order 2026-12-29)', () => {
  const start = agent.answer('listen to the spoken tutorial', ip(), { listen: true });
  assert.deepEqual(start.tutorial, { n: 1, total: 9 });
  assert.ok(!start.reply.includes('Type "lesson 2"'), 'lesson 1 listen reply has no typing tail');
  const two = agent.answer('lesson 2', ip(), { listen: true });
  assert.deepEqual(two.tutorial, { n: 2, total: 9 });
  assert.ok(two.reply.startsWith('Lesson 2 —'), 'lesson 2 header intact');
  assert.ok(!two.reply.includes('Type "lesson 3"'), 'lesson 2 listen reply has no typing tail');
  const nine = agent.answer('lesson 9', ip(), { listen: true });
  assert.deepEqual(nine.tutorial, { n: 9, total: 9 });
  assert.ok(nine.reply.includes('That is the tutorial — all 9 lessons'), 'lesson 9 keeps its closing pointer');
  assert.ok(nine.reply.includes('MT4 Bridge carries all the work') && nine.reply.includes('Stealth Mode'), 'lesson 9 ends with the Bridge and Stealth Mode (owner order 2026-12-29)');
  assert.ok(nine.reply.length <= 1000, 'lesson 9 spoken reply fits the voice limit');
  // Typed flow unchanged: no flag, tail present, no tutorial marker.
  const typed = agent.answer('lesson 2', ip());
  assert.ok(typed.reply.includes('Type "lesson 3"'), 'typed lesson keeps the tail');
  assert.equal(typed.tutorial, null);
});

test('client: listen-through chaining is wired in the widget', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(src.includes('listen: listenThrough'), 'chat request carries the listen flag');
  assert.ok(src.includes('pendingNextLesson = data.tutorial.n + 1'), 'next lesson armed from the reply marker');
  assert.ok(src.includes("send('lesson ' + next, { listen: true })"), 'speech end fetches the next lesson');
  assert.ok(src.includes('function cancelListenThrough()'), 'the run can be cancelled');
});
