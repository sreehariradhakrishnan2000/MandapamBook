import { sql, type SQL } from 'drizzle-orm';
import type {
  AdminDashboard,
  DashboardBucket,
  DashboardRange,
  DashboardTotals,
  PlatformDashboard,
} from '@mandapambook/shared';
import type { Db } from '../../db/client.js';
import { todayInIst } from '../../lib/time.js';

const n = (v: unknown) => Number(v ?? 0);
type Row = Record<string, unknown>;

// ------------------------------------------------------------------ calendar

const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const toIso = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(iso: string, days: number): string {
  const d = toDate(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toIso(d);
}

/** Same day `months` away, or that month's last day (31 Mar minus 1 month is 28/29 Feb). */
export function addMonths(iso: string, months: number): string {
  const d = toDate(iso);
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d.getUTCDate(), last));
  return toIso(first);
}

export interface DashboardWindow {
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  buckets: { from: string; to: string }[];
}

/** 30 days, 13 weeks or 12 calendar months ending today, and the equal period before. */
export function dashboardWindow(range: DashboardRange, today: string): DashboardWindow {
  if (range === '12m') {
    const from = addMonths(`${today.slice(0, 7)}-01`, -11);
    const buckets = Array.from({ length: 12 }, (_, i) => {
      const start = addMonths(from, i);
      const end = addDays(addMonths(start, 1), -1);
      return { from: start, to: end < today ? end : today };
    });
    return {
      from,
      to: today,
      prevFrom: addMonths(from, -12),
      prevTo: addMonths(today, -12),
      buckets,
    };
  }
  const [count, size] = range === '30d' ? [30, 1] : [13, 7];
  const from = addDays(today, 1 - count * size);
  return {
    from,
    to: today,
    prevFrom: addDays(from, -count * size),
    prevTo: addDays(from, -1),
    buckets: Array.from({ length: count }, (_, i) => {
      const start = addDays(from, i * size);
      return { from: start, to: addDays(start, size - 1) };
    }),
  };
}

// ------------------------------------------------------------------ dashboard

/** The payment really took money (and may since have been refunded). */
const CAPTURED = sql`('CAPTURED','PARTIALLY_REFUNDED','REFUNDED')`;
/** Midnight in India at the start of a day. */
const startOf = (day: string): SQL => sql`(${day}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`;
const within = (column: SQL, from: string, to: string): SQL =>
  sql`${column} >= ${startOf(from)} AND ${column} < ${startOf(addDays(to, 1))}`;
const dayOf = (column: SQL): SQL =>
  sql`to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;

const emptyTotals = (): DashboardTotals => ({
  collectedPaise: 0,
  refundedPaise: 0,
  feesPaise: 0,
  commissionPaise: 0,
  bookings: 0,
  cancellations: 0,
  newCustomers: 0,
  newOwners: 0,
});

export async function adminDashboard(
  db: Db,
  range: DashboardRange,
  today = todayInIst(),
): Promise<AdminDashboard> {
  const w = dashboardWindow(range, today);
  const rows = async (q: SQL) => (await db.execute(q)).rows as Row[];
  const capturedInWindow = sql`p.status IN ${CAPTURED} AND ${within(sql`p.captured_at`, w.from, w.to)}`;
  // Daily sums over both periods, folded into buckets and totals below.
  const [money, refunded, commission, cancelled, joined, status, venues, cityRows, upcoming, now] =
    await Promise.all([
      // The platform fee is not refundable, so it is kept unless everything was refunded.
      rows(sql`
        SELECT ${dayOf(sql`p.captured_at`)} AS d,
          SUM(p.amount_paise) AS collected,
          SUM(LEAST(b.platform_fee_paise, p.amount_paise)) FILTER (WHERE p.status <> 'REFUNDED') AS fees,
          COUNT(DISTINCT p.booking_id)::int AS bookings
        FROM payments p JOIN bookings b ON b.id = p.booking_id
        WHERE p.status IN ${CAPTURED} AND ${within(sql`p.captured_at`, w.prevFrom, w.to)}
        GROUP BY 1`),
      rows(sql`
        SELECT ${dayOf(sql`r.updated_at`)} AS d, SUM(r.amount_paise) AS refunded
        FROM refunds r
        WHERE r.status = 'PROCESSED' AND ${within(sql`r.updated_at`, w.prevFrom, w.to)}
        GROUP BY 1`),
      rows(sql`
        SELECT ${dayOf(sql`po.created_at`)} AS d, SUM(po.commission_paise) AS commission
        FROM payouts po WHERE ${within(sql`po.created_at`, w.prevFrom, w.to)} GROUP BY 1`),
      rows(sql`
        SELECT ${dayOf(sql`b.cancelled_at`)} AS d, COUNT(*)::int AS cancellations
        FROM bookings b
        WHERE b.status IN ('CANCELLED','REFUNDED')
          AND ${within(sql`b.cancelled_at`, w.prevFrom, w.to)}
          AND EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id AND p.status IN ${CAPTURED})
        GROUP BY 1`),
      rows(sql`
        SELECT ${dayOf(sql`u.created_at`)} AS d,
          COUNT(*) FILTER (WHERE u.role = 'CUSTOMER')::int AS customers,
          COUNT(*) FILTER (WHERE u.role = 'OWNER')::int AS owners
        FROM users u WHERE ${within(sql`u.created_at`, w.prevFrom, w.to)} GROUP BY 1`),
      rows(sql`
        SELECT b.status, COUNT(*)::int AS n FROM bookings b
        WHERE EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = b.id AND ${capturedInWindow})
        GROUP BY b.status`),
      rows(sql`
        SELECT a.name, c.name AS city, COUNT(DISTINCT b.id)::int AS bookings,
          SUM(p.amount_paise) AS collected
        FROM payments p
        JOIN bookings b ON b.id = p.booking_id
        JOIN auditoriums a ON a.id = b.auditorium_id
        JOIN cities c ON c.id = a.city_id
        WHERE ${capturedInWindow}
        GROUP BY a.id, a.name, c.name ORDER BY collected DESC, a.name LIMIT 5`),
      rows(sql`
        SELECT c.name, COUNT(DISTINCT b.id)::int AS bookings, SUM(p.amount_paise) AS collected
        FROM payments p
        JOIN bookings b ON b.id = p.booking_id
        JOIN auditoriums a ON a.id = b.auditorium_id
        JOIN cities c ON c.id = a.city_id
        WHERE ${capturedInWindow}
        GROUP BY c.id, c.name ORDER BY collected DESC, c.name LIMIT 5`),
      rows(sql`
        SELECT b.ref_code, b.event_date::text AS event_date, b.slot, a.name AS venue,
          h.name AS hall, b.guest_count, b.status
        FROM bookings b
        JOIN auditoriums a ON a.id = b.auditorium_id
        JOIN halls h ON h.id = b.hall_id
        WHERE b.status IN ('CONFIRMED','AWAITING_OWNER') AND b.event_date >= ${today}::date
        ORDER BY b.event_date, b.slot, b.ref_code LIMIT 6`),
      rows(sql`
        SELECT
          (SELECT COUNT(*) FROM auditoriums WHERE status = 'PENDING_REVIEW') AS listings,
          (SELECT COUNT(*) FROM auditoriums WHERE status = 'APPROVED') AS venues_live,
          (SELECT COUNT(*) FROM owner_profiles WHERE kyc_status = 'SUBMITTED') AS kyc,
          (SELECT COUNT(*) FROM bookings WHERE status = 'AWAITING_OWNER') AS awaiting,
          (SELECT COUNT(*) FROM bookings WHERE status IN ('CONFIRMED','AWAITING_OWNER')
            AND event_date >= ${today}::date) AS upcoming,
          (SELECT COUNT(*) FROM refunds WHERE status = 'PENDING') AS refunds_pending,
          (SELECT COUNT(*) FROM refunds WHERE status = 'FAILED') AS refunds_failed,
          (SELECT COUNT(*) FROM payouts WHERE status <> 'PAID') AS payouts,
          (SELECT COALESCE(SUM(net_paise), 0) FROM payouts WHERE status <> 'PAID') AS payouts_paise,
          (SELECT COUNT(*) FROM users WHERE role = 'CUSTOMER') AS customers,
          (SELECT COUNT(*) FROM users WHERE role = 'OWNER') AS owners`),
    ]);

  const totals = emptyTotals();
  const previous = emptyTotals();
  const series: DashboardBucket[] = w.buckets.map((b) => ({
    ...b,
    collectedPaise: 0,
    refundedPaise: 0,
    feesPaise: 0,
    commissionPaise: 0,
    bookings: 0,
    cancellations: 0,
  }));
  const add = (r: Row, key: keyof DashboardTotals, value: unknown) => {
    const day = String(r['d']);
    const amount = n(value);
    if (day >= w.from && day <= w.to) {
      totals[key] += amount;
      const bucket = series.find((b) => day >= b.from && day <= b.to);
      if (bucket && key !== 'newCustomers' && key !== 'newOwners') bucket[key] += amount;
    } else if (day >= w.prevFrom && day <= w.prevTo) {
      previous[key] += amount;
    }
  };
  for (const r of money) {
    add(r, 'collectedPaise', r['collected']);
    add(r, 'feesPaise', r['fees']);
    add(r, 'bookings', r['bookings']);
  }
  for (const r of refunded) add(r, 'refundedPaise', r['refunded']);
  for (const r of commission) add(r, 'commissionPaise', r['commission']);
  for (const r of cancelled) add(r, 'cancellations', r['cancellations']);
  for (const r of joined) {
    add(r, 'newCustomers', r['customers']);
    add(r, 'newOwners', r['owners']);
  }

  const c = now[0] ?? {};
  return {
    range,
    from: w.from,
    to: w.to,
    totals,
    previous,
    series,
    bookingsByStatus: Object.fromEntries(status.map((r) => [String(r['status']), n(r['n'])])),
    topVenues: venues.map((r) => ({
      name: String(r['name']),
      city: String(r['city']),
      bookings: n(r['bookings']),
      collectedPaise: n(r['collected']),
    })),
    topCities: cityRows.map((r) => ({
      name: String(r['name']),
      bookings: n(r['bookings']),
      collectedPaise: n(r['collected']),
    })),
    upcoming: upcoming.map((r) => ({
      refCode: String(r['ref_code']),
      eventDate: String(r['event_date']),
      slot: String(r['slot']),
      venueName: String(r['venue']),
      hallName: String(r['hall']),
      guestCount: n(r['guest_count']),
      status: String(r['status']),
    })),
    queues: {
      listings: n(c['listings']),
      kyc: n(c['kyc']),
      awaitingOwner: n(c['awaiting']),
      refundsPending: n(c['refunds_pending']),
      refundsFailed: n(c['refunds_failed']),
      payouts: n(c['payouts']),
      payoutsPaise: n(c['payouts_paise']),
    },
    counts: {
      customers: n(c['customers']),
      owners: n(c['owners']),
      venuesLive: n(c['venues_live']),
      upcomingEvents: n(c['upcoming']),
    },
  };
}

// ------------------------------------------------------------------ super admin

/** Changes worth a super admin's glance. */
const SENSITIVE = sql`('user.role_changed','user.status_changed','user.two_step_reset',
  'user.email_marked_verified','settings.changed','settings.maintenance_changed',
  'settings.bookings_pause_changed','payout.marked_paid','report.exported','owner.kyc_revealed',
  'owner.kyc_verified','owner.kyc_rejected','listing.approved','listing.rejected',
  'listing.suspended','auth.two_step_enabled','auth.two_step_recovery_used')`;

export async function platformDashboard(db: Db, today = todayInIst()): Promise<PlatformDashboard> {
  const from = addDays(today, -13);
  const rows = async (q: SQL) => (await db.execute(q)).rows as Row[];
  const [admins, sessions, roles, failed, day, recent] = await Promise.all([
    rows(sql`
      SELECT id, full_name, email, role, status, totp_enabled_at IS NOT NULL AS two_step,
        last_login_at
      FROM users WHERE role IN ('SUPER_ADMIN','ADMIN')
      ORDER BY (role = 'SUPER_ADMIN') DESC, full_name LIMIT 50`),
    rows(sql`
      SELECT COUNT(DISTINCT t.family_id)::int AS n
      FROM refresh_tokens t JOIN users u ON u.id = t.user_id
      WHERE u.role IN ('SUPER_ADMIN','ADMIN') AND t.revoked_at IS NULL AND t.expires_at > now()`),
    rows(sql`SELECT role, COUNT(*)::int AS n FROM users GROUP BY role`),
    rows(sql`
      SELECT ${dayOf(sql`l.created_at`)} AS d, COUNT(*)::int AS n FROM audit_logs l
      WHERE l.action IN ('auth.login_failed','auth.two_step_failed')
        AND ${within(sql`l.created_at`, from, today)}
      GROUP BY 1`),
    rows(sql`
      SELECT
        COUNT(*) FILTER (WHERE action = 'auth.login_failed')::int AS failed,
        COUNT(*) FILTER (WHERE action = 'auth.lockout')::int AS lockouts,
        COUNT(*) FILTER (WHERE action = 'auth.two_step_failed')::int AS two_step,
        COUNT(*) FILTER (WHERE action = 'auth.refresh_reuse')::int AS reuse
      FROM audit_logs
      WHERE action IN ('auth.login_failed','auth.lockout','auth.two_step_failed','auth.refresh_reuse')
        AND created_at > now() - interval '24 hours'`),
    rows(sql`
      SELECT l.id, l.action, l.created_at, u.full_name AS actor
      FROM audit_logs l LEFT JOIN users u ON u.id = l.actor_id
      WHERE l.action IN ${SENSITIVE} ORDER BY l.created_at DESC LIMIT 8`),
  ]);
  const byDay = new Map(failed.map((r) => [String(r['d']), n(r['n'])]));
  const iso = (v: unknown) => (v ? new Date(v as string | Date).toISOString() : null);
  const last = day[0] ?? {};
  return {
    admins: admins.map((r) => ({
      id: String(r['id']),
      fullName: String(r['full_name']),
      email: String(r['email']),
      role: String(r['role']),
      suspended: r['status'] === 'SUSPENDED',
      twoStep: r['two_step'] === true,
      lastLoginAt: iso(r['last_login_at']),
    })),
    adminSessions: n(sessions[0]?.['n']),
    usersByRole: Object.fromEntries(roles.map((r) => [String(r['role']), n(r['n'])])),
    failedSignIns: Array.from({ length: 14 }, (_, i) => {
      const date = addDays(from, i);
      return { date, count: byDay.get(date) ?? 0 };
    }),
    last24h: {
      failedSignIns: n(last['failed']),
      lockouts: n(last['lockouts']),
      twoStepFailures: n(last['two_step']),
      reusedSessions: n(last['reuse']),
    },
    recentActions: recent.map((r) => ({
      id: String(r['id']),
      action: String(r['action']),
      actor: r['actor'] === null ? null : String(r['actor']),
      at: iso(r['created_at']) ?? '',
    })),
  };
}
