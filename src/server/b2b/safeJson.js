'use strict';

// JSON.parse constructs own data properties. Sanitize before passing to application code.
function safeJson(text) {
  const value = JSON.parse(text);
  function visit(node, depth) {
    if (!node || typeof node !== 'object') return;
    if (depth > 64) throw new RangeError('JSON depth exceeded');
    for (const key of Object.keys(node)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') delete node[key];
      else visit(node[key], depth + 1);
    }
  }
  visit(value, 1);
  return value;
}

module.exports = { safeJson };
