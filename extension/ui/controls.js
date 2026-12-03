// Small helpers for the shared controls in base.css.

// CSS can't read a range input's value, so the filled part of each slider is
// painted from a --fill custom property kept in step with the value.
export function paintRange(el) {
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const pct = max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0;
  el.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
}

export function paintRanges(root = document) {
  for (const el of root.querySelectorAll('input[type="range"]')) paintRange(el);
}

document.addEventListener(
  'input',
  (e) => {
    if (e.target instanceof HTMLInputElement && e.target.type === 'range') paintRange(e.target);
  },
  true,
);

