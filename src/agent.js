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
const FALLBACK_REPLY = 'I don\'t have an answer for that here — I only know what is on this page. The Forex Signals, MT4 Indicators and Performance Log sections cover the signals, the indicators and the track record, or you can ask in the Telegram or Discord community. If you\'d like our team to get back to you shortly — for example if you have a question about the 5 PM signal update — just leave your email address or Telegram handle here.';
const LEAD_ASK_REPLY = 'Sure — type your email address or Telegram handle here (for example @yourname) and I\'ll pass it to our team, who will get back to you shortly. Your contact is only used for that reply — it is never shared. No signal is promised here: a signal\'s direction, entry, take profit and stop loss stay locked until it is bought for $20.';
const LEAD_SAVED_REPLY = 'Thanks — I\'ve passed that to our team, who will get back to you shortly. No signal is promised here: a signal\'s direction, entry, take profit and stop loss stay locked until it is bought for $20.';

const SUGGESTIONS = [
  'How much is a signal?',
  'What is a D1 signal?',
  'How do I unlock a signal?',
  'What is FLR?',
  'What is FBPI?',
  'What is the bundle?',
];

const TOPICS = [
  {
    id: 'greeting',
    keys: ['hello', 'hi', 'hey', 'good morning', 'good afternoon', 'good evening', 'yo'],
    reply: 'Hi, I\'m your Forex Pulse Assistant. Forex Pulse offers real-time forex signals across all major pairs, live prices and daily D1 signals, $20 per signal.',
  },
  {
    id: 'thanks',
    keys: ['thank', 'thanks', 'thx'],
    reply: 'You\'re welcome. Anything else about the signals or indicators?',
  },
  {
    id: 'what-is-d1',
    keys: ['what is a d1', 'what is d1', 'what is a signal', 'how do signals work', 'what are signals', 'd1 signal', 'daily signal', 'what does d1 mean'],
    reply: 'A D1 signal is one signal per pair, posted for purchase once a day, Sunday through Thursday at 5:00 PM New York time. It gives a direction, an entry price, a take profit and a stop loss, and all entries on the H4, H1, M30 and M15 timeframes must be made in the D1 signal trend. When a pair flashes with a NEW badge, that is a new signal for that pair, available for purchase. The direction and levels stay locked until the signal is bought for $20.',
  },
  {
    id: 'signal-price',
    keys: ['how much is a signal', 'how much does a signal cost', 'signal price', 'price of a signal', '$20', '20 dollars', '20 usd', 'cost of a signal', 'how much are signals'],
    reply: 'Each signal costs $20, one-time, no sales tax. The price is the same for every pair. Pay by card through secure Stripe Checkout and the signal unlocks automatically.',
  },
  {
    id: 'buy-unlock',
    keys: ['how do i buy', 'how to buy', 'how do i unlock', 'how to unlock', 'unlock a signal', 'unlocking', 'unlock work', 'how does the unlock', 'unlock', 'buy a signal', 'checkout', 'how do i pay', 'how to pay', 'payment', 'pay with card', 'buy now'],
    reply: 'To buy a signal, tap "Signal available — $20" on the pair in the Forex Signals section, enter your name and email, and pay $20 by card through secure Stripe Checkout. The signal unlocks automatically after payment and the details are emailed to you. You also get a link on the confirmation page that you can save and come back to.',
  },
  {
    id: 'when-posted',
    keys: ['when are signals posted', 'what time are signals', 'when is the signal', 'signal time', '5 pm', '5pm', 'posted today', 'new signal today', 'when do signals come out'],
    reply: 'Signals are posted Sunday through Thursday at 5:00 PM New York time. A pair with a new signal today flashes with a NEW badge on this page — that flashing badge means a new signal is available for purchase — and the signal stays available until it is closed. There are no signals on Friday or Saturday. Want to be told when a new signal posts? Leave your email address or Telegram handle here and our team will get back to you shortly.',
  },
  {
    id: 'which-pairs',
    keys: ['which pairs', 'what pairs', 'which pair', 'what pair has', 'pairs available', 'pairs do you cover', 'how many pairs'],
    reply: 'The signals cover the 15 pairs listed in the Live prices section on this page. The Forex Signals section shows which pairs have a signal available today.',
  },
  {
    id: 'flr',
    keys: ['flr', 'level radar', 'forex level radar'],
    reply: 'Forex Level Radar Pro (FLR) is a one-time $149 MT4 analytical indicator that puts the key levels that matter on one dashboard, with session context, touch probabilities, and a scoreboard. It never places a trade. You get the compiled MT4 file (.ex4), 3 presets, documents and sample data.',
  },
  {
    id: 'fbpi',
    keys: ['fbpi', 'bigger picture'],
    reply: 'Forex Bigger Picture Intelligence System (FBPI) is an MT4 indicator, $199 one-time. It is a 23-layer top-down framework that answers whether the bigger picture is worth trading at all, and in which direction it points — FBPI for direction, FLR for the level. It is analytical only and never places a trade. You get the compiled MT4 file (.ex4), 3 presets, documents and sample data.',
  },
  {
    id: 'bundle',
    keys: ['bundle', 'both indicators', 'both together', 'save $49', 'save 49'],
    reply: 'The bundle is both indicators together — FLR and FBPI — for $299 one-time, which saves $49 compared with buying them separately ($149 + $199). One payment, both downloads, licensed for your own use only.',
  },
  {
    id: 'indicators-general',
    keys: ['indicator', 'indicators', 'mt4', 'metatrader', 'what do the indicators do'],
    reply: 'There are two MT4 indicators: Forex Level Radar Pro (FLR, $149) for key levels and touch probabilities, and Forex Bigger Picture Intelligence System (FBPI, $199) for the top-down bigger picture. The bundle with both is $299. All are one-time purchases, analytical only — they never place a trade — and they are sold as compiled MT4 files (.ex4) only.',
  },
  {
    id: 'licence',
    keys: ['licence', 'license', 'can i share', 'can i resell', 'can i copy', 'redistribute', 'share the indicator', 'resell'],
    reply: 'The indicators are sold under a buyer-only licence: you may run the indicator on your own charts, but you may NOT copy, share, repost, resell or redistribute it, in whole or in part, without DEUS\'s written permission. One-time purchase, no expiration date.',
  },
  {
    id: 'install',
    keys: ['install', 'how to install', 'set up the indicator', 'setup mt4', 'how do i use the indicator'],
    reply: 'The indicators need MetaTrader 4. After buying, unzip the package and copy the .ex4 file into your MT4 MQL4/Indicators folder, and the preset (.set) files into MQL4/Presets. A full Installation Guide is inside the package. Load at least 100 days of H1 history — with too little history the dashboard correctly shows INSUFFICIENT DATA.',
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
    reply: 'The community home is Telegram — the "Forex Pulse Signals" channel is the main one, where the daily 5 PM signals are posted. Discord is the second home — the "Forex Pulse" server. Ask in either place if you want to talk to other traders.',
  },
  {
    id: 'risk',
    keys: ['risk', 'guarantee', 'guaranteed', 'will i make money', 'will i profit', 'how much will i make', 'is it safe', 'sure thing', 'promise'],
    reply: 'Trading forex carries risk and nothing here is guaranteed. Signals are not a promise of profit, and past results do not predict future results. Only risk money you can afford to lose.',
  },
  {
    id: 'about',
    keys: ['what is forex pulse', 'about forex pulse', 'who are you', 'who runs this', 'what is this site', 'what do you do'],
    reply: 'Forex Pulse is a daily forex signal service: live prices free to view, D1 signals at $20 each posted Sunday through Thursday at 5 PM New York time, and two original MT4 indicators (FLR $149, FBPI $199, bundle $299). I\'m the assistant on this page — ask me about the signals, the indicators, or how buying works.',
  },
];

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
// the owner can get back to them (5 PM signal, or a question the
// assistant could not answer). Detection runs on the RAW message, before
// normalize() strips "@" and punctuation. Nothing is ever promised: the
// saved reply repeats that no signal is promised and locked details stay
// locked until the $20 payment.
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const TELEGRAM_HANDLE_RE = /@([A-Za-z0-9_]{5,32})/;

// Visitor asks to be told about the signal / to leave contact details.
const LEAD_INTENT_RE = /\b(notify me|let me know|keep me (posted|updated|informed)|sign me up|i want (the )?(5 ?pm )?signal|leave my (email|telegram)|my (email|telegram) is|contact me about|get in touch about|tell me when (a new )?signal|send me (the )?signal)\b/;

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
  return (/\bsignal\b/.test(msg) || /\b5 ?pm\b/.test(msg)) ? 'signal_5pm' : 'other';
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
 */
function answer(message, ip) {
  if (rateLimited(ip)) {
    return { status: 429, reply: 'You\'re sending messages very fast — please wait a moment and try again.', contactIntent: false, unanswered: false, leadContact: null };
  }
  const text = String(message || '').slice(0, MAX_MESSAGE_LENGTH);
  const msg = normalize(text);
  if (!msg) return { status: 200, reply: 'Ask me about the $20 D1 signals, the FLR and FBPI indicators, or how buying works.', contactIntent: false, unanswered: false, leadContact: null };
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
  if (topic) return { status: 200, reply: topic.reply, contactIntent: isContactIntent(msg), unanswered: false, leadContact: null };
  return { status: 200, reply: FALLBACK_REPLY, contactIntent: isContactIntent(msg), unanswered: true, leadContact: null };
}

module.exports = { answer, SUGGESTIONS, MAX_MESSAGE_LENGTH };
