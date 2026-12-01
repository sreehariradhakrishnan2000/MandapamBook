import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import type {
  AdminDashboard,
  DashboardBucket,
  DashboardRange,
  Permission,
} from '@mandapambook/shared';
import { AdminApi, type SystemHealthView } from '../../core/admin-api.service';
import { AuthService, errorMessage } from '../../core/auth/auth.service';
import { ServerStatus } from '../../core/server-status';
import { change, sparkline, wholeInr } from '../../shared/chart-format';
import { type ChartSeries, TrendChart } from '../../shared/trend-chart';
import { PlatformPanel } from './platform-panel';

interface Shortcut {
  link: string;
  title: string;
  permission: Permission;
  /** Icon paths (24 × 24, stroked) and the tile's gradient. */
  icon: string;
  tint: string;
  count?: number;
}

interface Tile {
  label: string;
  value: string;
  delta: string | null;
  spark: string;
  color: string;
}

// Chart colours, in pairs that pass the colour-blind and contrast checks on white.
const BLUE = '#257de0';
const VERMILION = '#c2410c';
const VIOLET = '#6a4ce2';
const GREEN = '#008a17';

const RANGES: { value: DashboardRange; label: string; before: string }[] = [
  { value: '30d', label: '30 days', before: 'the 30 days before' },
  { value: '90d', label: '13 weeks', before: 'the 13 weeks before' },
  { value: '12m', label: '12 months', before: 'a year earlier' },
];

const STATUS_LABELS: Record<string, string> = {
  CONFIRMED: 'Confirmed',
  COMPLETED: 'Completed',
  AWAITING_OWNER: 'Waiting for the owner',
  CANCELLED: 'Cancelled',
  REFUNDED: 'Refunded',
  PENDING_PAYMENT: 'Payment in progress',
  HELD: 'On hold',
  EXPIRED: 'Expired',
};

const SLOTS: Record<string, string> = {
  MORNING: 'Morning',
  EVENING: 'Evening',
  FULL_DAY: 'Full day',
};

const SHORTCUTS: Shortcut[] = [
  {
    link: 'listings',
    title: 'Listing approvals',
    permission: 'listing:review',
    icon: 'M4 21V9l8-5 8 5v12M9 21v-6h6v6',
    tint: 'linear-gradient(160deg,#f4722f,#c2410c)',
  },
  {
    link: 'owners',
    title: 'Owner KYC',
    permission: 'kyc:review',
    icon: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4',
    tint: 'linear-gradient(160deg,#4fa37e,#1f6b4d)',
  },
  {
    link: 'users',
    title: 'Users',
    permission: 'user:manage',
    icon: 'M9 11a4 4 0 100-8 4 4 0 000 8zM2 21c0-4 3-6 7-6s7 2 7 6M16 4a4 4 0 010 7M22 21c0-3-1-5-4-6',
    tint: 'linear-gradient(160deg,#5b9ff0,#1f63b8)',
  },
  {
    link: 'payouts',
    title: 'Owner payouts',
    permission: 'payout:manage',
    icon: 'M3 7h18v12H3zM3 11h18M7 15h4',
    tint: 'linear-gradient(160deg,#3bb273,#007a14)',
  },
  {
    link: 'reports',
    title: 'Reports',
    permission: 'report:view',
    icon: 'M5 21V11M12 21V4M19 21v-7',
    tint: 'linear-gradient(160deg,#8d75f0,#5638cf)',
  },
  {
    link: 'reviews',
    title: 'Reviews',
    permission: 'review:moderate',
    icon: 'M12 3l2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17.2 6.4 20.3l1.2-6.3L3 9.6l6.3-.8z',
    tint: 'linear-gradient(160deg,#f2b632,#b87405)',
  },
  {
    link: 'master-data',
    title: 'Cities & dates',
    permission: 'masterdata:update',
    icon: 'M12 21s7-6 7-12a7 7 0 10-14 0c0 6 7 12 7 12zM12 11a2 2 0 100-4 2 2 0 000 4z',
    tint: 'linear-gradient(160deg,#ef7ba8,#b8326c)',
  },
  {
    link: 'settings',
    title: 'Settings',
    permission: 'report:view',
    icon: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 9a2 2 0 100-4 2 2 0 000 4zM8 19a2 2 0 100-4 2 2 0 000 4z',
    tint: 'linear-gradient(160deg,#9a938a,#57504a)',
  },
  {
    link: 'audit',
    title: 'Audit log',
    permission: 'audit:view',
    icon: 'M6 3h9l4 4v14H6zM9 11h7M9 15h7',
    tint: 'linear-gradient(160deg,#5f6b7a,#2b3440)',
  },
];

@Component({
  selector: 'app-admin-home',
  imports: [DatePipe, RouterLink, TrendChart, PlatformPanel],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="glass-stage flex flex-col gap-5 pb-10">
      <header class="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p class="text-sm text-slate-700">
            {{ now | date: 'EEEE, d MMMM' : '+0530' }} · {{ roleName }}
          </p>
          <h1 class="mt-0.5 text-3xl font-semibold tracking-tight sm:text-4xl">
            {{ greeting }}, {{ firstName }}
          </h1>
        </div>
        @if (canSeeMoney) {
          <div class="flex items-center gap-2">
            <div class="glass-segment" role="group" aria-label="Period">
              @for (r of ranges; track r.value) {
                <button
                  type="button"
                  [attr.aria-pressed]="range() === r.value"
                  (click)="choose(r.value)"
                >
                  {{ r.label }}
                </button>
              }
            </div>
            <button
              type="button"
              class="glass-round"
              aria-label="Refresh"
              [disabled]="loading()"
              (click)="load()"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                class="size-5"
                [class.motion-safe:animate-spin]="loading()"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M20 11a8 8 0 10-2 6M20 5v6h-6" />
              </svg>
            </button>
          </div>
        }
      </header>

      @for (n of notices(); track n.text) {
        <p class="glass flex items-center gap-2 !rounded-2xl px-4 py-3 text-sm" role="status">
          <span aria-hidden="true" class="size-2.5 shrink-0 rounded-full bg-marigold-500"></span>
          <span>{{ n.text }}</span>
          <a routerLink="settings" class="ml-auto font-semibold text-brand-700 underline"
            >Settings</a
          >
        </p>
      }

      @if (attention(); as list) {
        <section aria-labelledby="attention-h" class="glass p-4 sm:p-5">
          <h2 id="attention-h" class="text-base font-semibold">Needs attention</h2>
          <ul class="mt-3 flex flex-wrap gap-2">
            @for (a of list; track a.label) {
              <li>
                <a [routerLink]="a.link" class="glass-pill">
                  <strong class="tabular-nums" [class.text-red-700]="a.urgent">{{
                    a.count
                  }}</strong>
                  {{ a.label }}
                </a>
              </li>
            } @empty {
              <li class="text-sm text-slate-700">All caught up. Nothing is waiting for you.</li>
            }
          </ul>
        </section>
      }

      <nav aria-label="Admin sections" class="glass p-4 sm:p-5">
        <ul class="grid grid-cols-3 gap-x-2 gap-y-4 sm:grid-cols-5 lg:grid-cols-9">
          @for (s of shortcuts(); track s.link) {
            <li>
              <a [routerLink]="s.link" class="glass-app">
                <span class="glass-app-icon" [style.background]="s.tint">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    class="size-7"
                    fill="none"
                    stroke="#fff"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path [attr.d]="s.icon" />
                  </svg>
                  @if (s.count) {
                    <span class="glass-badge" [attr.aria-label]="s.count + ' waiting'">{{
                      s.count > 99 ? '99+' : s.count
                    }}</span>
                  }
                </span>
                {{ s.title }}
              </a>
            </li>
          }
        </ul>
      </nav>

      @if (error()) {
        <p class="rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
          {{ error() }}
        </p>
      }

      @if (data(); as d) {
        <div
          class="flex flex-col gap-5 transition-opacity"
          [class.opacity-60]="loading()"
          [attr.aria-busy]="loading()"
        >
          <div class="grid gap-5 lg:grid-cols-3">
            <section aria-labelledby="earned-h" class="glass p-5 lg:col-span-2">
              <h2 id="earned-h" class="text-base font-semibold">Platform earnings</h2>
              <p class="mt-1 flex flex-wrap items-baseline gap-x-3">
                <span class="text-5xl font-semibold tracking-tight">{{ earned(d) }}</span>
                @if (earnedChange(d); as c) {
                  <span class="text-sm text-slate-700">{{ c }} on {{ before() }}</span>
                }
              </p>
              <p class="mt-1 text-sm text-slate-700">
                Platform fees kept plus commission, before payment gateway charges and tax.
              </p>
              <app-trend-chart
                class="mt-4 block"
                label="Platform earnings"
                kind="bars"
                [series]="earnings()"
                [labels]="labels()"
                [longLabels]="longLabels()"
              />
            </section>

            <dl class="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-1 lg:gap-3">
              @for (t of tiles(); track t.label) {
                <div class="glass flex flex-col px-4 py-3">
                  <dt class="text-sm text-slate-700">{{ t.label }}</dt>
                  <dd class="flex flex-wrap items-baseline gap-x-2">
                    <span class="text-2xl font-semibold tracking-tight">{{ t.value }}</span>
                    @if (t.delta) {
                      <span class="text-xs text-slate-700">{{ t.delta }}</span>
                    }
                  </dd>
                  @if (t.spark) {
                    <dd aria-hidden="true" class="mt-auto pt-1">
                      <svg viewBox="0 0 100 28" preserveAspectRatio="none" class="h-6 w-full">
                        <path
                          [attr.d]="t.spark"
                          fill="none"
                          [attr.stroke]="t.color"
                          stroke-width="2"
                          vector-effect="non-scaling-stroke"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </dd>
                  }
                </div>
              }
            </dl>
          </div>

          <div class="grid gap-5 lg:grid-cols-2">
            <section aria-labelledby="money-h" class="glass p-5">
              <h2 id="money-h" class="text-base font-semibold">Money in and back</h2>
              <p class="mb-3 text-sm text-slate-700">Paid online, and refunded to customers</p>
              <app-trend-chart
                label="Money collected and refunded"
                [series]="money()"
                [labels]="labels()"
                [longLabels]="longLabels()"
              />
            </section>
            <section aria-labelledby="book-h" class="glass p-5">
              <h2 id="book-h" class="text-base font-semibold">Bookings</h2>
              <p class="mb-3 text-sm text-slate-700">Paid for, and cancelled after paying</p>
              <app-trend-chart
                label="Bookings paid for and cancelled"
                unit="count"
                [series]="bookings()"
                [labels]="labels()"
                [longLabels]="longLabels()"
              />
            </section>
          </div>

          <div class="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            @for (b of breakdowns(); track b.id) {
              <section [attr.aria-labelledby]="b.id" class="glass p-5">
                <h2 [id]="b.id" class="text-base font-semibold">{{ b.title }}</h2>
                <ul class="mt-3 flex flex-col gap-3 text-sm">
                  @for (r of b.rows; track r.name) {
                    <li>
                      <div class="flex justify-between gap-3">
                        <span class="min-w-0"
                          >{{ r.name }}
                          @if (r.note) {
                            <span class="text-slate-600">· {{ r.note }}</span>
                          }
                        </span>
                        <span class="font-semibold tabular-nums">{{ r.value }}</span>
                      </div>
                      <div aria-hidden="true" class="mt-1 h-2 rounded-full bg-[#257de0]/15">
                        <div
                          class="h-2 rounded-full bg-[#257de0]"
                          [style.width.%]="r.percent"
                        ></div>
                      </div>
                    </li>
                  } @empty {
                    <li class="text-slate-700">Nothing in this period yet.</li>
                  }
                </ul>
              </section>
            }

            <section aria-labelledby="next-h" class="glass p-5 md:col-span-2 lg:col-span-2">
              <h2 id="next-h" class="text-base font-semibold">
                Next events
                <span class="font-normal text-slate-700"
                  >· {{ d.counts.upcomingEvents }} booked</span
                >
              </h2>
              <ul class="mt-2 divide-y divide-black/10 text-sm">
                @for (e of d.upcoming; track e.refCode) {
                  <li class="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5">
                    <span class="w-24 font-semibold tabular-nums">{{
                      e.eventDate | date: 'd MMM y'
                    }}</span>
                    <span class="min-w-0 flex-1 basis-48"
                      >{{ e.venueName }}
                      <span class="text-slate-600"
                        >· {{ e.hallName }}, {{ slot(e.slot) }}</span
                      ></span
                    >
                    <span class="text-slate-700">{{ e.guestCount }} guests</span>
                    <span class="rounded-full bg-white/70 px-2.5 py-0.5 text-xs">{{
                      statusLabel(e.status)
                    }}</span>
                  </li>
                } @empty {
                  <li class="py-2 text-slate-700">No events booked yet.</li>
                }
              </ul>
            </section>

            <section aria-labelledby="place-h" class="glass p-5">
              <h2 id="place-h" class="text-base font-semibold">On the platform</h2>
              <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-4 text-sm">
                @for (c of counts(); track c.label) {
                  <div>
                    <dt class="text-slate-700">{{ c.label }}</dt>
                    <dd class="text-2xl font-semibold">{{ c.value }}</dd>
                  </div>
                }
              </dl>
            </section>
          </div>
        </div>
      } @else if (loading()) {
        <p class="glass p-8 text-center text-sm text-slate-700" role="status">Loading figures…</p>
      }

      @if (isSuper) {
        <app-platform-panel />
      }

      @if (health(); as h) {
        <section class="glass p-5 text-sm" aria-labelledby="health-h">
          <h2 id="health-h" class="text-base font-semibold">System health</h2>
          <dl class="mt-3 grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt class="text-slate-700">Last booking email sent</dt>
              <dd class="font-medium">
                {{
                  h.email.lastSentAt
                    ? (h.email.lastSentAt | date: 'd MMM y, h:mm a' : '+0530')
                    : 'Never'
                }}
              </dd>
            </div>
            <div>
              <dt class="text-slate-700">Emails failed (24 h)</dt>
              <dd
                class="font-medium"
                [class.!font-semibold]="h.email.failedLast24h > 0"
                [class.text-red-700]="h.email.failedLast24h > 0"
              >
                {{ h.email.failedLast24h }}
              </dd>
            </div>
            <div>
              <dt class="text-slate-700">Emails waiting to send</dt>
              <dd class="font-medium">{{ h.email.queued }}</dd>
            </div>
            <div>
              <dt class="text-slate-700">Email (SMTP) key</dt>
              <dd
                class="font-medium"
                [class.!font-semibold]="keyWarning(h.email.daysUntilKeyExpiry)"
                [class.text-red-700]="keyWarning(h.email.daysUntilKeyExpiry)"
              >
                @if (h.email.daysUntilKeyExpiry === null) {
                  Expiry date not set (SMTP_KEY_EXPIRES_AT)
                } @else if (h.email.daysUntilKeyExpiry <= 0) {
                  Expired on {{ h.email.smtpKeyExpiresAt }}. Replace it now.
                } @else {
                  Expires {{ h.email.smtpKeyExpiresAt }} (in {{ h.email.daysUntilKeyExpiry }} days)
                }
              </dd>
            </div>
            <div>
              <dt class="text-slate-700">Error tracking</dt>
              <dd class="font-medium">
                Server {{ h.errorTracking.api ? 'on' : 'off' }} · Browser
                {{ h.errorTracking.web ? 'on' : 'off' }}
              </dd>
            </div>
            <div>
              <dt class="text-slate-700">Version</dt>
              <dd class="break-all font-mono">{{ h.version }}</dd>
            </div>
          </dl>
        </section>
      }
    </div>
  `,
})
export class AdminHome implements OnInit {
  private readonly api = inject(AdminApi);
  private readonly auth = inject(AuthService);
  private readonly server = inject(ServerStatus);

  protected readonly now = new Date();
  protected readonly ranges = RANGES;
  protected readonly firstName = this.auth.user()?.fullName.trim().split(/\s+/)[0] ?? 'there';
  protected readonly isSuper = this.auth.hasPermission('admin:manage');
  protected readonly canSeeMoney = this.auth.hasPermission('report:view');
  protected readonly roleName = this.isSuper ? 'Super admin' : 'Admin';
  protected readonly greeting = greetingAt(this.now);

  protected readonly range = signal<DashboardRange>('30d');
  protected readonly data = signal<AdminDashboard | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly health = signal<SystemHealthView | null>(null);

  protected readonly before = computed(
    () => RANGES.find((r) => r.value === this.data()?.range)?.before ?? '',
  );

  protected readonly notices = computed(() => [
    ...(this.server.maintenance()
      ? [{ text: 'Maintenance mode is on. Customers and owners cannot use the site.' }]
      : []),
    ...(this.server.bookingsPaused() ? [{ text: 'New bookings are paused.' }] : []),
  ]);

  protected readonly attention = computed(() => {
    const q = this.data()?.queues;
    if (!q) return null;
    const s = (n: number, one: string, many: string) => (n === 1 ? one : many);
    return [
      {
        link: 'audit',
        label: s(q.refundsFailed, 'failed refund', 'failed refunds'),
        count: q.refundsFailed,
        urgent: true,
      },
      {
        link: 'listings',
        label: s(q.listings, 'venue to approve', 'venues to approve'),
        count: q.listings,
        urgent: false,
      },
      { link: 'owners', label: 'owner KYC to check', count: q.kyc, urgent: false },
      {
        link: 'payouts',
        label: `owner ${s(q.payouts, 'payout', 'payouts')} to send (${wholeInr(q.payoutsPaise)})`,
        count: q.payouts,
        urgent: false,
      },
      {
        link: 'reports',
        label: s(q.awaitingOwner, 'booking waiting for its owner', 'bookings waiting for owners'),
        count: q.awaitingOwner,
        urgent: false,
      },
      {
        link: 'reports',
        label: s(q.refundsPending, 'refund on the way', 'refunds on the way'),
        count: q.refundsPending,
        urgent: false,
      },
    ].filter((a) => a.count > 0);
  });

  protected readonly shortcuts = computed(() => {
    const q = this.data()?.queues;
    const waiting: Record<string, number | undefined> = {
      listings: q?.listings,
      owners: q?.kyc,
      payouts: q?.payouts,
    };
    return SHORTCUTS.filter((s) => this.auth.hasPermission(s.permission)).map((s) => ({
      ...s,
      count: waiting[s.link],
    }));
  });

  protected readonly labels = computed(() => {
    const d = this.data();
    return (d?.series ?? []).map((b) => dayLabel(b.from, d?.range === '12m' ? 'month' : 'day'));
  });
  protected readonly longLabels = computed(() => {
    const d = this.data();
    return (d?.series ?? []).map((b) =>
      d?.range === '12m'
        ? dayLabel(b.from, 'monthYear')
        : b.from === b.to
          ? dayLabel(b.from, 'full')
          : `${dayLabel(b.from, 'day')} to ${dayLabel(b.to, 'full')}`,
    );
  });

  private pick(key: Exclude<keyof DashboardBucket, 'from' | 'to'>): number[] {
    return (this.data()?.series ?? []).map((b) => b[key]);
  }

  protected readonly earnings = computed<ChartSeries[]>(() => [
    { name: 'Platform fees', color: VIOLET, values: this.pick('feesPaise') },
    { name: 'Commission', color: GREEN, values: this.pick('commissionPaise') },
  ]);
  protected readonly money = computed<ChartSeries[]>(() => [
    { name: 'Collected', color: BLUE, values: this.pick('collectedPaise') },
    { name: 'Refunded', color: VERMILION, values: this.pick('refundedPaise') },
  ]);
  protected readonly bookings = computed<ChartSeries[]>(() => [
    { name: 'Booked', color: BLUE, values: this.pick('bookings') },
    { name: 'Cancelled', color: VERMILION, values: this.pick('cancellations') },
  ]);

  protected readonly tiles = computed<Tile[]>(() => {
    const d = this.data();
    if (!d) return [];
    const { totals: t, previous: p } = d;
    return [
      {
        label: 'Collected online',
        value: wholeInr(t.collectedPaise),
        delta: change(t.collectedPaise, p.collectedPaise),
        spark: sparkline(this.pick('collectedPaise')),
        color: BLUE,
      },
      {
        label: 'Paid bookings',
        value: String(t.bookings),
        delta: change(t.bookings, p.bookings),
        spark: sparkline(this.pick('bookings')),
        color: BLUE,
      },
      {
        label: 'Refunded',
        value: wholeInr(t.refundedPaise),
        delta: change(t.refundedPaise, p.refundedPaise),
        spark: sparkline(this.pick('refundedPaise')),
        color: VERMILION,
      },
      {
        label: 'New customers',
        value: String(t.newCustomers),
        delta: change(t.newCustomers, p.newCustomers),
        spark: '',
        color: BLUE,
      },
    ];
  });

  protected readonly breakdowns = computed(() => {
    const d = this.data();
    if (!d) return [];
    const share = <T>(rows: T[], size: (r: T) => number) => {
      const max = Math.max(1, ...rows.map(size));
      return (r: T) => Math.max(2, (size(r) / max) * 100);
    };
    const status = Object.entries(d.bookingsByStatus).sort((a, b) => b[1] - a[1]);
    const ofStatus = share(status, (r) => r[1]);
    const ofVenue = share(d.topVenues, (r) => r.collectedPaise);
    const ofCity = share(d.topCities, (r) => r.collectedPaise);
    return [
      {
        id: 'status-h',
        title: 'Where bookings stand',
        rows: status.map((r) => ({
          name: this.statusLabel(r[0]),
          note: '',
          value: String(r[1]),
          percent: ofStatus(r),
        })),
      },
      {
        id: 'venues-h',
        title: 'Top venues',
        rows: d.topVenues.map((v) => ({
          name: v.name,
          note: v.city,
          value: wholeInr(v.collectedPaise),
          percent: ofVenue(v),
        })),
      },
      {
        id: 'cities-h',
        title: 'Top cities',
        rows: d.topCities.map((c) => ({
          name: c.name,
          note: c.bookings === 1 ? '1 booking' : `${c.bookings} bookings`,
          value: wholeInr(c.collectedPaise),
          percent: ofCity(c),
        })),
      },
    ];
  });

  protected readonly counts = computed(() => {
    const d = this.data();
    if (!d) return [];
    return [
      { label: 'Venues live', value: d.counts.venuesLive },
      { label: 'Owners', value: d.counts.owners },
      { label: 'Customers', value: d.counts.customers },
      { label: 'New owners', value: d.totals.newOwners },
    ];
  });

  protected earned(d: AdminDashboard): string {
    return wholeInr(d.totals.feesPaise + d.totals.commissionPaise);
  }

  protected earnedChange(d: AdminDashboard): string | null {
    return change(
      d.totals.feesPaise + d.totals.commissionPaise,
      d.previous.feesPaise + d.previous.commissionPaise,
    );
  }

  protected slot(s: string): string {
    return (SLOTS[s] ?? s).toLowerCase();
  }

  protected statusLabel(s: string): string {
    return STATUS_LABELS[s] ?? s;
  }

  /** Red from 30 days before the key expires. */
  protected keyWarning(days: number | null): boolean {
    return days !== null && days <= 30;
  }

  ngOnInit(): void {
    if (!this.canSeeMoney) return;
    void this.load();
    void this.api.systemHealth().then(
      (h) => this.health.set(h),
      () => undefined,
    );
  }

  protected choose(range: DashboardRange): void {
    if (this.range() === range) return;
    this.range.set(range);
    void this.load();
  }

  protected async load(): Promise<void> {
    const range = this.range();
    this.loading.set(true);
    this.error.set(null);
    try {
      const d = await this.api.dashboard(range);
      // A slower answer for a period the admin has since left is ignored.
      if (this.range() === range) this.data.set(d);
    } catch (err) {
      if (this.range() === range)
        this.error.set(errorMessage(err, "We couldn't load the figures. Try again."));
    } finally {
      if (this.range() === range) this.loading.set(false);
    }
  }
}

/** By the clock in India, wherever the admin is. */
export function greetingAt(now: Date): string {
  const hour = (now.getUTCHours() + 5 + (now.getUTCMinutes() >= 30 ? 1 : 0)) % 24;
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

function dayLabel(iso: string, style: 'day' | 'full' | 'month' | 'monthYear'): string {
  const options: Intl.DateTimeFormatOptions =
    style === 'month'
      ? { month: 'short' }
      : style === 'monthYear'
        ? { month: 'long', year: 'numeric' }
        : style === 'day'
          ? { day: 'numeric', month: 'short' }
          : { day: 'numeric', month: 'short', year: 'numeric' };
  return new Intl.DateTimeFormat('en-IN', { ...options, timeZone: 'UTC' }).format(
    new Date(`${iso}T00:00:00Z`),
  );
}
