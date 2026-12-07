'use strict';

(function initRetailPricing(root) {
  function prorate(total, weights) {
    const amount = Math.max(0, Math.round(total));
    const values = weights.map((weight) => Math.max(0, Math.round(weight)));
    const sum = values.reduce((current, weight) => current + weight, 0);
    if (!sum) return values.map(() => 0);
    const shares = values.map((weight) => Number(BigInt(amount) * BigInt(weight) / BigInt(sum)));
    let remaining = amount - shares.reduce((current, share) => current + share, 0);
    for (let i = shares.length - 1; i >= 0 && remaining > 0; i -= 1) {
      if (!values[i]) continue;
      const capacity = amount <= sum ? values[i] - shares[i] : remaining;
      const extra = Math.min(remaining, capacity);
      shares[i] += extra;
      remaining -= extra;
    }
    return shares;
  }

  function taxClass(value, defaultRate) {
    if (value === 'KCT') return { taxCategory: 'KCT', taxRate: null };
    return { taxCategory: 'TAXABLE', taxRate: Number(value ?? defaultRate) };
  }

  function bucketKey(line) {
    return line.taxCategory === 'KCT' ? 'KCT' : String(line.taxRate);
  }

  function summarizeTax(lines) {
    const buckets = new Map();
    for (const line of lines) {
      const key = bucketKey(line);
      if (!buckets.has(key)) {
        buckets.set(key, { taxRate: line.taxRate, taxCategory: line.taxCategory, taxableAmount: 0, taxAmount: 0 });
      }
      const bucket = buckets.get(key);
      bucket.taxableAmount += line.taxableAmount;
      bucket.taxAmount += line.taxAmount;
    }
    return [...buckets.values()].sort((a, b) => (a.taxRate ?? Infinity) - (b.taxRate ?? Infinity));
  }

  function computeLines({ bases, promoWeights, invoiceDiscount, pointsDiscount, rates, defaultRate }) {
    const promotions = prorate(invoiceDiscount, promoWeights);
    const afterPromos = bases.map((base, index) => base - promotions[index]);
    const points = prorate(pointsDiscount, afterPromos);
    const buckets = new Map();
    const lines = afterPromos.map((base, index) => {
      const line = {
        ...taxClass(rates[index], defaultRate),
        promoDiscount: promotions[index],
        preTaxLineTotal: base - points[index],
        taxableAmount: base - points[index],
      };
      const key = bucketKey(line);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(line);
      return line;
    });
    for (const items of buckets.values()) {
      const total = items.reduce((sum, line) => sum + line.taxableAmount, 0);
      const tax = Math.round((total * (items[0].taxRate ?? 0)) / 100);
      const allocated = prorate(tax, items.map((line) => line.taxableAmount));
      items.forEach((line, index) => {
        line.taxAmount = allocated[index];
        line.paidLineTotal = line.taxableAmount + line.taxAmount;
      });
    }
    const taxAmount = lines.reduce((sum, line) => sum + line.taxAmount, 0);
    const totalAmount = lines.reduce((sum, line) => sum + line.paidLineTotal, 0);
    return { lines, taxAmount, totalAmount, taxBreakdown: summarizeTax(lines) };
  }

  const api = { computeLines, summarizeTax };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RetailPricing = api;
})(globalThis);
