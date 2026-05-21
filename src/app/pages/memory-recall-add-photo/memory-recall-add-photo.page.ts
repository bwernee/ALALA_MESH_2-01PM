import { Component } from '@angular/core';
import { Router, ActivatedRoute } from '@angular/router';
import { runAfterOverlayDismiss } from '../../utils/native-media-acquire.util';
import { PopoverController, ViewWillEnter } from '@ionic/angular';
import { PatientDashboardMenuPopoverComponent } from '../patients-dashboard/patient-dashboard-menu-popover.component';
import { FirebaseService } from '../../services/firebase.service';
import { ConfirmService } from '../../services/confirm.service';
import { MediaService } from '../../services/media.service';
import { prepareImageDataUrlForFirebase } from '../../utils/firebase-image-prep';

type MrPicture = { id: string; label: string; src: string; createdAt: number };

const MAX_UPLOADS = 9;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
/** Same minimum as Personal Recall — used for success progress copy only. */
const MIN_IMAGES_FOR_GAME = 6;

@Component({
  selector: 'app-memory-recall-add-photo',
  templateUrl: './memory-recall-add-photo.page.html',
  styleUrls: ['./memory-recall-add-photo.page.scss'],
  standalone: false,
})
export class MemoryRecallAddPhotoPage implements ViewWillEnter {
  /** Main page — user may fill before or after choosing a photo. */
  photoName = '';
  /** Shown only inside the preview modal until dismissed. */
  modalImageUrl: string | null = null;
  /** Set when user taps Confirm in the preview modal; used for Save. */
  confirmedImageDataUrl: string | null = null;
  selectedFileLabel = '';
  previewModalOpen = false;
  isSaving = false;

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private firebaseService: FirebaseService,
    private mediaService: MediaService,
    private confirmService: ConfirmService,
    private popoverCtrl: PopoverController
  ) {}

  private readPatientMode(): boolean {
    try {
      return localStorage.getItem('patientMode') === 'true';
    } catch {
      return false;
    }
  }

  async ionViewWillEnter(): Promise<void> {
    if (this.readPatientMode()) {
      void this.router.navigate(['/memory-recall-personal'], { replaceUrl: true });
      return;
    }
    const n = await this.countSavedPictures();
    if (n >= MAX_UPLOADS) {
      await this.confirmService.notify(
        'You can save up to 9 photos. Remove one on the previous screen, then try again.',
        'Photo limit'
      );
      await this.router.navigate(['/memory-recall-personal'], { replaceUrl: true });
      return;
    }
    this.resetForm();

    const open = this.route.snapshot.queryParamMap.get('open');
    if (open === 'camera' || open === 'gallery') {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {},
        replaceUrl: true,
      });
      if (open === 'camera') {
        runAfterOverlayDismiss(() => void this.openCamera());
      } else {
        runAfterOverlayDismiss(() => void this.openGallery());
      }
    }
  }

  private resetForm(): void {
    this.photoName = '';
    this.modalImageUrl = null;
    this.confirmedImageDataUrl = null;
    this.selectedFileLabel = '';
    this.previewModalOpen = false;
  }

  get trimmedName(): string {
    return this.photoName.trim();
  }

  private async countSavedPictures(): Promise<number> {
    const local = this.readLocalPictures();
    let remote: MrPicture[] = [];
    try {
      remote = await this.firebaseService.getMemoryRecallPicturesOnce();
    } catch {
      /* offline */
    }
    const byId = new Map<string, MrPicture>();
    for (const p of local) byId.set(p.id, p);
    for (const p of remote) byId.set(p.id, p);
    return byId.size;
  }

  private readLocalPictures(): MrPicture[] {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const list = JSON.parse(raw) as MrPicture[];
      return Array.isArray(list) ? list.filter(p => p?.id && p?.src) : [];
    } catch {
      return [];
    }
  }

  private persistLocalPicture(entry: MrPicture): void {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const merged = new Map<string, MrPicture>();
      for (const p of this.readLocalPictures()) merged.set(p.id, p);
      merged.set(entry.id, entry);
      const out = [...merged.values()].sort((a, b) => b.createdAt - a.createdAt);
      localStorage.setItem(key, JSON.stringify(out));
    } catch (e) {
      console.warn('persistLocalPicture', e);
    }
  }

  goBack(): void {
    if (this.isSaving) return;
    void this.router.navigate(['/memory-recall-personal']);
  }

  async openGallery(): Promise<void> {
    if (this.isSaving) return;
    try {
      const url = await this.mediaService.chooseFromGallery();
      await this.applyPickedImage(url, 'Gallery photo');
    } catch (e) {
      if (this.isUserCancelledPick(e)) return;
      const msg = e instanceof Error ? e.message : 'Could not open your photos. Please try again.';
      await this.confirmService.notify(msg, 'Choose photo');
    }
  }

  async openCamera(): Promise<void> {
    if (this.isSaving) return;
    try {
      const url = await this.mediaService.takePhoto();
      await this.applyPickedImage(url, 'Camera photo');
    } catch (e) {
      if (this.isUserCancelledPick(e)) return;
      const msg = e instanceof Error ? e.message : 'Could not use the camera. Please try again.';
      await this.confirmService.notify(msg, 'Camera');
    }
  }

  private isUserCancelledPick(e: unknown): boolean {
    return this.mediaService.isUserCancelledMediaError(e);
  }

  private async applyPickedImage(dataUrl: string, sourceLabel: string): Promise<void> {
    const check = this.validatePickedImage(dataUrl);
    if (!check.ok) {
      await this.confirmService.notify(check.message, check.title);
      return;
    }
    this.modalImageUrl = dataUrl;
    this.selectedFileLabel = sourceLabel;
    this.previewModalOpen = true;
  }

  private validatePickedImage(dataUrl: string): { ok: true } | { ok: false; title: string; message: string } {
    const trimmed = (dataUrl || '').trim();
    if (!trimmed.startsWith('data:image/')) {
      return {
        ok: false,
        title: 'Invalid file',
        message: 'Please choose a JPG or PNG photo only.',
      };
    }
    const semi = trimmed.indexOf(';');
    const comma = trimmed.indexOf(',');
    if (semi < 8 || comma < semi) {
      return { ok: false, title: 'Invalid file', message: 'Please choose a JPG or PNG photo only.' };
    }
    const mime = trimmed.slice(5, semi).toLowerCase().trim();
    const allowed = mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png';
    if (!allowed) {
      return {
        ok: false,
        title: 'Invalid file type',
        message: 'Only JPG and PNG images are allowed. Please pick another photo.',
      };
    }
    const bytes = this.estimateDataUrlBytes(trimmed);
    if (bytes > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        title: 'File too large',
        message: 'This photo is larger than 5 MB. Please choose a smaller JPG or PNG.',
      };
    }
    return { ok: true };
  }

  private estimateDataUrlBytes(dataUrl: string): number {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return Number.MAX_SAFE_INTEGER;
    const b64 = dataUrl.slice(comma + 1).replace(/\s/g, '');
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - padding;
  }

  /** Confirm preview — keep image for Save; does not upload. */
  confirmPreview(): void {
    if (!this.modalImageUrl) return;
    this.confirmedImageDataUrl = this.modalImageUrl;
    this.previewModalOpen = false;
  }

  modalCancel(): void {
    if (this.isSaving) return;
    this.previewModalOpen = false;
  }

  onPreviewModalDismiss(): void {
    this.previewModalOpen = false;
    this.modalImageUrl = null;
  }

  clearChosenPhoto(): void {
    if (this.isSaving) return;
    this.confirmedImageDataUrl = null;
    this.selectedFileLabel = '';
  }

  async openPhotoSourceMenu(ev: Event): Promise<void> {
    if (this.isSaving) return;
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
      runAfterOverlayDismiss(() => void this.openCamera());
    } else if (data === 'gallery') {
      runAfterOverlayDismiss(() => void this.openGallery());
    }
  }

  private buildSaveSuccessMessage(totalInLibrary: number): string {
    const n = Math.max(0, Math.floor(totalInLibrary));
    const min = MIN_IMAGES_FOR_GAME;
    const savedLine = n === 1 ? '1 image saved.' : `${n} images saved.`;
    const progressLine =
      n >= min
        ? `${min}/${min} minimum reached — you can start Personal Recall from your list when you are ready.`
        : `${n}/${min} minimum images added — add ${min - n} more to play Personal Recall.`;
    return `${savedLine}\n\n${progressLine}`;
  }

  private userFacingSaveError(raw: string): string {
    const lower = raw.toLowerCase();
    if (lower.includes('not authenticated') || lower.includes('user not authenticated')) {
      return 'You need to be signed in to save. Please sign in and try again.';
    }
    if (lower.includes('patient') && lower.includes('cannot')) {
      return 'Saving photos is only available for caregiver accounts.';
    }
    if (lower.includes('permission') || lower.includes('insufficient')) {
      return 'Could not save (permission denied). Check your connection or try again in a moment.';
    }
    if (lower.includes('size') || lower.includes('too large') || lower.includes('invalid_argument')) {
      return 'This image is still too large for the server. Try a smaller JPG or PNG.';
    }
    if (lower.includes('network') || lower.includes('offline') || lower.includes('failed to fetch')) {
      return 'Network error while saving. Check your connection and try again.';
    }
    return raw.length > 220 ? `${raw.slice(0, 217)}…` : raw;
  }

  async savePhoto(): Promise<void> {
    if (this.isSaving) return;

    if (!this.trimmedName) {
      await this.confirmService.notify('Please enter a name before saving.', 'Name needed');
      return;
    }

    if (!this.confirmedImageDataUrl) {
      await this.confirmService.notify(
        'Please choose a photo from your gallery or camera before saving.',
        'Photo needed'
      );
      return;
    }

    const name = this.trimmedName;
    const imageUrl = this.confirmedImageDataUrl;
    this.isSaving = true;

    let newId: string | null = null;
    try {
      await this.firebaseService.waitForAuthInit(12000);

      const compressed = await prepareImageDataUrlForFirebase(imageUrl);
      if (!compressed || compressed.length < 50) {
        throw new Error('Could not prepare the image. Please try another JPG or PNG under 5 MB.');
      }

      newId = await this.firebaseService.createMemoryRecallPicture({ label: name, src: compressed });
      const entry: MrPicture = { id: newId, label: name, src: compressed, createdAt: Date.now() };
      this.persistLocalPicture(entry);

      const totalCount = await this.countSavedPictures();
      const successBody = this.buildSaveSuccessMessage(totalCount);

      await this.confirmService.notify(successBody, 'Saved', {
        afterDismiss: () => {
          void this.router.navigate(['/memory-recall-personal'], {
            replaceUrl: true,
            queryParams: { saved: newId! },
          });
        },
      });
    } catch (e) {
      console.error('savePhoto', e);
      const raw =
        e instanceof Error ? e.message : 'Could not save. Please check your connection and try again.';
      await this.confirmService.notify(this.userFacingSaveError(raw), 'Could not save');
    } finally {
      this.isSaving = false;
    }
  }
}
