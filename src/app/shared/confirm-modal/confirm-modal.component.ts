import { Component, Input } from '@angular/core';
import { IonicModule, ModalController } from '@ionic/angular';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

export type ConfirmModalRole = 'confirm' | 'cancel' | 'alternate';

/** Runs on confirm; modal stays open with button spinner until resolved. */
export type ConfirmModalAsyncRun = (inputValue: string) => Promise<void>;

@Component({
  selector: 'app-confirm-modal',
  standalone: true,
  imports: [CommonModule, IonicModule, FormsModule],
  templateUrl: './confirm-modal.component.html',
  styleUrls: ['./confirm-modal.component.scss']
})
export class ConfirmModalComponent {
  /** Dialog title; omit in callers with empty string for message-only notices. */
  @Input() title = '';
  @Input() message = '';
  @Input() confirmText = 'OK';
  /** Dismiss action (left, outline): Cancel, Close, or Decline — keep wording consistent per flow. */
  @Input() cancelText = 'Cancel';
  @Input() tone: 'default' | 'danger' = 'default';
  /** When false, only the primary button is shown (typical for simple notices). */
  @Input() showDismiss = true;
  /** Optional third action (stacked layout when set). */
  @Input() alternateText = '';
  /** Upper-right dismiss control (matches app back/close icon style). */
  @Input() showClose = true;
  /** Optional text field (e.g. invite contact) inside the same card layout. */
  @Input() showInput = false;
  @Input() inputPlaceholder = '';
  @Input() inputLabel = '';
  /** When set, confirm runs this before dismiss; shows spinner on primary button. */
  @Input() asyncRun: ConfirmModalAsyncRun | null = null;
  /** Label on primary button while asyncRun is in flight. */
  @Input() confirmBusyText = '';

  inputValue = '';
  inputError = '';
  confirmBusy = false;

  constructor(private modalCtrl: ModalController) {}

  get hasAlternate(): boolean {
    return !!this.alternateText?.trim();
  }

  get primaryBusyLabel(): string {
    return (this.confirmBusyText || this.confirmText || 'OK').trim();
  }

  get interactionLocked(): boolean {
    return this.confirmBusy;
  }

  cancel() {
    if (this.interactionLocked) return;
    void this.modalCtrl.dismiss(false, 'cancel' satisfies ConfirmModalRole);
  }

  close() {
    if (this.interactionLocked) return;
    void this.modalCtrl.dismiss(false, 'cancel' satisfies ConfirmModalRole);
  }

  async confirm() {
    if (this.interactionLocked) return;

    if (this.showInput && !(this.inputValue || '').trim()) {
      this.inputError = 'This field is required.';
      return;
    }
    this.inputError = '';

    if (!this.asyncRun) {
      void this.modalCtrl.dismiss(true, 'confirm' satisfies ConfirmModalRole);
      return;
    }

    this.confirmBusy = true;
    try {
      await this.asyncRun((this.inputValue || '').trim());
      void this.modalCtrl.dismiss(true, 'confirm' satisfies ConfirmModalRole);
    } catch (e: unknown) {
      this.confirmBusy = false;
      const msg = e instanceof Error ? e.message : 'Something went wrong. Please try again.';
      void this.modalCtrl.dismiss({ error: msg }, 'error');
    }
  }

  alternate() {
    if (this.interactionLocked) return;
    void this.modalCtrl.dismiss('alternate', 'alternate' satisfies ConfirmModalRole);
  }
}

