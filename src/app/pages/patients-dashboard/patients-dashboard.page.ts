import { Component, HostListener, OnInit, OnDestroy, ChangeDetectorRef } from '@angular/core';
import { Router } from '@angular/router';
import { LoadingController, ModalController, PopoverController, ViewWillEnter } from '@ionic/angular';
import { PatientDashboardMenuPopoverComponent } from './patient-dashboard-menu-popover.component';
import {
  FirebaseService,
  PATIENT_OWNER_CAREGIVER_LS_KEY,
  TrustedPatientInvite,
  PatientFamilyAccessRequest
} from '../../services/firebase.service';
import { AppToastService } from '../../services/app-toast.service';
import type { Unsubscribe } from '@firebase/firestore';
import { ConfirmService } from '../../services/confirm.service';
import {
  birthdayPopoverViewportEvent,
} from '../../utils/compact-birthday-popover.utils';
import {
  PATIENT_MIN_BIRTH_YMD,
  formatUsDateFromYmd,
  isoNoonFromYmd,
  normalizeDateOnlyFromIso,
  parseManualPatientBirthday,
  patientBirthdayForSave
} from '../../utils/patient-birthday.utils';
import { reclaimLocalStorageQuota, safeSetLocalStorageItem } from '../../utils/safe-local-storage.util';
import { withDeletingSpinner } from '../../utils/delete-loading.util';
import {
  ACCOUNT_SESSION_CHANGED_EVENT,
  ACCOUNT_SESSION_CLEARED_EVENT,
  NOTIFICATION_HISTORY_REFRESH_EVENT,
  NOTIFICATION_UI_RESET_EVENT,
  isAppSessionLoggedIn,
} from '../../utils/account-session.util';
import { releaseStuckModalLayers } from '../../utils/modal-overlay.util';

interface Patient {
  id: string;
  name?: string;
  nickname?: string;
  photo?: string;
  age?: number;
  gender?: string;
  dateOfBirth?: string;
  createdAt?: string | number;
  /** When shared access was granted (invite accept / request approve). Used for All sort. */
  accessGrantedAt?: string | number;
  /** Caregiver UID who owns this patient in Firestore (required for trusted family). */
  ownerCaregiverId?: string;
}

@Component({
  selector: 'app-patients-dashboard',
  templateUrl: './patients-dashboard.page.html',
  styleUrls: ['./patients-dashboard.page.scss'],
  standalone: false
})
export class PatientsDashboardPage implements OnInit, OnDestroy, ViewWillEnter {
  patients: Patient[] = [];
  displayPatients: Patient[] = [];
  isLoading = false;
  private patientsUnsub?: Unsubscribe;

  accountDisplayName = '';
  accountPhotoUrl = '';

  // Inline add-patient form state
  showAddForm = false;
  newPatientFirstName = '';
  newPatientLastName = '';
  newPatientNickname = '';
  /** ISO for ion-datetime */
  newPatientBirthday = '';
  /** MM/DD/YYYY manual entry */
  newPatientBirthdayDisplay = '';
  newPatientBirthdayPopoverOpen = false;
  newPatientBirthdayPopoverEvent: Event | undefined;
  newPatientSex = '';
  isSavingPatient = false;
  /** Patient row tap in progress (shows inline spinner on that card). */
  openingPatientId: string | null = null;
  /** True while a patient delete is running (blocks other row actions). */
  isDeletingPatient = false;
  isSendingTrustedInvite = false;

  readonly newPatientMaxBirth = new Date().toISOString();
  readonly newPatientMinBirth = PATIENT_MIN_BIRTH_YMD;

  private get newPatientMaxBirthDate(): Date {
    return new Date(this.newPatientMaxBirth);
  }

  private get newPatientMinBirthDate(): Date {
    return new Date(this.newPatientMinBirth + 'T12:00:00.000Z');
  }

  /** Primary caregiver: can add/delete patients and send invitations. */
  isPrimaryCaregiver = true;
  isTrustedFamilyMember = false;
  /** Patient accounts do not receive caregiver email/phone access invites as invitee. */
  isPatientAccount = false;
  pendingTrustedInvites: TrustedPatientInvite[] = [];
  /** Email/phone invitations you sent as caregiver, still pending (all patients). */
  pendingTrustedInvitesSentByCaregiver: TrustedPatientInvite[] = [];
  private pendingTrustedInvitesSentUnsub?: Unsubscribe;
  /** Invitees for sent invites (display names by uid). */
  private inviteeSentDisplayNameCache: Record<string, string> = {};
  pendingFamilyAccessRequests: PatientFamilyAccessRequest[] = [];
  private pendingFamilyAccessUnsub?: Unsubscribe;
  private myFamilyAccessUnsub?: Unsubscribe;
  private trustedInvitesUnsub?: Unsubscribe;

  /** Trusted family: join-code field + live list of own requests. */
  familyJoinCodeInput = '';
  isSubmittingJoinCode = false;
  showRequestAccessModal = false;
  myFamilyAccessRequests: PatientFamilyAccessRequest[] = [];

  notificationCenterOpen = false;
  /** Multi-select rows in the notifications sheet (pending or history), then remove from Firestore. */
  notificationSelectMode = false;
  readonly selectedNotificationKeys = new Set<string>();
  notificationCenterTab: 'pending' | 'history' = 'pending';
  notificationHistoryRows: PatientFamilyAccessRequest[] = [];
  /** Join-code requests this user submitted (pending + history); loaded for caregivers and trusted family. */
  myJoinCodeRequestHistoryRows: PatientFamilyAccessRequest[] = [];
  /** Past caregiver→trusted invites (accepted / declined) for History tab. */
  trustedInviteHistoryRows: TrustedPatientInvite[] = [];
  /** Past email/phone invites you sent as caregiver, after accept or decline (primary caregiver). */
  trustedInviteSentHistoryRows: TrustedPatientInvite[] = [];
  isLoadingNotificationHistory = false;
  isLoadingNotificationPending = false;
  readonly notificationHistoryPageSize = 5;
  notificationHistoryVisibleCount = 5;
  showNotificationHeaderMenu = false;
  openPatientMenuId: string | null = null;
  openPatientMenuAbove = false;

  patientSearch = '';
  genderFilter: 'all' | 'Male' | 'Female' = 'all';
  /** All | patients you created | patients you access via invite or join code. */
  patientScopeFilter: 'all' | 'mine' | 'other' = 'all';
  /** `recent` = sort by last opened; `default` = sort by newest created. */
  patientSortFilter: 'default' | 'recent' = 'default';
  showGenderFilters = false;
  private accountProfileListener?: () => void;
  private accountSessionListener?: () => void;
  private notificationUiResetListener?: () => void;
  private patientAccessGrantsListener?: () => void;
  /** Tracks which Firebase account the patient list subscription belongs to. */
  private patientsListAccountUid = '';
  /** Avoid stacking load-patients error modals (e.g. over Login after logout). */
  private loadPatientsErrorNotified = false;
  /** Filled when access-request docs lack `caregiverName` (older rows). */
  private caregiverDisplayNameCache: Record<string, string> = {};
  /** Profile photos for notification rows (uids without denormalized URLs on the doc). */
  private notificationUserPhotoCache: Record<string, string> = {};
  /** Patient avatar cache key `caregiverId::patientId` when docs omit `patientPhotoUrl`. */
  private notificationPatientPhotoCache: Record<string, string> = {};
  /** Inline busy for accept/decline on a notification row (`ti:` / `pfa:` key). */
  notificationActionBusy: { baseKey: string; op: 'decline' | 'approve' | 'reject' } | null = null;

  constructor(
    private router: Router,
    private popoverCtrl: PopoverController,
    private loadingCtrl: LoadingController,
    private modalCtrl: ModalController,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private appToast: AppToastService,
    private cdr: ChangeDetectorRef
  ) {}

  async ngOnInit() {
    reclaimLocalStorageQuota();
    await this.firebaseService.waitForAuthInit();
    this.accountProfileListener = () => {
      this.notificationUserPhotoCache = {};
      this.notificationPatientPhotoCache = {};
      this.inviteeSentDisplayNameCache = {};
      void this.initAccountRoleAndInvites();
    };
    window.addEventListener('user-profile-updated', this.accountProfileListener);
    this.accountSessionListener = () => {
      void this.onAccountSessionEvent();
    };
    window.addEventListener(ACCOUNT_SESSION_CLEARED_EVENT, this.accountSessionListener);
    window.addEventListener(ACCOUNT_SESSION_CHANGED_EVENT, this.accountSessionListener);
    this.notificationUiResetListener = () => {
      this.onNotificationUiReset();
    };
    window.addEventListener(NOTIFICATION_UI_RESET_EVENT, this.notificationUiResetListener);
    window.addEventListener(NOTIFICATION_HISTORY_REFRESH_EVENT, this.notificationHistoryRefreshListener);
    this.patientAccessGrantsListener = () => {
      void this.loadPatients();
    };
    window.addEventListener('patient-access-grants-changed', this.patientAccessGrantsListener);
    await this.onAccountSessionEvent();
  }

  private notificationHistoryRefreshListener = (): void => {
    void this.refreshNotificationCenterHistory();
  };

  /** Refresh header name/photo after editing account profile (Firestore + cache). */
  async ionViewWillEnter(): Promise<void> {
    this.showGenderFilters = false;
    reclaimLocalStorageQuota();
    await releaseStuckModalLayers(this.modalCtrl);
    if (!this.isActiveSignedInSession()) {
      this.clearPatientsDashboardState();
      return;
    }
    await this.onAccountSessionEvent();
  }

  private isActiveSignedInSession(): boolean {
    if (!isAppSessionLoggedIn()) return false;
    const uid =
      this.firebaseService.getCurrentUser()?.uid?.trim() ||
      localStorage.getItem('userId')?.trim() ||
      '';
    return !!uid;
  }

  private async onAccountSessionEvent(): Promise<void> {
    if (!this.isActiveSignedInSession()) {
      this.clearPatientsDashboardState();
      return;
    }

    const uid =
      this.firebaseService.getCurrentUser()?.uid?.trim() ||
      localStorage.getItem('userId')?.trim() ||
      '';

    if (uid === this.patientsListAccountUid && this.patientsUnsub) {
      await this.initAccountRoleAndInvites();
      this.setupAccessRequestListeners();
      void this.loadPatients();
      this.cdr.markForCheck();
      return;
    }

    this.patientsListAccountUid = uid;
    this.clearPatientsDashboardState();
    await this.firebaseService.waitForAuthInit();
    await this.initAccountRoleAndInvites();
    this.setupAccessRequestListeners();
    void this.loadPatients();
    this.subscribeToPatients();
    this.cdr.markForCheck();
  }

  private clearPatientsDashboardState(): void {
    this.resetNotificationCenterState();
    this.loadPatientsErrorNotified = false;
    this.patientsListAccountUid = '';
    this.patients = [];
    this.displayPatients = [];
    this.pendingTrustedInvites = [];
    this.pendingTrustedInvitesSentByCaregiver = [];
    this.pendingFamilyAccessRequests = [];
    this.myFamilyAccessRequests = [];
    this.notificationHistoryRows = [];
    this.myJoinCodeRequestHistoryRows = [];
    this.trustedInviteHistoryRows = [];
    this.trustedInviteSentHistoryRows = [];
    this.caregiverDisplayNameCache = {};
    this.notificationUserPhotoCache = {};
    this.notificationPatientPhotoCache = {};
    this.inviteeSentDisplayNameCache = {};
    this.notificationActionBusy = null;
    this.teardownPatientsDashboardListeners();
  }

  /** Close notification sheet and clear tab/selection/loading so account switches never leave a stuck UI. */
  private resetNotificationCenterState(): void {
    this.notificationCenterOpen = false;
    this.notificationCenterTab = 'pending';
    this.isLoadingNotificationPending = false;
    this.isLoadingNotificationHistory = false;
    this.notificationSelectMode = false;
    this.selectedNotificationKeys.clear();
    this.showNotificationHeaderMenu = false;
    this.notificationHistoryVisibleCount = this.notificationHistoryPageSize;
    this.notificationActionBusy = null;
  }

  private onNotificationUiReset(): void {
    this.resetNotificationCenterState();
    void this.initAccountRoleAndInvites().then(() => {
      this.setupAccessRequestListeners();
      if (!this.isPatientAccount) {
        void this.refreshPendingInvites();
      }
      void this.refreshNotificationCenterHistory();
      this.cdr.markForCheck();
    });
  }

  private teardownAccessRequestListeners(): void {
    try {
      this.pendingFamilyAccessUnsub?.();
    } catch {
      /* ignore */
    }
    this.pendingFamilyAccessUnsub = undefined;
    try {
      this.myFamilyAccessUnsub?.();
    } catch {
      /* ignore */
    }
    this.myFamilyAccessUnsub = undefined;
    try {
      this.trustedInvitesUnsub?.();
    } catch {
      /* ignore */
    }
    this.trustedInvitesUnsub = undefined;
    try {
      this.pendingTrustedInvitesSentUnsub?.();
    } catch {
      /* ignore */
    }
    this.pendingTrustedInvitesSentUnsub = undefined;
  }

  private teardownPatientsDashboardListeners(): void {
    try {
      this.patientsUnsub?.();
    } catch {
      /* ignore */
    }
    this.patientsUnsub = undefined;
    this.teardownAccessRequestListeners();
  }

  private async initAccountRoleAndInvites(): Promise<void> {
    if (!this.isActiveSignedInSession()) return;
    try {
      const uid =
        this.firebaseService.getCurrentUser()?.uid?.trim() ||
        localStorage.getItem('userId')?.trim() ||
        '';
      if (!uid) return;
      const profile = await this.firebaseService.getUserProfile(uid);
      const role = profile?.role;
      this.accountDisplayName =
        profile?.caregiverInfo?.name || profile?.name || profile?.firstName || profile?.email || '';
      this.accountPhotoUrl = profile?.photo || '';
      this.isTrustedFamilyMember = role === 'family_member';
      this.isPrimaryCaregiver = role !== 'patient' && role !== 'family_member';
      this.isPatientAccount = role === 'patient';
      /**
       * Incoming caregiver invitations use Firebase Auth uid as `inviteeUserId`.
       * Trusted family often uses role `family_member`, but many invitees are full caregiver accounts;
       * they must still see invites (same subscription as family_member).
       */
      if (!this.isPatientAccount) {
        this.pendingTrustedInvites = await this.firebaseService.listPendingTrustedPatientInvites();
      } else {
        this.pendingTrustedInvites = [];
      }
      void this.hydrateNotificationUserPhotos();
    } catch (e) {
      console.warn('initAccountRoleAndInvites:', e);
      this.isPrimaryCaregiver = true;
      this.isTrustedFamilyMember = false;
      this.isPatientAccount = false;
    }
  }

  openAccountProfile(): void {
    void this.router.navigate(['/account-profile']);
  }

  private setupAccessRequestListeners(): void {
    this.teardownAccessRequestListeners();

    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      this.pendingFamilyAccessUnsub = this.firebaseService.subscribePendingPatientFamilyAccessRequests((rows) => {
        this.pendingFamilyAccessRequests = rows;
        void this.hydrateNotificationUserPhotos();
        this.onLiveNotificationDataChanged();
      });
    }

    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      this.pendingTrustedInvitesSentUnsub = this.firebaseService.subscribePendingTrustedPatientInvitesSentByCaregiver(
        (rows) => {
          this.pendingTrustedInvitesSentByCaregiver = rows;
          void this.hydrateInviteeNamesForSentTrustedInvites(rows);
          void this.hydrateNotificationUserPhotos();
          this.onLiveNotificationDataChanged();
        }
      );
    }

    if (!this.isPatientAccount) {
      this.trustedInvitesUnsub = this.firebaseService.subscribePendingTrustedPatientInvites((rows) => {
        this.pendingTrustedInvites = rows;
        void this.hydrateNotificationUserPhotos();
        this.onLiveNotificationDataChanged();
      });
    }

    if (!this.isPatientAccount) {
      this.myFamilyAccessUnsub = this.firebaseService.subscribeMyPatientFamilyAccessRequestsAsRequester(
        (rows) => {
          this.myFamilyAccessRequests = rows;
          void this.hydrateCaregiverNamesForFamilyAccessRows(rows);
          void this.hydrateNotificationUserPhotos();
          this.onLiveNotificationDataChanged();
        },
        (kind) => {
          void this.appToast.show(
            kind === 'approved'
              ? 'Your access request was approved.'
              : 'Your access request was declined.',
            { color: kind === 'approved' ? 'success' : 'medium' }
          );
          void this.loadPatients();
          void this.refreshNotificationsAfterChange();
        }
      );
    }
  }

  /** Live Firestore listeners: refresh badge, pending list, and history when the sheet is open. */
  private onLiveNotificationDataChanged(): void {
    if (this.notificationCenterOpen) {
      void this.refreshNotificationCenterHistory();
    }
    this.cdr.markForCheck();
  }

  private async refreshNotificationsAfterChange(): Promise<void> {
    if (!this.isPatientAccount) {
      await this.refreshPendingInvites();
    }
    await this.refreshNotificationCenterHistory();
    this.cdr.markForCheck();
    try {
      window.dispatchEvent(new CustomEvent(NOTIFICATION_HISTORY_REFRESH_EVENT));
    } catch {
      /* ignore */
    }
  }

  get notificationBadgeCount(): number {
    let n = 0;
    if (!this.isPatientAccount) {
      n += this.pendingTrustedInvites.length;
      n += this.myFamilyAccessRequests.filter((r) => r.status === 'pending').length;
    }
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      n += this.pendingFamilyAccessRequests.length;
      n += this.pendingTrustedInvitesSentByCaregiver.length;
    }
    return n;
  }

  async openNotificationCenter(): Promise<void> {
    if (this.notificationCenterOpen && this.isLoadingNotificationPending) return;
    if (!this.isActiveSignedInSession()) return;

    if (!this.notificationCenterOpen) {
      this.isLoadingNotificationPending = false;
      await releaseStuckModalLayers(this.modalCtrl);
    }

    this.notificationCenterOpen = true;
    this.notificationCenterTab = 'pending';
    this.exitNotificationSelectMode();
    this.isLoadingNotificationPending = true;
    this.cdr.detectChanges();

    void this.loadNotificationCenterData();
  }

  private async loadNotificationCenterData(): Promise<void> {
    try {
      if (!this.patientsUnsub) {
        await this.onAccountSessionEvent();
      }
      if (!this.isPatientAccount) {
        await this.refreshPendingInvites();
      }
      await this.refreshNotificationCenterHistory();
    } catch (e) {
      console.warn('loadNotificationCenterData:', e);
    } finally {
      this.isLoadingNotificationPending = false;
      this.cdr.markForCheck();
    }
  }

  closeNotificationCenter(): void {
    this.resetNotificationCenterState();
  }

  notificationKeyTrustedInvite(inv: TrustedPatientInvite): string {
    return `ti:${inv.id}`;
  }

  notificationKeyTrustedInviteSent(inv: TrustedPatientInvite): string {
    return `tis:${inv.id}`;
  }

  notificationKeyFamilyAccess(req: PatientFamilyAccessRequest): string {
    return `pfa:${req.id}`;
  }

  exitNotificationSelectMode(): void {
    this.notificationSelectMode = false;
    this.selectedNotificationKeys.clear();
    this.cdr.markForCheck();
  }

  toggleNotificationSelectMode(): void {
    if (this.isPatientAccount) return;
    this.notificationSelectMode = !this.notificationSelectMode;
    if (!this.notificationSelectMode) {
      this.selectedNotificationKeys.clear();
    }
    this.cdr.markForCheck();
  }

  openNotificationHeaderMenu(ev: Event): void {
    try {
      ev.stopPropagation();
    } catch {
      /* ignore */
    }
    this.showNotificationHeaderMenu = !this.showNotificationHeaderMenu;
    this.cdr.markForCheck();
  }

  closeNotificationHeaderMenu(): void {
    this.showNotificationHeaderMenu = false;
    this.cdr.markForCheck();
  }

  onNotificationHeaderSelect(): void {
    this.closeNotificationHeaderMenu();
    if (!this.notificationSelectMode) this.toggleNotificationSelectMode();
    this.selectedNotificationKeys.clear();
    this.cdr.markForCheck();
  }

  async onNotificationHeaderClearAll(): Promise<void> {
    this.closeNotificationHeaderMenu();
    const keys = this.collectSelectableKeysForCurrentTabFixed();
    if (!keys.length) {
      await this.confirmService.notifyEmpty('Nothing to display on this tab.');
      return;
    }
    const ok = await this.confirmService.confirm({
      title: 'Clear all?',
      message:
        keys.length === 1
          ? 'Remove this notification from your list?'
          : `Remove all ${keys.length} notifications on this tab?`,
      confirmText: 'Clear All',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    let okCount = 0;
    let failCount = 0;
    await withDeletingSpinner(this.loadingCtrl, async () => {
      for (const k of keys) {
        try {
          if (k.startsWith('ti:')) {
            await this.firebaseService.deleteTrustedPatientInviteIfPermitted(k.slice(3));
          } else if (k.startsWith('tis:')) {
            await this.firebaseService.cancelPendingTrustedPatientInviteAsCaregiver(k.slice(4));
          } else if (k.startsWith('pfa:')) {
            await this.firebaseService.deletePatientFamilyAccessRequestIfPermitted(k.slice(4));
          }
          okCount++;
        } catch {
          failCount++;
        }
      }
    }, 'Clearing…');

    this.selectedNotificationKeys.clear();
    this.notificationSelectMode = false;
    await this.refreshNotificationsAfterChange();
    void this.appToast.show(
      failCount ? `Cleared ${okCount}. ${failCount} could not be removed.` : `Cleared ${okCount} notification(s).`,
      { color: failCount ? 'warning' : 'success' }
    );
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(ev: MouseEvent): void {
    const t = ev.target as HTMLElement | null;
    if (this.showNotificationHeaderMenu && !t?.closest?.('.patients-notification-modal__header-menu')) {
      this.showNotificationHeaderMenu = false;
    }
    if (this.openPatientMenuId && !t?.closest?.('.patient-card__actions')) {
      this.openPatientMenuId = null;
    }
    this.cdr.markForCheck();
  }

  togglePatientRowMenu(patient: Patient, ev: Event): void {
    try {
      ev.stopPropagation();
    } catch {
      /* ignore */
    }
    const id = (patient?.id || '').trim();
    if (!id) return;
    if (this.openPatientMenuId === id) {
      this.openPatientMenuId = null;
      this.cdr.markForCheck();
      return;
    }
    this.openPatientMenuId = id;
    this.openPatientMenuAbove = false;
    this.cdr.markForCheck();
    requestAnimationFrame(() => {
      const anchor = (ev.currentTarget as HTMLElement | null)?.closest?.('.patient-card__actions');
      const rect = anchor?.getBoundingClientRect?.();
      if (rect) {
        this.openPatientMenuAbove = rect.bottom > window.innerHeight * 0.55;
        anchor?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      this.cdr.markForCheck();
    });
  }

  closePatientRowMenu(): void {
    this.openPatientMenuId = null;
    this.cdr.markForCheck();
  }

  onPatientRowMenuAction(patient: Patient, action: string, ev?: Event): void {
    try {
      ev?.stopPropagation();
    } catch {
      /* ignore */
    }
    this.closePatientRowMenu();
    if (action === 'edit') void this.goEditPatient(patient);
    else if (action === 'invite') void this.presentInviteTrustedMember(patient);
    else if (action === 'deletePatientAccount') void this.confirmAndDeletePatient(patient);
    else if (action === 'removeAccess') void this.confirmAndRemoveTrustedAccess(patient);
  }

  isNotificationKeySelected(key: string): boolean {
    return this.selectedNotificationKeys.has(key);
  }

  toggleNotificationKeySelection(key: string, ev?: Event): void {
    try {
      ev?.stopPropagation?.();
    } catch {
      /* ignore */
    }
    if (!this.notificationSelectMode || !key) return;
    if (this.selectedNotificationKeys.has(key)) this.selectedNotificationKeys.delete(key);
    else this.selectedNotificationKeys.add(key);
    this.cdr.markForCheck();
  }

  onNotificationCardActivate(key: string, ev: Event): void {
    if (!this.notificationSelectMode || !key) return;
    const t = ev.target as HTMLElement | null;
    if (t?.closest?.('ion-button')) return;
    if (t?.closest?.('ion-checkbox')) return;
    this.toggleNotificationKeySelection(key, ev);
  }

  onNotificationRowClick(ev: Event, key: string): void {
    if (this.notificationSelectMode) {
      this.onNotificationCardActivate(key, ev);
    }
  }

  onNotificationCheckboxChange(ev: CustomEvent, key: string): void {
    try {
      ev.stopPropagation?.();
    } catch {
      /* ignore */
    }
    const checked = !!(ev as CustomEvent<{ checked?: boolean }>).detail?.checked;
    if (checked) this.selectedNotificationKeys.add(key);
    else this.selectedNotificationKeys.delete(key);
    this.cdr.markForCheck();
  }

  get selectedNotificationCount(): number {
    return this.selectedNotificationKeys.size;
  }

  /** Keys shown on the History tab (deduped). */
  selectableHistoryKeys(): string[] {
    const keys: string[] = [];
    if (this.isLoadingNotificationHistory || this.isPatientAccount) return keys;
    for (const inv of this.trustedInviteHistoryRows) keys.push(this.notificationKeyTrustedInvite(inv));
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      for (const inv of this.trustedInviteSentHistoryRows) keys.push(this.notificationKeyTrustedInvite(inv));
    }
    if (this.isTrustedFamilyMember) {
      for (const h of this.notificationHistoryFiltered) keys.push(this.notificationKeyFamilyAccess(h));
    } else if (this.isPrimaryCaregiver) {
      for (const h of this.myJoinCodeHistoryFiltered) keys.push(this.notificationKeyFamilyAccess(h));
      for (const h of this.notificationHistoryFiltered) keys.push(this.notificationKeyFamilyAccess(h));
    } else {
      for (const h of this.notificationHistoryFiltered) keys.push(this.notificationKeyFamilyAccess(h));
    }
    return [...new Set(keys)];
  }

  collectSelectableKeysForCurrentTabFixed(): string[] {
    const keys: string[] = [];
    if (this.notificationCenterTab === 'pending') {
      if (!this.isPatientAccount) {
        for (const inv of this.pendingTrustedInvites) keys.push(this.notificationKeyTrustedInvite(inv));
      }
      if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
        for (const inv of this.pendingTrustedInvitesSentByCaregiver) {
          keys.push(this.notificationKeyTrustedInviteSent(inv));
        }
      }
      if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
        for (const req of this.pendingFamilyAccessRequests) keys.push(this.notificationKeyFamilyAccess(req));
      }
      if (!this.isPatientAccount) {
        for (const req of this.myPendingJoinCodeRequestsAsRequester) keys.push(this.notificationKeyFamilyAccess(req));
      }
      return keys;
    }
    return this.selectableHistoryKeys();
  }

  selectAllNotificationsInTab(): void {
    const keys = this.collectSelectableKeysForCurrentTabFixed();
    const allSelected = keys.length > 0 && keys.every(k => this.selectedNotificationKeys.has(k));
    if (allSelected) {
      this.selectedNotificationKeys.clear();
    } else {
      this.selectedNotificationKeys.clear();
      for (const k of keys) this.selectedNotificationKeys.add(k);
    }
    this.cdr.markForCheck();
  }

  /** For template: total rows user can select on the active tab. */
  get notificationSelectableTotal(): number {
    return this.collectSelectableKeysForCurrentTabFixed().length;
  }

  get notificationSelectAllLabel(): string {
    const total = this.notificationSelectableTotal;
    return total > 0 && this.selectedNotificationKeys.size >= total ? 'Unselect all' : 'Select all';
  }

  /** For template: Select all is disabled when nothing selectable. */
  get notificationSelectAllDisabled(): boolean {
    return this.notificationSelectableTotal === 0;
  }

  async cancelMyJoinCodeRequest(req: PatientFamilyAccessRequest): Promise<void> {
    const ok = await this.confirmService.confirm({
      title: 'Cancel request?',
      message: 'Your access request will be withdrawn. You can submit a new request later.',
      confirmText: 'Cancel request',
      cancelText: 'Keep',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await this.firebaseService.deletePatientFamilyAccessRequestIfPermitted(req.id);
      this.myFamilyAccessRequests = this.myFamilyAccessRequests.filter(r => r.id !== req.id);
      await this.refreshNotificationsAfterChange();
    } catch (e) {
      console.error('cancelMyJoinCodeRequest', e);
      await this.confirmService.notify(
        e instanceof Error ? e.message : 'Could not cancel this request.',
        "Couldn't cancel"
      );
    }
  }

  async deleteSelectedNotifications(): Promise<void> {
    if (!this.notificationSelectMode || this.selectedNotificationKeys.size === 0) return;
    const n = this.selectedNotificationKeys.size;
    const ok = await this.confirmService.confirm({
      title: 'Remove selected?',
      message:
        n === 1
          ? 'This will remove the selected item from your notifications.'
          : `This will remove ${n} items from your notifications.`,
      confirmText: 'Remove',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;
    let okCount = 0;
    let failCount = 0;
    const keys = [...this.selectedNotificationKeys];
    await withDeletingSpinner(this.loadingCtrl, async () => {
      for (const k of keys) {
        try {
          if (k.startsWith('ti:')) {
            await this.firebaseService.deleteTrustedPatientInviteIfPermitted(k.slice(3));
          } else if (k.startsWith('tis:')) {
            await this.firebaseService.cancelPendingTrustedPatientInviteAsCaregiver(k.slice(4));
          } else if (k.startsWith('pfa:')) {
            await this.firebaseService.deletePatientFamilyAccessRequestIfPermitted(k.slice(4));
          }
          okCount++;
        } catch {
          failCount++;
        }
      }
    }, 'Removing…');
    this.selectedNotificationKeys.clear();
    this.notificationSelectMode = false;
    await this.refreshNotificationsAfterChange();
    void this.appToast.show(
      failCount ? `Removed ${okCount}. ${failCount} could not be removed.` : `Removed ${okCount} item(s).`,
      { color: failCount ? 'warning' : 'success' }
    );
  }

  async setNotificationCenterTab(tab: 'pending' | 'history'): Promise<void> {
    if (this.notificationCenterTab === tab) return;
    this.notificationCenterTab = tab;
    this.selectedNotificationKeys.clear();
    if (tab === 'history') {
      this.notificationHistoryVisibleCount = this.notificationHistoryPageSize;
      await this.refreshNotificationCenterHistory();
    }
    this.cdr.markForCheck();
  }

  get showNotificationHistoryToggle(): boolean {
    return this.totalNotificationHistoryCardCount > this.notificationHistoryPageSize;
  }

  get notificationHistoryToggleLabel(): string {
    return this.notificationHistoryVisibleCount < this.totalNotificationHistoryCardCount
      ? 'Show more'
      : 'Show less';
  }

  toggleNotificationHistoryList(): void {
    if (this.notificationHistoryVisibleCount < this.totalNotificationHistoryCardCount) {
      this.notificationHistoryVisibleCount = Math.min(
        this.notificationHistoryVisibleCount + this.notificationHistoryPageSize,
        this.totalNotificationHistoryCardCount
      );
    } else {
      this.notificationHistoryVisibleCount = Math.min(
        this.notificationHistoryPageSize,
        this.totalNotificationHistoryCardCount
      );
    }
    this.cdr.markForCheck();
  }

  get totalNotificationHistoryCardCount(): number {
    if (this.isLoadingNotificationHistory || this.isPatientAccount) return 0;
    let n = 0;
    n += this.trustedInviteHistoryRows.length;
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      n += this.trustedInviteSentHistoryRows.length;
    }
    if (this.isTrustedFamilyMember) {
      n += this.notificationHistoryFiltered.length;
    }
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
      n += this.myJoinCodeHistoryFiltered.length;
      n += this.notificationHistoryFiltered.length;
    }
    return n;
  }


  /** History tab: all types merged, newest first, capped by `notificationHistoryVisibleCount`. */
  get historyCardsForView(): Array<{
    kind: 'trusted-invite' | 'trusted-invite-sent' | 'family-access';
    typeLabel: string;
    item: TrustedPatientInvite | PatientFamilyAccessRequest;
  }> {
    if (this.isLoadingNotificationHistory) return [];

    const cards: Array<{
      kind: 'trusted-invite' | 'trusted-invite-sent' | 'family-access';
      typeLabel: string;
      item: TrustedPatientInvite | PatientFamilyAccessRequest;
      sortAt: number;
    }> = [];

    const push = (
      kind: 'trusted-invite' | 'trusted-invite-sent' | 'family-access',
      typeLabel: string,
      item: TrustedPatientInvite | PatientFamilyAccessRequest
    ) => {
      cards.push({ kind, typeLabel, item, sortAt: this.notifSortKey(item) });
    };

    if (!this.isPatientAccount) {
      for (const inv of this.trustedInviteHistoryRows) {
        push('trusted-invite', 'Invitation from caregiver', inv);
      }
      if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
        for (const inv of this.trustedInviteSentHistoryRows) {
          push('trusted-invite-sent', 'Invitation sent', inv);
        }
      }
      if (this.isTrustedFamilyMember) {
        for (const h of this.notificationHistoryFiltered) {
          push('family-access', 'Your access request', h);
        }
      }
      if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
        for (const h of this.myJoinCodeHistoryFiltered) {
          push('family-access', 'Your access request', h);
        }
        for (const h of this.notificationHistoryFiltered) {
          push('family-access', 'Request for your patient', h);
        }
      }
    }

    return cards
      .sort((a, b) => b.sortAt - a.sortAt)
      .slice(0, this.notificationHistoryVisibleCount)
      .map(({ kind, typeLabel, item }) => ({ kind, typeLabel, item }));
  }

  get pendingTrustedInvitesNewest(): TrustedPatientInvite[] {
    return this.sortNotifByNewest(this.pendingTrustedInvites);
  }

  get pendingFamilyAccessRequestsNewest(): PatientFamilyAccessRequest[] {
    return this.sortNotifByNewest(this.pendingFamilyAccessRequests);
  }

  get pendingTrustedInvitesSentNewest(): TrustedPatientInvite[] {
    return this.sortNotifByNewest(this.pendingTrustedInvitesSentByCaregiver);
  }

  get myPendingJoinCodeRequestsNewest(): PatientFamilyAccessRequest[] {
    return this.sortNotifByNewest(this.myPendingJoinCodeRequestsAsRequester);
  }

  private notifSortKey(row: { createdAt?: string | number; updatedAt?: string | number }): number {
    const raw = row.updatedAt ?? row.createdAt;
    if (raw == null || raw === '') return 0;
    const t = typeof raw === 'number' ? raw : Date.parse(String(raw));
    return Number.isNaN(t) ? 0 : t;
  }

  private sortNotifByNewest<T extends { createdAt?: string | number; updatedAt?: string | number }>(
    rows: T[]
  ): T[] {
    return [...(rows || [])].sort((a, b) => this.notifSortKey(b) - this.notifSortKey(a));
  }

  async onNotificationCenterSegmentChange(ev: Event): Promise<void> {
    const detail = (ev as CustomEvent<{ value?: string }>).detail;
    const v = String(detail?.value || '');
    if (v !== 'pending' && v !== 'history') return;
    await this.setNotificationCenterTab(v);
  }

  async refreshNotificationCenterHistory(): Promise<void> {
    this.isLoadingNotificationHistory = true;
    try {
      if (!this.isPatientAccount) {
        this.myJoinCodeRequestHistoryRows = await this.firebaseService.listMyPatientFamilyAccessRequestsAsRequester(50);
        await this.hydrateCaregiverNamesForFamilyAccessRows(this.myJoinCodeRequestHistoryRows);
      } else {
        this.myJoinCodeRequestHistoryRows = [];
      }

      if (this.isTrustedFamilyMember) {
        this.notificationHistoryRows = this.myJoinCodeRequestHistoryRows;
        this.trustedInviteHistoryRows = await this.firebaseService.listMyTrustedPatientInvitesHistory(50);
        this.trustedInviteSentHistoryRows = [];
      } else {
        this.notificationHistoryRows = await this.firebaseService.listPatientFamilyAccessRequestHistoryForCaregiver(50);
        if (this.isPatientAccount) {
          this.trustedInviteHistoryRows = [];
          this.trustedInviteSentHistoryRows = [];
        } else {
          this.trustedInviteHistoryRows = await this.firebaseService.listMyTrustedPatientInvitesHistory(50);
          if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember) {
            this.trustedInviteSentHistoryRows =
              await this.firebaseService.listTrustedPatientInvitesSentHistoryByCaregiver(50);
            void this.hydrateInviteeNamesForSentTrustedInvites(this.trustedInviteSentHistoryRows);
          } else {
            this.trustedInviteSentHistoryRows = [];
          }
        }
      }
    } catch (e) {
      console.warn('refreshNotificationCenterHistory:', e);
      this.notificationHistoryRows = [];
      this.trustedInviteHistoryRows = [];
      this.trustedInviteSentHistoryRows = [];
      this.myJoinCodeRequestHistoryRows = [];
    } finally {
      this.isLoadingNotificationHistory = false;
      this.notificationHistoryVisibleCount = this.notificationHistoryPageSize;
      void this.hydrateNotificationUserPhotos();
      this.cdr.markForCheck();
    }
  }

  /** Caregiver display name for join-code requests (pending + history). */
  caregiverLabelForFamilyAccess(req: PatientFamilyAccessRequest): string {
    const fromDoc = (req.caregiverName || '').trim();
    if (fromDoc) return fromDoc;
    const id = (req.caregiverId || '').trim();
    if (!id) return '';
    return (this.caregiverDisplayNameCache[id] || '').trim();
  }

  private async hydrateCaregiverNamesForFamilyAccessRows(rows: PatientFamilyAccessRequest[] | undefined): Promise<void> {
    if (!rows?.length) return;
    const ids = new Set<string>();
    for (const r of rows) {
      const id = (r.caregiverId || '').trim();
      if (!id || (r.caregiverName || '').trim()) continue;
      if (this.caregiverDisplayNameCache[id]) continue;
      ids.add(id);
    }
    for (const id of ids) {
      try {
        const p = await this.firebaseService.getUserProfile(id);
        const label = String(
          (p as { caregiverInfo?: { name?: string } } | null)?.caregiverInfo?.name || p?.name || p?.firstName || ''
        ).trim();
        this.caregiverDisplayNameCache[id] = label || id;
      } catch {
        this.caregiverDisplayNameCache[id] = id;
      }
    }
    this.cdr.markForCheck();
  }

  trustedInviteCaregiverPhoto(inv: TrustedPatientInvite): string {
    const fromDoc = (inv.caregiverPhotoUrl || '').trim();
    if (fromDoc) return fromDoc;
    const id = (inv.caregiverId || '').trim();
    return id ? (this.notificationUserPhotoCache[id] || '').trim() : '';
  }

  familyAccessRequesterPhoto(req: PatientFamilyAccessRequest): string {
    const fromDoc = (req.requesterPhotoUrl || '').trim();
    if (fromDoc) return fromDoc;
    const id = (req.requesterUserId || '').trim();
    return id ? (this.notificationUserPhotoCache[id] || '').trim() : '';
  }

  familyAccessCaregiverPhoto(req: PatientFamilyAccessRequest): string {
    const fromDoc = (req.caregiverPhotoUrl || '').trim();
    if (fromDoc) return fromDoc;
    const id = (req.caregiverId || '').trim();
    return id ? (this.notificationUserPhotoCache[id] || '').trim() : '';
  }

  private patientPhotoCacheKey(caregiverId?: string, patientId?: string): string {
    const c = (caregiverId || '').trim();
    const p = (patientId || '').trim();
    return c && p ? `${c}::${p}` : '';
  }

  trustedInvitePatientPhoto(inv: TrustedPatientInvite): string {
    const fromDoc = (inv.patientPhotoUrl || '').trim();
    if (fromDoc) return fromDoc;
    const k = this.patientPhotoCacheKey(inv.caregiverId, inv.patientId);
    return k ? (this.notificationPatientPhotoCache[k] || '').trim() : '';
  }

  /** Invitee (trusted family / other caregiver) avatar for invitations you sent. */
  trustedInviteInviteePhoto(inv: TrustedPatientInvite): string {
    const id = (inv.inviteeUserId || '').trim();
    return id ? (this.notificationUserPhotoCache[id] || '').trim() : '';
  }

  trustedInviteSentInviteeDisplayName(inv: TrustedPatientInvite): string {
    const id = (inv.inviteeUserId || '').trim();
    if (!id) return 'Invited user';
    const cached = (this.inviteeSentDisplayNameCache[id] || '').trim();
    if (cached && cached !== id) return cached;
    return 'Invited user';
  }

  private async hydrateInviteeNamesForSentTrustedInvites(rows: TrustedPatientInvite[]): Promise<void> {
    const ids = [...new Set(rows.map((r) => (r.inviteeUserId || '').trim()).filter(Boolean))];
    if (!ids.length) return;
    await Promise.all(
      ids.map(async (id) => {
        if ((this.inviteeSentDisplayNameCache[id] || '').trim()) return;
        try {
          const p = await this.firebaseService.getUserProfile(id);
          const label = String(
            (p as { caregiverInfo?: { name?: string } } | null)?.caregiverInfo?.name ||
              p?.name ||
              p?.firstName ||
              p?.email ||
              ''
          ).trim();
          this.inviteeSentDisplayNameCache[id] = label && label !== id ? label : '';
        } catch {
          this.inviteeSentDisplayNameCache[id] = '';
        }
      })
    );
    this.cdr.markForCheck();
  }

  familyAccessPatientPhoto(req: PatientFamilyAccessRequest): string {
    const fromDoc = (req.patientPhotoUrl || '').trim();
    if (fromDoc) return fromDoc;
    const k = this.patientPhotoCacheKey(req.caregiverId, req.patientId);
    return k ? (this.notificationPatientPhotoCache[k] || '').trim() : '';
  }

  notificationRowLocked(baseKey: string): boolean {
    return this.notificationActionBusy?.baseKey === baseKey;
  }

  notificationActionSpinner(baseKey: string, op: 'decline' | 'approve' | 'reject'): boolean {
    return this.notificationActionBusy?.baseKey === baseKey && this.notificationActionBusy.op === op;
  }

  private collectPatientPhotoPairsNeedingFetch(): { caregiverId: string; patientId: string }[] {
    const seen = new Set<string>();
    const out: { caregiverId: string; patientId: string }[] = [];
    const want = (cg?: string, pid?: string, denormUrl?: string) => {
      const c = (cg || '').trim();
      const p = (pid || '').trim();
      if (!c || !p || (denormUrl || '').trim()) return;
      const k = `${c}::${p}`;
      if (k in this.notificationPatientPhotoCache || seen.has(k)) return;
      seen.add(k);
      out.push({ caregiverId: c, patientId: p });
    };
    for (const inv of this.pendingTrustedInvites) want(inv.caregiverId, inv.patientId, inv.patientPhotoUrl);
    for (const inv of this.trustedInviteHistoryRows) want(inv.caregiverId, inv.patientId, inv.patientPhotoUrl);
    for (const inv of this.trustedInviteSentHistoryRows) want(inv.caregiverId, inv.patientId, inv.patientPhotoUrl);
    for (const inv of this.pendingTrustedInvitesSentByCaregiver) want(inv.caregiverId, inv.patientId, inv.patientPhotoUrl);
    for (const req of this.pendingFamilyAccessRequests) want(req.caregiverId, req.patientId, req.patientPhotoUrl);
    for (const req of this.myFamilyAccessRequests) want(req.caregiverId, req.patientId, req.patientPhotoUrl);
    for (const req of this.notificationHistoryRows) want(req.caregiverId, req.patientId, req.patientPhotoUrl);
    for (const req of this.myJoinCodeRequestHistoryRows) want(req.caregiverId, req.patientId, req.patientPhotoUrl);
    return out;
  }

  private async hydrateNotificationPatientPhotos(): Promise<void> {
    const pairs = this.collectPatientPhotoPairsNeedingFetch();
    if (!pairs.length) return;
    await Promise.all(
      pairs.map(async ({ caregiverId, patientId }) => {
        const k = `${caregiverId}::${patientId}`;
        try {
          const url = await this.firebaseService.getPatientProfilePhotoForCaregiverPatient(caregiverId, patientId);
          this.notificationPatientPhotoCache[k] = (url || '').trim();
        } catch {
          this.notificationPatientPhotoCache[k] = '';
        }
      })
    );
  }

  private collectNotificationPhotoUserIdsNeedingFetch(): string[] {
    const need = new Set<string>();
    const want = (uid?: string, denormUrl?: string) => {
      const id = (uid || '').trim();
      if (!id) return;
      if ((denormUrl || '').trim()) return;
      if (id in this.notificationUserPhotoCache) return;
      need.add(id);
    };
    for (const inv of this.pendingTrustedInvites) want(inv.caregiverId, inv.caregiverPhotoUrl);
    for (const inv of this.trustedInviteHistoryRows) want(inv.caregiverId, inv.caregiverPhotoUrl);
    for (const inv of this.trustedInviteSentHistoryRows) want(inv.inviteeUserId);
    for (const inv of this.pendingTrustedInvitesSentByCaregiver) want(inv.inviteeUserId);
    for (const req of this.pendingFamilyAccessRequests) {
      want(req.requesterUserId, req.requesterPhotoUrl);
      want(req.caregiverId, req.caregiverPhotoUrl);
    }
    for (const req of this.myFamilyAccessRequests) {
      want(req.requesterUserId, req.requesterPhotoUrl);
      want(req.caregiverId, req.caregiverPhotoUrl);
    }
    for (const req of this.notificationHistoryRows) {
      want(req.requesterUserId, req.requesterPhotoUrl);
      want(req.caregiverId, req.caregiverPhotoUrl);
    }
    for (const req of this.myJoinCodeRequestHistoryRows) {
      want(req.requesterUserId, req.requesterPhotoUrl);
      want(req.caregiverId, req.caregiverPhotoUrl);
    }
    return [...need];
  }

  private async hydrateNotificationUserPhotos(): Promise<void> {
    const ids = this.collectNotificationPhotoUserIdsNeedingFetch();
    if (ids.length) {
      await Promise.all(
        ids.map(async (id) => {
          try {
            const p = await this.firebaseService.getUserProfile(id);
            const ph = (p?.photo || '').trim();
            this.notificationUserPhotoCache[id] = ph;
          } catch {
            this.notificationUserPhotoCache[id] = '';
          }
        })
      );
    }
    await this.hydrateNotificationPatientPhotos();
    this.cdr.markForCheck();
  }

  get notificationHistoryTabEmpty(): boolean {
    if (this.isTrustedFamilyMember) {
      return (
        this.notificationHistoryFiltered.length === 0 && (this.trustedInviteHistoryRows || []).length === 0
      );
    }
    if (!this.isPatientAccount) {
      return (
        this.notificationHistoryFiltered.length === 0 &&
        (this.trustedInviteHistoryRows || []).length === 0 &&
        (this.trustedInviteSentHistoryRows || []).length === 0 &&
        this.myJoinCodeHistoryFiltered.length === 0
      );
    }
    return this.notificationHistoryFiltered.length === 0;
  }

  get myJoinCodeHistoryFiltered(): PatientFamilyAccessRequest[] {
    return (this.myJoinCodeRequestHistoryRows || []).filter((r) => r.status === 'approved' || r.status === 'rejected');
  }

  /** True when the Pending tab has nothing to show (invites + join-code rows for this role). */
  get notificationPendingTabEmpty(): boolean {
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember && this.pendingTrustedInvitesSentByCaregiver.length > 0) {
      return false;
    }
    if (!this.isPatientAccount && this.pendingTrustedInvites.length > 0) return false;
    if (!this.isPatientAccount && this.myPendingJoinCodeRequestsAsRequester.length > 0) return false;
    if (!this.isPatientAccount && this.myFamilyAccessRequests.some((r) => r.status === 'pending')) {
      return false;
    }
    if (this.isPrimaryCaregiver && !this.isTrustedFamilyMember && this.pendingFamilyAccessRequests.length > 0) {
      return false;
    }
    return true;
  }

  get myPendingJoinCodeRequestsAsRequester(): PatientFamilyAccessRequest[] {
    return this.myFamilyAccessRequests.filter((r) => r.status === 'pending');
  }

  get notificationPendingRows(): PatientFamilyAccessRequest[] {
    if (this.isTrustedFamilyMember) {
      return this.myFamilyAccessRequests.filter((r) => r.status === 'pending');
    }
    return this.pendingFamilyAccessRequests;
  }

  get notificationHistoryFiltered(): PatientFamilyAccessRequest[] {
    return (this.notificationHistoryRows || []).filter((r) => r.status === 'approved' || r.status === 'rejected');
  }

  async submitFamilyJoinCodeRequest(): Promise<void> {
    if (this.isPatientAccount) return;
    const raw = (this.familyJoinCodeInput || '').trim();
    this.isSubmittingJoinCode = true;
    try {
      if (!raw) {
        await this.confirmService.notify('Enter the patient code you received from the caregiver.', 'Missing code');
        return;
      }
      await this.firebaseService.submitPatientAccessRequestByJoinCode(raw);
      this.showRequestAccessModal = false;
      this.familyJoinCodeInput = '';
      this.isSubmittingJoinCode = false;
      this.cdr.markForCheck();
      void this.appToast.show('Request sent successfully');
      void this.refreshNotificationsAfterChange();
    } catch (e: any) {
      await this.confirmService.notify(e?.message || 'Could not send request.', 'Error');
    } finally {
      if (this.isSubmittingJoinCode) {
        this.familyJoinCodeInput = '';
        this.isSubmittingJoinCode = false;
        this.cdr.markForCheck();
      }
    }
  }

  openRequestAccessModal(): void {
    if (this.isPatientAccount) return;
    this.familyJoinCodeInput = '';
    this.showRequestAccessModal = true;
  }

  closeRequestAccessModal(): void {
    if (this.isSubmittingJoinCode) return;
    this.showRequestAccessModal = false;
    this.familyJoinCodeInput = '';
  }

  async approveFamilyAccessRequest(req: PatientFamilyAccessRequest): Promise<void> {
    if (this.notificationActionBusy) return;
    const baseKey = this.notificationKeyFamilyAccess(req);
    const ok = await this.confirmService.confirmAndRun({
      message: `${req.requesterName || 'This person'} will get shared access to ${req.patientName || 'this patient'}.`,
      confirmText: 'Approve',
      cancelText: 'Cancel',
      confirmBusyText: 'Approving…',
      run: async () => {
        this.notificationActionBusy = { baseKey, op: 'approve' };
        await this.firebaseService.approvePatientFamilyAccessRequest(req.id);
      },
    });
    this.notificationActionBusy = null;
    this.cdr.markForCheck();
    if (!ok) return;
    await this.confirmService.success('Request approved.');
    await this.refreshNotificationsAfterChange();
    await this.loadPatients();
    try {
      window.dispatchEvent(new CustomEvent('patient-access-grants-changed'));
    } catch {
      /* ignore */
    }
  }

  async rejectFamilyAccessRequest(req: PatientFamilyAccessRequest): Promise<void> {
    if (this.notificationActionBusy) return;
    const baseKey = this.notificationKeyFamilyAccess(req);
    const ok = await this.confirmService.confirmAndRun({
      message: 'This person will not get access to your patient’s data.',
      confirmText: 'Decline',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Declining…',
      run: async () => {
        this.notificationActionBusy = { baseKey, op: 'reject' };
        await this.firebaseService.rejectPatientFamilyAccessRequest(req.id);
      },
    });
    this.notificationActionBusy = null;
    this.cdr.markForCheck();
    if (!ok) return;
    await this.appToast.show('Request declined.', { color: 'medium', duration: 2800 });
    await this.refreshNotificationsAfterChange();
  }

  async cancelSentTrustedPatientInvite(inv: TrustedPatientInvite): Promise<void> {
    if (!this.isPrimaryCaregiver || this.isTrustedFamilyMember || !inv?.id) return;
    const ok = await this.confirmService.confirmAndRun({
      message:
        'They will no longer see this invite in notifications. You can send a new invitation afterward.',
      confirmText: 'Cancel invite',
      cancelText: 'Back',
      tone: 'danger',
      confirmBusyText: 'Cancelling…',
      run: async () => {
        await this.firebaseService.cancelPendingTrustedPatientInviteAsCaregiver(inv.id);
      },
    });
    if (!ok) return;
    await this.appToast.show('Invitation cancelled.', { color: 'medium', duration: 2600 });
    await this.refreshNotificationsAfterChange();
  }

  async refreshPendingInvites(): Promise<void> {
    if (this.isPatientAccount) return;
    try {
      this.pendingTrustedInvites = await this.firebaseService.listPendingTrustedPatientInvites();
      void this.hydrateNotificationUserPhotos();
    } catch {
      /* ignore */
    }
  }

  private applyPatientScope(patient: Patient): void {
    const uid = localStorage.getItem('userId') || '';
    const owner =
      (patient.ownerCaregiverId && patient.ownerCaregiverId.trim()) || uid;
    const id = (patient.id || '').trim();
    if (!id) {
      throw new Error('Invalid patient id');
    }

    if (!safeSetLocalStorageItem('selectedPatientId', id)) {
      throw new Error(
        'Device storage is full. Clear site data for this app in your browser settings, then try again.'
      );
    }
    this.recordPatientLastAccess(id);
    safeSetLocalStorageItem(PATIENT_OWNER_CAREGIVER_LS_KEY, owner);

    const photo = (patient.photo || '').trim();
    const safePhoto =
      photo.startsWith('data:') || photo.startsWith('blob:') || photo.length > 2048 ? '' : photo;
    safeSetLocalStorageItem(
      'patientDetails',
      JSON.stringify({
        id,
        name: patient.name || '',
        nickname: patient.nickname || '',
        photo: safePhoto,
        gender: patient.gender || '',
        age: patient.age ?? null,
        dateOfBirth: patient.dateOfBirth || ''
      })
    );

    try {
      window.dispatchEvent(new CustomEvent('patient-scope-changed', { detail: { patientId: id } }));
    } catch {
      /* ignore */
    }
  }

  async acceptPendingInvite(inv: TrustedPatientInvite): Promise<void> {
    if (this.notificationActionBusy) return;
    const baseKey = this.notificationKeyTrustedInvite(inv);
    const ok = await this.confirmService.confirmAndRun({
      message: `You will get access to ${inv.patientName || 'this patient'} as a trusted family member.`,
      confirmText: 'Approve',
      cancelText: 'Cancel',
      confirmBusyText: 'Approving…',
      run: async () => {
        this.notificationActionBusy = { baseKey, op: 'approve' };
        await this.firebaseService.acceptTrustedPatientInvite(inv.id);
      },
    });
    this.notificationActionBusy = null;
    this.cdr.markForCheck();
    if (!ok) return;
    await this.confirmService.success('Invitation approved.');
    await this.refreshNotificationsAfterChange();
    await this.loadPatients();
  }

  async declinePendingInvite(inv: TrustedPatientInvite): Promise<void> {
    if (this.notificationActionBusy) return;
    const baseKey = this.notificationKeyTrustedInvite(inv);
    const ok = await this.confirmService.confirmAndRun({
      message: `Decline access to ${inv.patientName || 'this patient'}?`,
      confirmText: 'Decline',
      cancelText: 'Cancel',
      tone: 'danger',
      confirmBusyText: 'Declining…',
      run: async () => {
        this.notificationActionBusy = { baseKey, op: 'decline' };
        await this.firebaseService.declineTrustedPatientInvite(inv.id);
      },
    });
    this.notificationActionBusy = null;
    this.cdr.markForCheck();
    if (!ok) return;
    await this.appToast.show('Invitation declined.', { color: 'medium', duration: 2800 });
    await this.refreshNotificationsAfterChange();
  }

  trustedInviteHistoryStatusLabel(inv: TrustedPatientInvite): string {
    if (inv.status === 'accepted') return 'Approved';
    if (inv.status === 'declined') return 'Declined';
    if (inv.status === 'cancelled') return 'Cancelled';
    return inv.status;
  }

  async presentInviteTrustedMember(patient: Patient): Promise<void> {
    if (!this.isPrimaryCaregiver || !patient?.id || !this.viewerOwnsPatientRow(patient)) return;
    if (this.isSendingTrustedInvite) return;

    this.isSendingTrustedInvite = true;
    this.cdr.markForCheck();
    try {
      const ok = await this.confirmService.confirmAreYouSure({
        message: 'Do you want to send an invitation to trusted family?',
        confirmText: 'Send invitation',
        confirmBusyText: 'Sending…',
        showInput: true,
        inputPlaceholder: 'Email or contact number',
        inputLabel: 'Their email or phone',
        run: async (contact) => {
          await this.firebaseService.sendTrustedPatientAccessInvite(patient.id, contact);
        },
      });
      if (ok) {
        await this.confirmService.success('Invitation sent successfully.');
        await this.refreshNotificationsAfterChange();
      }
    } finally {
      this.isSendingTrustedInvite = false;
      this.cdr.markForCheck();
    }
  }

  ngOnDestroy() {
    if (this.accountProfileListener) {
      try {
        window.removeEventListener('user-profile-updated', this.accountProfileListener);
      } catch {}
      this.accountProfileListener = undefined;
    }
    if (this.accountSessionListener) {
      try {
        window.removeEventListener(ACCOUNT_SESSION_CLEARED_EVENT, this.accountSessionListener);
        window.removeEventListener(ACCOUNT_SESSION_CHANGED_EVENT, this.accountSessionListener);
      } catch {}
      this.accountSessionListener = undefined;
    }
    if (this.notificationUiResetListener) {
      try {
        window.removeEventListener(NOTIFICATION_UI_RESET_EVENT, this.notificationUiResetListener);
      } catch {}
      this.notificationUiResetListener = undefined;
    }
    try {
      window.removeEventListener(NOTIFICATION_HISTORY_REFRESH_EVENT, this.notificationHistoryRefreshListener);
    } catch {
      /* ignore */
    }
    if (this.patientAccessGrantsListener) {
      try {
        window.removeEventListener('patient-access-grants-changed', this.patientAccessGrantsListener);
      } catch {
        /* ignore */
      }
      this.patientAccessGrantsListener = undefined;
    }
    this.teardownPatientsDashboardListeners();
  }

  async loadPatients() {
    if (!this.isActiveSignedInSession()) {
      this.patients = [];
      this.displayPatients = [];
      return;
    }

    this.isLoading = true;
    try {
      const patientsList = await this.firebaseService.getPatients();
      if (!this.isActiveSignedInSession()) return;
      this.setPatients(patientsList);
    } catch (error: unknown) {
      if (!this.isActiveSignedInSession()) {
        this.patients = [];
        this.displayPatients = [];
        return;
      }
      console.error('Error loading patients:', error);
      const msg = error instanceof Error ? error.message : 'Failed to load patients.';
      const isAuthError = /not authenticated/i.test(msg);
      if (!isAuthError && !this.loadPatientsErrorNotified) {
        this.loadPatientsErrorNotified = true;
        await this.confirmService.notify(msg, 'Couldn’t load');
      }
      this.patients = [];
      this.displayPatients = [];
    } finally {
      this.isLoading = false;
      this.cdr.markForCheck();
    }
  }

  subscribeToPatients() {
    this.patientsUnsub = this.firebaseService.subscribeToPatients((patients) => {
      if (!this.isActiveSignedInSession()) return;
      this.setPatients(patients);
      this.cdr.markForCheck();
    });
  }

  private setPatients(patients: Patient[]) {
    this.patients = patients || [];
    this.displayPatients = this.patients.filter(
      (p) => !!(p.name || '').toString().trim() || !!(p.nickname || '').toString().trim()
    );
  }

  get filteredPatients(): Patient[] {
    let list = this.displayPatients;
    const q = (this.patientSearch || '').trim().toLowerCase();
    if (q) {
      list = list.filter(
        (p) =>
          (p.name || '').toLowerCase().includes(q) || (p.nickname || '').toLowerCase().includes(q)
      );
    }
    if (this.genderFilter !== 'all') {
      list = list.filter((p) => (p.gender || '').toLowerCase() === this.genderFilter.toLowerCase());
    }
    if (this.patientScopeFilter === 'mine') {
      list = list.filter((p) => this.viewerOwnsPatientRow(p));
    } else if (this.patientScopeFilter === 'other') {
      list = list.filter((p) => this.viewerIsGranteeOnPatient(p));
    }
    return this.patientSortFilter === 'recent'
      ? this.sortPatientsByRecentAccess(list)
      : this.firebaseService.sortPatientsForAllRoster(list, this.signedInUid());
  }

  get previewPatient(): Patient | null {
    return this.filteredPatients.length ? this.filteredPatients[0] : null;
  }

  trackByPatientId(_i: number, p: Patient): string {
    return p.id;
  }

  private static readonly PATIENT_LAST_ACCESS_LS_KEY = 'alala_patient_last_access_v1';

  private readPatientLastAccessMap(): Record<string, number> {
    try {
      const raw = localStorage.getItem(PatientsDashboardPage.PATIENT_LAST_ACCESS_LS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, number>;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private recordPatientLastAccess(patientId: string): void {
    const id = (patientId || '').trim();
    if (!id) return;
    const map = this.readPatientLastAccessMap();
    map[id] = Date.now();
    safeSetLocalStorageItem(
      PatientsDashboardPage.PATIENT_LAST_ACCESS_LS_KEY,
      JSON.stringify(map)
    );
  }

  private sortPatientsByRecentAccess<T extends { id?: string; createdAt?: string | number }>(
    patients: T[]
  ): T[] {
    const access = this.readPatientLastAccessMap();
    return [...patients].sort((a, b) => {
      const aAccess = access[(a.id || '').trim()] || 0;
      const bAccess = access[(b.id || '').trim()] || 0;
      if (bAccess !== aAccess) return bAccess - aAccess;
      const tie = this.firebaseService.sortPatientsByNewest([a, b]);
      return tie[0] === a ? -1 : 1;
    });
  }

  toggleGenderFilters(): void {
    this.showGenderFilters = !this.showGenderFilters;
  }

  setGenderFilter(v: 'Male' | 'Female'): void {
    this.selectPatientFilter(v);
  }

  setPatientScopeFilter(v: 'all' | 'mine' | 'other'): void {
    this.selectPatientFilter(v);
  }

  setPatientSortFilter(v: 'default' | 'recent'): void {
    this.patientSortFilter = v;
    if (v === 'recent') {
      this.patientScopeFilter = 'all';
      this.genderFilter = 'all';
    }
  }

  /** One active filter at a time (scope, sort, or gender). */
  selectPatientFilter(v: 'all' | 'mine' | 'other' | 'recent' | 'Male' | 'Female'): void {
    if (v === 'recent') {
      this.patientSortFilter = 'recent';
      this.patientScopeFilter = 'all';
      this.genderFilter = 'all';
      return;
    }
    if (v === 'Male' || v === 'Female') {
      this.patientScopeFilter = 'all';
      this.genderFilter = v;
      this.patientSortFilter = 'default';
    } else {
      this.genderFilter = 'all';
      this.patientScopeFilter = v;
      this.patientSortFilter = 'default';
    }
  }

  /** Primary list title: display name (nickname), required for new patients; legacy may fall back to legal name. */
  getPatientDisplayName(p: Patient): string {
    const nick = (p.nickname || '').trim();
    if (nick) return nick;
    return (p.name || '').trim() || 'Patient';
  }

  /** Second line: legal name when display name is the nickname. */
  getPatientLegalLine(p: Patient): string | null {
    const legal = (p.name || '').trim();
    if (!legal) return null;
    if ((p.nickname || '').trim()) return legal;
    return null;
  }

  genderIconName(patient: Patient): string {
    const g = (patient.gender || '').toLowerCase();
    if (g === 'male' || g === 'm') return 'male-outline';
    if (g === 'female' || g === 'f') return 'female-outline';
    return 'male-female-outline';
  }

  getPatientPhoto(patient: Patient): string {
    return (patient.photo || '').trim();
  }

  /** Signed-in user UID used for roster checks. */
  private signedInUid(): string {
    return (
      this.firebaseService.getCurrentUser()?.uid?.trim() ||
      localStorage.getItem('userId')?.trim() ||
      ''
    );
  }

  /**
   * True when this roster row belongs to my caregiver root (main caregiver owns the patient record).
   * Missing `ownerCaregiverId` is treated as owning for caregiver/standard legacy rows only.
   */
  viewerOwnsPatientRow(patient: Patient): boolean {
    const uid = this.signedInUid();
    if (!uid) return false;
    const owner = (patient.ownerCaregiverId || '').trim();
    if (owner && owner !== uid) return false;
    if (!owner && this.isTrustedFamilyMember) return false;
    return true;
  }

  /** Shared-access / trusted family viewing another caregiver’s patient. */
  viewerIsGranteeOnPatient(patient: Patient): boolean {
    const uid = this.signedInUid();
    const owner = (patient.ownerCaregiverId || '').trim();
    return !!(uid && owner && owner !== uid);
  }


  private goEditPatient(patient: Patient): void {
    if (!patient?.id) return;
    this.applyPatientScope(patient);
    void this.router.navigate(['/profile'], { queryParams: { edit: '1' } });
  }

  addPatient() {
    this.showAddForm = true;
  }

  cancelAddPatient() {
    if (this.isSavingPatient) return;
    void this.maybeDiscardAddPatient();
  }

  private hasAddPatientDraft(): boolean {
    return !!(
      (this.newPatientFirstName || '').trim() ||
      (this.newPatientLastName || '').trim() ||
      (this.newPatientNickname || '').trim() ||
      (this.newPatientBirthdayDisplay || '').trim() ||
      (this.newPatientBirthday || '').trim() ||
      (this.newPatientSex || '').trim()
    );
  }

  private async maybeDiscardAddPatient() {
    if (!this.hasAddPatientDraft()) {
      this.resetAddPatientForm();
      return;
    }
    const discard = await this.confirmService.confirm({
      title: 'Discard changes?',
      message: 'Are you sure you want to discard the patient details you entered?',
      confirmText: 'Yes',
      cancelText: 'No'
    });
    if (!discard) return;
    this.resetAddPatientForm();
  }

  private resetAddPatientForm() {
    this.showAddForm = false;
    this.clearAddPatientFormFieldsKeepOpen();
  }

  /** Clear add-patient inputs but keep the modal open (e.g. after a save error). */
  private clearAddPatientFormFieldsKeepOpen(): void {
    this.newPatientFirstName = '';
    this.newPatientLastName = '';
    this.newPatientNickname = '';
    this.newPatientBirthday = '';
    this.newPatientBirthdayDisplay = '';
    this.newPatientBirthdayPopoverOpen = false;
    this.newPatientBirthdayPopoverEvent = undefined;
    this.newPatientSex = '';
  }

  openNewPatientBirthdayPopover(ev: Event): void {
    const parsed = parseManualPatientBirthday(
      (this.newPatientBirthdayDisplay || '').trim(),
      this.newPatientMaxBirthDate,
      this.newPatientMinBirthDate
    );
    if (parsed) {
      this.newPatientBirthday = isoNoonFromYmd(parsed);
    } else if (!this.newPatientBirthday) {
      this.newPatientBirthday = isoNoonFromYmd(
        normalizeDateOnlyFromIso(new Date().toISOString())
      );
    }
    this.newPatientBirthdayPopoverEvent = birthdayPopoverViewportEvent(ev);
    this.newPatientBirthdayPopoverOpen = true;
  }

  closeNewPatientBirthdayPopover(): void {
    this.newPatientBirthdayPopoverOpen = false;
  }

  confirmNewPatientBirthdayPopover(): void {
    const ymd = normalizeDateOnlyFromIso((this.newPatientBirthday || '').toString().trim());
    if (ymd.length >= 10) {
      this.newPatientBirthdayDisplay = formatUsDateFromYmd(ymd.slice(0, 10));
    }
    this.newPatientBirthdayPopoverOpen = false;
  }

  onNewPatientBirthdayPopoverDismiss(): void {
    this.newPatientBirthdayPopoverOpen = false;
    this.newPatientBirthdayPopoverEvent = undefined;
  }

  onNewPatientBirthdayBlur(): void {
    const ymd = parseManualPatientBirthday(
      (this.newPatientBirthdayDisplay || '').trim(),
      this.newPatientMaxBirthDate,
      this.newPatientMinBirthDate
    );
    if (ymd) {
      this.newPatientBirthday = isoNoonFromYmd(ymd);
      this.newPatientBirthdayDisplay = formatUsDateFromYmd(ymd);
    }
  }

  async saveNewPatient() {
    const firstName = (this.newPatientFirstName ?? '').toString().trim();
    const lastName = (this.newPatientLastName ?? '').toString().trim();
    const dateOfBirth = patientBirthdayForSave(
      this.newPatientBirthdayDisplay,
      this.newPatientBirthday,
      this.newPatientMaxBirthDate,
      this.newPatientMinBirthDate
    );
    const sex = (this.newPatientSex ?? '').toString().trim();

    if (!firstName) {
      await this.confirmService.notify('Please enter the patient\'s first name', 'Missing information');
      return;
    }

    if (!lastName) {
      await this.confirmService.notify('Please enter the patient\'s last name', 'Missing information');
      return;
    }

    if (!dateOfBirth) {
      await this.confirmService.notify(
        'Please enter a valid birthday (MM/DD/YYYY) or pick a date from the calendar.',
        'Missing information'
      );
      return;
    }

    if (!sex) {
      await this.confirmService.notify('Please select the patient’s sex.', 'Missing information');
      return;
    }

    const nickname = (this.newPatientNickname || '').trim();
    if (!nickname) {
      await this.confirmService.notify('Please enter a display name.', 'Missing information');
      return;
    }

    this.isSavingPatient = true;
    this.cdr.markForCheck();

    try {
      const ok = await this.confirmService.confirmAreYouSure({
        message: 'Do you want to save this patient?',
        confirmText: 'Save',
        confirmBusyText: 'Saving…',
        run: async () => {
          const patientId = await this.firebaseService.addPatient({
            firstName,
            lastName,
            dateOfBirth,
            gender: sex,
            nickname,
          });

          if (!safeSetLocalStorageItem('selectedPatientId', patientId)) {
            throw new Error(
              'Device storage is full. Clear site data for this app in your browser settings, then try again.'
            );
          }
          const uid = localStorage.getItem('userId') || '';
          if (uid) safeSetLocalStorageItem(PATIENT_OWNER_CAREGIVER_LS_KEY, uid);

          const createdAt = new Date().toISOString();
          const newRow: Patient = {
            id: patientId,
            name: `${lastName}, ${firstName}`,
            nickname,
            gender: sex,
            dateOfBirth,
            createdAt,
            ownerCaregiverId: uid || undefined,
          };
          this.recordPatientLastAccess(patientId);
          this.setPatients([newRow, ...this.patients.filter((p) => p.id !== patientId)]);
          this.resetAddPatientForm();
          this.cdr.markForCheck();
        },
      });
      if (ok) {
        await this.confirmService.success('Patient account created successfully.');
      }
    } catch (error: any) {
      console.error('Error adding patient:', error);
      await this.confirmService.error(error?.message || 'Failed to add patient. Please try again.');
      this.clearAddPatientFormFieldsKeepOpen();
    } finally {
      this.isSavingPatient = false;
      this.cdr.markForCheck();
    }
  }

  async selectPatient(patient: Patient): Promise<void> {
    const patientId = (patient?.id || '').trim();
    if (!patientId) {
      await this.confirmService.notify('This patient could not be opened.', 'Error');
      return;
    }
    if (this.openingPatientId || this.isDeletingPatient) return;

    this.openingPatientId = patientId;
    this.cdr.markForCheck();

    try {
      this.applyPatientScope(patient);
      try {
        window.dispatchEvent(new CustomEvent('user-profile-updated'));
      } catch {
        /* ignore */
      }
      await this.router.navigate(['/home']);
    } catch (error) {
      console.error('selectPatient navigation error:', error);
      await this.confirmService.notify('Could not open this patient. Please try again.', 'Error');
    } finally {
      this.openingPatientId = null;
      this.cdr.markForCheck();
    }
  }

  async confirmAndRemoveTrustedAccess(patient: Patient): Promise<void> {
    if (!patient?.id || !this.viewerIsGranteeOnPatient(patient)) return;
    const owner =
      (patient.ownerCaregiverId && patient.ownerCaregiverId.trim()) ||
      localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY) ||
      '';
    if (!owner) {
      await this.confirmService.error('Could not determine the caregiver for this patient.');
      return;
    }

    const name = this.getPatientDisplayName(patient);
    const ok = await this.confirmService.confirmAreYouSure({
      message: `Do you want to remove your access to ${name}?`,
      confirmText: 'Remove access',
      confirmBusyText: 'Removing…',
      tone: 'danger',
      run: async () => {
        await this.firebaseService.revokeMyPatientAccessGrant(owner, patient.id);
        const selected = localStorage.getItem('selectedPatientId');
        if (selected === patient.id) {
          localStorage.removeItem('selectedPatientId');
          localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
          localStorage.removeItem('patientDetails');
        }
        this.setPatients(this.patients.filter((p) => p.id !== patient.id));
      },
    });
    if (ok) {
      await this.confirmService.success('Access removed successfully.');
    }
  }

  async confirmAndDeletePatient(patient: Patient) {
    if (!patient?.id) return;
    if (!this.viewerOwnsPatientRow(patient)) {
      await this.confirmService.error(
        'Only the caregiver who created this patient can delete their account.'
      );
      return;
    }
    if (!this.isPrimaryCaregiver) {
      await this.confirmService.error('Only the primary caregiver can remove a patient record.');
      return;
    }

    if (this.isDeletingPatient) return;
    this.isDeletingPatient = true;
    this.cdr.markForCheck();

    const name = this.getPatientDisplayName(patient);
    try {
      const ok = await this.confirmService.confirmAreYouSure({
        message: `Do you want to delete ${name}'s account? This cannot be undone.`,
        confirmText: 'Delete',
        confirmBusyText: 'Deleting…',
        tone: 'danger',
        run: async () => {
          await this.firebaseService.deletePatient(patient.id);
          const selected = localStorage.getItem('selectedPatientId');
          if (selected === patient.id) {
            localStorage.removeItem('selectedPatientId');
            localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
            localStorage.removeItem('patientDetails');
            try {
              window.dispatchEvent(new CustomEvent('user-profile-updated'));
            } catch {
              /* ignore */
            }
          }
          this.setPatients(this.patients.filter((p) => p.id !== patient.id));
        },
      });
      if (ok) {
        await this.confirmService.success('Account deleted successfully.');
      }
    } finally {
      this.isDeletingPatient = false;
      this.cdr.markForCheck();
    }
  }

  get dashboardActionBusy(): boolean {
    return this.isSendingTrustedInvite || this.isDeletingPatient;
  }

}
