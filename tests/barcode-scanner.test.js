'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../server.js');
const ZXing = require('../assets/vendor/zxing.min.js');

const ROOT_DIR = path.resolve(__dirname, '..');

function encodeEan13Bits(code13) {
  const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
  const R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
  const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  const digits = String(code13).split('').map(Number);
  const pattern = PARITY[digits[0]];
  let bits = '101';
  for (let i = 1; i <= 6; i++) bits += (pattern[i - 1] === 'L' ? L : G)[digits[i]];
  bits += '01010';
  for (let i = 7; i <= 12; i++) bits += R[digits[i]];
  return bits + '101';
}

test('SCAN-01: Offline ZXing vendor bundle, scanner script, and <dialog id="scanner-modal"> are wired cleanly', async () => {
  const zxingPath = path.join(ROOT_DIR, 'assets/vendor/zxing.min.js');
  assert.ok(fs.existsSync(zxingPath), 'assets/vendor/zxing.min.js must exist offline');

  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(indexHtml, /src\/shared\/scanner\.js/);
  assert.match(indexHtml, /<dialog\s+id="scanner-modal"/);

  const scannerJs = fs.readFileSync(path.join(ROOT_DIR, 'src/shared/scanner.js'), 'utf8');
  assert.match(scannerJs, /assets\/vendor\/zxing\.min\.js/);

  const server = createServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/assets/vendor/zxing.min.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=86400');

    const scRes = await fetch(`http://127.0.0.1:${port}/src/shared/scanner.js`);
    assert.equal(scRes.status, 200);
  } finally {
    await new Promise((resolve) =>
      server.close(() => {
        server.db.close();
        resolve();
      }),
    );
  }
});

test('SCAN-02: Offline ZXing decodes real 1D EAN-13 bars & 2D QR codes, and UI scan hooks exist across all 4 modules', (t) => {
  // ZXing reports intermediate reader failures before the QR decoder succeeds.
  // Preserve the diagnostic and line numbers without exposing the checkout root.
  const warn = console.warn.bind(console);
  t.mock.method(console, 'warn', (...args) => {
    warn(require('node:util').format(...args).replaceAll(ROOT_DIR + path.sep, ''));
  });
  const server = createServer({ dbPath: ':memory:' });
  try {
    const prod = server.db
      .prepare("SELECT sku, barcode FROM products WHERE status = 'DangKinhDoanh' AND length(barcode) = 13 LIMIT 1")
      .get();
    assert.ok(prod && /^\d{13}$/.test(prod.barcode));

    const reader = new ZXing.MultiFormatReader();
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
      ZXing.BarcodeFormat.EAN_13,
      ZXing.BarcodeFormat.QR_CODE,
    ]);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    reader.setHints(hints);

    // 1. Real 1D EAN-13 linear barcode decode
    const bits = encodeEan13Bits(prod.barcode);
    const modW = 3;
    const padX = 24;
    const imgW = bits.length * modW + padX * 2;
    const imgH = 90;
    const eanLum = new Uint8ClampedArray(imgW * imgH).fill(255);
    for (let y = 10; y < imgH - 10; y++) {
      for (let i = 0; i < bits.length; i++) {
        if (bits[i] === '1') {
          for (let dx = 0; dx < modW; dx++) eanLum[y * imgW + padX + i * modW + dx] = 0;
        }
      }
    }
    const eanDecoded = reader
      .decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.RGBLuminanceSource(eanLum, imgW, imgH))))
      .getText();
    reader.reset();
    assert.equal(eanDecoded, prod.barcode);

    // 2. Real 2D QR_CODE decode
    const writer = new ZXing.MultiFormatWriter();
    const matrix = writer.encode(prod.sku, ZXing.BarcodeFormat.QR_CODE, 220, 220, new Map());
    const qw = matrix.getWidth();
    const qh = matrix.getHeight();
    const qrLum = new Uint8ClampedArray(qw * qh);
    for (let y = 0; y < qh; y++) {
      for (let x = 0; x < qw; x++) {
        qrLum[y * qw + x] = matrix.get(x, y) ? 0 : 255;
      }
    }
    const qrDecoded = reader
      .decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.RGBLuminanceSource(qrLum, qw, qh))))
      .getText();
    reader.reset();
    assert.equal(qrDecoded, prod.sku);

    const productsJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/products.js'), 'utf8');
    const inventoryJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/inventory.js'), 'utf8');
    const purchasesJs = fs.readFileSync(path.join(ROOT_DIR, 'src/features/purchases.js'), 'utf8');
    assert.match(productsJs, /action\('product-scan-search'/);
    assert.match(productsJs, /action\('product-scan-barcode'/);
    assert.match(inventoryJs, /action\('inventory-scan-search'/);
    assert.match(inventoryJs, /action\('audit-count-scan'/);
    assert.match(inventoryJs, /action\('audit-quick-scan'/);
    assert.match(purchasesJs, /action\('grn-scan'/);
    assert.match(purchasesJs, /action\('purchase-scan'/);
  } finally {
    server.db.close();
  }
});
