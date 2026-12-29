// ── WorkDesk progress ────────────────────────────────────────────────────
// The pie and the dotted number. In a file of its own so that a browser still
// holding yesterday's js/ui.js can load today's pages.

import { esc } from './ui.js';

// ── progress: a pie, and the number that heads a page ─────────────────────
export function pieHTML(pct, size = 62) {
  const r = size / 2, p = Math.max(0, Math.min(100, pct || 0)), a = 2 * Math.PI * p / 100;
  const x = (r + r * Math.sin(a)).toFixed(2), y = (r - r * Math.cos(a)).toFixed(2);
  const part = p >= 100 ? `<circle class="b" cx="${r}" cy="${r}" r="${r}"/>`
    : p > 0 ? `<path class="b" d="M${r} ${r}V0A${r} ${r} 0 ${p > 50 ? 1 : 0} 1 ${x} ${y}Z"/>` : '';
  return `<svg class="wd-pie" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="${Math.round(p)} percent"><circle class="a" cx="${r}" cy="${r}" r="${r}"/>${part}</svg>`;
}
// big: the dotted number, digits and "/" only (the font has nothing else) · nums: [[7, 'Left'], …]
export function heroHTML(big, pct, nums = [], label = '') {
  return `<div class="wd-hero"><div class="wd-dots" role="img" aria-label="${esc(label || big)}">${esc(big)}</div>${pct == null ? '' : pieHTML(pct)}</div>`
    + (nums.length ? `<div class="wd-nums">${nums.map(([n, l]) => `<span><b>${n}</b>${l}</span>`).join('')}</div>` : '');
}
