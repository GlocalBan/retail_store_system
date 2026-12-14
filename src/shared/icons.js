/* RetailFlow Commercial Design System — Self-Contained Offline SVG Logomark, Line Icons, Empty Illustrations & Inline Charts */
'use strict';

const RF_SVG_PATHS = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>',
  cart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
  box: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 7.7 4.73a2 2 0 0 0 2 0L20.7 7"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/>',
  warehouse: '<path d="M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z"/><path d="M6 18h12"/><path d="M6 14h12"/><rect x="6" y="10" width="12" height="12"/>',
  truck: '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  return: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  chart: '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  branch: '<path d="M3 21h18"/><path d="M5 21V7l8-4v18"/><path d="M19 21V11l-6-4"/><path d="M9 9v.01"/><path d="M9 12v.01"/><path d="M9 15v.01"/><path d="M9 18v.01"/>',
  arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m2 12 8.58 3.91a2 2 0 0 0 1.66 0L21 12"/><path d="m2 17 8.58 3.91a2 2 0 0 0 1.66 0L21 17"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  cash: '<rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
  card: '<rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>',
  transfer: '<path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>',
  print: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/>',
  save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  menu: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 7v10"/><path d="M12 7v10"/><path d="M16 7v10"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  key: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r="1" fill="currentColor"/>',
  'collapse-left': '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>',
  'collapse-right': '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>',
  refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  calendar: '<rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  'file-text': '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
};

function rfIcon(name, cls = 'icon') {
  const inner = RF_SVG_PATHS[name] || RF_SVG_PATHS.box;
  return '<svg class="' + cls + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
}

function rfLogomark(size = 32) {
  return '<svg class="rf-brand-svg" width="' + size + '" height="' + size + '" viewBox="0 0 32 32" fill="none" aria-hidden="true">' +
    '<rect width="32" height="32" rx="9" fill="#0F766E"/>' +
    '<path d="M8.5 11.5L16 7.5L23.5 11.5V16.5L16 20.5L8.5 16.5V11.5Z" fill="#5EEAD4" fill-opacity="0.24" stroke="#CCFBF1" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<path d="M8.5 11.5L16 15.5L23.5 11.5" stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M16 15.5V20.5" stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round"/>' +
    '<path d="M10.5 22.8L16 25.5L21.5 22.8" stroke="#99F6E4" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';
}

function rfEmptyIllustration(variant = 'default') {
  const innerMap = {
    cart: '<rect x="16" y="18" width="48" height="44" rx="12" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5"/>' +
      '<path d="M27 32h26l-3 14H31l-4-14Z" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.75" stroke-linejoin="round"/>' +
      '<path d="M24 28h4l1 4" stroke="#0F766E" stroke-width="1.75" stroke-linecap="round"/>' +
      '<circle cx="34" cy="52" r="2.2" fill="#0F766E"/><circle cx="47" cy="52" r="2.2" fill="#0F766E"/>',
    search: '<rect x="16" y="16" width="48" height="48" rx="12" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5"/>' +
      '<circle cx="38" cy="38" r="10" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.75"/>' +
      '<path d="m45.5 45.5 6 6" stroke="#0F766E" stroke-width="2" stroke-linecap="round"/>' +
      '<path d="M35 38h6" stroke="#94A3B8" stroke-width="1.6" stroke-linecap="round"/>',
    check: '<rect x="16" y="16" width="48" height="48" rx="12" fill="#ECFDF5" stroke="#A7F3D0" stroke-width="1.5"/>' +
      '<circle cx="40" cy="40" r="12" fill="#FFFFFF" stroke="#047857" stroke-width="1.75"/>' +
      '<path d="m34.5 40.5 3.8 3.8 7.5-8" stroke="#047857" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    queue: '<rect x="16" y="18" width="48" height="44" rx="12" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5"/>' +
      '<rect x="24" y="28" width="32" height="6" rx="3" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.5"/>' +
      '<rect x="24" y="38" width="24" height="6" rx="3" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.5"/>' +
      '<rect x="24" y="48" width="16" height="4" rx="2" fill="#99F6E4"/>',
    default: '<rect x="16" y="16" width="48" height="48" rx="12" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5"/>' +
      '<path d="M29 33l11-6 11 6v14l-11 6-11-6V33Z" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.75" stroke-linejoin="round"/>' +
      '<path d="M29 33l11 6 11-6M40 39v14" stroke="#0F766E" stroke-width="1.5" stroke-linecap="round"/>',
  };
  const key = variant === 'cart' ? 'cart' : variant === 'search' ? 'search' : variant === 'check' ? 'check' : variant === 'clock' || variant === 'truck' ? 'queue' : 'default';
  return '<svg class="empty-illustration" width="72" height="72" viewBox="0 0 80 80" fill="none" aria-hidden="true">' + innerMap[key] + '</svg>';
}

function rfSparklineSvg(values = [], { width = 92, height = 26, stroke = '#0F766E', fill = 'rgba(15, 118, 110, 0.12)', ariaLabel = 'Xu hướng' } = {}) {
  const nums = (Array.isArray(values) ? values : []).map((v) => Number(v) || 0);
  if (nums.length < 2) return '';
  const max = Math.max(...nums, 1);
  const min = Math.min(...nums, 0);
  const span = Math.max(1, max - min);
  const pad = 3;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const pts = nums.map((v, i) => {
    const x = pad + (innerW * i) / (nums.length - 1);
    const y = pad + innerH - ((v - min) / span) * innerH;
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  const line = pts.map(([x, y]) => x + ',' + y).join(' ');
  const area = pad + ',' + (height - pad) + ' ' + line + ' ' + (width - pad) + ',' + (height - pad);
  const [lx, ly] = pts[pts.length - 1];
  return '<svg class="rf-sparkline" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + ariaLabel + '">' +
    '<polygon points="' + area + '" fill="' + fill + '"/>' +
    '<polyline points="' + line + '" fill="none" stroke="' + stroke + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="' + lx + '" cy="' + ly + '" r="2.3" fill="' + stroke + '"/>' +
    '</svg>';
}

let _rfBarClipCounter = 0;
function rfStackedBarSvg(segments = [], { height = 10, ariaLabel = 'Phân bổ tỷ trọng' } = {}) {
  const clean = (segments || []).filter((s) => Number(s.value) > 0);
  const total = clean.reduce((sum, s) => sum + Number(s.value), 0);
  if (total <= 0) {
    return '<svg class="rf-stacked-bar" width="100%" height="' + height + '" viewBox="0 0 100 ' + height + '" preserveAspectRatio="none" role="img" aria-label="' + ariaLabel + '">' +
      '<rect x="0" y="0" width="100" height="' + height + '" rx="5" fill="#E2E8F0"/></svg>';
  }
  const clipId = 'rf-bar-clip-' + (++_rfBarClipCounter);
  let cursor = 0;
  const rects = clean.map((s) => {
    const w = Math.max(1.5, (Number(s.value) / total) * 100);
    const clampedW = Math.min(w, Math.max(0, 100 - cursor));
    const rect = '<rect x="' + cursor.toFixed(2) + '" y="0" width="' + clampedW.toFixed(2) + '" height="' + height + '" fill="' + (s.color || '#0F766E') + '"/>';
    cursor += clampedW;
    return rect;
  });
  return '<svg class="rf-stacked-bar" width="100%" height="' + height + '" viewBox="0 0 100 ' + height + '" preserveAspectRatio="none" role="img" aria-label="' + ariaLabel + '">' +
    '<defs><clipPath id="' + clipId + '"><rect x="0" y="0" width="100" height="' + height + '" rx="5"/></clipPath></defs>' +
    '<g clip-path="url(#' + clipId + ')">' + rects.join('') + '</g></svg>';
}

function stripRawEmoji(text) {
  return String(text ?? '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
