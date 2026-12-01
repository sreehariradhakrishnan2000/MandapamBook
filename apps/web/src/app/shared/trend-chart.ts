import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { compactInr, wholeInr } from './chart-format';

export interface ChartSeries {
  name: string;
  /** Hex. Pairs used here are checked for colour-blind separation and 3:1 contrast. */
  color: string;
  values: number[];
}

const HEIGHT = 208;
const PAD = { top: 12, right: 8, bottom: 24, left: 48 };
const BAR_MAX = 24;

/** Rounds up to a tidy axis maximum with four or fewer steps: 0 / 2 / 4 / 6. */
export function niceScale(max: number, integers: boolean): number[] {
  if (max <= 0) return integers ? [0, 1] : [0, 100_00];
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  let step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  if (integers) step = Math.max(1, Math.ceil(step));
  const ticks = [0];
  while ((ticks.at(-1) ?? 0) < max) ticks.push(ticks.length * step);
  return ticks;
}

/**
 * A line or stacked-column chart over time. The reading under the pointer (or the arrow
 * keys) shows every series at that point; "Show as a table" has every value.
 */
@Component({
  selector: 'app-trend-chart',
  host: { class: 'block' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (series().length > 1) {
      <ul class="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700">
        @for (s of series(); track s.name) {
          <li class="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              [class]="kind() === 'line' ? 'h-0.5 w-4 rounded-full' : 'size-2.5 rounded-sm'"
              [style.background]="s.color"
            ></span>
            {{ s.name }}
          </li>
        }
      </ul>
    }
    <div
      class="relative touch-pan-y select-none rounded-xl"
      tabindex="0"
      role="img"
      [attr.aria-label]="label() + '. ' + summary() + ' Use the arrow keys to read each point.'"
      (pointermove)="point($event)"
      (pointerdown)="point($event)"
      (pointerleave)="active.set(null)"
      (blur)="active.set(null)"
      (keydown)="key($event)"
    >
      <svg
        aria-hidden="true"
        class="block w-full"
        [attr.viewBox]="'0 0 ' + width() + ' ' + height"
        [attr.height]="height"
      >
        @for (t of ticks(); track t) {
          <line
            [attr.x1]="pad.left"
            [attr.x2]="width() - pad.right"
            [attr.y1]="y(t)"
            [attr.y2]="y(t)"
            stroke="#1c1917"
            [attr.stroke-opacity]="t === 0 ? 0.22 : 0.08"
          />
          <text
            [attr.x]="pad.left - 8"
            [attr.y]="y(t) + 4"
            text-anchor="end"
            class="tabular-nums"
            font-size="11"
            fill="#57504a"
          >
            {{ short(t) }}
          </text>
        }
        @for (l of xLabels(); track l.x) {
          <text
            [attr.x]="l.x"
            [attr.y]="height - 6"
            [attr.text-anchor]="l.anchor"
            font-size="11"
            fill="#57504a"
          >
            {{ l.text }}
          </text>
        }

        @if (kind() === 'bars') {
          @for (b of bars(); track b.key) {
            <path
              [attr.d]="b.d"
              [attr.fill]="b.color"
              [attr.opacity]="active() === null || active() === b.index ? 1 : 0.45"
            />
          }
        } @else {
          @for (l of lines(); track l.name) {
            <path [attr.d]="l.area" [attr.fill]="l.color" fill-opacity="0.1" />
            <path
              [attr.d]="l.line"
              fill="none"
              [attr.stroke]="l.color"
              stroke-width="2"
              stroke-linejoin="round"
              stroke-linecap="round"
            />
          }
          @if (active() !== null) {
            <line
              [attr.x1]="x(active()!)"
              [attr.x2]="x(active()!)"
              [attr.y1]="pad.top"
              [attr.y2]="height - pad.bottom"
              stroke="#1c1917"
              stroke-opacity="0.3"
            />
          }
          @for (s of series(); track s.name) {
            @let i = active() ?? s.values.length - 1;
            <circle
              [attr.cx]="x(i)"
              [attr.cy]="y(s.values[i] ?? 0)"
              r="4"
              [attr.fill]="s.color"
              stroke="#fff"
              stroke-width="2"
            />
          }
        }
      </svg>

      @if (active() !== null) {
        @let i = active()!;
        <div
          class="pointer-events-none absolute top-0 z-10 min-w-32 rounded-2xl border border-white bg-white/95 px-3 py-2 text-xs text-slate-700 shadow-lg"
          [style.left.px]="tip().left"
          [style.right.px]="tip().right"
        >
          <p class="text-slate-600">{{ longLabels()[i] }}</p>
          @for (s of series(); track s.name) {
            <p class="mt-1 flex items-center gap-1.5 whitespace-nowrap">
              <span
                aria-hidden="true"
                class="h-0.5 w-3 rounded-full"
                [style.background]="s.color"
              ></span>
              <strong class="text-sm font-semibold text-ink">{{ full(s.values[i] ?? 0) }}</strong>
              {{ s.name }}
            </p>
          }
        </div>
      }
    </div>
    <p class="sr-only" aria-live="polite">{{ reading() }}</p>

    <details class="mt-1 text-xs text-slate-700">
      <summary class="tap cursor-pointer underline">Show as a table</summary>
      <div class="max-h-56 overflow-auto" tabindex="0" role="region" [attr.aria-label]="label()">
        <table class="w-full text-left tabular-nums">
          <caption class="sr-only">
            {{
              label()
            }}
          </caption>
          <thead>
            <tr>
              <th scope="col" class="py-1 pr-3 font-medium">Period</th>
              @for (s of series(); track s.name) {
                <th scope="col" class="py-1 pr-3 text-right font-medium">{{ s.name }}</th>
              }
            </tr>
          </thead>
          <tbody>
            @for (l of longLabels(); track $index; let i = $index) {
              <tr class="border-t border-black/5">
                <th scope="row" class="py-1 pr-3 font-normal">{{ l }}</th>
                @for (s of series(); track s.name) {
                  <td class="py-1 pr-3 text-right">{{ full(s.values[i] ?? 0) }}</td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    </details>
  `,
})
export class TrendChart {
  readonly label = input.required<string>();
  readonly series = input.required<ChartSeries[]>();
  /** Short x-axis labels, and the fuller ones for the reading and the table. */
  readonly labels = input.required<string[]>();
  readonly longLabels = input.required<string[]>();
  readonly kind = input<'line' | 'bars'>('line');
  readonly unit = input<'inr' | 'count'>('inr');

  protected readonly height = HEIGHT;
  protected readonly pad = PAD;
  protected readonly width = signal(560);
  protected readonly active = signal<number | null>(null);

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroy = inject(DestroyRef);
    // Drawn at its real pixel width, so text and lines never stretch.
    afterNextRender(() => {
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(([e]) => {
        const w = Math.round(e?.contentRect.width ?? 0);
        if (w > 0) this.width.set(Math.max(240, w));
      });
      ro.observe(host);
      destroy.onDestroy(() => ro.disconnect());
    });
  }

  private readonly count = computed(() => this.labels().length);
  private readonly max = computed(() => {
    const all = this.series().map((s) => s.values);
    return this.kind() === 'bars'
      ? Math.max(0, ...this.labels().map((_, i) => all.reduce((t, v) => t + (v[i] ?? 0), 0)))
      : Math.max(0, ...all.flat());
  });
  protected readonly ticks = computed(() => niceScale(this.max(), this.unit() === 'count'));

  /** Width of the slot each point or column sits in. */
  private readonly slot = computed(
    () => (this.width() - PAD.left - PAD.right) / Math.max(1, this.count()),
  );

  protected x(i: number): number {
    return PAD.left + this.slot() * (i + 0.5);
  }

  protected y(v: number): number {
    const top = this.ticks().at(-1) || 1;
    return HEIGHT - PAD.bottom - (v / top) * (HEIGHT - PAD.top - PAD.bottom);
  }

  protected readonly lines = computed(() => {
    const base = this.y(0);
    return this.series().map((s) => {
      const pts = s.values.map((v, i) => `${this.x(i).toFixed(1)},${this.y(v).toFixed(1)}`);
      const line = `M${pts.join('L')}`;
      const last = this.x(s.values.length - 1).toFixed(1);
      return {
        name: s.name,
        color: s.color,
        line,
        area: `${line}L${last},${base}L${this.x(0).toFixed(1)},${base}Z`,
      };
    });
  });

  protected readonly bars = computed(() => {
    const w = Math.min(BAR_MAX, Math.max(2, this.slot() - 2));
    const out: { key: string; index: number; color: string; d: string }[] = [];
    for (let i = 0; i < this.count(); i++) {
      const parts = this.series().filter((s) => (s.values[i] ?? 0) > 0);
      let sum = 0;
      parts.forEach((s, p) => {
        const value = s.values[i] ?? 0;
        // A 2px gap separates stacked parts; only the top one is rounded.
        const bottom = this.y(sum) - (p > 0 ? 2 : 0);
        sum += value;
        const top = Math.min(this.y(sum), bottom - 1);
        const x = this.x(i) - w / 2;
        const r = p === parts.length - 1 ? Math.min(4, w / 2, bottom - top) : 0;
        out.push({
          key: `${s.name}-${i}`,
          index: i,
          color: s.color,
          d: `M${x},${bottom}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${bottom}Z`,
        });
      });
    }
    return out;
  });

  /** As many x labels as fit without touching; the last one always shows. */
  protected readonly xLabels = computed(() => {
    const n = this.count();
    const every = Math.max(1, Math.ceil(56 / this.slot()));
    return this.labels()
      .map((text, i) => ({
        text,
        i,
        x: Math.min(this.x(i), i === n - 1 ? this.width() - PAD.right : Infinity),
        anchor: i === n - 1 && this.slot() < 40 ? 'end' : 'middle',
      }))
      .filter((l) => (n - 1 - l.i) % every === 0)
      .map((l) => (l.anchor === 'end' ? { ...l, x: this.width() - PAD.right } : l));
  });

  /** Beside the point, on the side with more room, so it never covers what it describes. */
  protected readonly tip = computed(() => {
    const x = this.x(this.active() ?? 0);
    return x > this.width() / 2
      ? { left: null, right: this.width() - x + 12 }
      : { left: x + 12, right: null };
  });

  protected readonly summary = computed(() =>
    this.series()
      .map((s) => `${s.name}: ${this.full(s.values.reduce((a, b) => a + b, 0))} in total.`)
      .join(' '),
  );

  protected readonly reading = computed(() => {
    const i = this.active();
    if (i === null) return '';
    const values = this.series().map((s) => `${s.name} ${this.full(s.values[i] ?? 0)}`);
    return `${this.longLabels()[i] ?? ''}: ${values.join(', ')}`;
  });

  protected short(v: number): string {
    return this.unit() === 'inr' ? compactInr(v) : String(v);
  }

  protected full(v: number): string {
    return this.unit() === 'inr' ? wholeInr(v) : String(v);
  }

  protected point(e: PointerEvent): void {
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const i = Math.floor((e.clientX - box.left - PAD.left) / this.slot());
    this.active.set(Math.max(0, Math.min(this.count() - 1, i)));
  }

  protected key(e: KeyboardEvent): void {
    const last = this.count() - 1;
    const now = this.active();
    const next =
      e.key === 'ArrowRight'
        ? Math.min(last, (now ?? -1) + 1)
        : e.key === 'ArrowLeft'
          ? Math.max(0, (now ?? last + 1) - 1)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : e.key === 'Escape'
                ? null
                : undefined;
    if (next === undefined) return;
    e.preventDefault();
    this.active.set(next);
  }
}
