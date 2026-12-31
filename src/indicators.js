'use strict';
/**
 * MT4 indicator products sold on the storefront.
 * One-time purchase, no expiration, no sales tax — same terms as the
 * $20 signals.
 *
 * Each product downloads as a ZIP PACKAGE, not a bare .ex4 file. The zip
 * holds the compiled .ex4 plus the documents, presets, sample data and
 * install guide the page's "Includes" line promises (see PACKAGING.md
 * for the exact layout and build commands).
 *
 * ONLY the compiled .ex4 is ever sold or served, inside its zip. The
 * .mq4 source is never placed in downloads/ and no route serves it —
 * the build script refuses to package any .mq4 file.
 *
 * The .ex4 files do not exist yet — Demetrius compiles them in MetaEditor
 * (F7) from the _V .mq4 files on his laptop; the zips are then built
 * from the .ex4 files and placed in downloads/ (see PACKAGING.md and
 * downloads/README.md). A product can only be bought when its ZIP is
 * present: the buy button stays disabled ("Coming soon") until then,
 * and the checkout API refuses to start a session, so nobody can pay
 * for a package that cannot be delivered.
 */
const fs = require('fs');
const path = require('path');
const cheatSheet = require('./cheat-sheet');

const DOWNLOADS_DIR = path.join(__dirname, '..', 'downloads');

const PRODUCTS = {
  flr: {
    id: 'flr',
    name: 'Forex Level Radar Pro',
    code: 'FLR-MT4-001',
    priceCents: 14900,
    priceLabel: '$149',
    // The zip package this purchase downloads.
    file: 'Forex_Level_Radar_Pro.zip',
    // The compiled indicator inside the zip.
    ex4File: 'Forex_Level_Radar_Pro_V.ex4',
    // Human-readable package contents, shown on the download page and
    // in the buyer email.
    contents: [
      'Forex_Level_Radar_Pro — the compiled MT4 indicator',
      '8 documents, including the Installation Guide and User Manual',
      '3 presets: Standard, Conservative, Aggressive (.set files)',
      'Sample_Scoreboard.csv + Sample_Scoreboard.README.md',
    ],
  },
  fbpi: {
    id: 'fbpi',
    name: 'Forex Bigger Picture Intelligence System',
    code: 'FBPI-MT4-001',
    priceCents: 19900,
    priceLabel: '$199',
    file: 'FBPI_Main_SingleFile.zip',
    ex4File: 'FBPI_Main_SingleFile_V.ex4',
    contents: [
      'FBPI_Main_SingleFile — the compiled MT4 indicator (single-file build)',
      '11 documents, including the Installation Guide and User Manual',
      '3 presets: Standard, Conservative, Aggressive (.set files)',
      'Sample_Scoreboard.csv + Sample_Historical_Statistics.csv',
    ],
  },
  bundle: {
    id: 'bundle',
    name: 'Bundle — Both Indicators',
    code: 'FLR-MT4-001 + FBPI-MT4-001',
    priceCents: 29900,
    priceLabel: '$299',
    saveLabel: 'Save $49',
    // A bundle delivers both single-indicator zip packages.
    files: ['Forex_Level_Radar_Pro.zip', 'FBPI_Main_SingleFile.zip'],
  },
  bridge: {
    id: 'bridge',
    name: '4xPulse MT4 Bridge',
    code: 'BRIDGE-MT4-001',
    priceCents: 49900,
    priceLabel: '$499',
    // The customer package: dashboard, server program, requirements and
    // the install guide. The buyer's account-locked robot file (.ex4) is
    // compiled per buyer and emailed separately — it is never in a zip.
    file: '4xPulse_MT4_Bridge.zip',
    contents: [
      '4xPulse Trade Bridge dashboard — the browser desk (sessions, news, world clocks, 22 markets)',
      'The bridge server program + requirements file',
      'Customer install guide (PDF) — setup, the D1 Starter and the 20-Pip Target',
      'Your account-locked robot file (.ex4) is built for your own MT4 account numbers and emailed to you — enter your account numbers on your download page after checkout',
    ],
  },
  stealth: {
    id: 'stealth',
    name: 'Stealth Mode — Bridge Add-On',
    code: 'STEALTH-MT4-001',
    priceCents: 9900,
    priceLabel: '$99',
    // No package file: this add-on delivers nothing downloadable. The
    // deliverable is the buyer's Stealth token, minted on their Bridge
    // download page (they enter their MT4 account number and the token
    // is created there). file stays null so no download route can ever
    // serve anything for this product, and productDownloads() below
    // returns no packages for it.
    file: null,
    contents: [
      'Stealth Mode activation for one Bridge licence (up to three MT4 account numbers)',
      'Your Stealth token is created on your Bridge download page — enter your MT4 account number there after payment',
    ],
  },
};

// The single-indicator products, in display order.
const SINGLE_PRODUCTS = ['flr', 'fbpi'];

// Every package a purchase of this product delivers: [{ productId, filename }]
function productDownloads(product) {
  if (product.id === 'bundle') {
    return [
      { productId: 'flr', filename: PRODUCTS.flr.file },
      { productId: 'fbpi', filename: PRODUCTS.fbpi.file },
    ];
  }
  // A product with no package file (the Stealth add-on) delivers no
  // downloads — its deliverable is a token minted on a web page.
  if (!product.file) return [];
  return [{ productId: product.id, filename: product.file }];
}

// Every package a purchase delivers, with its contents listed for the
// download page and the buyer email: [{ productId, filename, items }]
// The bundle also delivers the FLR - FBPI Cheat Sheet (owner order
// 2026-12-31): a baked-in file, not a zip, appended here so the
// download page and the buyer email list it beside the two zips. It is
// served only to bundle orders, by the /download/:token/cheatsheet
// route in server.js.
function packageContents(product) {
  const out = productDownloads(product).map((d) => ({
    productId: d.productId,
    filename: d.filename,
    items: PRODUCTS[d.productId].contents,
  }));
  if (product.id === 'bundle') {
    out.push({
      productId: 'cheatsheet',
      filename: cheatSheet.DOWNLOAD_FILENAME,
      items: [
        'FLR - FBPI Cheat Sheet — the session system: Asian sets the range, London trades the Asian range, New York trades the London range',
        'Works offline: open the file in any browser, no connection needed',
      ],
    });
  }
  return out;
}

function filePresent(filename) {
  try {
    return fs.statSync(path.join(DOWNLOADS_DIR, filename)).isFile();
  } catch (_) { return false; }
}

// Buyable only when every package the purchase delivers exists on disk.
// The bundle must also be able to deliver the baked-in Cheat Sheet
// whole, so its data integrity is part of bundle availability.
function isAvailable(product) {
  if (!productDownloads(product).every((d) => filePresent(d.filename))) return false;
  if (product.id === 'bundle') return cheatSheet.isAvailable();
  return true;
}

function availability() {
  const out = {};
  for (const [id, p] of Object.entries(PRODUCTS)) out[id] = isAvailable(p);
  return out;
}

// Whitelisted download: a single-indicator product id -> absolute path of
// its zip package, or null if the package is not present. Never serves a
// path supplied by a request — only these exact names, only from
// downloads/. Bundles download per indicator (see productDownloads),
// one zip per indicator, not a single combined file.
function downloadPath(productId) {
  const p = PRODUCTS[productId];
  if (!p || !p.file) return null;
  return filePresent(p.file) ? path.join(DOWNLOADS_DIR, p.file) : null;
}

module.exports = {
  PRODUCTS, SINGLE_PRODUCTS, DOWNLOADS_DIR,
  productFiles: productDownloads, productDownloads, packageContents,
  filePresent, isAvailable, availability, downloadPath,
  cheatSheet,
};
