import { Component, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { FirebaseService } from '../../services/firebase.service';
import { isAppSessionLoggedIn, notifyAccountSessionCleared } from '../../utils/account-session.util';

@Component({
  selector: 'app-landing',
  templateUrl: './landing.page.html',
  styleUrls: ['./landing.page.scss'],
  standalone: false
})
export class LandingPage implements OnInit {
  isRestoringSession = false;
  sessionRestoreMessage = 'Restoring your session…';

  constructor(
    private router: Router,
    private firebaseService: FirebaseService
  ) {}

  async ngOnInit(): Promise<void> {
    if (!isAppSessionLoggedIn()) {
      notifyAccountSessionCleared();
      return;
    }
    const userId = (localStorage.getItem('userId') || '').trim();

    this.isRestoringSession = true;

    try {
      await this.firebaseService.waitForAuthInit(12000);
      const user = this.firebaseService.getCurrentUser();
      if (!user || user.uid !== userId) {
        this.clearStaleSession();
        return;
      }

      const profile = await this.firebaseService.getUserProfile(user.uid);
      try {
        await this.firebaseService.ensureProgressInitialized();
      } catch {
        /* ignore */
      }

      if (
        profile?.role === 'caregiver' ||
        profile?.role === 'family_member' ||
        !profile?.role ||
        profile?.role === 'standard'
      ) {
        await this.router.navigate(['/patients-dashboard'], { replaceUrl: true });
      } else {
        await this.router.navigate(['/home'], { replaceUrl: true });
      }
    } catch (e) {
      console.warn('Session restore failed:', e);
      this.clearStaleSession();
    } finally {
      this.isRestoringSession = false;
    }
  }

  private clearStaleSession(): void {
    try {
      localStorage.removeItem('userLoggedIn');
      localStorage.removeItem('userEmail');
      localStorage.removeItem('userId');
    } catch {
      /* ignore */
    }
    if (!isAppSessionLoggedIn()) {
      notifyAccountSessionCleared();
    }
  }

  goLogin(): void {
    if (this.isRestoringSession) return;
    void this.router.navigate(['/login']);
  }

  goSignup(): void {
    if (this.isRestoringSession) return;
    void this.router.navigate(['/signup']);
  }
}
