import {
  Directive,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnDestroy,
  Output,
  Renderer2,
} from '@angular/core';

/**
 * Emits after the user holds for `appLongPressMs` (default 3s).
 * Suppresses the following click when a long-press completes.
 */
@Directive({
  selector: '[appLongPress]',
  standalone: true,
})
export class LongPressDirective implements OnDestroy {
  @Input() appLongPressMs = 3000;
  @Input() appLongPressDisabled = false;
  @Output() appLongPress = new EventEmitter<void>();
  /** Progress 0–1 while holding (optional UI ring). */
  @Output() appLongPressProgress = new EventEmitter<number>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private longPressFired = false;
  private progressEl: HTMLElement | null = null;

  constructor(
    private el: ElementRef<HTMLElement>,
    private renderer: Renderer2
  ) {}

  @HostListener('pointerdown', ['$event'])
  onPointerDown(ev: PointerEvent): void {
    if (this.appLongPressDisabled || ev.button !== 0) return;
    this.clearTimer();
    this.longPressFired = false;
    this.startedAt = Date.now();
    this.showProgressRing();

    this.timer = setInterval(() => {
      const elapsed = Date.now() - this.startedAt;
      const p = Math.min(1, elapsed / this.appLongPressMs);
      this.appLongPressProgress.emit(p);
      this.updateProgressRing(p);
      if (elapsed >= this.appLongPressMs) {
        this.longPressFired = true;
        this.clearTimer();
        this.removeProgressRing();
        this.appLongPress.emit();
      }
    }, 50);
  }

  @HostListener('pointerup')
  @HostListener('pointerleave')
  @HostListener('pointercancel')
  onPointerEnd(): void {
    this.clearTimer();
    this.removeProgressRing();
  }

  @HostListener('click', ['$event'])
  onClick(ev: Event): void {
    if (this.longPressFired) {
      ev.preventDefault();
      ev.stopPropagation();
      this.longPressFired = false;
    }
  }

  ngOnDestroy(): void {
    this.clearTimer();
    this.removeProgressRing();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.appLongPressProgress.emit(0);
  }

  private showProgressRing(): void {
    if (this.progressEl) return;
    const host = this.el.nativeElement;
    this.renderer.addClass(host, 'long-press-host');
    this.progressEl = this.renderer.createElement('span');
    this.renderer.addClass(this.progressEl, 'long-press-ring');
    this.renderer.appendChild(host, this.progressEl);
  }

  private updateProgressRing(progress: number): void {
    if (!this.progressEl) return;
    const deg = Math.round(progress * 360);
    this.renderer.setStyle(
      this.progressEl,
      'background',
      `conic-gradient(var(--app-primary, #6a2c8f) ${deg}deg, rgba(255,255,255,0.25) ${deg}deg)`
    );
  }

  private removeProgressRing(): void {
    if (this.progressEl) {
      this.renderer.removeChild(this.el.nativeElement, this.progressEl);
      this.progressEl = null;
    }
    this.renderer.removeClass(this.el.nativeElement, 'long-press-host');
  }
}
