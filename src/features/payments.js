/* M4 + Phase 2: Modal Thanh toán POS (BR-04 & BR-05) — Thanh toán 100% một lần (Tiền mặt / VietQR offline SVG / Thẻ). */
'use strict';

const POS_PAYMENT_METHODS = [
  ['CASH', 'Tiền mặt', 'cash'],
  ['VIETQR', 'Chuyển khoản / VietQR', 'transfer'],
  ['CARD', 'Thẻ ngân hàng', 'card'],
  ['SPLIT', 'Kết hợp phương thức', 'cash'],
];

function splitPaymentFields() {
  return `<div id="split-payment" class="stack">
    ${POS_PAYMENT_METHODS.slice(0, 3).map(([method, label], index) => `<section class="note" data-payment-leg="${method}">
      <label class="checkbox-inline"><input type="checkbox" data-leg-enable ${index < 2 ? 'checked' : ''}>${label}</label>
      <fieldset class="grid two" ${index < 2 ? '' : 'hidden disabled'}>
        ${field('Số tiền (₫)', `${method}-amount`, '', 'number', 'required min="1" step="1"')}
        ${method === 'CASH' ? field('Tiền khách đưa (₫)', 'split-cash-received', '', 'number', 'min="1" step="1"')
          : field('Mã tham chiếu giao dịch', `${method}-ref`, '', 'text', 'required minlength="3" maxlength="100"')}
      </fieldset>
    </section>`).join('')}
    <div class="between"><span>Số dư cần thanh toán</span><strong id="split-remaining" class="money" aria-live="polite"></strong></div>
    <div class="between"><span>Tiền thối lại</span><strong id="split-change" class="money"></strong></div>
    <div id="split-shift-warning" class="note red" hidden>Vui lòng mở ca trước khi nhận tiền mặt.</div>
    <label class="checkbox-inline"><input type="checkbox" name="receivedConfirm" required> Tôi xác nhận đã nhận đủ các khoản thanh toán.</label>
  </div>`;
}

function checkoutSplitPayments(form) {
  return [...form.querySelectorAll('[data-payment-leg]')].filter((row) => row.querySelector('[data-leg-enable]').checked)
    .map((row) => {
      const method = row.dataset.paymentLeg;
      const amount = Number(form.elements.namedItem(`${method}-amount`).value);
      return method === 'CASH'
        ? { method, amount, receivedAmount: Number(form.elements.namedItem('split-cash-received').value || amount) }
        : { method, amount, paymentRef: form.elements.namedItem(`${method}-ref`).value.trim() };
    });
}

function bindSplitPayment(form, total) {
  const update = () => {
    for (const row of form.querySelectorAll('[data-payment-leg]')) {
      const fields = row.querySelector('fieldset');
      fields.hidden = fields.disabled = !row.querySelector('[data-leg-enable]').checked;
    }
    const legs = checkoutSplitPayments(form);
    const cash = legs.find((leg) => leg.method === 'CASH');
    const remaining = total - legs.reduce((sum, leg) => sum + leg.amount, 0);
    const change = cash ? cash.receivedAmount - cash.amount : 0;
    const needsShift = Boolean(cash && !apiState.currentShift);
    $('#split-remaining').textContent = money(remaining);
    $('#split-change').textContent = money(Math.max(0, change));
    $('#split-shift-warning').hidden = !needsShift;
    form.querySelector('button[type="submit"]').disabled =
      remaining !== 0 || change < 0 || legs.length < 2 || legs.some((leg) => leg.amount <= 0) || needsShift;
  };
  form.querySelector('#split-payment').addEventListener('input', update);
  update();
}

const VIETQR_BANK_BINS = {
  vietcombank: '970436',
  vcb: '970436',
  vietinbank: '970415',
  ctg: '970415',
  bidv: '970418',
  agribank: '970405',
  techcombank: '970407',
  tcb: '970407',
  mbbank: '970422',
  mb: '970422',
  acb: '970416',
  vpbank: '970432',
  tpbank: '970423',
  sacombank: '970403',
  stb: '970403',
  hdbank: '970437',
  shb: '970443',
  vib: '970441',
  ocb: '970448',
  msb: '970426',
  eximbank: '970431',
  seabank: '970440',
  lpbank: '970449',
  namabank: '970428',
  abbank: '970425',
  bacabank: '970409',
  baovietbank: '970438',
  ncb: '970419',
  pgbank: '970430',
  vietcapitalbank: '970454',
  bvbank: '970454',
};

function _emvTlv(id, value) {
  const str = String(value ?? '');
  return `${id}${String(str.length).padStart(2, '0')}${str}`;
}

function _crc16CcittFalse(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i += 1) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function _resolveBankBin(bankName) {
  const raw = String(bankName || '').trim();
  if (/^\d{6}$/.test(raw)) return raw;
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [k, bin] of Object.entries(VIETQR_BANK_BINS)) {
    if (key.includes(k)) return bin;
  }
  return '970436'; // fallback Vietcombank BIN
}

function buildVietQrPayload({ bankName, accountNo, amount, addInfo }) {
  const bin = _resolveBankBin(bankName);
  const acc = String(accountNo || '0123456789').replace(/\s+/g, '');
  const amt = Math.max(0, Math.round(Number(amount || 0)));
  const info = String(addInfo || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 -]/g, '')
    .slice(0, 25);
  const beneficiary = _emvTlv('00', bin) + _emvTlv('01', acc);
  const merchantInfo = _emvTlv('00', 'A000000727') + _emvTlv('01', beneficiary) + _emvTlv('02', 'QRIBFTTA');
  const body =
    _emvTlv('00', '01') +
    _emvTlv('01', '12') +
    _emvTlv('38', merchantInfo) +
    _emvTlv('53', '704') +
    (amt > 0 ? _emvTlv('54', String(amt)) : '') +
    _emvTlv('58', 'VN') +
    (info ? _emvTlv('62', _emvTlv('08', info)) : '') +
    '6304';
  return body + _crc16CcittFalse(body);
}

/* Compact pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1..8) for offline VietQR SVG */
const _QR_SPEC_L = [
  null,
  [21, 19, 7, 1, 19, []],
  [25, 34, 10, 1, 34, [6, 18]],
  [29, 55, 15, 1, 55, [6, 22]],
  [33, 80, 20, 1, 80, [6, 26]],
  [37, 108, 26, 1, 108, [6, 30]],
  [41, 136, 18, 2, 68, [6, 34]],
  [45, 156, 20, 2, 78, [6, 22, 38]],
  [49, 194, 24, 2, 97, [6, 24, 42]],
];

const _GF_EXP = new Uint8Array(512);
const _GF_LOG = new Uint8Array(256);
(function initGf256() {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    _GF_EXP[i] = x;
    _GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) _GF_EXP[i] = _GF_EXP[i - 255];
})();

function _gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : _GF_EXP[_GF_LOG[a] + _GF_LOG[b]];
}

function _rsCompute(data, ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Array(gen.length + 1).fill(0);
    const factor = _GF_EXP[i];
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j];
      next[j + 1] ^= _gfMul(gen[j], factor);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j += 1) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) rem[j] ^= _gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function _qrFormatBits(mask) {
  // EC Level L = 01 (2 bits) + 3-bit mask
  const data = (1 << 3) | (mask & 7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function _qrVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i -= 1) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let version = 1;
  while (version < _QR_SPEC_L.length && bytes.length + 2 > _QR_SPEC_L[version][1]) {
    version += 1;
  }
  if (version >= _QR_SPEC_L.length) return null;

  const [size, dataCap, ecPerBlock, numBlocks, blockDataLen, alignPos] = _QR_SPEC_L[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // Versions 1..9 use 8-bit length
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx += 1;
  }

  const dataBytes = new Uint8Array(dataCap);
  for (let i = 0; i < dataCap; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b];
    dataBytes[i] = v;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < numBlocks; b += 1) {
    const slice = dataBytes.slice(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(_rsCompute(slice, ecPerBlock));
  }
  const codewords = [];
  for (let i = 0; i < blockDataLen; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) codewords.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) codewords.push(ecBlocks[b][i]);
  }

  const mat = Array.from({ length: size }, () => new Int8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mat[r][c] = v ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inside &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r0 + dr, c0 + dc, dark ? 1 : 0);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0 ? 1 : 0);
    setFunc(i, 6, i % 2 === 0 ? 1 : 0);
  }

  // Alignment patterns
  for (const ar of alignPos) {
    for (const ac of alignPos) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark ? 1 : 0);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  setFunc(size - 8, 8, 1);

  // Version info for >= 7
  if (version >= 7) {
    const vBits = _qrVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vBits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in zig-zag
  const bitStream = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b -= 1) bitStream.push((cw >> b) & 1);
  }
  let bi = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let c = col; c >= col - 1; c -= 1) {
        if (!isFunc[row][c]) {
          mat[row][c] = bi < bitStream.length ? bitStream[bi] : 0;
          bi += 1;
        }
      }
    }
    upward = !upward;
  }

  // Apply Mask 0 ((r + c) % 2 === 0) — deterministic & universally decodable
  const maskId = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunc[r][c] && (r + c) % 2 === 0) {
        mat[r][c] ^= 1;
      }
    }
  }

  // Write format info (ISO/IEC 18004: bit 14 MSB -> bit 0 LSB)
  const fmt = _qrFormatBits(maskId);
  const bitAt = (idx) => (fmt >> idx) & 1;
  // Copy 1 (top-left finder)
  for (let i = 0; i <= 5; i += 1) setFunc(8, i, bitAt(14 - i));
  setFunc(8, 7, bitAt(8));
  setFunc(8, 8, bitAt(7));
  setFunc(7, 8, bitAt(6));
  for (let i = 0; i <= 5; i += 1) setFunc(5 - i, 8, bitAt(5 - i));
  // Copy 2 (bottom-left & top-right finders)
  for (let i = 0; i < 7; i += 1) setFunc(size - 1 - i, 8, bitAt(14 - i));
  for (let i = 0; i < 8; i += 1) setFunc(8, size - 8 + i, bitAt(7 - i));

  return mat;
}

function renderVietQrSvg(payload, pixelSize = 180) {
  const mat = generateQrMatrix(payload);
  if (!mat) return '';
  const n = mat.length;
  const quiet = 3;
  const view = n + quiet * 2;
  const paths = [];
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (mat[r][c]) paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges" role="img" aria-label="Mã VietQR thanh toán" style="display:block;border:1px solid #e2e8f0;border-radius:10px;background:#fff"><rect width="${view}" height="${view}" fill="#ffffff"/><path d="${paths.join('')}" fill="#0f172a"/></svg>`;
}

function buildQuickCashDenominations(totalAmount) {
  const total = Math.max(0, Math.round(Number(totalAmount || 0)));
  const set = new Set();
  const standard = [50000, 100000, 200000, 500000, 1000000];
  for (const step of [10000, 50000, 100000, 200000, 500000]) {
    const rounded = Math.ceil(total / step) * step;
    if (rounded > total) set.add(rounded);
  }
  for (const n of standard) {
    if (n > total) set.add(n);
  }
  return Array.from(set)
    .sort((a, b) => a - b)
    .slice(0, 5);
}

function checkoutModal(method = 'CASH') {
  const normalizedMethod =
    method === 'cash' ? 'CASH' : method === 'transfer' ? 'VIETQR' : method === 'card' ? 'CARD' : method;
  if (!posCart.items.length) {
    throw new Error('Chọn tối thiểu 1 sản phẩm trước khi thanh toán.');
  }
  modalContext = { type: 'checkout', method: normalizedMethod };
  const t = computePosCartPricing();
  const totalQty = posCart.items.reduce((s, i) => s + i.qty, 0);
  const cfg = store.data.settings || {};
  const suggestedRef = `VQR${Date.now().toString().slice(-6)}`;
  const requiresShift = !apiState.currentShift && normalizedMethod === 'CASH';
  const softShiftHint = !apiState.currentShift && ['VIETQR', 'CARD'].includes(normalizedMethod);
  const quickAmounts = buildQuickCashDenominations(t.totalAmount);
  const vietQrPayload =
    normalizedMethod === 'VIETQR'
      ? buildVietQrPayload({
          bankName: cfg.bank || 'Vietcombank',
          accountNo: cfg.bankAccount || '0123456789',
          amount: t.totalAmount,
          addInfo: suggestedRef,
        })
      : '';
  const vietQrSvg = vietQrPayload ? renderVietQrSvg(vietQrPayload, 168) : '';

  showModal(
    'Thanh toán hóa đơn POS · 100% một lần (BR-05)',
    `<form id="checkout-form">
      <div class="modal-content">
        ${
          requiresShift
            ? `<div class="note red mb12" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                <span><strong>Chưa mở ca bán hàng:</strong> Giao dịch Tiền mặt (CASH) bắt buộc mở ca thu ngân để đối soát két tiền (F-05C).</span>
                ${store.hasPermission('SHIFT_MANAGE') ? action('shift-open', 'Mở ca ngay', 'clock', 'small primary') : ''}
              </div>`
            : softShiftHint
              ? `<div class="note yellow mb12" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                  <span><strong>Gợi ý:</strong> Bạn chưa mở ca bán hàng — đơn thanh toán không tiền mặt vẫn được phép tạo nhưng sẽ không gắn vào báo cáo ca.</span>
                  ${store.hasPermission('SHIFT_MANAGE') ? action('shift-open', 'Mở ca', 'clock', 'small') : ''}
                </div>`
              : ''
        }
        <div class="payment-breakdown" style="background:#f8fafc;padding:12px 14px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:12px;font-size:12.5px;display:flex;flex-direction:column;gap:6px">
          <div class="between"><span class="muted">1. Tạm tính (${number(totalQty)} sản phẩm)</span><span class="money">${money(t.subtotal)}</span></div>
          ${
            t.invoiceDiscount > 0
              ? `<div class="between positive"><span>2. Giảm giá hóa đơn (${e(t.discountLabel || '')})</span><span class="money">−${money(t.invoiceDiscount)}</span></div>`
              : ''
          }
          ${
            t.pointsDiscount > 0
              ? `<div class="between positive"><span>2b. Quy đổi điểm (${number(t.redeemPoints)}đ · trước VAT)</span><span class="money">−${money(t.pointsDiscount)}</span></div>`
              : ''
          }
          <div class="between"><span class="muted">3. Tiền sau giảm</span><span class="money">${money(t.afterDiscount)}</span></div>
          ${taxBreakdownRows(t.taxBreakdown)}
          ${t.activeCustomer && t.loyaltyEnabled ? `<div class="between"><span class="muted">Điểm tích lũy sau thanh toán</span><strong class="positive">+${number(t.pointsEarned)} điểm</strong></div>` : ''}
        </div>
        <div class="payment-total">5. TỔNG THANH TOÁN ĐỦ 100%<b>${money(t.totalAmount)}</b></div>
        <div class="payment-methods">
          ${POS_PAYMENT_METHODS.map(
            ([key, label, ico]) =>
              `<button type="button" data-action="payment-method" data-method="${key}" class="${normalizedMethod === key ? 'active' : ''}">${icon(ico)}${label}</button>`,
          ).join('')}
        </div>
        <input type="hidden" name="paymentMethod" value="${normalizedMethod}">
        ${
          normalizedMethod === 'CASH'
            ? `<div class="stack">
                ${field('Tiền khách đưa (₫) (*)', 'cashReceived', t.totalAmount, 'number', 'id="cash-input" required min="0" step="1"')}
                <div class="cash-quick">
                  ${action('quick-cash-amount', 'Đúng số tiền', '', 'small primary', `data-amount="${t.totalAmount}"`)}
                  ${quickAmounts
                    .map((n) => action('quick-cash-amount', number(n), '', 'small', `data-amount="${n}"`))
                    .join('')}
                </div>
                <div id="cash-warning" class="mt8" style="display:none"></div>
                <div class="between">
                  <span class="muted">Tiền thối lại cho khách</span>
                  <strong id="cash-change" class="positive money">0 ₫</strong>
                </div>
                <details>
                  <summary class="sub" style="cursor:pointer">Bàn phím số nhanh</summary>
                  <div class="numpad mt16">
                    ${['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫']
                      .map((n) => `<button type="button" data-action="numpad" data-key="${n}" aria-label="${n === '⌫' ? 'Xóa một chữ số' : n === 'C' ? 'Xóa toàn bộ tiền khách đưa' : 'Nhập số ' + n}">${n}</button>`)
                      .join('')}
                  </div>
                </details>
              </div>`
            : normalizedMethod === 'SPLIT' ? splitPaymentFields() : `<div class="stack">
                ${
                  normalizedMethod === 'VIETQR'
                    ? `<div class="note" style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">
                        ${vietQrSvg ? `<div style="flex:0 0 auto">${vietQrSvg}</div>` : ''}
                        <div style="flex:1 1 200px">
                          <strong>Quét mã VietQR chuẩn EMVCo (tạo nội bộ offline):</strong><br>
                          Ngân hàng: <strong>${e(cfg.bank || 'Vietcombank')}</strong> · STK: <strong>${e(cfg.bankAccount || '0123456789')}</strong><br>
                          Chủ TK: <strong>${e(cfg.bankOwner || 'CUA HANG RETAILFLOW')}</strong><br>
                          Số tiền: <strong>${money(t.totalAmount)}</strong> · Nội dung: <code>${suggestedRef}</code>
                        </div>
                      </div>`
                    : '<div class="note">Quẹt thẻ tại máy POS ngân hàng, sau đó nhập mã giao dịch / số phê duyệt trên biên lai.</div>'
                }
                ${field('Mã tham chiếu giao dịch (*)', 'paymentRef', normalizedMethod === 'VIETQR' ? suggestedRef : '', 'text', 'required minlength="3" maxlength="100" placeholder="Nhập mã giao dịch VietQR / thẻ…"')}
                <label class="check-label">
                  <input type="checkbox" name="confirmed" required>
                  <span>Tôi xác nhận cửa hàng đã nhận đủ 100% số tiền <strong>${money(t.totalAmount)}</strong>.</span>
                </label>
              </div>`
        }
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn teal" type="submit" ${requiresShift ? 'disabled' : ''}>${icon('check')}Xác nhận thanh toán ${money(t.totalAmount)}</button>
      </div>
    </form>`,
  );
  if (normalizedMethod === 'CASH') updateCash();
  if (normalizedMethod === 'SPLIT') bindSplitPayment($('#checkout-form'), t.totalAmount);
}

function updateCash() {
  const input = $('#cash-input');
  if (!input) return;
  const t = computePosCartPricing();
  const received = Number(input.value) || 0;
  const warning = $('#cash-warning');
  const submitBtn = $('#checkout-form button[type="submit"]');
  const changeEl = $('#cash-change');
  const requiresShift = !apiState.currentShift;

  if (received < t.totalAmount) {
    const shortage = t.totalAmount - received;
    if (warning) {
      warning.style.display = 'block';
      warning.innerHTML = `<span class="badge red">Tiền khách đưa chưa đủ — Còn thiếu ${money(shortage)} (Cửa hàng chỉ nhận thanh toán đủ 100%, không bán chịu)</span>`;
    }
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.title = `Tiền khách đưa còn thiếu ${money(shortage)}`;
    }
    if (changeEl) changeEl.textContent = '0 ₫';
  } else {
    if (warning) {
      warning.style.display = 'none';
      warning.innerHTML = '';
    }
    if (submitBtn) {
      submitBtn.disabled = requiresShift;
      submitBtn.title = requiresShift ? 'Vui lòng mở ca bán hàng trước khi thanh toán.' : '';
    }
    if (changeEl) changeEl.textContent = money(received - t.totalAmount);
  }
}
