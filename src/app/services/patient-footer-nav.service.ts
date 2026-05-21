import { Injectable } from '@angular/core';
import { AlertController, ModalController } from '@ionic/angular';
import { Router } from '@angular/router';
import { FirebaseService, PATIENT_OWNER_CAREGIVER_LS_KEY } from './firebase.service';
import { appAlertConfirm } from '../utils/app-alert.util';
import { releaseStuckModalLayers } from '../utils/modal-overlay.util';
import {
  ACCOUNT_SESSION_CHANGED_EVENT,
  notifyNotificationUiReset,
} from '../utils/account-session.util';

/**
 * Bottom-nav “Patients” entry: optionally confirm leaving the current patient scope
 * before opening My Patients.
 */
@Injectable({ providedIn: 'root' })
export class PatientFooterNavService {
  private navBusy = false;

  constructor(
    private router: Router,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
    private firebaseService: FirebaseService
  ) {}

  get isNavigatingFromFooter(): boolean {
    return this.navBusy;
  }

  async goToPatientsDashboardFromFooter(): Promise<void> {
    if (this.navBusy) return;
    this.navBusy = true;
    try {
      await releaseStuckModalLayers(this.modalCtrl);

      const selected = (localStorage.getItem('selectedPatientId') || '').trim();
      const uid = (localStorage.getItem('userId') || '').trim();
      if (!selected) {
        await this.router.navigate(['/patients-dashboard']);
        return;
      }
      if (uid && selected === uid) {
        await this.router.navigate(['/patients-dashboard']);
        return;
      }

      let displayName = this.patientDisplayNameFromCache();
      if (!displayName) {
        try {
          displayName = (await this.firebaseService.getSelectedPatientDisplayName()).trim();
        } catch {
          displayName = '';
        }
      }
      if (!displayName || /^there$/i.test(displayName)) {
        displayName = 'this patient';
      }

      const ok = await appAlertConfirm(
        this.alertCtrl,
        {
          header: 'Leave patient session?',
          message: `This will log you out from ${displayName}'s account and return to My Patients.`,
          confirmText: 'Go to Patients',
          cancelText: 'Cancel',
        },
        this.modalCtrl
      );
      if (!ok) return;

      localStorage.removeItem('selectedPatientId');
      localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
      localStorage.removeItem('patientDetails');
      try {
        window.dispatchEvent(new CustomEvent('user-profile-updated'));
        window.dispatchEvent(new CustomEvent(ACCOUNT_SESSION_CHANGED_EVENT));
        notifyNotificationUiReset();
      } catch {
        /* ignore */
      }

      await releaseStuckModalLayers(this.modalCtrl);
      await this.router.navigate(['/patients-dashboard']);
    } finally {
      this.navBusy = false;
    }
  }

  private patientDisplayNameFromCache(): string {
    try {
      const raw = localStorage.getItem('patientDetails');
      if (!raw) return '';
      const p = JSON.parse(raw) as { name?: string; nickname?: string };
      const nick = (p?.nickname || '').trim();
      const name = (p?.name || '').trim();
      return nick || name;
    } catch {
      return '';
    }
  }
}
