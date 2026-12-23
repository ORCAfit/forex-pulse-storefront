'use strict';
/**
 * The course product sold on the storefront (owner-approved package,
 * 2026-12-23): "20 Pips a Day — The 4xPulse D1 Method Course", $97
 * one-time, no expiration, no sales tax — same terms as the indicators.
 *
 * ONE package, two files, delivered together after payment through the
 * token-gated /course/:token routes in server.js, mirroring the
 * indicator download pattern:
 * - the course app — the self-contained offline HTML build (WORKS
 *   OFFLINE badge, its own Download button, check-offs save on the
 *   buyer's device only), baked in as data in src/course-app.js;
 * - the course book — the 14-page PDF, baked in as data in
 *   src/course-book.js.
 * Both files are baked into the code snapshot (the Challenge workbook
 * pattern), so they deploy with the code and have no public URL; the
 * download routes re-check the paid order on every hit.
 *
 * Education only: the course teaches a method. It includes no live
 * signals, no pair direction or levels, and no promise of results —
 * and it never names, describes or hints at the owner's own indicator
 * system, which is not part of this product and is never shared.
 */
const crypto = require('crypto');
const courseApp = require('./course-app');
const courseBook = require('./course-book');

const PRODUCT = {
  id: 'course',
  name: '20 Pips a Day — The 4xPulse D1 Method Course',
  priceCents: 9700,
  priceLabel: '$97',
};

// The two files one purchase delivers, in download-page order. `items`
// is the human-readable contents list shown on the download page and
// in the buyer email.
const FILES = [
  {
    key: 'app',
    filename: courseApp.DOWNLOAD_FILENAME,
    contentType: courseApp.CONTENT_TYPE,
    buffer: () => courseApp.appBuffer(),
    byteLength: courseApp.BYTE_LENGTH,
    sha256: courseApp.SHA256,
    items: [
      'The course app — all ten lessons with check-offs that save on your device',
      'Works offline: open the file in any browser, no connection needed',
    ],
  },
  {
    key: 'book',
    filename: courseBook.DOWNLOAD_FILENAME,
    contentType: courseBook.CONTENT_TYPE,
    buffer: () => courseBook.bookBuffer(),
    byteLength: courseBook.BYTE_LENGTH,
    sha256: courseBook.SHA256,
    items: [
      'The course book (PDF, 14 pages) — the same ten lessons in print form',
      'Read it anywhere, or print it and work through it on paper',
    ],
  },
];

function fileByKey(key) {
  return FILES.find((f) => f.key === key) || null;
}

// Package contents for the download page and the buyer email:
// [{ key, filename, items }]
function packageContents() {
  return FILES.map((f) => ({ key: f.key, filename: f.filename, items: f.items }));
}

// The package is available by construction (the files are baked into
// the code), but verify the baked data still decodes to exactly the
// approved bytes — a corrupted snapshot must stop checkout, never sell
// a package that cannot be delivered whole.
function isAvailable() {
  return FILES.every((f) => {
    try {
      const buf = f.buffer();
      return buf.length === f.byteLength
        && crypto.createHash('sha256').update(buf).digest('hex') === f.sha256;
    } catch (_) { return false; }
  });
}

module.exports = { PRODUCT, FILES, fileByKey, packageContents, isAvailable };
