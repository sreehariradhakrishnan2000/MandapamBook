import { describe, expect, it } from 'vitest';
import { addMonths, dashboardWindow } from '../../src/modules/reports/admin-dashboard.js';

describe('dashboard window', () => {
  it('covers 30 days ending today, and the 30 before', () => {
    const w = dashboardWindow('30d', '2026-12-01');
    expect(w).toMatchObject({
      from: '2026-11-02',
      to: '2026-12-01',
      prevFrom: '2026-10-03',
      prevTo: '2026-11-01',
    });
    expect(w.buckets).toHaveLength(30);
    expect(w.buckets.at(-1)).toEqual({ from: '2026-12-01', to: '2026-12-01' });
  });

  it('covers 13 whole weeks', () => {
    const w = dashboardWindow('90d', '2026-12-01');
    expect(w.buckets).toHaveLength(13);
    expect(w.buckets[0]?.from).toBe(w.from);
    expect(w.buckets.at(-1)).toEqual({ from: '2026-11-25', to: '2026-12-01' });
  });

  it('covers 12 calendar months, the last one so far', () => {
    const w = dashboardWindow('12m', '2026-12-01');
    expect(w.buckets[0]).toEqual({ from: '2026-01-01', to: '2026-01-31' });
    expect(w.buckets[1]).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(w.buckets.at(-1)).toEqual({ from: '2026-12-01', to: '2026-12-01' });
    // Compared with the same stretch a year earlier, not a whole extra month.
    expect([w.prevFrom, w.prevTo]).toEqual(['2025-01-01', '2025-12-01']);
  });

  it('keeps to the end of short months', () => {
    expect(addMonths('2028-02-29', -12)).toBe('2027-02-28');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
  });
});
