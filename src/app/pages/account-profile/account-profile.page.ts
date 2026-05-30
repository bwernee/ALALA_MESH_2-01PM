import { ChangeDetectorRef, Component, OnInit } from '@angular/core';
import { Location } from '@angular/common';
import { Router } from '@angular/router';
import { LoadingController, ModalController, PopoverController, ViewWillEnter } from '@ionic/angular';
import { PasswordEntryModalComponent } from '../../shared/password-entry-modal/password-entry-modal.component';
import { FirebaseService, SignedInCredentialUpdateResult } from '../../services/firebase.service';
import { MediaService } from '../../services/media.service';
import { AppToastService } from '../../services/app-toast.service';
import { ConfirmService } from '../../services/confirm.service';
import { PatientDashboardMenuPopoverComponent } from '../patients-dashboard/patient-dashboard-menu-popover.component';
import {
  PROFILE_IMAGE_MAX_BYTES,
  profileImageDisplayUrl,
  validateProfileImageDataUrl,
} from '../../utils/profile-image-validation.util';
import { runAfterOverlayDismiss } from '../../utils/native-media-acquire.util';

type AccountRole = 'patient' | 'caregiver' | 'standard' | 'family_member' | undefined;

interface AccountProfileData {
  email: string;
  createdAt: string;
  name?: string;
  photo?: string;
  role?: AccountRole;
  caregiverInfo?: {
    name: string;
    contactEmail?: string;
    contactPhone?: string;
  };
}

@Component({
  selector: 'app-account-profile',
  templateUrl: './account-profile.page.html',
  styleUrls: ['./account-profile.page.scss'],
  standalone: false
})
export class AccountProfilePage implements OnInit, ViewWillEnter {
  displayName = '';
  email = '';
  photoUrl = '';
  role: AccountRole = undefined;
  phone = '';
  accountCreated: Date | null = null;
  /** Firebase Auth sign-in email (login credential). */
  private loginEmail = '';

  isEditing = false;
  showAccountEditModal = false;
  editFirstName = '';
  editLastName = '';
  editEmail = '';
  editPhone = '';
  editPhotoUrl = '';
  isSaving = false;
  deleteAccountBusy = false;
  private lastCredentialUpdate: SignedInCredentialUpdateResult | null = null;

  pendingAccountPhotoPrepared: string | null = null;
  isAccountPhotoPreviewOpen = false;
  accountPhotoBusy = false;
  private photoCacheBust = 0;

  constructor(
    private location: Location,
    private router: Router,
    private firebaseService: FirebaseService,
    private mediaService: MediaService,
    private popoverCtrl: PopoverController,
    private loadingCtrl: LoadingController,
    private appToast: AppToastService,
    private confirmService: ConfirmService,
    private modalCtrl: ModalController,
    private cdr: ChangeDetectorRef
  ) {}

  /** Avatar URL with cache-buster after upload. */
  get displayPhotoUrl(): string {
    const raw = (this.isEditing ? this.editPhotoUrl || this.photoUrl : this.photoUrl) || '';
    return profileImageDisplayUrl(raw.trim(), this.photoCacheBust);
  }

  ngOnInit(): void {
    void this.loadProfile();
  }

  /** Reload when opening / returning so saved Firestore data always shows. */
  async ionViewWillEnter(): Promise<void> {
    await this.loadProfile();
  }

  get subtitle(): string {
    return this.role === 'family_member' ? 'Here as family' : 'Here to care';
  }

  /** Same card titles as the Caregiver Information block on Profile. */
  get caregiverCardHeading(): string {
    return this.role === 'family_member' ? 'Trusted Family' : 'Caregiver Information';
  }

  get caregiverCardSubheading(): string {
    return 'Your details';
  }

  /** Caregiver and trusted family may delete their own login account (not patient role). */
  get showDeleteAccount(): boolean {
    return this.role === 'caregiver' || this.role === 'standard' || this.role === 'family_member';
  }

  goBack(): void {
    this.location.back();
  }

  async changePassword(): Promise<void> {
    const user = this.firebaseService.getCurrentUser();
    if (!user?.email) {
      await this.confirmService.notify(
        'Password change is only available for accounts that signed in with email and password.',
        'Not available'
      );
      return;
    }

    const modal = await this.modalCtrl.create({
      component: PasswordEntryModalComponent,
      cssClass: 'app-confirm-modal',
      componentProps: {
        title: 'Change login password',
        message: 'Updates your Firebase sign-in password.',
        primaryButtonText: 'Update',
        fields: [
          { key: 'cur', label: 'Current password', placeholder: 'Current password', autocomplete: 'current-password' },
          {
            key: 'nw',
            label: 'New password',
            placeholder: 'New password (min. 6 characters)',
            autocomplete: 'new-password',
          },
          { key: 'cf', label: 'Confirm new password', placeholder: 'Confirm new password', autocomplete: 'new-password' },
        ],
      },
    });
    await modal.present();
    const { data } = await modal.onDidDismiss<{ confirmed?: boolean; values?: Record<string, string> }>();
    if (!data?.confirmed || !data.values) return;

    const current = String(data.values['cur'] ?? '').trim();
    const next = String(data.values['nw'] ?? '').trim();
    const confirm = String(data.values['cf'] ?? '').trim();
    if (!current || !next || !confirm) {
      await this.confirmService.notify('Fill in all fields.', 'Missing info');
      return;
    }
    if (next.length < 6) {
      await this.confirmService.notify('New password must be at least 6 characters.', 'Too short');
      return;
    }
    if (next !== confirm) {
      await this.confirmService.notify('New passwords do not match.', 'Mismatch');
      return;
    }
    try {
      await this.firebaseService.changeSignedInUserPassword(current, next);
      await this.confirmService.notify('Your login password was updated.', 'Success');
    } catch (e: any) {
      const code = String(e?.code || '');
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        await this.confirmService.notify('Current password is incorrect.', 'Could not update');
      } else if (code === 'auth/weak-password') {
        await this.confirmService.notify('Choose a stronger password.', 'Weak password');
      } else {
        await this.confirmService.notify(e?.message || 'Could not update password.', 'Error');
      }
    }
  }

  async logout() {
    const ok = await this.confirmService.confirmAreYouSure({
      message: 'Do you want to sign out of the app?',
      confirmText: 'Log out',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    try {
      await this.firebaseService.logout();
    } catch (e) {
      console.warn('Logout error (continuing redirect):', e);
    }

    this.router.navigate(['/'], { replaceUrl: true });
  }

  async deleteAccount(): Promise<void> {
    if (this.deleteAccountBusy || !this.showDeleteAccount) return;

    const user = this.firebaseService.getCurrentUser();
    if (!user?.email) {
      await this.confirmService.notify(
        'Account deletion is only available for email and password sign-in.',
        'Not available'
      );
      return;
    }

    const pwdModal = await this.modalCtrl.create({
      component: PasswordEntryModalComponent,
      cssClass: 'app-confirm-modal',
      componentProps: {
        title: 'Confirm deletion',
        message: 'Enter your current password to permanently delete your account and data.',
        primaryButtonText: 'Continue',
        fields: [
          {
            key: 'cur',
            label: 'Current password',
            placeholder: 'Current password',
            autocomplete: 'current-password',
          },
        ],
      },
    });
    await pwdModal.present();
    const pwdRes = await pwdModal.onDidDismiss<{ confirmed?: boolean; values?: Record<string, string> }>();
    const currentPassword = String(pwdRes?.data?.values?.['cur'] ?? '').trim();
    if (!pwdRes?.data?.confirmed || !currentPassword) return;

    const ok = await this.confirmService.confirmAreYouSure({
      message: 'Do you want to delete your account? This permanently removes your profile, patients, and media. This cannot be undone.',
      confirmText: 'Delete account',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Deleting…',
      run: async () => {
        await this.firebaseService.deleteSignedInUserAccount(currentPassword);
      },
    });

    if (!ok) return;

    await this.confirmService.success('Your account was deleted successfully.');
    this.router.navigate(['/'], { replaceUrl: true });
  }

  async openMenu(ev: Event): Promise<void> {
    ev.stopPropagation();
    const pop = await this.popoverCtrl.create({
      component: PatientDashboardMenuPopoverComponent,
      componentProps: { variant: 'account' },
      event: ev,
      showBackdrop: true,
      translucent: true,
      dismissOnSelect: true,
      arrow: true,
      cssClass: 'patient-dashboard-menu-popover',
    });
    await pop.present();
    const { data } = await pop.onDidDismiss<string>();
    if (data === 'edit') {
      await this.requestStartInlineEdit();
    }
  }

  private async requestStartInlineEdit(): Promise<void> {
    this.startInlineEdit();
  }

  get accountEditHasChanges(): boolean {
    if (!this.showAccountEditModal) return false;
    const split = this.splitPersonName(this.displayName);
    const first = (this.editFirstName || '').trim();
    const last = (this.editLastName || '').trim();
    const email = (this.editEmail || '').trim();
    const phone = (this.editPhone || '').trim();
    const photo = (this.editPhotoUrl || '').trim();
    const savedPhoto = (this.photoUrl || '').trim();
    return (
      first !== (split.firstName || '').trim() ||
      last !== (split.lastName || '').trim() ||
      email !== (this.email || '').trim() ||
      phone !== (this.phone || '').trim() ||
      photo !== savedPhoto
    );
  }

  startInlineEdit(): void {
    this.isEditing = true;
    this.showAccountEditModal = true;
    const split = this.splitPersonName(this.displayName);
    this.editFirstName = split.firstName;
    this.editLastName = split.lastName;
    this.editEmail = this.email;
    this.editPhone = this.phone;
    this.editPhotoUrl = this.photoUrl;
  }

  cancelInlineEdit(): void {
    if (this.isSaving) return;
    this.closeAccountEditModal();
  }

  private closeAccountEditModal(): void {
    this.isEditing = false;
    this.showAccountEditModal = false;
  }

  onEditPhotoCameraTap(ev: Event): void {
    ev.stopPropagation();
    if (!this.showAccountEditModal || this.isSaving || this.accountPhotoBusy || this.isAccountPhotoPreviewOpen) return;
    void this.presentAccountPhotoPopover(ev);
  }

  onAccountHeaderPhotoTap(ev: Event): void {
    ev.stopPropagation();
    if (this.isSaving || this.accountPhotoBusy || this.isAccountPhotoPreviewOpen) return;
    void this.presentAccountPhotoPopover(ev);
  }

  private async presentAccountPhotoPopover(ev: Event): Promise<void> {
    if (this.isSaving || this.accountPhotoBusy || this.isAccountPhotoPreviewOpen) return;

    const pop = await this.popoverCtrl.create({
      component: PatientDashboardMenuPopoverComponent,
      componentProps: {
        variant: 'photoSimple',
        hasPhoto: !!(this.photoUrl || '').trim() || !!(this.editPhotoUrl || '').trim()
      },
      event: ev,
      showBackdrop: true,
      translucent: true,
      dismissOnSelect: true,
      arrow: true,
      cssClass: 'patient-dashboard-menu-popover'
    });
    await pop.present();
    const { data } = await pop.onDidDismiss<string>();
    if (data === 'camera') {
      runAfterOverlayDismiss(() => void this.prepareAccountPhotoFromSource('camera'));
    } else if (data === 'gallery') {
      runAfterOverlayDismiss(() => void this.prepareAccountPhotoFromSource('gallery'));
    } else if (data === 'removePhoto') {
      void this.removeProfilePhoto();
    }
  }

  cancelAccountPhotoPreview(): void {
    this.pendingAccountPhotoPrepared = null;
    this.isAccountPhotoPreviewOpen = false;
  }

  async confirmAccountPhotoPreview(): Promise<void> {
    const prepared = this.pendingAccountPhotoPrepared;
    if (!prepared) return;
    this.pendingAccountPhotoPrepared = null;
    this.isAccountPhotoPreviewOpen = false;

    if (this.showAccountEditModal) {
      this.editPhotoUrl = prepared;
      this.photoUrl = prepared;
      this.cdr.detectChanges();
      return;
    }

    await this.persistAccountPhotoFromDataUrl(prepared);
  }

  private async persistAccountPhotoFromDataUrl(prepared: string): Promise<void> {
    if (this.accountPhotoBusy) return;
    this.accountPhotoBusy = true;
    const previousPhoto = (this.photoUrl || '').trim();
    const localPreview = prepared;
    this.photoUrl = localPreview;
    this.editPhotoUrl = localPreview;
    this.photoCacheBust = Date.now();
    this.cdr.detectChanges();

    try {
      await this.firebaseService.waitForAuthInit(12000);
      const url = await this.firebaseService.updateAccountProfilePhoto(localPreview);
      this.photoUrl = url;
      this.editPhotoUrl = url;
      this.photoCacheBust = Date.now();
      this.cdr.detectChanges();
      await this.syncSavedProfileToLocalCache();
      await this.confirmService.notify('Profile photo updated.', 'Saved');
    } catch (e: unknown) {
      this.photoUrl = previousPhoto;
      this.editPhotoUrl = previousPhoto;
      this.photoCacheBust = Date.now();
      this.cdr.detectChanges();
      const msg = this.userFacingProfilePhotoError(e instanceof Error ? e.message : 'Could not save photo.');
      await this.confirmService.notify(msg, "Couldn't save");
    } finally {
      this.accountPhotoBusy = false;
      this.cdr.markForCheck();
    }
  }

  private async prepareAccountPhotoFromSource(source: 'camera' | 'gallery'): Promise<void> {
    if (this.isSaving || this.accountPhotoBusy || this.isAccountPhotoPreviewOpen) return;

    let dataUrl: string | null = null;
    try {
      if (source === 'camera') {
        dataUrl = await this.mediaService.takePhoto();
      } else {
        dataUrl = await this.mediaService.chooseFromGallery();
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/cancel/i.test(msg) || /dismiss/i.test(msg)) return;
      if (msg === 'No image selected') return;
      await this.appToast.show(msg || 'Could not get photo.', { color: 'danger' });
      return;
    }

    if (!dataUrl) return;

    const imageCheck = validateProfileImageDataUrl(dataUrl);
    if (!imageCheck.ok) {
      await this.appToast.show(imageCheck.message, { color: 'danger' });
      return;
    }

    this.pendingAccountPhotoPrepared = dataUrl;
    this.isAccountPhotoPreviewOpen = true;
  }

  /** Profile photo is optional — remove stored photo and use the default icon. */
  async removeProfilePhoto(): Promise<void> {
    const hasStored = !!(this.photoUrl || '').trim() || !!(this.editPhotoUrl || '').trim();
    if (!hasStored || this.isAccountPhotoPreviewOpen) return;

    const ok = await this.confirmService.confirm({
      title: 'Remove profile photo?',
      message: 'You can add a photo again anytime. Saving other profile fields does not require a photo.',
      confirmText: 'Remove',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      await this.firebaseService.clearAccountProfilePhoto();
      this.photoUrl = '';
      this.editPhotoUrl = '';
      await this.loadProfile();
      await this.syncSavedProfileToLocalCache();
      await this.appToast.show('Profile photo removed.', { color: 'success' });
    } catch (e: any) {
      await this.appToast.show(e?.message || 'Could not remove photo.', { color: 'danger' });
    }
  }

  private credentialsChanged(email: string, phone: string): boolean {
    const nextEmail = (email || '').trim().toLowerCase();
    const nextPhoneDigits = (phone || '').replace(/\D/g, '');
    const savedEmail = (this.email || '').trim().toLowerCase();
    const savedPhoneDigits = (this.phone || '').replace(/\D/g, '');
    if (nextEmail !== savedEmail) return true;
    if (nextPhoneDigits !== savedPhoneDigits) return true;
    return false;
  }

  async saveEdits(): Promise<void> {
    const firstName = (this.editFirstName || '').trim();
    const lastName = (this.editLastName || '').trim();
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();
    if (!name) {
      await this.confirmService.error('Please enter your name.');
      return;
    }

    const email = (this.editEmail || '').trim();
    const phone = (this.editPhone || '').trim();
    const needsPassword = this.credentialsChanged(email, phone);

    this.isSaving = true;
    this.cdr.markForCheck();

    try {
      this.lastCredentialUpdate = null;
      if (needsPassword) {
        const saved = await this.promptPasswordAndSaveProfile(name, email, phone);
        if (!saved) return;
      } else {
        await this.persistProfileFields(name, email, phone);
      }

      await this.showProfileSaveSuccessMessage();
      this.closeAccountEditModal();
      await this.loadProfile();
      await this.syncSavedProfileToLocalCache();
      try {
        window.dispatchEvent(new CustomEvent('user-profile-updated'));
      } catch {
        /* ignore */
      }
    } catch (e: unknown) {
      await this.confirmService.error(this.firebaseService.userFacingError(e), {
        title: 'Could not save',
      });
    } finally {
      this.isSaving = false;
      this.cdr.markForCheck();
    }
  }

  private async promptPasswordAndSaveProfile(
    name: string,
    email: string,
    phone: string
  ): Promise<boolean> {
    const modal = await this.modalCtrl.create({
      component: PasswordEntryModalComponent,
      cssClass: 'app-confirm-modal',
      backdropDismiss: true,
      componentProps: {
        title: 'Are you sure?',
        message: 'Enter your current password to update your email or phone.',
        primaryButtonText: 'Save changes',
        confirmBusyText: 'Saving…',
        fields: [
          {
            key: 'cur',
            label: 'Current password',
            placeholder: 'Current password',
            autocomplete: 'current-password',
          },
        ],
        asyncRun: async (values: Record<string, string>) => {
          const currentPwd = String(values['cur'] ?? '').trim();
          if (!currentPwd) throw new Error('Enter your current password.');
          await this.persistProfileFields(name, email, phone, currentPwd);
        },
      },
    });

    await modal.present();
    const result = await modal.onWillDismiss<
      { confirmed?: boolean; error?: string } | { error?: string }
    >();
    if (result.role === 'error') {
      const payload = result.data as { error?: string } | undefined;
      const raw = payload?.error || '';
      await this.confirmService.error(
        this.firebaseService.userFacingError(
          raw ? new Error(raw) : new Error('Could not save changes.')
        ),
        { title: 'Could not save' }
      );
      return false;
    }
    return result.role === 'confirm' && !!(result.data as { confirmed?: boolean })?.confirmed;
  }

  private async persistProfileFields(
    name: string,
    email: string,
    phone: string,
    currentPassword?: string
  ): Promise<void> {
    const rawPhoto = (this.editPhotoUrl || '').trim();
    let photoOut: string | undefined;
    if (rawPhoto.startsWith('data:image/')) {
      photoOut = await this.firebaseService.updateAccountProfilePhoto(rawPhoto);
    } else if (rawPhoto) {
      photoOut = rawPhoto;
    }

    if (currentPassword) {
      this.lastCredentialUpdate = await this.firebaseService.updateSignedInUserCredentials(currentPassword, {
        name,
        email,
        phone,
        ...(photoOut !== undefined ? { photo: photoOut } : {}),
      });
      this.loginEmail = this.lastCredentialUpdate.loginEmail;
      return;
    }

    await this.firebaseService.updateUserProfile({
      name,
      ...(photoOut !== undefined ? { photo: photoOut } : {}),
      email: email || null,
      phoneNumber: phone || null,
      caregiverInfo: {
        name,
        contactEmail: email || null,
        contactPhone: phone || null,
      },
    });
  }

  private async showProfileSaveSuccessMessage(): Promise<void> {
    const update = this.lastCredentialUpdate;
    if (update?.authEmailStatus === 'updated' && update.loginEmail) {
      await this.confirmService.success(
        `Changes saved successfully. Sign in with ${update.loginEmail}.`
      );
      return;
    }
    if (update?.authEmailStatus === 'profile_only') {
      const note = (update.authUpdateNote || '').trim();
      await this.confirmService.success(
        note
          ? `Your profile was saved.\n\n${note}\n\nYou can still sign in with ${update.loginEmail}.`
          : `Your profile was saved. Sign in still uses ${update.loginEmail}.`
      );
      return;
    }
    await this.confirmService.success('Changes saved successfully.');
  }

  private async loadProfile(): Promise<void> {
    try {
      const profile = (await this.firebaseService.getUserProfile()) as AccountProfileData | null;
      const auth = this.firebaseService.getCurrentUser();

      this.loginEmail = (auth?.email || '').trim().toLowerCase();

      if (!profile) {
        this.email = auth?.email || '';
        this.phone = auth?.phoneNumber || '';
        return;
      }

      this.email =
        (profile.caregiverInfo?.contactEmail || '').trim() ||
        (profile.email || '').trim() ||
        (auth?.email || '').trim() ||
        '';
      this.role = profile.role;
      this.photoUrl = profile.photo || '';

      this.displayName =
        (profile.caregiverInfo?.name || '').trim() ||
        (profile.name || '').trim() ||
        this.email ||
        '';
      const rootPhone = ((profile as { phoneNumber?: string }).phoneNumber || '').toString().trim();
      this.phone =
        (profile.caregiverInfo?.contactPhone || '').trim() ||
        rootPhone ||
        (auth?.phoneNumber || '').trim() ||
        '';
      this.accountCreated = this.parseProfileDate(profile.createdAt);
    } catch (e) {
      console.warn('AccountProfile loadProfile:', e);
    }
  }

  private parseProfileDate(raw: unknown): Date | null {
    if (raw == null || raw === '') return null;
    if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
    if (typeof raw === 'string') {
      const d = new Date(raw);
      return isNaN(d.getTime()) ? null : d;
    }
    const maybe = raw as { toDate?: () => Date };
    if (typeof maybe.toDate === 'function') {
      try {
        const d = maybe.toDate();
        return d instanceof Date && !isNaN(d.getTime()) ? d : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Keep cached `userData` + broadcast in sync with Firestore (Home, dashboard header, etc.). */
  private async syncSavedProfileToLocalCache(): Promise<void> {
    try {
      const p = await this.firebaseService.getUserProfile();
      if (!p) return;
      const raw = localStorage.getItem('userData');
      const prev = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const prevCg = (prev['caregiverInfo'] as Record<string, unknown> | undefined) || {};
      const cg = (p as { caregiverInfo?: Record<string, unknown> }).caregiverInfo || {};
      const photoVal = (p as { photo?: string }).photo;
      const rootPhone = (p as { phoneNumber?: string }).phoneNumber;
      const merged: Record<string, unknown> = {
        ...prev,
        name: (p as { name?: string }).name ?? prev['name'],
        email: (p as { email?: string }).email ?? prev['email'],
        caregiverInfo: { ...prevCg, ...cg },
        ...(rootPhone !== undefined && rootPhone !== null
          ? { phoneNumber: rootPhone }
          : {})
      };
      if (photoVal && String(photoVal).trim()) merged['photo'] = photoVal;
      else delete merged['photo'];

      localStorage.setItem('userData', JSON.stringify(merged));
      window.dispatchEvent(new CustomEvent('user-profile-updated'));
    } catch {
      /* ignore */
    }
  }

  private splitPersonName(full: string): { firstName: string; lastName: string } {
    const raw = (full || '').trim();
    if (!raw) return { firstName: '', lastName: '' };
    if (raw.includes(',')) {
      const [last, first] = raw.split(',').map((s) => s.trim());
      return { firstName: first || '', lastName: last || '' };
    }
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return { firstName: parts[0], lastName: '' };
    return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
  }

  private userFacingProfilePhotoError(raw: string): string {
    const lower = raw.toLowerCase();
    if (lower.includes('not authenticated')) {
      return 'You need to be signed in to save. Please sign in and try again.';
    }
    if (lower.includes('permission') || lower.includes('insufficient')) {
      return 'Could not save (permission denied). Check your connection or try again in a moment.';
    }
    if (lower.includes('too large') || lower.includes('invalid') || lower.includes('prepare')) {
      return 'This image is too large. Try a smaller JPG or PNG under 5 MB.';
    }
    if (lower.includes('network') || lower.includes('offline') || lower.includes('timed out')) {
      return 'Network error while saving. Check your connection and try again.';
    }
    return raw.length > 220 ? `${raw.slice(0, 217)}…` : raw;
  }

  private dataUrlByteLength(dataUrl: string): number {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return new Blob([dataUrl]).size;
    const b64 = dataUrl.slice(comma + 1);
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - pad;
  }

  private async compressPhotoForProfile(dataUrl: string): Promise<string> {
    if (!dataUrl) return dataUrl;
    if (this.dataUrlByteLength(dataUrl) <= PROFILE_IMAGE_MAX_BYTES) return dataUrl;

    const reencode = async (quality: number, maxW: number): Promise<string> => {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Invalid image'));
        el.src = dataUrl;
      });

      const scale = Math.min(1, maxW / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas not supported');
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', quality);
    };

    let best = dataUrl;
    let quality = 0.86;
    let maxW = 900;

    for (let i = 0; i < 8; i++) {
      const next = await reencode(quality, maxW);
      best = next;
      if (this.dataUrlByteLength(next) <= PROFILE_IMAGE_MAX_BYTES) return next;
      quality = Math.max(0.5, quality - 0.08);
      maxW = Math.max(520, Math.round(maxW * 0.88));
    }

    return best;
  }
}

