import { Component, OnDestroy, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { ViewWillEnter } from '@ionic/angular';
import { FirebaseService } from '../../services/firebase.service';
import { PatientModeService } from '../../services/patient-mode.service';

@Component({
  selector: 'app-brain-games',
  templateUrl: './brain-games.page.html',
  styleUrls: ['./brain-games.page.scss'],
  standalone: false,
})
export class BrainGamesPage implements OnInit, OnDestroy, ViewWillEnter {
  isPatientMode = false;
  streakDays = 0;
  private patientModeChangedListener?: (e: Event) => void;

  private openingCategoryMatch = false;

  constructor(
    private router: Router,
    private firebaseService: FirebaseService,
    private patientMode: PatientModeService
  ) {}

  ngOnInit() {
    this.syncPatientMode();
    this.patientModeChangedListener = (e: Event) => {
      this.isPatientMode = !!(e as CustomEvent<boolean>).detail;
    };
    window.addEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);
    this.refreshStreak();
  }

  ngOnDestroy(): void {
    if (this.patientModeChangedListener) {
      window.removeEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);
    }
  }

  ionViewWillEnter() {
    this.refreshStreak();
  }

  goBack() {
    void this.router.navigate(['/home']);
  }

  /** Category Match validates and starts on its own page after data loads. */
  openCategoryMatch(): void {
    if (this.openingCategoryMatch) return;
    this.openingCategoryMatch = true;
    void this.router.navigate(['/category-match']).finally(() => {
      this.openingCategoryMatch = false;
    });
  }

  private syncPatientMode(): void {
    this.isPatientMode = this.patientMode.isPatientModeEnabled();
  }

  private refreshStreak() {
    this.streakDays = this.firebaseService.getBrainStreakDisplayCount();
  }
}
