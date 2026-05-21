import { ChangeDetectorRef, Component, OnDestroy, OnInit, ViewChild, ElementRef } from '@angular/core';
import { Router } from '@angular/router';
import {
  ActionSheetController,
  AlertController,
  ModalController,
  ViewWillEnter,
  ViewWillLeave,
} from '@ionic/angular';
import { PasswordEntryModalComponent } from '../../shared/password-entry-modal/password-entry-modal.component';
import {
  FirebaseService,
  PATIENT_OWNER_CAREGIVER_LS_KEY,
  PatientAccessGrantSummary,
  TrustedPatientInvite
} from '../../services/firebase.service';
import { ConfirmService } from '../../services/confirm.service';
import { PatientModeService } from '../../services/patient-mode.service';
import { PatientFooterNavService } from '../../services/patient-footer-nav.service';
import { validateProfileImageDataUrl, validateProfileImageFile } from '../../utils/profile-image-validation.util';
import {
  ACCOUNT_SESSION_CHANGED_EVENT,
  ACCOUNT_SESSION_CLEARED_EVENT,
  notifyNotificationUiReset,
} from '../../utils/account-session.util';
import { releaseStuckModalLayers } from '../../utils/modal-overlay.util';

type TrustedFamilyStackSlot =
  | { type: 'photo'; photoUrl: string; label?: string }
  | { type: 'initials'; label: string }
  | { type: 'more'; label: string };

@Component({
  selector: 'app-settings',
  templateUrl: './settings.page.html',
  styleUrls: ['./settings.page.scss'],
  standalone: false
})
export class SettingsPage implements OnInit, OnDestroy, ViewWillEnter, ViewWillLeave {
  private patientModeChangedListener?: (e: Event) => void;
  private accountSessionListener?: () => void;
  userData: any = {};
  isPatientMode: boolean = false;

  
  securityCode = '';
  private USED_CODES_KEY = 'alala_used_security_codes_v1';
  private readonly CODE_LEN = 24;
  
  
  private readonly ALPHABET = '23456789BCDFGHJKLMNPQRSTVWXZ';

  isEditingName = false;
  isEditingEmail = false;
  nameDraft = '';
  emailDraft = '';
  savingName = false;
  savingEmail = false;

  
  @ViewChild('cameraInput') cameraInput!: ElementRef<HTMLInputElement>;
  @ViewChild('galleryInput') galleryInput!: ElementRef<HTMLInputElement>;

  
  canManageTrustedFamily = false;
  /**
   * Controls the patient row under Settings: owner may delete the patient account;
   * grantee/trusted access may only remove their own access (not delete the patient).
   */
  settingsPatientExitAction: 'none' | 'deleteOwner' | 'removeGrantee' = 'none';
  patientsForTrustedFamily: Array<{
    id: string;
    name?: string;
    nickname?: string;
    photo?: string;
  }> = [];
  trustedFamilyPatientId = '';
  trustedFamilyContact = '';
  trustedFamilyLoading = false;
  trustedFamilySectionLoading = false;
  pendingInvitesSent: TrustedPatientInvite[] = [];
  activeGrants: PatientAccessGrantSummary[] = [];
  showTrustedFamilyAccessModal = false;
  showTrustedFamilyPendingModal = false;
  accessListExpanded = false;
  pendingListExpanded = false;
  expandedSections: { [key: string]: boolean } = { contacts: false };
  contactsSectionToggleBusy = false;
  clearAllDataBusy = false;
  logoutBusy = false;
  deletePatientBusy = false;
  removeGranteeBusy = false;
  footerPatientsNavBusy = false;
  changePasswordBusy = false;
  cancelInviteBusyId = '';
  removeGrantBusyId = '';
  private inviteeNameCache: Record<string, string> = {};
  private inviteePhotoCache: Record<string, string> = {};
  /** Patients list loaded at least once for this Settings visit. */
  private trustedFamilyPanelReady = false;
  private lastTrustedFamilyListsPatientId = '';
  private trustedFamilyRefreshToken = 0;

  constructor(
    private router: Router,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
    private actionSheetCtrl: ActionSheetController,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    public patientMode: PatientModeService,
    private cdr: ChangeDetectorRef,
    public patientFooterNav: PatientFooterNavService
  ) {}

  async ngOnInit() {
    await this.loadUserDataFromFirebase();
    await this.refreshTrustedFamilyCaregiverFlag();
    this.syncPatientMode();
    this.refreshSettingsPatientExitAction();

    this.patientModeChangedListener = (e: Event) => {
      this.isPatientMode = !!(e as CustomEvent<boolean>).detail;
      this.cdr.markForCheck();
    };
    window.addEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);

    this.accountSessionListener = () => {
      void this.onAccountSessionChanged();
    };
    window.addEventListener(ACCOUNT_SESSION_CLEARED_EVENT, this.accountSessionListener);
    window.addEventListener(ACCOUNT_SESSION_CHANGED_EVENT, this.accountSessionListener);
  }

  ngOnDestroy(): void {
    if (this.patientModeChangedListener) {
      window.removeEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);
    }
    if (this.accountSessionListener) {
      window.removeEventListener(ACCOUNT_SESSION_CLEARED_EVENT, this.accountSessionListener);
      window.removeEventListener(ACCOUNT_SESSION_CHANGED_EVENT, this.accountSessionListener);
    }
    this.closeTrustedFamilyModals();
    void this.releaseModalLayers();
  }

  ionViewWillLeave(): void {
    this.closeTrustedFamilyModals();
    void this.releaseModalLayers();
  }

  private closeTrustedFamilyModals(): void {
    this.showTrustedFamilyAccessModal = false;
    this.showTrustedFamilyPendingModal = false;
    this.accessListExpanded = false;
    this.pendingListExpanded = false;
  }

  private async releaseModalLayers(): Promise<void> {
    await releaseStuckModalLayers(this.modalCtrl);
  }

  private async settingsNotice(
    message: string,
    header: string,
    opts?: { afterDismiss?: () => void }
  ): Promise<void> {
    this.closeTrustedFamilyModals();
    const successTitles = new Set(['Success', 'Done', 'Deleted', 'Saved', 'Sent']);
    if (successTitles.has(header)) {
      await this.confirmService.success(message);
    } else if (header === 'Error' || /^Couldn/i.test(header)) {
      await this.confirmService.error(message);
    } else {
      await this.confirmService.notify(message, header);
    }
    try {
      opts?.afterDismiss?.();
    } catch {
      /* ignore */
    }
    this.cdr.markForCheck();
  }

  private async settingsConfirm(opts: {
    header: string;
    message: string;
    confirmText: string;
    cancelText?: string;
    tone?: 'default' | 'danger';
    confirmBusyText?: string;
    run?: () => Promise<void>;
    showInput?: boolean;
    inputPlaceholder?: string;
    inputLabel?: string;
  }): Promise<boolean> {
    this.closeTrustedFamilyModals();
    if (opts.run) {
      return this.confirmService.confirmAreYouSure({
        message: opts.message,
        confirmText: opts.confirmText,
        cancelText: opts.cancelText,
        tone: opts.tone,
        confirmBusyText: opts.confirmBusyText,
        showInput: opts.showInput,
        inputPlaceholder: opts.inputPlaceholder,
        inputLabel: opts.inputLabel,
        run: async () => opts.run!(),
      });
    }
    return this.confirmService.confirmAreYouSure({
      message: opts.message,
      confirmText: opts.confirmText,
      cancelText: opts.cancelText,
      tone: opts.tone,
    });
  }

  async onPatientsFooterNavClick(): Promise<void> {
    if (this.footerPatientsNavBusy || this.patientFooterNav.isNavigatingFromFooter) return;
    this.footerPatientsNavBusy = true;
    this.cdr.markForCheck();
    try {
      this.closeTrustedFamilyModals();
      await releaseStuckModalLayers(this.modalCtrl);
      await this.patientFooterNav.goToPatientsDashboardFromFooter();
    } finally {
      this.footerPatientsNavBusy = false;
      this.cdr.markForCheck();
    }
  }

  private async onAccountSessionChanged(): Promise<void> {
    const uid =
      this.firebaseService.getCurrentUser()?.uid?.trim() ||
      localStorage.getItem('userId')?.trim() ||
      '';
    if (!uid) {
      this.resetTrustedFamilyPanelState();
      this.cdr.markForCheck();
      return;
    }
    await this.loadUserDataFromFirebase();
    await this.refreshTrustedFamilyCaregiverFlag();
    if (this.expandedSections['contacts'] && this.canManageTrustedFamily) {
      await this.loadTrustedFamilyPanelData({ reloadPatients: true, reloadLists: true });
    } else if (!this.canManageTrustedFamily) {
      this.resetTrustedFamilyPanelState();
    }
    this.refreshSettingsPatientExitAction();
    this.cdr.markForCheck();
  }

  /** Refresh patient exit; trusted-family loads only when the section is expanded. */
  async ionViewWillEnter() {
    this.syncPatientMode();
    await this.refreshTrustedFamilyCaregiverFlag();
    if (this.expandedSections['contacts'] && this.canManageTrustedFamily) {
      const prevPid = this.trustedFamilyPatientId;
      if (this.trustedFamilyPanelReady) {
        this.applyTrustedFamilyPatientFromAppSelection();
      }
      const pidChanged = prevPid !== this.trustedFamilyPatientId;
      await this.loadTrustedFamilyPanelData({
        reloadPatients: !this.trustedFamilyPanelReady || pidChanged,
        reloadLists: !this.trustedFamilyPanelReady || pidChanged,
      });
    }
    this.refreshSettingsPatientExitAction();
    this.cdr.markForCheck();
  }

  async loadUserDataFromFirebase() {
    try {
      const user = this.firebaseService.getCurrentUser();
      if (user) {
        const data = await this.firebaseService.getUserData(user.uid);
        this.userData = data || {};
        
        
        if (this.userData?.securityCode) {
          this.securityCode = String(this.userData.securityCode);
        } else {
          
          this.securityCode = user.uid;
          this.userData.securityCode = user.uid;
        }
        return;
      }
    } catch {}
    
    this.loadUserData();
    if (this.userData?.securityCode) {
      this.securityCode = String(this.userData.securityCode);
    } else {
      this.ensureSecurityCode();
    }
  }

  

  loadUserData() {
    const stored = localStorage.getItem('userData');
    this.userData = stored ? JSON.parse(stored) : {};
  }

  private async ensureSecurityCode() {
    const validRe = new RegExp(`^[${this.ALPHABET}]{${this.CODE_LEN}}$`);
    const existing = this.userData?.securityCode;

    if (typeof existing === 'string' && validRe.test(existing)) {
      this.securityCode = existing;
      this._addToUsedCodes(existing);
      return;
    }

    
    let code = '';
    const used = this._getUsedCodes();
    do {
      code = this.secureRandomFromAlphabet(this.CODE_LEN, this.ALPHABET);
    } while (used.includes(code));

    this.securityCode = code;
    this.userData = { ...(this.userData || {}), securityCode: code };
    
    
    try {
      const currentUser = this.firebaseService.getCurrentUser();
      if (currentUser) {
        await this.firebaseService.updateUserData(currentUser.uid, { securityCode: code });
      }
    } catch (error) {
      console.error('Failed to save security code to Firebase:', error);
    }
    
    localStorage.setItem('userData', JSON.stringify(this.userData));
    this._addToUsedCodes(code);
    window.dispatchEvent(new CustomEvent('user-profile-updated'));
  }

  private secureRandomFromAlphabet(len: number, alphabet: string): string {
    
    const out: string[] = [];
    const n = alphabet.length;
    const maxUnbiased = Math.floor(256 / n) * n; 

    const buf = new Uint8Array(len * 2); 
    while (out.length < len) {
      crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length && out.length < len; i++) {
        const v = buf[i];
        if (v < maxUnbiased) {
          out.push(alphabet[v % n]);
        }
      }
    }
    return out.join('');
  }

  private _getUsedCodes(): string[] {
    try {
      const raw = localStorage.getItem(this.USED_CODES_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  }
  private _addToUsedCodes(code: string) {
    const list = this._getUsedCodes();
    if (!list.includes(code)) {
      list.push(code);
      localStorage.setItem(this.USED_CODES_KEY, JSON.stringify(list));
    }
  }

  async openPhotoSheet() {
    const sheet = await this.actionSheetCtrl.create({
      cssClass: 'alala-action-sheet',
      header: 'Update Profile Picture',
      buttons: [
        { text: 'Take Photo', icon: 'camera', handler: () => this.cameraInput?.nativeElement.click() },
        { text: 'Choose from Gallery', icon: 'image', handler: () => this.galleryInput?.nativeElement.click() },
        { text: 'Cancel', role: 'cancel', icon: 'close' }
      ]
    });
    await sheet.present();
  }

  async onPhotoPicked(ev: Event, _source: 'camera' | 'gallery') {
    const input = ev.target as HTMLInputElement;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;

    const fileCheck = validateProfileImageFile(file);
    if (!fileCheck.ok) {
      await this.toast(fileCheck.message, 'warning');
      return;
    }

    try {
      const dataUrl = await this.readFileAsDataURL(file);
      const dataCheck = validateProfileImageDataUrl(dataUrl);
      if (!dataCheck.ok) {
        await this.toast(dataCheck.message, 'warning');
        return;
      }
      this.userData = { ...(this.userData || {}), photo: dataUrl };
      localStorage.setItem('userData', JSON.stringify(this.userData));
      window.dispatchEvent(new CustomEvent('user-profile-updated'));
      await this.toast('Profile photo updated', 'success');
    } catch {
      await this.toast('Could not load image', 'danger');
    }
  }

  private readFileAsDataURL(file: File): Promise<string> {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onerror = () => rej(new Error('read error'));
      r.onload = () => res(String(r.result));
      r.readAsDataURL(file);
    });
  }

  

  beginNameEdit() {
    if (this.isEditingName) return;
    this.nameDraft = (this.userData.name || '').trim();
    this.isEditingName = true;
  }

  async saveName() {
    if (!this.isEditingName || this.savingName) return;
    this.savingName = true;

    const name = (this.nameDraft || '').trim();
    this.userData = { ...(this.userData || {}), name };
    localStorage.setItem('userData', JSON.stringify(this.userData));
    window.dispatchEvent(new CustomEvent('user-profile-updated'));
    this.isEditingName = false;
    this.savingName = false;
    await this.toast('Name updated', 'success');
  }

  cancelNameEdit() {
    this.isEditingName = false;
    this.savingName = false;
    this.nameDraft = '';
  }

  

  beginEmailEdit() {
    if (this.isEditingEmail) return;
    this.emailDraft = (this.userData.email || '').trim();
    this.isEditingEmail = true;
  }

  async saveEmail() {
    if (!this.isEditingEmail || this.savingEmail) return;
    const email = (this.emailDraft || '').trim();

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      await this.toast('Please enter a valid email', 'warning');
      return;
    }

    this.savingEmail = true;
    this.userData = { ...(this.userData || {}), email };
    localStorage.setItem('userData', JSON.stringify(this.userData));
    window.dispatchEvent(new CustomEvent('user-profile-updated'));
    this.isEditingEmail = false;
    this.savingEmail = false;
    await this.toast('Email updated', 'success');
  }

  cancelEmailEdit() {
    this.isEditingEmail = false;
    this.savingEmail = false;
    this.emailDraft = '';
  }

  /** First segment before comma, else first word (e.g. "yo, yo" → "yo"). */
  displayFirstName(label: string): string {
    const t = (label || '').trim();
    if (!t) return '';
    const comma = t.indexOf(',');
    if (comma >= 0) return t.slice(0, comma).trim();
    const parts = t.split(/\s+/).filter(Boolean);
    return parts[0] || t;
  }

  grantDisplayFirstName(g: PatientAccessGrantSummary): string {
    const name = (g.displayName || '').trim();
    if (name) return this.displayFirstName(name);
    return (g.familyMemberId || '').trim();
  }

  /** Full display name for trusted-family access lists (no shortening). */
  grantDisplayName(g: PatientAccessGrantSummary): string {
    return (g.displayName || '').trim() || (g.familyMemberId || '').trim();
  }

  /** Up to 3 stacked circles: 2 profiles + remainder count. */
  get accessStackSlots(): TrustedFamilyStackSlot[] {
    const grants = this.activeGrants || [];
    if (!grants.length) return [];
    const slots: TrustedFamilyStackSlot[] = [];
    const firstTwo = grants.slice(0, 2);
    for (const g of firstTwo) {
      const photo = (g.photoUrl || '').trim();
      const name = this.grantDisplayFirstName(g);
      if (photo) {
        slots.push({ type: 'photo', photoUrl: photo });
      } else {
        slots.push({ type: 'initials', label: (name || '?').slice(0, 1).toUpperCase() });
      }
    }
    const remaining = grants.length - firstTwo.length;
    if (remaining > 0) {
      slots.push({ type: 'more', label: `+${remaining}` });
    }
    return slots.slice(0, 3);
  }

  get visibleAccessGrants(): PatientAccessGrantSummary[] {
    if (this.accessListExpanded) return this.activeGrants;
    return this.activeGrants.slice(0, 3);
  }

  get hasMoreAccessGrants(): boolean {
    return this.activeGrants.length > 3 && !this.accessListExpanded;
  }

  get hasCollapsedAccessGrants(): boolean {
    return this.activeGrants.length > 3 && this.accessListExpanded;
  }

  get pendingStackSlots(): TrustedFamilyStackSlot[] {
    const invites = this.pendingInvitesSent || [];
    if (!invites.length) return [];
    const slots: TrustedFamilyStackSlot[] = [];
    const firstTwo = invites.slice(0, 2);
    for (const inv of firstTwo) {
      const uid = (inv.inviteeUserId || '').trim();
      const photo = (this.inviteePhotoCache[uid] || '').trim();
      const name = this.inviteeDisplayName(uid);
      if (photo) {
        slots.push({ type: 'photo', photoUrl: photo });
      } else {
        slots.push({ type: 'initials', label: (name || '?').slice(0, 1).toUpperCase() });
      }
    }
    const remaining = invites.length - firstTwo.length;
    if (remaining > 0) {
      slots.push({ type: 'more', label: `+${remaining}` });
    }
    return slots.slice(0, 3);
  }

  get visiblePendingInvites(): TrustedPatientInvite[] {
    if (this.pendingListExpanded) return this.pendingInvitesSent;
    return this.pendingInvitesSent.slice(0, 3);
  }

  get hasMorePendingInvites(): boolean {
    return this.pendingInvitesSent.length > 3 && !this.pendingListExpanded;
  }

  get hasCollapsedPendingInvites(): boolean {
    return this.pendingInvitesSent.length > 3 && this.pendingListExpanded;
  }

  expandAccessList(): void {
    this.accessListExpanded = true;
    this.cdr.markForCheck();
  }

  collapseAccessList(): void {
    this.accessListExpanded = false;
    this.cdr.markForCheck();
  }

  expandPendingList(): void {
    this.pendingListExpanded = true;
    this.cdr.markForCheck();
  }

  collapsePendingList(): void {
    this.pendingListExpanded = false;
    this.cdr.markForCheck();
  }

  openTrustedFamilyAccessModal(): void {
    if (!this.activeGrants.length) return;
    this.showTrustedFamilyPendingModal = false;
    this.accessListExpanded = false;
    this.showTrustedFamilyAccessModal = true;
    this.cdr.markForCheck();
  }

  closeTrustedFamilyAccessModal(): void {
    this.showTrustedFamilyAccessModal = false;
    this.accessListExpanded = false;
    this.removeGrantBusyId = '';
    this.cdr.markForCheck();
    void this.releaseModalLayers();
  }

  async removeFamilyAccessGrant(g: PatientAccessGrantSummary, ev?: Event): Promise<void> {
    try {
      ev?.stopPropagation();
    } catch {
      /* ignore */
    }
    if (this.removeGrantBusyId) return;
    const grantId = (g?.id || '').trim();
    if (!grantId) return;

    const name = this.grantDisplayName(g);
    const ok = await this.settingsConfirm({
      header: 'Are you sure?',
      message: `Do you want to remove access for ${name}?`,
      confirmText: 'Remove',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Removing…',
      run: async () => {
        await this.firebaseService.revokePatientAccessGrantAsCaregiver(grantId);
        this.activeGrants = this.activeGrants.filter((x) => x.id !== grantId);
        if (!this.activeGrants.length) {
          this.closeTrustedFamilyAccessModal();
        }
      },
    });
    if (!ok) return;

    await this.settingsNotice('Access removed successfully.', 'Success');
  }

  openTrustedFamilyPendingModal(): void {
    if (!this.pendingInvitesSent.length) return;
    this.showTrustedFamilyAccessModal = false;
    this.pendingListExpanded = false;
    this.showTrustedFamilyPendingModal = true;
    this.cdr.markForCheck();
  }

  closeTrustedFamilyPendingModal(): void {
    this.showTrustedFamilyPendingModal = false;
    this.pendingListExpanded = false;
    this.cdr.markForCheck();
    void this.releaseModalLayers();
  }

  inviteePhotoUrl(uid: string): string {
    return (this.inviteePhotoCache[(uid || '').trim()] || '').trim();
  }

  async toggleSection(section: string): Promise<void> {
    if (section !== 'contacts' || this.contactsSectionToggleBusy) {
      return;
    }

    const willExpand = !this.expandedSections[section];
    this.expandedSections[section] = willExpand;
    this.cdr.markForCheck();

    if (!willExpand) {
      return;
    }

    this.contactsSectionToggleBusy = true;
    try {
      if (!this.canManageTrustedFamily) {
        await this.refreshTrustedFamilyCaregiverFlag();
      }
      if (this.canManageTrustedFamily) {
        const prevPid = this.trustedFamilyPatientId;
        await this.loadTrustedFamilyPanelData({
          reloadPatients: !this.trustedFamilyPanelReady,
          reloadLists: true,
        });
        if (prevPid !== this.trustedFamilyPatientId) {
          this.lastTrustedFamilyListsPatientId = '';
        }
      }
    } finally {
      this.contactsSectionToggleBusy = false;
      this.cdr.markForCheck();
    }
  }

  goToPatientsDashboard() {
    this.router.navigate(['/patients-dashboard']);
  }

  async confirmGoToPatientsForSwitch() {
    const ok = await this.settingsConfirm({
      header: 'Go to Patients?',
      message:
        'You’ll open the Patients tab to choose who you’re sending invites for. Come back to Settings afterward.',
      confirmText: 'Go to Patients',
      cancelText: 'Cancel',
    });
    if (ok) this.goToPatientsDashboard();
  }

  async logout() {
    if (this.logoutBusy) return;
    const ok = await this.settingsConfirm({
      header: 'Are you sure?',
      message: 'Do you want to sign out of the app?',
      confirmText: 'Log out',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    this.logoutBusy = true;
    this.cdr.markForCheck();
    try {
      await this.firebaseService.logout();
    } catch (e) {
      console.warn('Logout error (continuing redirect):', e);
    } finally {
      this.logoutBusy = false;
      this.cdr.markForCheck();
    }
    this.router.navigate(['/'], { replaceUrl: true });
  }

  async clearAllData() {
    if (this.clearAllDataBusy) return;
    const ok = await this.settingsConfirm({
      header: 'Are you sure?',
      message: 'Do you want to clear all local data on this device?',
      confirmText: 'Clear',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Clearing…',
      run: async () => {
        this.clearAllLocalDataKeys();
      },
    });
    if (!ok) return;

    this.clearAllDataBusy = true;
    this.cdr.markForCheck();
    try {
      await this.settingsNotice('All local data was cleared.', 'Success');
    } finally {
      this.clearAllDataBusy = false;
      this.cdr.markForCheck();
    }
  }

  private clearAllLocalDataKeys() {
    const keysToRemove: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;

        // Built-in category caches (old + new scoped)
        if (k === 'peopleCards' || k === 'placesCards' || k === 'objectsCards') keysToRemove.push(k);
        if (k.startsWith('peopleCards_') || k.startsWith('placesCards_') || k.startsWith('objectsCards_')) keysToRemove.push(k);

        // Sessions/stats caches
        if (k === 'gameSessions' || k.startsWith('gameSessions_') || k.startsWith('gameSessions:')) keysToRemove.push(k);

        // Patient caches / selection
        if (k === 'patientDetails' || k === 'selectedPatientId') keysToRemove.push(k);
        if (k === PATIENT_OWNER_CAREGIVER_LS_KEY) keysToRemove.push(k);
        if (k.startsWith('photoMemoriesCache_') || k.startsWith('videoMemoriesCache_')) keysToRemove.push(k);

        // Custom categories/cards caches
        if (k === 'alala_custom_categories_v1' || k.startsWith('alala_custom_categories_v1_')) keysToRemove.push(k);
        if (k.startsWith('alala_cards_') || k.startsWith('Cards_')) keysToRemove.push(k);

        // Anything else that is explicitly app-owned
        if (k.startsWith('patient_') || k.startsWith('alala_')) keysToRemove.push(k);
      }
    } catch {
      // ignore
    }

    try {
      Array.from(new Set(keysToRemove)).forEach((k) => localStorage.removeItem(k));
    } catch {
      // ignore
    }
  }

  private async toast(message: string, _color?: 'success' | 'warning' | 'danger' | 'primary' | 'medium') {
    // Toasts removed for defense UI consistency (use consistent modals instead).
    await this.confirmService.notify(message);
  }

  private refreshSettingsPatientExitAction(): void {
    const uid =
      this.firebaseService.getCurrentUser()?.uid?.trim() ||
      localStorage.getItem('userId')?.trim() ||
      '';
    let selected = '';
    let ownerLs = '';
    try {
      selected = (localStorage.getItem('selectedPatientId') || '').trim();
      ownerLs = (localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY) || '').trim();
    } catch {
      selected = '';
      ownerLs = '';
    }
    if (!uid || !selected) {
      this.settingsPatientExitAction = 'none';
      return;
    }
    const effectiveOwner = (ownerLs || uid).trim();
    if (effectiveOwner !== uid) {
      this.settingsPatientExitAction = 'removeGrantee';
      return;
    }
    this.settingsPatientExitAction = this.canManageTrustedFamily ? 'deleteOwner' : 'none';
  }


  private async refreshTrustedFamilyCaregiverFlag(): Promise<void> {
    try {
      this.canManageTrustedFamily = await this.firebaseService.isPrimaryCaregiverAccount();
    } catch {
      this.canManageTrustedFamily = false;
    }
    this.refreshSettingsPatientExitAction();
  }

  private resetTrustedFamilyPanelState(): void {
    this.patientsForTrustedFamily = [];
    this.trustedFamilyPatientId = '';
    this.pendingInvitesSent = [];
    this.activeGrants = [];
    this.trustedFamilyPanelReady = false;
    this.lastTrustedFamilyListsPatientId = '';
    this.trustedFamilySectionLoading = false;
  }

  /**
   * Load trusted-family patients + invite/grant lists.
   * `reloadPatients` hits Firestore for patient list; `reloadLists` loads invites/grants only.
   */
  private async loadTrustedFamilyPanelData(opts?: {
    reloadPatients?: boolean;
    reloadLists?: boolean;
  }): Promise<void> {
    if (!this.canManageTrustedFamily) {
      this.resetTrustedFamilyPanelState();
      return;
    }

    const reloadPatients = opts?.reloadPatients === true;
    const reloadLists = opts?.reloadLists === true;
    const token = ++this.trustedFamilyRefreshToken;
    const needsSpinner = reloadPatients || reloadLists;

    if (needsSpinner) {
      this.trustedFamilySectionLoading = true;
      this.cdr.markForCheck();
    }

    try {
      if (reloadPatients) {
        try {
          this.patientsForTrustedFamily = await this.firebaseService.getPatients();
        } catch (e) {
          console.warn('Settings: load patients for invites', e);
          this.patientsForTrustedFamily = [];
        }
        if (token !== this.trustedFamilyRefreshToken) return;
        this.applyTrustedFamilyPatientFromAppSelection();
        this.trustedFamilyPanelReady = true;
      } else {
        this.applyTrustedFamilyPatientFromAppSelection();
      }

      if (token !== this.trustedFamilyRefreshToken) return;

      const pid = (this.trustedFamilyPatientId || '').trim();
      const listsNeeded =
        reloadLists &&
        pid &&
        (pid !== this.lastTrustedFamilyListsPatientId || !this.trustedFamilyPanelReady);

      if (listsNeeded) {
        await this.reloadTrustedFamilyLists();
        if (token === this.trustedFamilyRefreshToken) {
          this.lastTrustedFamilyListsPatientId = pid;
        }
      }
    } finally {
      if (token === this.trustedFamilyRefreshToken) {
        this.trustedFamilySectionLoading = false;
        this.cdr.markForCheck();
      }
    }
  }

  /** Refresh invite/grant lists without blocking UI (same data as after send on Patients tab). */
  private queueTrustedFamilyListsRefresh(): void {
    const pid = (this.trustedFamilyPatientId || '').trim();
    if (!pid || !this.canManageTrustedFamily) return;
    void this.reloadTrustedFamilyLists()
      .then(() => {
        this.lastTrustedFamilyListsPatientId = pid;
        this.cdr.markForCheck();
      })
      .catch((e) => console.warn('Settings: refresh trusted family lists', e));
  }

  /**
   * Uses the same patient as the rest of the app (Patients tab selection).
   * If you only have one patient, that one is used automatically.
   */
  private applyTrustedFamilyPatientFromAppSelection() {
    const list = this.patientsForTrustedFamily;
    if (list.length === 0) {
      this.trustedFamilyPatientId = '';
      return;
    }
    if (list.length === 1) {
      this.trustedFamilyPatientId = list[0].id;
      return;
    }
    let sel = '';
    try {
      sel = (localStorage.getItem('selectedPatientId') || '').trim();
    } catch {
      sel = '';
    }
    this.trustedFamilyPatientId = sel && list.some((p) => p.id === sel) ? sel : '';
  }

  get trustedFamilyPatientLabel(): string {
    const p = this.patientsForTrustedFamily.find((x) => x.id === this.trustedFamilyPatientId);
    if (!p) return '';
    const t = (p.nickname || p.name || '').trim();
    return t || p.id;
  }

  get trustedFamilyPatientPhotoUrl(): string {
    const p = this.patientsForTrustedFamily.find((x) => x.id === this.trustedFamilyPatientId);
    return (p?.photo ?? '').trim();
  }

  private async reloadTrustedFamilyLists() {
    const pid = (this.trustedFamilyPatientId || '').trim();
    if (!pid || !this.canManageTrustedFamily) {
      this.pendingInvitesSent = [];
      this.activeGrants = [];
      return;
    }
    try {
      const [inv, gr] = await Promise.all([
        this.firebaseService.listTrustedInvitesSentForPatient(pid),
        this.firebaseService.listActivePatientAccessGrantsForPatient(pid)
      ]);
      this.pendingInvitesSent = inv;
      this.activeGrants = gr;
      void this.hydrateInviteeProfiles();
    } catch (e) {
      console.error('Settings: trusted family lists', e);
      this.pendingInvitesSent = [];
      this.activeGrants = [];
    }
  }

  private async hydrateInviteeProfiles(): Promise<void> {
    const ids = [...new Set(
      this.pendingInvitesSent.map((i) => i.inviteeUserId).filter((id): id is string => !!id)
    )].filter((id) => !this.inviteeNameCache[id] || !this.inviteePhotoCache[id]);

    if (!ids.length) return;

    const batchSize = 4;
    for (let i = 0; i < ids.length; i += batchSize) {
      const chunk = ids.slice(i, i + batchSize);
      await Promise.all(
        chunk.map(async (id) => {
          try {
            const p = await this.firebaseService.getUserProfile(id);
            const label = String(p?.name || p?.firstName || p?.email || '').trim();
            this.inviteeNameCache[id] = label && label !== id ? label : '';
            const ph = p?.photo;
            this.inviteePhotoCache[id] = typeof ph === 'string' && ph.trim() ? ph.trim() : '';
          } catch {
            this.inviteeNameCache[id] = '';
            this.inviteePhotoCache[id] = '';
          }
        })
      );
      this.cdr.markForCheck();
    }
  }

  inviteeDisplayName(uid: string) {
    const cached = (this.inviteeNameCache[uid] || '').trim();
    if (cached && cached !== uid) return cached;
    return 'Invited user';
  }

  async cancelPendingTrustedInviteSent(inv: TrustedPatientInvite, ev?: Event): Promise<void> {
    ev?.stopPropagation();
    if (!this.canManageTrustedFamily || !inv?.id || this.cancelInviteBusyId) return;
    const ok = await this.settingsConfirm({
      header: 'Cancel invitation?',
      message:
        'The trusted family member will no longer see this invite. You can send a new invitation afterward.',
      confirmText: 'Cancel invite',
      cancelText: 'Back',
    });
    if (!ok) return;
    this.cancelInviteBusyId = inv.id;
    this.cdr.markForCheck();
    try {
      await this.firebaseService.cancelPendingTrustedPatientInviteAsCaregiver(inv.id);
      this.pendingInvitesSent = this.pendingInvitesSent.filter((i) => i.id !== inv.id);
      if (!this.pendingInvitesSent.length) {
        this.closeTrustedFamilyPendingModal();
      }
      await this.settingsNotice('Pending invitation removed.', 'Cancelled');
    } catch (e: any) {
      await this.settingsNotice(this.userFacingErrorMessage(e, 'Could not cancel invite.'), 'Error');
    } finally {
      this.cancelInviteBusyId = '';
      this.cdr.markForCheck();
    }
  }

  private validateTrustedFamilyContact(contact: string): string | null {
    const raw = (contact || '').trim();
    if (!raw) return 'Enter an email or contact number.';
    if (raw.includes('@')) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        return 'Enter a valid email address.';
      }
      return null;
    }
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 10) {
      return 'Enter a valid phone number (at least 10 digits).';
    }
    return null;
  }

  private userFacingErrorMessage(err: unknown, fallback: string): string {
    const e = err as { message?: string; code?: string };
    const msg = String(e?.message || e?.code || '').trim();
    if (!msg) return fallback;
    const lower = msg.toLowerCase();
    if (lower.includes('permission') || lower.includes('permission-denied')) {
      return 'You do not have permission to do that. Check your connection and try again.';
    }
    if (lower.includes('index') || lower.includes('failed-precondition')) {
      return 'The app could not complete that request. Try again in a moment.';
    }
    if (lower.includes('network') || lower.includes('offline') || lower.includes('unavailable')) {
      return 'Network error. Check your connection and try again.';
    }
    return msg;
  }

  async sendTrustedFamilyInvite() {
    if (this.trustedFamilyLoading) return;

    const pid = (this.trustedFamilyPatientId || '').trim();
    const contact = (this.trustedFamilyContact || '').trim();
    if (!this.canManageTrustedFamily) return;
    if (!pid) {
      await this.settingsNotice(
        'Choose a patient on the Patients tab first, then come back here.',
        'Pick a patient'
      );
      return;
    }

    const contactError = this.validateTrustedFamilyContact(contact);
    if (contactError) {
      await this.settingsNotice(contactError, 'Contact required', {
        afterDismiss: () => {
          this.trustedFamilyContact = '';
        },
      });
      return;
    }

    this.trustedFamilyLoading = true;
    this.cdr.markForCheck();
    try {
      const ok = await this.settingsConfirm({
        header: 'Are you sure?',
        message: 'Do you want to send an invitation to trusted family?',
        confirmText: 'Send invitation',
        confirmBusyText: 'Sending…',
        run: async () => {
          await this.firebaseService.sendTrustedPatientAccessInvite(pid, contact);
        },
      });
      if (ok) {
        this.trustedFamilyContact = '';
        this.queueTrustedFamilyListsRefresh();
        await this.settingsNotice('Invitation sent successfully.', 'Success');
      }
    } finally {
      this.trustedFamilyLoading = false;
      this.cdr.markForCheck();
    }
  }

  onPatientModeNavTap(): void {
    void this.patientMode.onNavTap().then(() => this.syncPatientMode());
  }

  onPatientModeNavLongPress(): void {
    void this.patientMode.onNavLongPress().then(() => this.syncPatientMode());
  }

  private syncPatientMode(): void {
    this.isPatientMode = this.patientMode.isPatientModeEnabled();
    this.cdr.markForCheck();
  }

  private checkPatientMode() {
    this.syncPatientMode();
  }

  goBack() {
    this.router.navigate(['/home']);
  }

  async changePassword() {
    if (this.changePasswordBusy) return;
    this.changePasswordBusy = true;
    this.cdr.markForCheck();
    const user = this.firebaseService.getCurrentUser();
    if (!user?.email) {
      await this.settingsNotice(
        'Password change is only available for accounts that signed in with email and password.',
        'Not available'
      );
      this.changePasswordBusy = false;
      this.cdr.markForCheck();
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
    if (!data?.confirmed || !data.values) {
      this.changePasswordBusy = false;
      this.cdr.markForCheck();
      return;
    }
    await this.submitAccountPasswordChangeFromValues(data.values);
    this.changePasswordBusy = false;
    this.cdr.markForCheck();
  }

  private async submitAccountPasswordChangeFromValues(values: Record<string, string>) {
    const current = String(values['cur'] ?? '').trim();
    const next = String(values['nw'] ?? '').trim();
    const confirm = String(values['cf'] ?? '').trim();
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

  async deletePatient() {
    if (this.deletePatientBusy) return;
    this.refreshSettingsPatientExitAction();
    const selectedPatientId = (localStorage.getItem('selectedPatientId') || '').trim();
    if (!selectedPatientId) {
      await this.settingsNotice('Select a patient first, then try again.', 'No patient selected');
      return;
    }
    if (this.settingsPatientExitAction !== 'deleteOwner') {
      await this.settingsNotice(
        'Only the caregiver who created this patient can delete their account.',
        'Not allowed'
      );
      return;
    }

    const ok = await this.settingsConfirm({
      header: 'Are you sure?',
      message: 'Do you want to delete this patient account?',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Deleting…',
      run: async () => {
        await this.firebaseService.deletePatient(selectedPatientId);
      },
    });
    if (!ok) return;

    await this.settingsNotice('Account deleted successfully.', 'Success');
    this.router.navigate(['/patients-dashboard']);
  }

  async removeGrantedPatientAccess() {
    if (this.removeGranteeBusy) return;
    this.refreshSettingsPatientExitAction();
    const patientId = (localStorage.getItem('selectedPatientId') || '').trim();
    if (!patientId) {
      await this.settingsNotice('Select a patient first, then try again.', 'No patient selected');
      return;
    }
    if (this.settingsPatientExitAction !== 'removeGrantee') {
      await this.settingsNotice('You don’t have shared access to remove.', 'Not applicable');
      return;
    }

    let ownerCaregiver = '';
    try {
      ownerCaregiver = (localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY) || '').trim();
    } catch {
      ownerCaregiver = '';
    }
    if (!ownerCaregiver) {
      await this.settingsNotice('Could not determine the caregiver for this patient.', 'Error');
      return;
    }

    const ok = await this.settingsConfirm({
      header: 'Are you sure?',
      message: 'Do you want to remove your access to this patient?',
      confirmText: 'Remove access',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Removing…',
      run: async () => {
        await this.firebaseService.revokeMyPatientAccessGrant(ownerCaregiver, patientId);
        const selected = (localStorage.getItem('selectedPatientId') || '').trim();
        if (selected === patientId) {
          localStorage.removeItem('selectedPatientId');
          localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
          localStorage.removeItem('patientDetails');
          try {
            window.dispatchEvent(new CustomEvent('user-profile-updated'));
            notifyNotificationUiReset();
          } catch {
            /* ignore */
          }
        }
      },
    });
    if (!ok) return;

    this.refreshSettingsPatientExitAction();
    await this.settingsNotice('Access removed successfully.', 'Success');
    this.router.navigate(['/patients-dashboard']);
  }

}
