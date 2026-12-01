const trim = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1)).replace(/\.0$/, '');

/** Paise as a short rupee amount in Indian units: ₹950, ₹12.5K, ₹3.4L, ₹1.2Cr. */
export function compactInr(paise: number): string {
  const r = Math.abs(paise) / 100;
  const sign = paise < 0 ? '-' : '';
  // Thresholds sit just below the unit so 99,999 reads ₹1L, not ₹100K.
  if (r >= 9_999_500) return `${sign}₹${trim(r / 10_000_000)}Cr`;
  if (r >= 99_950) return `${sign}₹${trim(r / 100_000)}L`;
  if (r >= 1_000) return `${sign}₹${trim(r / 1_000)}K`;
  return `${sign}₹${Math.round(r)}`;
}

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

/** Paise as whole rupees with Indian grouping: ₹1,50,000. */
export function wholeInr(paise: number): string {
  return inr.format(Math.round(paise / 100));
}

/** Change against an earlier period, e.g. "+12%"; null when there is nothing to compare. */
export function change(now: number, before: number): string | null {
  if (before === 0) return now === 0 ? null : 'New';
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return 'No change';
  return pct > 999 ? '+999%' : `${pct > 0 ? '+' : ''}${pct}%`;
}

/** A tiny line for a stat tile, in a 100 × 28 box. */
export function sparkline(values: number[]): string {
  if (values.length < 2) return '';
  const max = Math.max(...values, 1);
  return `M${values
    .map(
      (v, i) =>
        `${((i / (values.length - 1)) * 100).toFixed(1)},${(26 - (v / max) * 24).toFixed(1)}`,
    )
    .join('L')}`;
}
