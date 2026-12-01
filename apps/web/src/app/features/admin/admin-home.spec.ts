import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import {
  type AdminDashboard,
  type AuthSession,
  type DashboardRange,
  permissionsFor,
} from '@mandapambook/shared';
import { authInterceptor } from '../../core/auth/auth.interceptor';
import { AuthService } from '../../core/auth/auth.service';
import { change, compactInr, sparkline, wholeInr } from '../../shared/chart-format';
import { niceScale } from '../../shared/trend-chart';
import { AdminHome, greetingAt } from './admin-home';

const totals = {
  collectedPaise: 5_000_000,
  refundedPaise: 1_000_000,
  feesPaise: 99_800,
  commissionPaise: 250_000,
  bookings: 2,
  cancellations: 1,
  newCustomers: 4,
  newOwners: 1,
};

function dashboard(range: DashboardRange): AdminDashboard {
  const { newCustomers: _c, newOwners: _o, ...bucket } = totals;
  void _c;
  void _o;
  return {
    range,
    from: '2026-11-30',
    to: '2026-12-01',
    totals,
    previous: { ...totals, feesPaise: 49_900, commissionPaise: 125_000 },
    series: [
      { ...bucket, from: '2026-11-30', to: '2026-11-30' },
      { ...bucket, from: '2026-12-01', to: '2026-12-01', collectedPaise: 0, bookings: 0 },
    ],
    bookingsByStatus: { CONFIRMED: 2 },
    topVenues: [{ name: 'Sree Hall', city: 'Kollam', bookings: 2, collectedPaise: 5_000_000 }],
    topCities: [{ name: 'Kollam', bookings: 2, collectedPaise: 5_000_000 }],
    upcoming: [],
    queues: {
      listings: 1,
      kyc: 0,
      awaitingOwner: 0,
      refundsPending: 0,
      refundsFailed: 2,
      payouts: 3,
      payoutsPaise: 1_234_500,
    },
    counts: { customers: 10, owners: 2, venuesLive: 5, upcomingEvents: 0 },
  };
}

describe('admin dashboard', () => {
  let http: HttpTestingController;

  async function open(role: 'ADMIN' | 'SUPER_ADMIN') {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
    const session: AuthSession = {
      accessToken: 't',
      expiresIn: 900,
      user: {
        id: 'a1',
        email: 'admin@example.test',
        fullName: 'Anjali Nair',
        phone: null,
        role,
        emailVerified: true,
        phoneVerified: false,
        permissions: permissionsFor(role),
      },
    };
    const done = TestBed.inject(AuthService).login('admin@example.test', 'pw', false);
    http.expectOne('/api/v1/auth/login').flush(session);
    await done;
    const fixture = TestBed.createComponent(AdminHome);
    fixture.detectChanges();
    http.expectOne('/api/v1/admin/system-health').flush({}, { status: 500, statusText: 'x' });
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const url = (r: DashboardRange) => `/api/v1/admin/dashboard?range=${r}`;
  const settle = async (fixture: { detectChanges(): void }) => {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();
    }
  };

  afterEach(() => http.verify());

  it('shows earnings, the change, and what is waiting', async () => {
    const { fixture, el } = await open('ADMIN');
    http.expectOne(url('30d')).flush(dashboard('30d'));
    await settle(fixture);
    expect(el.querySelector('h1')?.textContent).toContain('Anjali');
    expect(el.textContent).toContain('₹3,498'); // fees + commission
    expect(el.textContent).toContain('+100% on the 30 days before');
    expect(el.textContent).toMatch(/1\s+venue to approve/);
    expect(el.textContent).toMatch(/2\s+failed refunds/);
    expect(el.querySelector('[aria-label="3 waiting"]')).not.toBeNull();
    expect(el.textContent).toContain('owner payouts to send (₹12,345)');
    expect(el.querySelectorAll('nav[aria-label="Admin sections"] a')).toHaveLength(9);
    // Nothing about the admin team for an ordinary admin.
    expect(el.textContent).not.toContain('Admin team');
  });

  it('changes the period, and ignores a slow answer for the one it left', async () => {
    const { fixture, el } = await open('ADMIN');
    const slow = http.expectOne(url('30d'));
    const year = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('12 months'),
    );
    year?.click();
    http.expectOne(url('12m')).flush(dashboard('12m'));
    await settle(fixture);
    slow.flush({ ...dashboard('30d'), counts: { ...dashboard('30d').counts, customers: 999 } });
    await settle(fixture);
    expect(year?.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).toContain('a year earlier');
    expect(el.textContent).not.toContain('999');
  });

  it('gives super admins the team and sign-in security', async () => {
    const { fixture, el } = await open('SUPER_ADMIN');
    http.expectOne(url('30d')).flush(dashboard('30d'));
    http.expectOne('/api/v1/admin/dashboard/platform').flush({
      admins: [
        {
          id: 'a2',
          fullName: 'Ravi',
          email: 'ravi@example.test',
          role: 'ADMIN',
          suspended: false,
          twoStep: false,
          lastLoginAt: null,
        },
      ],
      adminSessions: 1,
      usersByRole: { ADMIN: 1 },
      failedSignIns: [{ date: '2026-12-01', count: 3 }],
      last24h: { failedSignIns: 3, lockouts: 0, twoStepFailures: 0, reusedSessions: 0 },
      recentActions: [
        { id: 'x', action: 'payout.marked_paid', actor: 'Ravi', at: '2026-12-01T03:00:00Z' },
      ],
    });
    await settle(fixture);
    expect(el.textContent).toContain('Two-step not set up');
    expect(el.textContent).toContain('1 signed-in device');
    expect(el.textContent).toContain('Marked a payout paid');
  });

  it('says so when the figures cannot load', async () => {
    const { fixture, el } = await open('ADMIN');
    http
      .expectOne(url('30d'))
      .flush({ error: { code: 'X', message: 'Broken' } }, { status: 500, statusText: 'x' });
    await settle(fixture);
    expect(el.querySelector('[role=alert]')?.textContent).toContain('Broken');
  });

  it('reads chart points from the keyboard', async () => {
    const { fixture, el } = await open('ADMIN');
    http.expectOne(url('30d')).flush(dashboard('30d'));
    await settle(fixture);
    const chart = el.querySelector<HTMLElement>('[role=img][aria-label^="Money collected"]');
    chart?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
    await settle(fixture);
    expect(chart?.parentElement?.querySelector('[aria-live]')?.textContent).toContain(
      '30 Nov 2026: Collected ₹50,000, Refunded ₹10,000',
    );
  });
});

describe('dashboard formatting', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('shortens rupees in Indian units', () => {
    expect([0, 95_000, 1_250_000, 34_000_000, 1_200_000_000].map(compactInr)).toEqual([
      '₹0',
      '₹950',
      '₹12.5K',
      '₹3.4L',
      '₹1.2Cr',
    ]);
    expect(compactInr(9_999_900)).toBe('₹1L');
    expect(wholeInr(15_000_000)).toBe('₹1,50,000');
  });

  it('describes change without dividing by zero', () => {
    expect(change(0, 0)).toBeNull();
    expect(change(5, 0)).toBe('New');
    expect(change(5, 5)).toBe('No change');
    expect(change(5, 10)).toBe('-50%');
    expect(change(99, 1)).toBe('+999%');
  });

  it('picks tidy axis steps', () => {
    expect(niceScale(0, true)).toEqual([0, 1]);
    expect(niceScale(2, true)).toEqual([0, 1, 2]);
    expect(niceScale(7, true)).toEqual([0, 3, 6, 9]);
    expect(niceScale(1_900_000, false).at(-1)).toBe(2_000_000);
    expect(sparkline([1])).toBe('');
  });

  it('greets by the clock in India', () => {
    expect(greetingAt(new Date('2026-12-01T01:00:00Z'))).toBe('Good morning'); // 6:30 am
    expect(greetingAt(new Date('2026-12-01T06:30:00Z'))).toBe('Good afternoon'); // 12 noon
    expect(greetingAt(new Date('2026-12-01T18:29:00Z'))).toBe('Good evening'); // 11:59 pm
    expect(greetingAt(new Date('2026-12-01T18:30:00Z'))).toBe('Good morning'); // midnight
  });
});
