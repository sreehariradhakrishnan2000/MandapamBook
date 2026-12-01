import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PlatformDashboard } from '@mandapambook/shared';
import {
  auditLogs,
  auditoriums,
  bookings,
  cities,
  halls,
  payments,
  payouts,
  refunds,
} from '../../../src/db/schema/index.js';
import { adminDashboard } from '../../../src/modules/reports/admin-dashboard.js';
import { bookingValues, hasTestDb } from '../../db-helpers.js';
import { Client, type Harness, createHarness, createUser } from '../../auth-harness.js';

describe.skipIf(!hasTestDb)('admin dashboard', { timeout: 120_000 }, () => {
  let h: Harness;
  let ownerId: string;
  let venue: { auditoriumId: string; hallId: string };
  // A far-past "today" that no other test file writes money on.
  const TODAY = '2012-06-30';

  async function login(role: 'CUSTOMER' | 'OWNER' | 'OWNER_STAFF' | 'ADMIN' | 'SUPER_ADMIN') {
    const u = await createUser(h.db, role);
    const c = new Client(h.app);
    await c.login(u.email);
    return { ...u, c };
  }

  async function paid(o: {
    at: string;
    event: string;
    amount: number;
    status: 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';
    refunded?: number;
    cancelledAt?: string;
  }) {
    const cust = await createUser(h.db, 'CUSTOMER');
    const [b] = await h.db
      .insert(bookings)
      .values({
        ...bookingValues({ customerId: cust.id, ...venue } as never, {
          date: o.event,
          slot: 'FULL_DAY',
          status: o.status,
        }),
        cancelledAt: o.cancelledAt ? new Date(o.cancelledAt) : null,
      })
      .returning();
    const refunded = o.refunded ?? 0;
    const [p] = await h.db
      .insert(payments)
      .values({
        bookingId: b!.id,
        provider: 'mock',
        providerOrderId: `mock_order_${randomUUID()}`,
        providerPaymentId: `mock_pay_${randomUUID()}`,
        status:
          refunded === 0 ? 'CAPTURED' : refunded === o.amount ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        amountPaise: o.amount,
        refundedPaise: refunded,
        idempotencyKey: `dash-${randomUUID()}`,
        capturedAt: new Date(o.at),
      })
      .returning();
    if (refunded > 0)
      await h.db.insert(refunds).values({
        paymentId: p!.id,
        amountPaise: refunded,
        status: 'PROCESSED',
        idempotencyKey: `dash-${randomUUID()}`,
        reason: 'test',
        updatedAt: new Date(o.cancelledAt ?? o.at),
      });
    return b!;
  }

  beforeAll(async () => {
    h = await createHarness();
    const owner = await createUser(h.db, 'OWNER');
    ownerId = owner.id;
    const [city] = await h.db
      .insert(cities)
      .values({
        name: 'Dashboard City',
        slug: `dash-${randomUUID().slice(0, 8)}`,
        district: 'Kollam',
        state: 'Kerala',
      })
      .returning();
    const [a] = await h.db
      .insert(auditoriums)
      .values({
        ownerId,
        cityId: city!.id,
        name: 'Dashboard Hall',
        slug: `dash-${randomUUID().slice(0, 8)}`,
        addressLine: 'Road',
        pincode: '691001',
        cateringPolicy: 'OUTSIDE_ALLOWED',
        decorationPolicy: 'OUTSIDE_ALLOWED',
        advancePercent: 25,
        status: 'APPROVED',
      })
      .returning();
    const [hall] = await h.db
      .insert(halls)
      .values({ auditoriumId: a!.id, name: 'Main', seatingCapacity: 500 })
      .returning();
    venue = { auditoriumId: a!.id, hallId: hall!.id };

    // 00:30 on 30 June in India is still 29 June in UTC: it must count as today.
    await paid({
      at: '2012-06-29T19:00:00Z',
      event: '2012-07-10',
      amount: 3_000_000,
      status: 'CONFIRMED',
    });
    const done = await paid({
      at: '2012-06-10T06:00:00Z',
      event: '2012-06-15',
      amount: 2_000_000,
      status: 'COMPLETED',
    });
    await h.db.insert(payouts).values({
      ownerId,
      bookingId: done.id,
      grossPaise: 1_950_100,
      commissionPaise: 150_000,
      netPaise: 1_800_100,
      createdAt: new Date('2012-06-16T06:00:00Z'),
    });
    // Fully refunded: no platform fee kept.
    await paid({
      at: '2012-06-12T06:00:00Z',
      event: '2012-07-12',
      amount: 1_000_000,
      status: 'CANCELLED',
      refunded: 1_000_000,
      cancelledAt: '2012-06-20T06:00:00Z',
    });
    // Partly refunded: the fee is kept.
    await paid({
      at: '2012-06-13T06:00:00Z',
      event: '2012-07-13',
      amount: 1_000_000,
      status: 'CANCELLED',
      refunded: 400_000,
      cancelledAt: '2012-06-21T06:00:00Z',
    });
    // The period before.
    await paid({
      at: '2012-05-20T06:00:00Z',
      event: '2012-05-25',
      amount: 500_000,
      status: 'COMPLETED',
    });
    // 00:30 on 1 July in India: after the period.
    await paid({
      at: '2012-06-30T19:00:00Z',
      event: '2012-07-14',
      amount: 9_000_000,
      status: 'CONFIRMED',
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('adds up money by the day it moved in India, against the period before', async () => {
    const d = await adminDashboard(h.db, '30d', TODAY);
    expect(d).toMatchObject({ from: '2012-06-01', to: TODAY });
    expect(d.totals).toMatchObject({
      collectedPaise: 7_000_000,
      refundedPaise: 1_400_000,
      feesPaise: 3 * 49_900,
      commissionPaise: 150_000,
      bookings: 4,
      cancellations: 2,
    });
    expect(d.previous).toMatchObject({ collectedPaise: 500_000, bookings: 1, refundedPaise: 0 });
    const on = (day: string) => d.series.find((b) => b.from === day);
    expect(on('2012-06-30')?.collectedPaise).toBe(3_000_000);
    expect(on('2012-06-29')?.collectedPaise).toBe(0);
    expect(on('2012-06-16')?.commissionPaise).toBe(150_000);
    expect(on('2012-06-20')).toMatchObject({ refundedPaise: 1_000_000, cancellations: 1 });
    expect(d.series.reduce((t, b) => t + b.collectedPaise, 0)).toBe(d.totals.collectedPaise);
    expect(d.bookingsByStatus).toEqual({ CONFIRMED: 1, COMPLETED: 1, CANCELLED: 2 });
    expect(d.topVenues).toEqual([
      { name: 'Dashboard Hall', city: 'Dashboard City', bookings: 4, collectedPaise: 7_000_000 },
    ]);
    expect(d.topCities[0]).toMatchObject({ name: 'Dashboard City', bookings: 4 });
  });

  it('gives the same totals by week and by month', async () => {
    const weeks = await adminDashboard(h.db, '90d', TODAY);
    expect(weeks.series).toHaveLength(13);
    expect(weeks.totals.collectedPaise).toBe(7_500_000);
    const months = await adminDashboard(h.db, '12m', TODAY);
    expect(months.series.at(-1)).toMatchObject({ from: '2012-06-01', collectedPaise: 7_000_000 });
    expect(months.series.at(-2)).toMatchObject({ from: '2012-05-01', collectedPaise: 500_000 });
  });

  it('lists coming events without any customer details', async () => {
    const d = await adminDashboard(h.db, '30d', TODAY);
    const event = d.upcoming.find((e) => e.venueName === 'Dashboard Hall');
    expect(event).toMatchObject({ eventDate: '2012-07-10', status: 'CONFIRMED' });
    expect(JSON.stringify(d)).not.toContain('@example.test');
    expect(d.queues.payouts).toBeGreaterThanOrEqual(1);
    expect(d.queues.payoutsPaise).toBeGreaterThanOrEqual(1_800_100);
  });

  it('is for admins only, and checks the period', async () => {
    const path = '/api/v1/admin/dashboard';
    expect((await new Client(h.app).send('get', path)).status).toBe(401);
    for (const role of ['CUSTOMER', 'OWNER', 'OWNER_STAFF'] as const)
      expect((await (await login(role)).c.send('get', path)).status).toBe(403);
    const admin = await login('ADMIN');
    const ok = await admin.c.send('get', `${path}?range=12m`);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((await admin.c.send('get', `${path}?range=5y`)).status).toBe(400);
  });

  it('keeps the platform view to super admins', async () => {
    const path = '/api/v1/admin/dashboard/platform';
    const admin = await login('ADMIN');
    expect((await admin.c.send('get', path)).status).toBe(403);
    const boss = await login('SUPER_ADMIN');
    await new Client(h.app).login(admin.email, 'a wrong password entirely');
    await h.db.insert(auditLogs).values({
      action: 'user.role_changed',
      entityType: 'user',
      entityId: admin.id,
      actorId: boss.id,
    });
    const res = await boss.c.send('get', path);
    expect(res.status).toBe(200);
    const d = res.body as PlatformDashboard;
    expect(d.failedSignIns).toHaveLength(14);
    expect(d.failedSignIns.at(-1)?.count).toBeGreaterThanOrEqual(1);
    expect(d.last24h.failedSignIns).toBeGreaterThanOrEqual(1);
    expect(d.adminSessions).toBeGreaterThanOrEqual(2);
    expect(d.usersByRole['SUPER_ADMIN']).toBeGreaterThanOrEqual(1);
    expect(d.recentActions.length).toBeGreaterThanOrEqual(1);
    // Only what the screen needs: no secrets.
    expect(Object.keys(d.admins[0] ?? {}).sort()).toEqual(
      ['email', 'fullName', 'id', 'lastLoginAt', 'role', 'suspended', 'twoStep'].sort(),
    );
  });
});
