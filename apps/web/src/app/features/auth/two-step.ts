import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { TwoStepSetup } from '@mandapambook/shared';
import { AuthService, errorMessage } from '../../core/auth/auth.service';
import { BUTTON_CLASS, INPUT_CLASS } from '../../shared/form-field';

/**
 * The second step of an admin sign-in: set up an authenticator app (first time), or enter
 * its 6-digit code. The first time, it then shows the backup codes once.
 */
@Component({
  selector: 'app-two-step',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (codes(); as list) {
      <h1 class="font-display text-3xl font-medium">Save your backup codes</h1>
      <p class="mt-1 text-slate-600">
        If your phone is lost or not with you, each code lets you sign in once. Keep them somewhere
        safe and private, like a password manager or a printed copy. They are shown only now.
      </p>
      <ul
        class="mt-4 grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-4 font-mono text-base"
        aria-label="Backup codes"
      >
        @for (c of list; track c) {
          <li>{{ c }}</li>
        }
      </ul>
      <div class="mt-3 flex flex-wrap gap-3 text-sm">
        <button type="button" class="tap text-brand-700 underline" (click)="copy(list)">
          {{ copied() ? 'Copied' : 'Copy all' }}
        </button>
        <button type="button" class="tap text-brand-700 underline" (click)="download(list)">
          Download as a text file
        </button>
      </div>
      <label class="mt-4 flex items-center gap-2 text-sm">
        <input type="checkbox" class="size-4" [(ngModel)]="saved" />
        I have saved my backup codes
      </label>
      <button
        type="button"
        [class]="buttonClass + ' mt-4 w-full'"
        [disabled]="!saved"
        (click)="finished.emit()"
      >
        Continue
      </button>
    } @else {
      <h1 class="font-display text-3xl font-medium">
        {{ mode() === 'setup' ? 'Set up two-step sign-in' : 'Two-step sign-in' }}
      </h1>
      @if (mode() === 'setup') {
        <p class="mt-1 text-slate-600">
          Admin accounts need a code from an authenticator app as well as the password, so a stolen
          password alone can't open the admin panel.
        </p>
        <ol class="mt-4 list-decimal space-y-3 pl-5 text-sm text-slate-700">
          <li>
            Install an authenticator app on your phone, for example Google Authenticator or
            Microsoft Authenticator.
          </li>
          <li>
            In the app, add an account and scan this QR code.
            @if (setup(); as s) {
              <img
                [src]="s.qrCode"
                alt="QR code for adding MandapamBook to your authenticator app"
                width="200"
                height="200"
                class="mt-2 rounded-lg border border-slate-200 bg-white p-1"
              />
              <span class="mt-2 block text-slate-600">
                Can't scan it? Enter this key instead:
                <code class="block break-all font-mono text-base text-slate-900">{{
                  s.secret
                }}</code>
              </span>
            } @else if (!formError()) {
              <span class="mt-2 block text-slate-500">Loading the QR code…</span>
            }
          </li>
          <li>Type the 6-digit code the app shows.</li>
        </ol>
      } @else {
        <p class="mt-1 text-slate-600">Enter the 6-digit code from your authenticator app.</p>
      }

      <form class="mt-5 flex flex-col gap-4" (ngSubmit)="submit()" novalidate>
        @if (formError()) {
          <p class="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
            {{ formError() }}
          </p>
        }
        <label class="flex flex-col gap-1 text-sm font-medium" for="two-step-code">
          {{ mode() === 'setup' ? 'Code from the app' : 'Code' }}
          <input
            id="two-step-code"
            name="code"
            [class]="inputClass + ' font-mono tracking-widest'"
            [(ngModel)]="code"
            autocomplete="one-time-code"
            [attr.inputmode]="mode() === 'setup' ? 'numeric' : null"
            maxlength="20"
          />
        </label>
        <button type="submit" [class]="buttonClass" [disabled]="busy()">
          {{ busy() ? 'Checking…' : mode() === 'setup' ? 'Turn on and sign in' : 'Sign in' }}
        </button>
      </form>
      @if (mode() === 'code') {
        <p class="mt-4 text-sm text-slate-600">
          Phone not with you? Type one of your backup codes in the box instead. Lost both? Ask a
          super admin to reset your two-step sign-in.
        </p>
      }
      <button type="button" class="tap mt-4 text-sm text-brand-700 underline" (click)="back.emit()">
        Back to sign in
      </button>
    }
  `,
})
export class TwoStep implements OnInit {
  private readonly auth = inject(AuthService);
  readonly mode = input.required<'setup' | 'code'>();
  /** Signed in (after the backup codes, the first time). */
  readonly finished = output();
  readonly back = output();

  protected readonly inputClass = INPUT_CLASS;
  protected readonly buttonClass = BUTTON_CLASS;
  protected readonly setup = signal<TwoStepSetup | null>(null);
  protected readonly codes = signal<string[] | null>(null);
  protected readonly busy = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly copied = signal(false);
  protected code = '';
  protected saved = false;

  async ngOnInit(): Promise<void> {
    if (this.mode() !== 'setup') return;
    try {
      this.setup.set(await this.auth.twoStepSetup());
    } catch (err) {
      this.formError.set(errorMessage(err, "We couldn't load the QR code. Sign in again."));
    }
  }

  protected async submit(): Promise<void> {
    const code = this.code.trim();
    if (code.length < 6) {
      this.formError.set('Enter the 6-digit code from your app.');
      return;
    }
    this.busy.set(true);
    this.formError.set(null);
    try {
      const codes = await this.auth.twoStepVerify(code);
      if (codes) this.codes.set(codes);
      else this.finished.emit();
    } catch (err) {
      this.code = '';
      this.formError.set(errorMessage(err, "That code didn't work. Try again."));
    } finally {
      this.busy.set(false);
    }
  }

  protected async copy(list: string[]): Promise<void> {
    try {
      await navigator.clipboard.writeText(list.join('\n'));
      this.copied.set(true);
    } catch {
      this.formError.set('Copying is blocked in this browser. Download them or write them down.');
    }
  }

  protected download(list: string[]): void {
    const text = `MandapamBook backup codes\nEach code works once.\n\n${list.join('\n')}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mandapambook-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  }
}
