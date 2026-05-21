import {
  ChangeDetectorRef,
  Component,
  EventEmitter,
  Input,
  Output,
} from '@angular/core';
import { IonicModule, PopoverController } from '@ionic/angular';
import { CommonModule } from '@angular/common';
import { MediaService } from '../../services/media.service';
import { ConfirmService } from '../../services/confirm.service';
import { validateProfileImageDataUrl } from '../../utils/profile-image-validation.util';
import { PatientDashboardMenuPopoverComponent } from '../../pages/patients-dashboard/patient-dashboard-menu-popover.component';
import { runAfterOverlayDismiss } from '../../utils/native-media-acquire.util';

@Component({
  selector: 'app-flashcard-edit-photo-section',
  standalone: true,
  imports: [CommonModule, IonicModule],
  templateUrl: './flashcard-edit-photo-section.component.html',
  styleUrls: ['./flashcard-edit-photo-section.component.scss'],
})
export class FlashcardEditPhotoSectionComponent {
  @Input() imageUrl = '';
  @Output() imageUrlChange = new EventEmitter<string>();

  pendingImage: string | null = null;
  isImageConfirmOpen = false;

  private pickingInProgress = false;

  constructor(
    private readonly mediaService: MediaService,
    private readonly confirmService: ConfirmService,
    private readonly popoverCtrl: PopoverController,
    private readonly cdr: ChangeDetectorRef
  ) {}

  /** Same popover flow as Add Flashcard “Choose a different photo”. */
  async openPhotoSourceMenu(ev: Event): Promise<void> {
    if (this.pickingInProgress) return;

    const pop = await this.popoverCtrl.create({
      component: PatientDashboardMenuPopoverComponent,
      componentProps: { variant: 'photoPick' },
      event: ev,
      showBackdrop: true,
      translucent: true,
      dismissOnSelect: true,
      arrow: true,
      cssClass: 'patient-dashboard-menu-popover',
    });
    await pop.present();
    const { data } = await pop.onDidDismiss<string>();
    if (data === 'camera') {
      runAfterOverlayDismiss(() => void this.runImagePick(() => this.mediaService.takePhoto()));
    } else if (data === 'gallery') {
      runAfterOverlayDismiss(() => void this.runImagePick(() => this.mediaService.chooseFromGallery()));
    }
  }

  cancelPendingImage(): void {
    this.resetPickerState();
  }

  confirmPendingImage(): void {
    if (!this.pendingImage) return;
    this.imageUrl = this.pendingImage;
    this.imageUrlChange.emit(this.pendingImage);
    this.resetPickerState();
  }

  private async runImagePick(pick: () => Promise<string>): Promise<void> {
    if (this.pickingInProgress) return;

    this.pickingInProgress = true;
    this.resetPickerState();

    try {
      const dataUrl = await pick();
      const url = (dataUrl || '').trim();
      if (!url) {
        this.resetPickerState();
        return;
      }
      await this.handleNewImageCandidate(url);
    } catch (e) {
      if (this.mediaService.isUserCancelledMediaError(e)) {
        this.resetPickerState();
        return;
      }
      console.error('Image pick failed:', e);
      this.resetPickerState();
      const msg =
        e instanceof Error && e.message && e.message !== 'CANCELLED'
          ? e.message
          : 'Could not get an image. Please try again.';
      await this.confirmService.notify(msg, 'Photo');
    } finally {
      this.pickingInProgress = false;
      this.cdr.markForCheck();
    }
  }

  /** Clears temporary preview/confirm state without changing the saved edit image. */
  private resetPickerState(): void {
    this.pendingImage = null;
    this.isImageConfirmOpen = false;
    this.cdr.markForCheck();
  }

  private async handleNewImageCandidate(dataUrl: string): Promise<void> {
    const url = (dataUrl || '').trim();
    if (!url) {
      this.resetPickerState();
      return;
    }

    if (url.startsWith('data:video/')) {
      await this.confirmService.notify(
        'Please choose an image only. Videos are not supported here.',
        'Invalid image'
      );
      this.resetPickerState();
      return;
    }

    const validation = validateProfileImageDataUrl(url);
    if (!validation.ok) {
      await this.confirmService.notify(validation.message, 'Invalid image');
      this.resetPickerState();
      return;
    }

    this.pendingImage = url;
    this.isImageConfirmOpen = true;
    this.cdr.markForCheck();
  }
}
