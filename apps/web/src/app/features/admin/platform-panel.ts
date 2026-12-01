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
import type { PlatformDashboard } from '@mandapambook/shared';
import { AdminApi } from '../../core/admin-api.service';
import { errorMessage } from '../../core/auth/auth.service';
import { type ChartSeries, TrendChart } from '../../shared/trend-chart';

const ACTIONS: Record<string, string> = {
  'user.role_changed': 'Changed a user’s role',
  'user.status_changed': 'Suspended or reactivated a user',
  'user.two_step_reset': 'Reset two-step sign-in',
  'user.email_marked_verified': 'Marked an email verified',
  'settings.changed': 'Changed platform settings',
  'settings.maintenance_changed': 'Changed maintenance mode',
  'settings.bookings_pause_changed': 'Paused or resumed bookings',
  'payout.marked_paid': 'Marked a payout paid',
  'report.exported': 'Exported bookings (CSV)',
  'owner.kyc_revealed': 'Viewed full KYC numbers',
  'owner.kyc_verified': 'Verified an owner',
  'owner.kyc_rejected': 'Rejected an owner’s KYC',
  'listing.approved': 'Approved a venue',
  'listing.rejected': 'Rejected a venue',
  'listing.suspended': 'Suspended a venue',
  'auth.two_step_enabled': 'Turned on two-step sign-in',
  'auth.two_step_recovery_used': 'Signed in with a backup code',
};

/** Super admins only: the admin team, sign-in security and recent sensitive changes. */
@Component({
  selector: 'app-platform-panel',
  imports: [DatePipe, RouterLink, TrendChart],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="platform-h" class="flex flex-col gap-5">
      <h2 id="platform-h" class="text-2xl font-semibold tracking-tight">Super admin</h2>
      @if (error()) {
        <p class="rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
          {{ error() }}
        </p>
      }
      @if (data(); as d) {
        <div class="grid gap-5 lg:grid-cols-3">
          <section aria-labelledby="team-h" class="glass p-5 lg:col-span-2">
            <div class="flex flex-wrap items-baseline justify-between gap-2">
              <h3 id="team-h" class="text-base font-semibold">Admin team</h3>
              <p class="text-sm text-slate-700">
                {{ d.adminSessions }} signed-in {{ d.adminSessions === 1 ? 'device' : 'devices' }}
              </p>
            </div>
            <ul class="mt-2 divide-y divide-black/10 text-sm">
              @for (a of d.admins; track a.id) {
                <li class="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5">
                  <span class="min-w-0 flex-1 basis-52">
                    <span class="font-semibold">{{ a.fullName }}</span>
                    <span class="block break-all text-slate-700">{{ a.email }}</span>
                  </span>
                  <span class="text-slate-700">{{
                    a.role === 'SUPER_ADMIN' ? 'Super admin' : 'Admin'
                  }}</span>
                  <span
                    class="rounded-full px-2.5 py-0.5 text-xs font-medium"
                    [class]="
                      a.twoStep ? 'bg-leaf-50 text-forest-800' : 'bg-marigold-100 text-brand-900'
                    "
                    >{{ a.twoStep ? '✓ Two-step on' : '! Two-step not set up' }}</span
                  >
                  @if (a.suspended) {
                    <span class="rounded-full bg-red-50 px-2.5 py-0.5 text-xs text-red-800"
                      >Suspended</span
                    >
                  }
                  <span class="w-44 text-slate-700">{{
                    a.lastLoginAt
                      ? 'Last in ' + (a.lastLoginAt | date: 'd MMM, h:mm a' : '+0530')
                      : 'Never signed in'
                  }}</span>
                </li>
              }
            </ul>
            <a routerLink="users" class="tap mt-1 text-sm font-semibold text-brand-700 underline"
              >Manage users and roles</a
            >
          </section>

          <section aria-labelledby="people-h" class="glass p-5">
            <h3 id="people-h" class="text-base font-semibold">Accounts by role</h3>
            <dl class="mt-3 flex flex-col gap-2 text-sm">
              @for (r of roles(); track r.label) {
                <div class="flex justify-between gap-3">
                  <dt class="text-slate-700">{{ r.label }}</dt>
                  <dd class="font-semibold tabular-nums">{{ r.count }}</dd>
                </div>
              }
            </dl>
          </section>

          <section aria-labelledby="security-h" class="glass p-5 lg:col-span-2">
            <h3 id="security-h" class="text-base font-semibold">Sign-in security</h3>
            <dl class="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              @for (s of security(); track s.label) {
                <div>
                  <dt class="text-slate-700">{{ s.label }}</dt>
                  <dd class="text-2xl font-semibold">{{ s.count }}</dd>
                </div>
              }
            </dl>
            <p class="mb-3 mt-1 text-sm text-slate-700">
              In the last 24 hours. Below: wrong passwords and codes per day, last 14 days.
            </p>
            <app-trend-chart
              label="Failed sign-ins per day"
              kind="bars"
              unit="count"
              [series]="failed()"
              [labels]="labels()"
              [longLabels]="labels()"
            />
          </section>

          <section aria-labelledby="recent-h" class="glass p-5">
            <h3 id="recent-h" class="text-base font-semibold">Recent sensitive changes</h3>
            <ul class="mt-2 divide-y divide-black/10 text-sm">
              @for (a of d.recentActions; track a.id) {
                <li class="py-2">
                  <span class="font-medium">{{ action(a.action) }}</span>
                  <span class="block text-slate-700"
                    >{{ a.actor ?? 'System' }} · {{ a.at | date: 'd MMM, h:mm a' : '+0530' }}</span
                  >
                </li>
              } @empty {
                <li class="py-2 text-slate-700">Nothing yet.</li>
              }
            </ul>
            <a routerLink="audit" class="tap mt-1 text-sm font-semibold text-brand-700 underline"
              >Open the audit log</a
            >
          </section>
        </div>
      }
    </section>
  `,
})
export class PlatformPanel implements OnInit {
  private readonly api = inject(AdminApi);
  protected readonly data = signal<PlatformDashboard | null>(null);
  protected readonly error = signal<string | null>(null);

  protected readonly roles = computed(() => {
    const by = this.data()?.usersByRole ?? {};
    return [
      { label: 'Customers', count: by['CUSTOMER'] ?? 0 },
      { label: 'Owners', count: by['OWNER'] ?? 0 },
      { label: 'Owner staff', count: by['OWNER_STAFF'] ?? 0 },
      { label: 'Admins', count: by['ADMIN'] ?? 0 },
      { label: 'Super admins', count: by['SUPER_ADMIN'] ?? 0 },
    ];
  });

  protected readonly security = computed(() => {
    const s = this.data()?.last24h;
    return [
      { label: 'Wrong passwords', count: s?.failedSignIns ?? 0 },
      { label: 'Accounts locked', count: s?.lockouts ?? 0 },
      { label: 'Wrong codes', count: s?.twoStepFailures ?? 0 },
      { label: 'Reused sessions ended', count: s?.reusedSessions ?? 0 },
    ];
  });

  protected readonly failed = computed<ChartSeries[]>(() => [
    {
      name: 'Failed sign-ins',
      color: '#c2410c',
      values: (this.data()?.failedSignIns ?? []).map((f) => f.count),
    },
  ]);

  protected readonly labels = computed(() =>
    (this.data()?.failedSignIns ?? []).map((f) =>
      new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
        new Date(`${f.date}T00:00:00Z`),
      ),
    ),
  );

  protected action(code: string): string {
    return ACTIONS[code] ?? code;
  }

  async ngOnInit(): Promise<void> {
    try {
      this.data.set(await this.api.platformDashboard());
    } catch (err) {
      this.error.set(errorMessage(err, "We couldn't load the super admin figures."));
    }
  }
}
