import { Injectable } from '@angular/core';
import { ConfirmService } from './confirm.service';

/** @deprecated Use ConfirmService.notify — kept so call sites stay modal-only (no Ionic toasts). */
@Injectable({ providedIn: 'root' })
export class AppToastService {
  constructor(private confirmService: ConfirmService) {}

  async show(
    message: string,
    opts?: { duration?: number; color?: string; position?: 'top' | 'middle' | 'bottom' }
  ): Promise<void> {
    void opts?.duration;
    void opts?.position;
    const lower = message.toLowerCase();
    let title = '';
    if (opts?.color === 'danger') {
      title = "Couldn't save";
    } else if (opts?.color === 'warning') {
      title = 'Please check';
    } else if (/delet|removed|removed/i.test(lower)) {
      title = 'Deleted';
    } else if (opts?.color === 'success' || /approv|accept|sent|saved|success/i.test(lower)) {
      title = 'Success';
    }
    await this.confirmService.notify(message, title);
  }
}
