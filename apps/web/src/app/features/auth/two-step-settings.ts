import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AuthService, errorMessage } from '../../core/auth/auth.service';

/** Account page, admins only: two-step sign-in status and fresh backup codes. */
@Component({
  selector: 'app-two-step-settings',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="two-step-heading" class="flex flex-col gap-3">
      <h2 id="two-step-heading" class="font-display text-lg font-medium">Two-step sign-in</h2>
      @if (status(); as s) {
        <p class="text-sm text-slate-700">
          @if (s.enabled) {
            On. Signing in needs your password and a code from your authenticator app.
            <strong>{{ s.recoveryCodesLeft }}</strong> of 10 backup codes left.
          } @else {
            Not set up yet. You will set it up at your next sign-in.
          }
        </p>
        @if (s.enabled) {
          @if (codes(); as list) {
            <p class="text-sm text-slate-700">
              Your new backup codes (the old ones no longer work). Save them now; they are shown
              only once.
            </p>
            <ul class="grid max-w-sm grid-cols-2 gap-2 rounded-xl bg-slate-50 p-4 font-mono">
              @for (c of list; track c) {
                <li>{{ c }}</li>
              }
            </ul>
          } @else {
            <form class="flex flex-wrap items-end gap-2" (ngSubmit)="renew()" novalidate>
              <label class="flex flex-col gap-1 text-sm" for="renew-code">
                New backup codes: enter a code from your app
                <input
                  id="renew-code"
                  name="code"
                  class="w-40 rounded-xl border border-slate-300 px-3 py-2 font-mono tracking-widest"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  maxlength="6"
                  [(ngModel)]="code"
                />
              </label>
              <button
                type="submit"
                class="tap rounded-xl border border-slate-300 px-3 py-2 text-sm"
                [disabled]="busy()"
              >
                {{ busy() ? 'Checking…' : 'Get new backup codes' }}
              </button>
            </form>
          }
        }
      }
      @if (error()) {
        <p class="text-sm text-red-700" role="alert">{{ error() }}</p>
      }
    </section>
  `,
})
export class TwoStepSettings implements OnInit {
  private readonly auth = inject(AuthService);
  protected readonly status = signal<{ enabled: boolean; recoveryCodesLeft: number } | null>(null);
  protected readonly codes = signal<string[] | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected code = '';

  async ngOnInit(): Promise<void> {
    try {
      this.status.set(await this.auth.twoStepStatus());
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected async renew(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const codes = await this.auth.renewRecoveryCodes(this.code.trim());
      this.codes.set(codes);
      this.status.set({ enabled: true, recoveryCodesLeft: codes.length });
    } catch (err) {
      this.error.set(errorMessage(err, "That code didn't work. Try again."));
    } finally {
      this.code = '';
      this.busy.set(false);
    }
  }
}
