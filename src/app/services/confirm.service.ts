import { Injectable } from '@angular/core';
import { ModalController } from '@ionic/angular';
import {
  ConfirmModalAsyncRun,
  ConfirmModalComponent,
} from '../shared/confirm-modal/confirm-modal.component';

/** Optional hook after the confirm/notice modal is dismissed (OK, Cancel, or backdrop). */
export type ConfirmNotifyOptions = {
  afterDismiss?: () => void;
};

export type ConfirmAndRunOptions = {
  message: string;
  confirmText?: string;
  cancelText?: string;
  tone?: 'default' | 'danger';
  confirmBusyText?: string;
  showInput?: boolean;
  inputPlaceholder?: string;
  inputLabel?: string;
  run: ConfirmModalAsyncRun;
};

@Injectable({ providedIn: 'root' })
export class ConfirmService {
  static readonly TITLE_ARE_YOU_SURE = 'Are you sure?';
  static readonly TITLE_SUCCESS = 'Success';
  static readonly TITLE_ERROR = 'Error';

  constructor(private modalCtrl: ModalController) {}

  async confirm(opts: {
    title: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
    tone?: 'default' | 'danger';
    /** Set false for a single primary button (e.g. acknowledge-only). Default true. */
    showDismiss?: boolean;
    /** Runs after the modal closes (any outcome). */
    afterDismiss?: (confirmed: boolean) => void;
  }): Promise<boolean> {
    const modal = await this.modalCtrl.create({
      component: ConfirmModalComponent,
      cssClass: 'app-confirm-modal',
      backdropDismiss: true,
      componentProps: {
        title: opts.title,
        message: opts.message,
        confirmText: opts.confirmText ?? 'OK',
        cancelText: opts.cancelText ?? 'Cancel',
        tone: opts.tone ?? 'default',
        showDismiss: opts.showDismiss !== false,
        showClose: true,
      },
    });

    await modal.present();
    const result = await modal.onWillDismiss<boolean>();
    const ok = result.role !== 'backdrop' && !!result.data;
    try {
      opts.afterDismiss?.(ok);
    } catch {
      /* ignore */
    }
    return ok;
  }

  /**
   * Standard confirmation — logout-style card ("Are you sure?").
   * With `run`, the modal stays open and the confirm button shows a spinner until Firebase work finishes.
   */
  async confirmAreYouSure(
    opts: ConfirmAndRunOptions | { message: string; confirmText?: string; cancelText?: string; tone?: 'default' | 'danger' }
  ): Promise<boolean> {
    if ('run' in opts && typeof opts.run === 'function') {
      return this.confirmAndRun(opts);
    }
    const simple = opts as {
      message: string;
      confirmText?: string;
      cancelText?: string;
      tone?: 'default' | 'danger';
    };
    return this.confirm({
      title: ConfirmService.TITLE_ARE_YOU_SURE,
      message: simple.message,
      confirmText: simple.confirmText ?? 'Yes',
      cancelText: simple.cancelText ?? 'Cancel',
      tone: simple.tone,
    });
  }

  /** "Are you sure?" + inline busy confirm + optional input; returns true only after successful `run`. */
  async confirmAndRun(opts: ConfirmAndRunOptions): Promise<boolean> {
    const modal = await this.modalCtrl.create({
      component: ConfirmModalComponent,
      cssClass: 'app-confirm-modal',
      backdropDismiss: true,
      componentProps: {
        title: ConfirmService.TITLE_ARE_YOU_SURE,
        message: opts.message,
        confirmText: opts.confirmText ?? 'Yes',
        cancelText: opts.cancelText ?? 'Cancel',
        tone: opts.tone ?? 'default',
        showDismiss: true,
        showClose: true,
        showInput: !!opts.showInput,
        inputPlaceholder: opts.inputPlaceholder ?? '',
        inputLabel: opts.inputLabel ?? '',
        confirmBusyText: opts.confirmBusyText ?? opts.confirmText ?? 'Yes',
        asyncRun: opts.run,
      },
    });

    await modal.present();
    const result = await modal.onWillDismiss<boolean | { error?: string }>();
    if (result.role === 'error') {
      const payload = result.data as { error?: string } | undefined;
      await this.error(payload?.error || 'Something went wrong. Please try again.');
      return false;
    }
    return result.role === 'confirm' && !!result.data;
  }

  /**
   * One-button acknowledgment. Primary **OK** on the right (solid).
   * Optional `afterDismiss` runs after the user dismisses the modal (use to clear related inputs).
   */
  /**
   * Standard in-game back navigation — modal only (no toast).
   * Cancel keeps the player in the round; Confirm exits.
   */
  async confirmGameLeave(): Promise<boolean> {
    return this.confirm({
      title: 'Go back?',
      message: 'Are you sure you want to go back? Your progress will be lost.',
      cancelText: 'Cancel',
      confirmText: 'Confirm',
    });
  }

  /** After a round is finished and saved — exit without “progress will be lost”. */
  async confirmGameExitAfterComplete(): Promise<boolean> {
    return this.confirm({
      title: 'Leave game?',
      message: 'Are you sure you want to exit?',
      cancelText: 'Stay',
      confirmText: 'Exit',
    });
  }

  /** Shown when a tab or action has no items to display. */
  async notifyEmpty(message = 'Nothing to display on this tab.'): Promise<void> {
    await this.notify(message, 'No items available');
  }

  async notify(message: string, title = '', opts?: ConfirmNotifyOptions): Promise<void> {
    await this.confirm({
      title,
      message,
      confirmText: 'OK',
      showDismiss: false,
      afterDismiss: (_confirmed: boolean) => {
        try {
          opts?.afterDismiss?.();
        } catch {
          /* ignore */
        }
      },
    });
  }

  /** Unified success modal (title always "Success"). */
  async success(message: string, opts?: ConfirmNotifyOptions): Promise<void> {
    await this.notify(message, ConfirmService.TITLE_SUCCESS, opts);
  }

  /** Unified error modal. Optional `title` (default "Error"). */
  async error(
    message: string,
    opts?: ConfirmNotifyOptions & { title?: string }
  ): Promise<void> {
    const title = (opts?.title || ConfirmService.TITLE_ERROR).trim() || ConfirmService.TITLE_ERROR;
    const { title: _t, ...rest } = opts || {};
    await this.notify(message, title, rest);
  }
}
