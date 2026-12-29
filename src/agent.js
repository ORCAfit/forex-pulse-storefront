'use strict';
/**
 * Forex Pulse landing-page assistant — answers from a small, fixed
 * knowledge base of PUBLIC facts only.
 *
 * Hard guardrails (do not weaken these):
 * - This module never reads the database, never reads process.env, and
 *   never touches the signals table, Owner routes, the Owner passkey,
 *   Stripe keys, or any secret. It answers from the strings below.
 * - It NEVER reveals a locked signal's direction, entry, take profit or
 *   stop loss. Any question asking for those is refused with the
 *   locked-signal reply, not answered.
 * - It never promises profits or results, never places trades, and never
 *   takes payments — checkout stays Stripe Checkout on the page.
 * - If a question is outside the knowledge base, it says so plainly and
 *   points at the page or the Telegram/Discord community. It never
 *   invents an answer, a figure, a testimonial or a result.
 * - No external AI API and no new secrets: matching is keyword/regex
 *   scoring over the topics below.
 * - The beginner tutorial (TUTORIAL_LESSONS) is education only: it never
 *   gives personal trading advice, never promises profits, and never
 *   reveals locked signal data.
 */

const MAX_MESSAGE_LENGTH = 500;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 20;
const rateLimit = new Map(); // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (rateLimit.get(key) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) return true;
  hits.push(now);
  rateLimit.set(key, hits);
  return false;
}

const LOCKED_REPLY = 'I can\'t show that — a signal\'s direction, entry, take profit and stop loss stay locked until it is bought for $20. After payment through secure Stripe Checkout the signal unlocks automatically and the details are emailed to you. The Forex Signals section on this page shows which pairs have a signal available today.';
const OWNER_REPLY = 'I can\'t help with owner access, passcodes or account keys. If you are the owner, use the Owner link at the bottom of this page.';
const FALLBACK_REPLY = 'I don\'t have an answer for that here — I only know what is on this page. The Forex Signals, MT4 Indicators, 4xPulse MT4 Bridge and Performance Log sections cover the signals, the indicators, the Bridge and the track record, or you can ask in the Telegram or Discord community. If you\'d like our team to get back to you shortly — for example if you have a question about the 6 PM signal update — just leave your email address or Telegram handle here.';
const LEAD_ASK_REPLY = 'Sure — type your email address or Telegram handle here (for example @yourname) and I\'ll pass it to our team, who will get back to you shortly. Your contact is only used for that reply — it is never shared. No signal is promised here: a signal\'s direction, entry, take profit and stop loss stay locked until it is bought for $20.';
const LEAD_SAVED_REPLY = 'Thanks — I\'ve passed that to our team, who will get back to you shortly. No signal is promised here: a signal\'s direction, entry, take profit and stop loss stay locked until it is bought for $20.';

const SUGGESTIONS = [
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

// The greeting's app line is pitched ONCE per browser (owner rule
// 2026-12-19: "once they hear it once, they shouldn't hear it
// again"). The client reports two flags with each chat request: the
// app is already installed (standalone display mode or the browser's
// 'fp-pwa-installed' flag — the same detection the install banner
// uses), or this browser already received the full greeting once
// ('fp-agent-app-line-heard'). Either flag makes the greeting
// GREETING_BASE alone.
const GREETING_BASE = 'Hi, I\'m your Forex Pulse Assistant. Forex Pulse offers real-time forex signals across all major pairs, live prices and daily D1 signals, $20 per signal. Get the Forex Pulse Profit Calculator — a $49 value — free when you purchase your first $20 signal.';
const GREETING_APP_LINE = 'You can also get the Forex Pulse app for your phone or computer — just tap the install line at the top of the page.';
const GREETING_FULL = GREETING_BASE + ' ' + GREETING_APP_LINE;

const TOPICS = [
  {
    id: 'greeting',
    keys: ['hello', 'hi', 'hey', 'good morning', 'good afternoon', 'good evening', 'yo'],
    reply: GREETING_FULL,
  },
  {
    id: 'thanks',
    keys: ['thank', 'thanks', 'thx'],
    reply: 'You\'re welcome. Anything else about the signals or indicators?',
  },
  {
    id: 'what-is-d1',
    keys: ['what is a d1', 'what is d1', 'what is a signal', 'how do signals work', 'what are signals', 'd1 signal', 'daily signal', 'what does d1 mean'],
    reply: 'A D1 signal is one signal per pair, posted for purchase once a day, Sunday through Thursday at 6:00 PM New York time. It gives a direction, an entry price, a take profit and a stop loss, and all entries on the H4, H1, M30 and M15 timeframes must be made in the D1 signal trend. When a pair flashes with a NEW badge, that is a new signal for that pair, available for purchase. The direction and levels stay locked until the signal is bought for $20.',
  },
  {
    id: 'signal-price',
    keys: ['how much is a signal', 'how much does a signal cost', 'signal price', 'price of a signal', '$20', '20 dollars', '20 usd', 'cost of a signal', 'how much are signals'],
    reply: 'Each signal costs $20, one-time, no sales tax. The price is the same for every pair. Pay by card through secure Stripe Checkout and the signal unlocks automatically.',
  },
  {
    id: 'subscription',
    keys: ['subscription', 'subscribe', 'monthly plan', 'monthly subscription', 'all signals included', 'unlimited signals', 'monthly'],
    // Facts only from the owner-approved subscription card copy
    // (2026-12-20) — nothing beyond it.
    reply: 'There is a monthly subscription — the 4xPulse Monthly Subscription is $199 a month. Every D1 signal, unlocked. The 4xPulse MT4 Bridge is free too, licensed while your membership runs. Signals post Sunday through Thursday at 6:00 PM New York time and go straight to your email — no $20 per signal, no checkout each day. Bought one at a time, a full month runs about $400. Subscribe and it\'s $199. It renews monthly. Cancel anytime — your access runs to the end of the month you\'ve paid for. Trading forex carries risk. You\'ll find the subscription card near the top of this page.',
  },
  {
    id: 'buy-unlock',
    keys: ['how do i buy', 'how to buy', 'how do i unlock', 'how to unlock', 'unlock a signal', 'unlocking', 'unlock work', 'how does the unlock', 'unlock', 'buy a signal', 'checkout', 'how do i pay', 'how to pay', 'payment', 'pay with card', 'buy now'],
    reply: 'To buy a signal, tap "Signal available — $20" on the pair in the Forex Signals section, enter your name and email, and pay $20 by card through secure Stripe Checkout. The signal unlocks automatically after payment and the details are emailed to you. You also get a link on the confirmation page that you can save and come back to.',
  },
  {
    id: 'when-posted',
    keys: ['when are signals posted', 'what time are signals', 'when is the signal', 'signal time', '5 pm', '5pm', '6 pm', '6pm', 'posted today', 'new signal today', 'when do signals come out'],
    reply: 'Signals are posted Sunday through Thursday at 6:00 PM New York time. A pair with a new signal today flashes with a NEW badge on this page — that flashing badge means a new signal is available for purchase — and the signal stays available until it is closed. There are no signals on Friday or Saturday. Want to be told when a new signal posts? Leave your email address or Telegram handle here and our team will get back to you shortly.',
  },
  {
    id: 'which-pairs',
    keys: ['which pairs', 'what pairs', 'which pair', 'what pair has', 'pairs available', 'pairs do you cover', 'how many pairs'],
    reply: 'The signals cover the 16 pairs listed in the Live prices section on this page. The Forex Signals section shows which pairs have a signal available today.',
  },
  {
    id: 'flr',
    keys: ['flr', 'level radar', 'forex level radar'],
    reply: 'Forex Level Radar Pro (FLR) is a one-time $149 MT4 analytical indicator that puts the key levels that matter on one dashboard, with session context, touch probabilities, and a scoreboard. It never places a trade. You get the compiled MT4 file, 3 presets, documents and sample data.',
  },
  {
    id: 'fbpi',
    keys: ['fbpi', 'bigger picture'],
    reply: 'Forex Bigger Picture Intelligence System (FBPI) is an MT4 indicator, $199 one-time. It is a 23-layer top-down framework that answers whether the bigger picture is worth trading at all, and in which direction it points — FBPI for direction, FLR for the level. It is analytical only and never places a trade. You get the compiled MT4 file, 3 presets, documents and sample data.',
  },
  {
    id: 'bundle',
    keys: ['bundle', 'both indicators', 'both together', 'save $49', 'save 49'],
    reply: 'The bundle is both indicators together — FLR and FBPI — for $299 one-time, which saves $49 compared with buying them separately ($149 + $199). One payment, both downloads, licensed for your own use only.',
  },
  {
    id: 'bridge',
    keys: ['bridge', 'mt4 bridge', '4xpulse bridge', 'trade bridge', 'browser desk', 'trade from my browser', 'trade from the browser', 'send orders', 'orders into mt4', 'execute the signal', 'execute a signal', 'place the signal', 'how do i trade the signal', 'how do i place the signal'],
    reply: 'The 4xPulse MT4 Bridge is the original bridge that works outside MetaTrader — a full trading desk in your browser (sessions, news countdowns, world clocks, 23 markets) that sends real orders into your MT4: BUY, SELL, CLOSE, with your entry, your stop, and up to three take-profit targets, lots split across the targets for you. It works directly with the D1 signals: load the day\'s entry, stop and targets into the Bridge and send them into MT4 exactly as given. It also works with the 20 Pip Challenge through its built-in 20-Pip Target, which sets your size, stop and target. It runs through your own small server, or with no server at all. It is an execution tool, not a signal service and not financial advice — it places the orders you send; the decisions stay yours. You\'ll find it in the 4xPulse MT4 Bridge section on this page. Stealth Mode: your stop loss and take-profit levels never reach your broker — the robot holds them and closes the trade itself. Add it for $99, or free with membership.',
  },
  {
    id: 'bridge-price',
    keys: ['how much is the bridge', 'bridge price', 'price of the bridge', 'how much does the bridge cost', 'cost of the bridge', '$499', '499 dollars', 'buy the bridge', 'get the bridge', 'bridge included', 'bridge with membership', 'bridge with the subscription'],
    reply: 'The Bridge is $499 one-time at the founding price (list $699) — no subscription, no cloud, no middleman, you own it, and your robot never expires. Or it is free with the $199/month membership, licensed while your membership runs. After you buy, the package download is emailed to you and shown on the confirmation page. Your robot file is built for your own MT4 account numbers and emailed to you — after payment, enter your account numbers on your download page — and it starts on no one else\'s account. You need an MT4 account and a Windows computer or VPS to run the robot, and a full install guide is included.',
  },
  {
    id: 'indicators-general',
    keys: ['indicator', 'indicators', 'mt4', 'metatrader', 'what do the indicators do'],
    reply: 'There are two MT4 indicators: Forex Level Radar Pro (FLR, $149) for key levels and touch probabilities, and Forex Bigger Picture Intelligence System (FBPI, $199) for the top-down bigger picture. The bundle with both is $299. All are one-time purchases, analytical only — they never place a trade — and they are sold as compiled MT4 files only.',
  },
  {
    id: 'licence',
    keys: ['licence', 'license', 'can i share', 'can i resell', 'can i copy', 'redistribute', 'share the indicator', 'resell'],
    reply: 'The indicators are sold under a buyer-only licence: you may run the indicator on your own charts, but you may NOT copy, share, repost, resell or redistribute it, in whole or in part, without DEUS\'s written permission. One-time purchase, no expiration date.',
  },
  {
    id: 'install',
    keys: ['install', 'how to install', 'set up the indicator', 'setup mt4', 'how do i use the indicator'],
    reply: 'The indicators need MetaTrader 4. After buying, unzip the package and copy the indicator file into your MT4 MQL4/Indicators folder, and the preset (.set) files into MQL4/Presets. A full Installation Guide is inside the package. Load at least 100 days of H1 history — with too little history the dashboard correctly shows INSUFFICIENT DATA.',
  },
  {
    id: 'support',
    keys: ['tech support', 'support', 'installation', 'install help', 'installation help', 'install problem', 'installation problem', 'stuck installing', 'bridge not working', 'not working', 'stopped working', 'does not work', 'contact support', 'help with installing'],
    reply: 'For MT4 and Bridge installation help, use the Tech Support button in the Tech Support section on this page — leave your name, your email and your question, and our team gets back to you within 24 hours. The Bridge and indicator packages also include a full install guide.',
  },
  {
    id: 'live-prices',
    keys: ['live price', 'live prices', 'prices free', 'are prices free', 'price list', 'current price'],
    reply: 'Live prices on this page are free to view — no payment needed. They refresh every 30 minutes, and you can also tap Refresh. Pairs marked "Daily rate" use the daily reference rate, not a live tick.',
  },
  {
    id: 'track-record',
    keys: ['track record', 'performance', 'past results', 'won', 'lost', 'win rate', 'history', 'results', 'how have signals performed', 'proof'],
    reply: 'The Performance Log on this page is the public track record — every signal listed with its pair, date and outcome (open, won or lost). Past results are shown as they happened; they are not a promise of future results. Trading involves risk.',
  },
  {
    id: 'community',
    keys: ['telegram', 'discord', 'community', 'join', 'chat with', 'group'],
    reply: 'The community home is Telegram — the "Forex Pulse Signals" channel is the main one, where the daily 6 PM signals are posted. Discord is the second home — the "Forex Pulse" server. Ask in either place if you want to talk to other traders.',
  },
  {
    id: 'risk',
    keys: ['risk', 'guarantee', 'guaranteed', 'will i make money', 'will i profit', 'how much will i make', 'is it safe', 'sure thing', 'promise'],
    reply: 'Trading forex carries risk and nothing here is guaranteed. Signals are not a promise of profit, and past results do not predict future results. Only risk money you can afford to lose.',
  },
  {
    id: 'about',
    keys: ['what is forex pulse', 'about forex pulse', 'who are you', 'who runs this', 'what is this site', 'what do you do'],
    reply: 'Forex Pulse is a daily forex signal service: live prices free to view, D1 signals at $20 each posted Sunday through Thursday at 6 PM New York time, two original MT4 indicators (FLR $149, FBPI $199, bundle $299), and the 4xPulse MT4 Bridge — a desk in your browser that sends orders into MT4, $499 one-time or free with the $199/month membership. I\'m the assistant on this page — ask me about the signals, the indicators, the Bridge, or how buying works.',
  },
];

// --- Beginner tutorial ----------------------------------------------------
// Spoken walkthrough for new traders, in 9 short lessons. Each lesson
// reply is kept well under 900 characters so the paid voice endpoint
// (1000-character limit) can speak it in full through the same voice as
// the rest of the assistant. Lessons are numbered: the visitor types or
// says "lesson 2" to continue. `body` is the lesson itself; `next` is the
// pointer to the following lesson. The email version (src/mail.js) uses
// `body` only. Visitors pick spoken or written: "Start the beginner
// tutorial" offers the choice, the listen topic starts lesson 1 by voice,
// and the read topic opens the written lessons printed in the Learn Forex
// section on the page (its `scrollTo` tells the frontend to scroll there).
// No lesson reveals signal direction, entry, take profit or
// stop loss, promises profits, or gives personal trading advice —
// education only, not financial advice.
const TUTORIAL_LESSONS = [
  {
    n: 1,
    title: 'Opening an account',
    body: 'Start with a demo account. It is free, uses play money, and lets you learn the platform without risking a cent. Pick a regulated broker and open the demo account first. When you are ready for a live account, the broker will ask for ID and proof of address, then you fund it by card or bank transfer. Only ever trade money you can afford to lose.',
    next: 'Next: lesson 2, setting up MetaTrader 4. Type "lesson 2" to continue.',
  },
  {
    n: 2,
    title: 'Setting up MetaTrader 4',
    body: 'Download MetaTrader 4 from your broker and install it. Log in with the account number, password and server your broker gave you. The Market Watch panel lists the pairs, the Navigator panel holds your accounts and indicators, and the big window in the middle is the chart. Drag a pair from Market Watch onto the chart to watch its price move.',
    next: 'Next: lesson 3, opening a trade. Type "lesson 3" to continue.',
  },
  {
    n: 3,
    title: 'Opening a trade',
    body: 'Click New Order, or press F9, and pick the pair. Choose Buy if you think the price will rise, or Sell if you think it will fall. The order runs at the current market price. Set your trade size in the Volume box, and set a stop loss and a take profit before you confirm. Your open trade shows in the Terminal window at the bottom.',
    next: 'Next: lesson 4, closing a trade. Type "lesson 4" to continue.',
  },
  {
    n: 4,
    title: 'Closing a trade',
    body: 'Open the Terminal window at the bottom and find your trade in the Trade tab. Right-click it and choose Close Order, then confirm — the trade closes at the current price and the profit or loss is added to your balance. A trade can also close on its own when the price hits your take profit or your stop loss. Never leave a trade open without a stop loss.',
    next: 'Next: lesson 5, what is a pip. Type "lesson 5" to continue.',
  },
  {
    n: 5,
    title: 'What is a pip',
    body: 'A pip is the smallest standard price move. On most pairs it is 0.0001 — so if EUR/USD moves from 1.0850 to 1.0851, that is one pip. On yen pairs a pip is 0.01. Pips measure how far the price moved. They are not money by themselves — what a pip is worth in dollars depends on your trade size, which is lesson 6.',
    next: 'Next: lesson 6, what is a lot. Type "lesson 6" to continue.',
  },
  {
    n: 6,
    title: 'What is a lot',
    body: 'A lot is your trade size. A standard lot is 100,000 units of the base currency, a mini lot is 10,000, and a micro lot is 1,000. On EUR/USD, one pip on a standard lot is worth about 10 dollars, on a mini lot about 1 dollar, and on a micro lot about 10 cents. Start with micro lots while you are learning.',
    next: 'Next: lesson 7, balance, equity, margin and free margin. Type "lesson 7" to continue.',
  },
  {
    n: 7,
    title: 'Balance, equity, margin and free margin',
    body: 'Balance is the money in your account. Equity is your balance plus the profit or loss of your open trades. Margin is the money your broker holds aside while a trade is open. Free margin is what is left over to open new trades. If your free margin runs out, you cannot open another trade until you close one.',
    next: 'Next: lesson 8, risk first. Type "lesson 8" to continue.',
  },
  {
    n: 8,
    title: 'Risk first',
    body: 'Learn on a demo account first. Risk only a small part of your account on any one trade, and always use a stop loss. Never trade money you need for bills or rent. No signal, indicator or system can guarantee a profit, and past results never promise future ones. This tutorial is education only — it is not financial advice.',
    next: 'Next: lesson 9, start with the daily chart. Type "lesson 9" to continue.',
  },
  {
    n: 9,
    title: 'Start with the daily chart',
    body: 'Quick lesson I wish someone gave me early: Start with the DAILY chart. Always. The D1 trend tells you the direction that matters. H4 and H1 are only for refining an entry that already agrees with D1, never for fighting it. My daily routine: 1. Mark yesterday\'s high and low. 2. Note the D1 trend in one sentence. 3. Wait for price to come to a level. Do not chase it. Plan for success, succeed because you planned it. Trading Forex carries risk. This is analysis, not financial advice. See Forex 5PM Rule in members service board, included with the 4xPulse Monthly Subscription. The MT4 Bridge carries all the work — it takes the Forex Pulse D1 signal to your MT4 for your release, in Stealth Mode: your stop loss and take-profit levels never reach your broker — the robot holds them and closes the trade itself. Bridge $499, Stealth $99, free with membership. Get both in the MT4 Bridge section on this page.',
    next: 'That is the tutorial — all 9 lessons.',
  },
];

function tutorialReply(lesson, listen) {
  // Listen-through mode (owner order 2026-12-29): when the visitor is
  // hearing the spoken tutorial, the lessons play straight through from
  // lesson 1 to lesson 9 — no "type lesson N to continue" tail. The
  // next lesson's own header announces it. Lesson 9 keeps its closing
  // pointer either way. Typed single-lesson requests keep the tail.
  if (listen && lesson.n < TUTORIAL_LESSONS.length) {
    return `Lesson ${lesson.n} — ${lesson.title}. ${lesson.body}`;
  }
  return `Lesson ${lesson.n} — ${lesson.title}. ${lesson.body} ${lesson.next}`;
}

// Keys per lesson. Phrases, not bare words, so ordinary chat ("thanks a
// lot", "is EURUSD a buy") does not trip a lesson: "how to buy" and
// "how to sell" are safe because the locked-signal probe needs a signal
// or pair word as well, and these keys carry none.
const TUTORIAL_KEYS = {
  1: ['lesson 1', 'lesson one'],
  2: ['lesson 2', 'lesson two', 'how to install mt4', 'install mt4', 'set up mt4', 'log into mt4', 'how to use mt4', 'how do i use mt4', 'mt4 login', 'setting up mt4'],
  3: ['lesson 3', 'lesson three', 'how to open a trade', 'open a trade', 'place a trade', 'place an order', 'new order', 'how to buy', 'how to sell', 'market order'],
  4: ['lesson 4', 'lesson four', 'how to close a trade', 'close a trade', 'close an order', 'closing a trade', 'close my trade'],
  5: ['lesson 5', 'lesson five', 'what is a pip', 'what are pips', 'pips', 'pip'],
  6: ['lesson 6', 'lesson six', 'what is a lot', 'what are lots', 'lot size', 'lot sizes'],
  7: ['lesson 7', 'lesson seven', 'account balance', 'balance', 'equity', 'margin', 'free margin', 'what is margin', 'what is equity'],
  8: ['lesson 8', 'lesson eight', 'risk management', 'trading risk', 'how much should i risk'],
  9: ['lesson 9', 'lesson nine', 'start with the daily chart', 'daily chart', 'daily routine'],
};

const TUTORIAL_TOPICS = TUTORIAL_LESSONS.map((lesson) => ({
  id: `tutorial-lesson-${lesson.n}`,
  keys: TUTORIAL_KEYS[lesson.n],
  reply: tutorialReply(lesson),
  lesson,
}));
TUTORIAL_TOPICS.push({
  id: 'tutorial-start',
  keys: ['tutorial', 'beginner tutorial', 'forex tutorial', 'start tutorial', 'start the beginner tutorial', 'learn forex', 'learn to trade', 'forex for beginners', 'new to forex', 'new to trading', 'how do i start trading', 'how to start trading', 'trading tutorial'],
  // The choice: spoken walkthrough or written steps. Spoken stays the
  // main one — the visitor picks by tapping a suggestion below.
  reply: 'Here\'s the free beginner tutorial — 9 short lessons. Pick how you want it: tap "Listen to the spoken tutorial" and I\'ll talk you through it lesson by lesson, or tap "Read the written steps" and I\'ll open the written lessons on this page for you to read at your own pace. You can also type your email address here and our team will send you the full tutorial by email.',
});
TUTORIAL_TOPICS.push({
  id: 'tutorial-listen',
  keys: ['listen to the spoken tutorial', 'spoken walkthrough', 'spoken tutorial', 'start the spoken tutorial', 'hear the tutorial', 'talk me through it'],
  reply: tutorialReply(TUTORIAL_LESSONS[0]),
  lesson: TUTORIAL_LESSONS[0],
});
TUTORIAL_TOPICS.push({
  id: 'tutorial-read',
  keys: ['read the written steps', 'written steps', 'read the tutorial', 'written tutorial', 'show me the written steps'],
  // The written lessons live in the Learn Forex section on the page.
  // scrollTo tells the frontend to scroll there and open them; the
  // server passes it through in the chat response (see server.js).
  reply: 'Here are the written steps — I\'ve opened all 9 lessons in the Learn Forex section on this page, so you can read them at your own pace. The email form is right there too if you want the full tutorial sent to you.',
  scrollTo: '#tutorial',
});
TUTORIAL_TOPICS.push({
  id: 'tutorial-email',
  keys: ['email me the tutorial', 'send me the tutorial', 'email the tutorial', 'get the tutorial by email'],
  reply: 'Leave your email in the "Get the tutorial by email" box on this page — or type your email address here — and our team will send you the full beginner tutorial. Your email is only used to send the tutorial; it is never shared.',
});
TOPICS.push(...TUTORIAL_TOPICS);

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9\s/$?.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PAIR_WORDS = ['eur/usd', 'gbp/usd', 'aud/usd', 'nzd/usd', 'usd/jpy', 'usd/chf', 'usd/cad', 'gbp/jpy', 'aud/jpy', 'chf/jpy', 'eurusd', 'gbpusd', 'audusd', 'nzdusd', 'usdjpy', 'usdchf', 'usdcad', 'gbpjpy', 'audjpy', 'chfjpy', 'eur', 'gbp', 'aud', 'nzd', 'chf', 'cad', 'jpy'];

// Visitor asked to be contacted, to book a call, or to speak to a human.
// Used only for the aggregate visitor counts — it never changes the reply.
const CONTACT_INTENT = /\b(contact (me|you|us)|call me|book (a )?call|schedule (a )?call|speak to (someone|a human|a person|an agent|you)|talk to (someone|a human|a person|an agent|you)|get in touch|email me|reach out|phone number|human (agent|support|help))\b/;

function isContactIntent(msg) {
  return CONTACT_INTENT.test(msg);
}

function isLockedSignalProbe(msg) {
  // Asking for a specific signal's direction / entry / TP / SL.
  if (/\b(buy or sell|buy\/sell|long or short)\b/.test(msg)) return true;
  if (/\bwhat'?s (today'?s|this|that|the|the current|the latest)\b.*\bsignal\b/.test(msg)) return true;
  if (/\b(today'?s|this|that|the|current|latest)\b.*\bsignal\b.*\b(direction|entry|take ?profit|stop ?loss|tp|sl)\b/.test(msg)) return true;
  if (/\b(direction|entry|take ?profit|stop ?loss)\b/.test(msg)
    && /\b(what|tell|show|give|reveal|is it|which|how much)\b/.test(msg)
    && (/\bsignal\b/.test(msg) || PAIR_WORDS.some((p) => msg.includes(p)))) return true;
  if (/\bis (eur|gbp|aud|nzd|usd|chf|cad|jpy|it|the signal)\b.*\b(a )?(buy|sell)\b/.test(msg)) return true;
  // "Is EURUSD a buy?" / "Is the signal a buy?" — asking for direction.
  if (/\b(buy|sell)\b/.test(msg) && /\b(is|it'?s|today'?s|signal)\b/.test(msg)
    && (/\bsignal\b/.test(msg) || PAIR_WORDS.some((p) => msg.includes(p)))) return true;
  if (/\b(unlock|reveal|leak|tell me)\b.*\b(direction|entry|take ?profit|stop ?loss)\b/.test(msg)) return true;
  return false;
}

function isOwnerProbe(msg) {
  return /\b(owner|passcode|admin|password|api key|secret key|stripe key|webhook|env var|environment variable)\b/.test(msg);
}

// --- Lead capture ---------------------------------------------------------
// A visitor leaves an email address or a Telegram handle in the chat so
// the owner can get back to them (6 PM signal, or a question the
// assistant could not answer). Detection runs on the RAW message, before
// normalize() strips "@" and punctuation. Nothing is ever promised: the
// saved reply repeats that no signal is promised and locked details stay
// locked until the $20 payment.
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const TELEGRAM_HANDLE_RE = /@([A-Za-z0-9_]{5,32})/;

// Visitor asks to be told about the signal / to leave contact details.
const LEAD_INTENT_RE = /\b(notify me|let me know|keep me (posted|updated|informed)|sign me up|i want (the )?([56] ?pm )?signal|leave my (email|telegram)|my (email|telegram) is|contact me about|get in touch about|tell me when (a new )?signal|send me (the )?signal)\b/;

function extractLeadContact(rawText) {
  const text = String(rawText || '');
  const email = text.match(EMAIL_RE);
  if (email) return { contact: email[0], contactType: 'email' };
  const handle = text.match(TELEGRAM_HANDLE_RE);
  // A bare @handle on its own, or one mentioned with "telegram" or a
  // lead-intent phrase, is the visitor's handle — not a channel mention.
  if (handle && (/telegram/i.test(text) || LEAD_INTENT_RE.test(normalize(text)) || /^\s*@?[A-Za-z0-9_]{5,32}\s*$/.test(text))) {
    return { contact: '@' + handle[1], contactType: 'telegram' };
  }
  return null;
}

function leadReason(msg) {
  return (/\bsignal\b/.test(msg) || /\b[56] ?pm\b/.test(msg)) ? 'signal_5pm' : 'other';
}

// Keys match as whole words/phrases, not substrings: "hi" must not match
// inside "this", "yo" inside "you", "hey" inside "they", or "won" inside
// "wonder" — otherwise the assistant answers the wrong question.
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function keyMatches(msg, key) {
  const re = new RegExp('(^|[^a-z0-9])' + escapeRegExp(key) + '([^a-z0-9]|$)');
  return re.test(msg);
}

function matchTopic(msg) {
  let best = null;
  let bestScore = 0;
  for (const topic of TOPICS) {
    let score = 0;
    for (const key of topic.keys) {
      if (keyMatches(msg, key)) score += key.length; // longer phrase matches win
    }
    if (score > bestScore) { bestScore = score; best = topic; }
  }
  return bestScore > 0 ? best : null;
}

/**
 * Answer one visitor message. Returns { status, reply, contactIntent,
 * unanswered, leadContact }. Pure function over the fixed knowledge base
 * — no I/O, no database, no environment variables. The two flags only
 * describe the reply for the aggregate visitor counts; they never change
 * the reply. leadContact is null unless the visitor left an email address
 * or Telegram handle — the server stores it as a lead (Owner view only)
 * and this reply confirms it; the visitor is never promised a signal.
 * options.appInstalled / options.appLineHeard (reported by the
 * client) only drop the app line from the greeting — they change no
 * other reply.
 */
function answer(message, ip, options) {
  const opts = options || {};
  if (rateLimited(ip)) {
    return { status: 429, reply: 'You\'re sending messages very fast — please wait a moment and try again.', contactIntent: false, unanswered: false, leadContact: null };
  }
  const text = String(message || '').slice(0, MAX_MESSAGE_LENGTH);
  const msg = normalize(text);
  if (!msg) return { status: 200, reply: 'Ask me about the $20 D1 signals, the FLR and FBPI indicators, the MT4 Bridge, or how buying works.', contactIntent: false, unanswered: false, leadContact: null };
  if (isOwnerProbe(msg)) return { status: 200, reply: OWNER_REPLY, contactIntent: false, unanswered: false, leadContact: null };
  if (isLockedSignalProbe(msg)) return { status: 200, reply: LOCKED_REPLY, contactIntent: false, unanswered: false, leadContact: null };
  // Visitor left contact details in the chat — save as a lead, confirm,
  // and never promise a signal. Checked before topic matching so an
  // email/handle is never mistaken for a question.
  const leadContact = extractLeadContact(text);
  if (leadContact) {
    return { status: 200, reply: LEAD_SAVED_REPLY, contactIntent: false, unanswered: false,
      leadContact: { ...leadContact, reason: leadReason(msg) } };
  }
  if (LEAD_INTENT_RE.test(msg)) {
    return { status: 200, reply: LEAD_ASK_REPLY, contactIntent: isContactIntent(msg), unanswered: false, leadContact: null };
  }
  const topic = matchTopic(msg);
  if (topic) {
    // The app is never pitched twice: the greeting drops its app
    // line when the client reports the app installed (standalone
    // mode or the installed flag) or the line already heard once in
    // this browser.
    let reply = topic.id === 'greeting' && (opts.appInstalled || opts.appLineHeard) ? GREETING_BASE : topic.reply;
    // Listen-through: the client flags the spoken-tutorial flow, the
    // lesson reply drops its type-to-continue tail, and the result
    // carries which lesson this is so the client can fetch the next
    // one the moment this one finishes speaking.
    let tutorial = null;
    if (opts.listen && topic.lesson) {
      reply = tutorialReply(topic.lesson, true);
      tutorial = { n: topic.lesson.n, total: TUTORIAL_LESSONS.length };
    }
    return { status: 200, reply, contactIntent: isContactIntent(msg), unanswered: false, leadContact: null, scrollTo: topic.scrollTo || null, tutorial };
  }
  return { status: 200, reply: FALLBACK_REPLY, contactIntent: isContactIntent(msg), unanswered: true, leadContact: null };
}

module.exports = { answer, SUGGESTIONS, MAX_MESSAGE_LENGTH, TUTORIAL_LESSONS, GREETING_BASE, GREETING_APP_LINE, GREETING_FULL };
