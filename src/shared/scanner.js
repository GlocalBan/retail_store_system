/* Shared Multi-Screen Offline Barcode Scanner (<dialog id="scanner-modal">).
 * Supports native BarcodeDetector + offline ZXing fallback (camera & image upload) + USB HID + Enter. */
'use strict';

let __barcodeCameraStream = null;
let __barcodeScanRaf = null;
let __barcodeLastHit = { code: '', ts: 0 };
let __scannerCtx = null;
let __scannerFacingMode = 'environment';
let __scannerAudioCtx = null;
let __scannerHistory = [];
let __zxingLoadPromise = null;

function ensureZxingLoaded() {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if (window.ZXing && typeof window.ZXing.MultiFormatReader === 'function') {
    return Promise.resolve(true);
  }
  if (__zxingLoadPromise) return __zxingLoadPromise;
  __zxingLoadPromise = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'assets/vendor/zxing.min.js';
    s.async = true;
    s.onload = () => resolve(Boolean(window.ZXing && typeof window.ZXing.MultiFormatReader === 'function'));
    s.onerror = () => {
      __zxingLoadPromise = null;
      resolve(false);
    };
    document.head.appendChild(s);
  });
  return __zxingLoadPromise;
}

function playScanBeep(ok = true) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!__scannerAudioCtx) __scannerAudioCtx = new AudioCtx();
    if (__scannerAudioCtx.state === 'suspended') {
      __scannerAudioCtx.resume().catch(() => {});
    }
    const osc = __scannerAudioCtx.createOscillator();
    const gain = __scannerAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = ok ? 1046.5 : 240;
    gain.gain.setValueAtTime(ok ? 0.08 : 0.09, __scannerAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, __scannerAudioCtx.currentTime + (ok ? 0.09 : 0.16));
    osc.connect(gain);
    gain.connect(__scannerAudioCtx.destination);
    osc.start();
    osc.stop(__scannerAudioCtx.currentTime + (ok ? 0.09 : 0.16));
  } catch {
    // Ignore audio restrictions in headless/autoplay contexts
  }
}

function findProductByScanCode(rawCode, { activeOnly = false } = {}) {
  const code = String(rawCode || '').trim().toLowerCase();
  if (!code) return null;
  return (
    (apiState.products || []).find(
      (item) =>
        (!activeOnly || item.status === 'DangKinhDoanh') &&
        (String(item.barcode || '').trim().toLowerCase() === code ||
          String(item.sku || '').trim().toLowerCase() === code ||
          String(item.id || '').trim().toLowerCase() === code || findPackByScanCode(item, code)),
    ) || null
  );
}

function findPackByScanCode(product, rawCode) {
  const code = String(rawCode || '').trim().toLowerCase();
  return code ? product?.productUnits?.find((unit) => unit.active && !unit.isBase && unit.barcode?.toLowerCase() === code) : null;
}

function flashScannedRow(rowEl) {
  if (!rowEl || typeof rowEl.scrollIntoView !== 'function') return;
  try {
    rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch {
    rowEl.scrollIntoView();
  }
  rowEl.classList.remove('scan-row-hit');
  void rowEl.offsetWidth;
  rowEl.classList.add('scan-row-hit');
  setTimeout(() => rowEl.classList.remove('scan-row-hit'), 1500);
}

function createZxingReader() {
  if (typeof window === 'undefined' || !window.ZXing || typeof window.ZXing.MultiFormatReader !== 'function') {
    return null;
  }
  const Z = window.ZXing;
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [
    Z.BarcodeFormat.EAN_13,
    Z.BarcodeFormat.EAN_8,
    Z.BarcodeFormat.CODE_128,
    Z.BarcodeFormat.CODE_39,
    Z.BarcodeFormat.UPC_A,
    Z.BarcodeFormat.UPC_E,
    Z.BarcodeFormat.QR_CODE,
    Z.BarcodeFormat.ITF,
  ]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  const reader = new Z.MultiFormatReader();
  reader.setHints(hints);
  return reader;
}

function decodeCanvasWithZxing(canvas, reader) {
  if (!canvas || !reader || !window.ZXing) return '';
  const Z = window.ZXing;
  const source = new Z.HTMLCanvasElementLuminanceSource(canvas);
  const attempts = [
    () => new Z.BinaryBitmap(new Z.HybridBinarizer(source)),
    () => new Z.BinaryBitmap(new Z.GlobalHistogramBinarizer(source)),
    () => new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.InvertedLuminanceSource(source))),
  ];
  for (const buildBitmap of attempts) {
    try {
      const result = reader.decode(buildBitmap());
      const text = String(result?.getText?.() || result?.text || '').trim();
      if (text) return text;
    } catch {
      // Try next binarizer
    } finally {
      try {
        reader.reset();
      } catch {}
    }
  }
  return '';
}

function drawSourceToCanvas(src, srcW, srcH, { padding = 0, maxSide = 960 } = {}) {
  const scale = Math.min(1, maxSide / Math.max(1, srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w + padding * 2;
  canvas.height = h + padding * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(src, padding, padding, w, h);
  return canvas;
}

function renderScannerHistory() {
  const host = $('#scanner-history');
  if (!host) return;
  if (!__scannerCtx?.continuous || !__scannerHistory.length) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = `<div class="scanner-history-list">${__scannerHistory
    .slice(0, 5)
    .map(
      (item) => `<div class="scanner-history-item ${item.ok ? 'ok' : 'err'}">
        <span><code>${e(item.code)}</code> · ${e(item.message)}</span>
        <small>${e(item.time)}</small>
      </div>`,
    )
    .join('')}</div>`;
}

function setScannerStatus(html, cls = '') {
  const el = $('#barcode-camera-status');
  if (!el) return;
  el.innerHTML = `<div class="note ${cls}">${html}</div>`;
}

function stopBarcodeCamera() {
  if (__barcodeScanRaf) {
    cancelAnimationFrame(__barcodeScanRaf);
    __barcodeScanRaf = null;
  }
  if (__barcodeCameraStream) {
    try {
      __barcodeCameraStream.getTracks().forEach((tr) => tr.stop());
    } catch {
      // ignore
    }
    __barcodeCameraStream = null;
  }
  const stage = $('#barcode-camera-stage');
  if (stage) stage.style.display = 'none';
  const startBtn = $('[data-action="scan-camera-start"]');
  const stopBtn = $('[data-action="scan-camera-stop"]');
  const switchBtn = $('[data-action="scan-camera-switch"]');
  if (startBtn) startBtn.style.display = '';
  if (stopBtn) stopBtn.style.display = 'none';
  if (switchBtn) switchBtn.style.display = 'none';
}

function closeBarcodeScanner() {
  stopBarcodeCamera();
  const dlg = $('#scanner-modal');
  if (dlg?.open) dlg.close();
  if (dlg) dlg.innerHTML = '';
  __scannerCtx = null;
  __scannerHistory = [];
}

function processScannedBarcode(rawCode, source = 'manual') {
  const code = String(rawCode || '').trim();
  if (!code) {
    playScanBeep(false);
    setScannerStatus('Vui lòng nhập hoặc quét mã vạch hợp lệ.', 'yellow');
    return false;
  }
  const now = Date.now();
  if (source === 'camera' && code === __barcodeLastHit.code && now - __barcodeLastHit.ts < 1500) {
    return false;
  }
  __barcodeLastHit = { code, ts: now };

  const codeInput = $('#scan-form input[name="code"]');
  const formErr = $('#scan-form #form-error');
  if (formErr) formErr.textContent = '';

  let outcome = { ok: false, message: 'Chưa cấu hình xử lý mã vạch.' };
  try {
    if (__scannerCtx && typeof __scannerCtx.onScan === 'function') {
      const res = __scannerCtx.onScan(code);
      outcome = res && typeof res === 'object' ? { ok: res.ok !== false, message: res.message || `Đã xử lý mã ${code}.` } : { ok: true, message: `Đã xử lý mã ${code}.` };
    }
  } catch (err) {
    outcome = { ok: false, message: err?.message || `Không xử lý được mã "${code}".` };
  }

  const timeLabel = new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(new Date());

  __scannerHistory.unshift({ code, ok: outcome.ok, message: outcome.message, time: timeLabel });
  __scannerHistory = __scannerHistory.slice(0, 5);
  renderScannerHistory();

  if (outcome.ok) {
    playScanBeep(true);
    notify(outcome.message);
    if (!__scannerCtx?.continuous) {
      closeBarcodeScanner();
      return true;
    }
    if (codeInput) {
      codeInput.value = '';
      if (source !== 'camera') codeInput.focus();
    }
    setScannerStatus(
      `<strong>Quét thành công:</strong> ${e(outcome.message)} — Đưa mã tiếp theo vào hoặc bấm <strong>Đóng</strong>.`,
      'green',
    );
    return true;
  }

  playScanBeep(false);
  if (codeInput && source === 'camera') codeInput.value = code;
  if (formErr && source === 'manual') formErr.textContent = outcome.message;
  setScannerStatus(`<strong>Chưa khớp:</strong> ${e(outcome.message)}`, 'yellow');
  notify(outcome.message, true);
  return false;
}

async function decodeBarcodeFromImageFile(file) {
  if (!file) return;
  setScannerStatus('Đang giải mã mã vạch từ hình ảnh…');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Không thể đọc tệp hình ảnh đã chọn.'));
      el.src = url;
    });

    let decoded = '';
    if (typeof window.BarcodeDetector === 'function') {
      try {
        const detector = new window.BarcodeDetector({
          formats: ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'qr_code'],
        });
        const hits = await detector.detect(img);
        if (hits && hits.length > 0) decoded = String(hits[0].rawValue || '').trim();
      } catch {
        // Fall through to ZXing
      }
    }

    if (!decoded) {
      await ensureZxingLoaded();
      const reader = createZxingReader();
      if (reader) {
        const canvas = drawSourceToCanvas(img, img.naturalWidth || img.width, img.naturalHeight || img.height, {
          padding: 20,
          maxSide: 1200,
        });
        decoded = decodeCanvasWithZxing(canvas, reader);
      }
    }

    if (!decoded) {
      playScanBeep(false);
      setScannerStatus(
        'Không nhận diện được mã vạch nào trong ảnh. Thử chụp rõ nét, đủ sáng và chừa viền trắng quanh mã vạch.',
        'yellow',
      );
      return;
    }
    processScannedBarcode(decoded, 'image');
  } catch (err) {
    playScanBeep(false);
    setScannerStatus(e(err?.message || 'Lỗi đọc ảnh mã vạch.'), 'red');
  } finally {
    URL.revokeObjectURL(url);
    const fi = $('#scanner-file-input');
    if (fi) fi.value = '';
  }
}

async function startBarcodeCamera() {
  const stage = $('#barcode-camera-stage');
  const video = $('#barcode-camera-video');
  const startBtn = $('[data-action="scan-camera-start"]');
  const stopBtn = $('[data-action="scan-camera-stop"]');
  const switchBtn = $('[data-action="scan-camera-switch"]');
  if (!video || !stage) return;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    setScannerStatus(
      'Trình duyệt hoặc kết nối hiện tại không hỗ trợ truy cập Camera. Hãy dùng máy quét USB, tải ảnh mã vạch hoặc gõ mã trực tiếp.',
      'yellow',
    );
    return;
  }

  try {
    stopBarcodeCamera();
    setScannerStatus('Đang khởi động Camera… Vui lòng cho phép quyền truy cập camera nếu trình duyệt hỏi.');
    __barcodeCameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: __scannerFacingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = __barcodeCameraStream;
    await video.play();
    stage.style.display = 'flex';
    if (startBtn) startBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = '';
    if (switchBtn) switchBtn.style.display = '';

    const nativeDetector =
      typeof window.BarcodeDetector === 'function'
        ? new window.BarcodeDetector({
            formats: ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'qr_code'],
          })
        : null;
    if (!nativeDetector) {
      await ensureZxingLoaded();
    }
    const zxingReader = !nativeDetector ? createZxingReader() : null;

    if (!nativeDetector && !zxingReader) {
      setScannerStatus(
        'Camera đã bật nhưng thiếu bộ giải mã trình duyệt và thư viện ZXing. Vui lòng nhập mã hoặc dùng máy quét USB.',
        'yellow',
      );
      return;
    }

    setScannerStatus(
      `Camera đang quét trực tiếp (${nativeDetector ? 'BarcodeDetector' : 'ZXing Offline'})… Đưa mã vạch vào khung xanh.`,
      'green',
    );

    let lastZxingTs = 0;
    const scanLoop = async (ts) => {
      if (!__barcodeCameraStream || !video || video.readyState < 2) {
        if (__barcodeCameraStream) __barcodeScanRaf = requestAnimationFrame(scanLoop);
        return;
      }
      try {
        let raw = '';
        if (nativeDetector) {
          const codes = await nativeDetector.detect(video);
          if (codes && codes.length > 0) raw = String(codes[0].rawValue || '').trim();
        } else if (zxingReader && ts - lastZxingTs >= 180) {
          lastZxingTs = ts;
          const vw = video.videoWidth || 640;
          const vh = video.videoHeight || 480;
          const canvas = drawSourceToCanvas(video, vw, vh, { padding: 0, maxSide: 720 });
          raw = decodeCanvasWithZxing(canvas, zxingReader);
        }
        if (raw) {
          processScannedBarcode(raw, 'camera');
        }
      } catch {
        // Ignore transient decode frame errors
      }
      if (__barcodeCameraStream) {
        __barcodeScanRaf = requestAnimationFrame(scanLoop);
      }
    };
    __barcodeScanRaf = requestAnimationFrame(scanLoop);
  } catch (err) {
    stopBarcodeCamera();
    setScannerStatus(
      `Không thể mở Camera (${e(err?.message || 'Bị từ chối quyền hoặc không có thiết bị camera')}). Bạn vẫn có thể dùng <strong>Quét từ ảnh</strong>, máy quét USB hoặc gõ mã trực tiếp.`,
      'red',
    );
  }
}

function openBarcodeScanner(options = {}) {
  const dlg = $('#scanner-modal');
  if (!dlg) return;
  stopBarcodeCamera();
  __barcodeLastHit = { code: '', ts: 0 };
  __scannerHistory = [];
  __scannerCtx = {
    continuous: Boolean(options.continuous),
    onScan: options.onScan,
  };
  ensureZxingLoaded().catch(() => {});

  const title = options.title || 'Quét mã vạch (Camera / Ảnh / USB)';
  const placeholder = options.placeholder || 'VD: 8934588012228 hoặc SP001';
  const submitLabel = options.submitLabel || 'Xác nhận mã';
  const subtitle =
    options.subtitle ||
    (__scannerCtx.continuous
      ? 'Chế độ quét liên tục: mỗi lần quét sẽ tự cập nhật và sẵn sàng cho mã tiếp theo.'
      : 'Quét 1 mã xong hộp thoại sẽ tự đóng.');

  dlg.className = '';
  dlg.style.width = '540px';
  dlg.style.maxWidth = 'calc(100vw - 28px)';
  dlg.innerHTML = `<div class="modal-header">
      <h2 id="scanner-modal-title">${e(title)}</h2>
      ${ib('close-scanner-modal', 'close', 'Đóng máy quét')}
    </div>
    <form id="scan-form">
      <div class="modal-content stack">
        ${field('Mã vạch (Barcode) hoặc SKU (*)', 'code', '', 'text', `required autofocus autocomplete="off" placeholder="${e(placeholder)}"`)}
        <div class="row gap8 wrap">
          <button type="button" class="btn teal small" data-action="scan-camera-start">${icon('scan')}Bật Camera quét mã</button>
          <button type="button" class="btn small" data-action="scan-camera-switch" style="display:none">${icon('return')}Đổi Camera</button>
          <button type="button" class="btn danger small" data-action="scan-camera-stop" style="display:none">${icon('close')}Tắt Camera</button>
          <button type="button" class="btn small" data-action="scan-upload-trigger">${icon('upload')}Quét từ ảnh</button>
          <input type="file" id="scanner-file-input" accept="image/*" hidden>
        </div>
        <div id="barcode-camera-stage" class="scanner-stage" style="display:none">
          <video id="barcode-camera-video" playsinline muted></video>
          <div class="scanner-reticle"></div>
        </div>
        <div id="barcode-camera-status"><div class="note">${e(subtitle)}</div></div>
        <div id="scanner-history"></div>
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-scanner-modal', 'Đóng')}
        <button class="btn primary" type="submit">${icon('check')}${e(submitLabel)}</button>
      </div>
    </form>`;
  hydrateIcons();
  if (!dlg.open) dlg.showModal();
  setTimeout(() => {
    $('#scan-form input[name="code"]')?.focus();
  }, 30);
}

function submitActiveScannerForm(rawCode) {
  processScannedBarcode(rawCode, 'manual');
}
