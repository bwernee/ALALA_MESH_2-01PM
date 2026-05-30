import { Component } from '@angular/core';
import { Router } from '@angular/router';
import { ModalController, ViewWillEnter } from '@ionic/angular';
import { FirebaseService } from '../../services/firebase.service';
import { isPhilippineMobile11 } from '../../utils/philippine-phone.util';
import {
  clearAccountSessionLocalState,
  isAppSessionLoggedIn,
  notifyAccountSessionChanged,
  notifyAccountSessionCleared,
} from '../../utils/account-session.util';

@Component({
  selector: 'app-login',
  templateUrl: './login.page.html',
  styleUrls: ['./login.page.scss'],
  standalone: false
})
export class LoginPage implements ViewWillEnter {
  email: string = '';
  password: string = '';
  /** Toggle visibility when entering password (double-check typing). */
  showPassword = false;
  isLoading: boolean = false;

  constructor(
    private router: Router,
    private firebaseService: FirebaseService,
    private modalCtrl: ModalController
  ) {}

  async ionViewWillEnter(): Promise<void> {
    if (!isAppSessionLoggedIn()) {
      notifyAccountSessionCleared();
    }
    try {
      const top = await this.modalCtrl.getTop();
      if (top) await top.dismiss();
    } catch {
      /* ignore */
    }
  }

  async login() {
    if (this.isLoading) return;

    const emailRaw = (this.email || '').trim();
    const passwordRaw = (this.password || '').trim();
    if (!emailRaw || !passwordRaw) {
      alert('Please enter email or contact number and password');
      return;
    }

    const looksLikeEmail = emailRaw.includes('@');
    if (!looksLikeEmail && !isPhilippineMobile11(emailRaw)) {
      alert('Please enter a valid email or mobile number.');
      return;
    }

    this.isLoading = true;

    try {
      await this.firebaseService.waitForAuthInit(12000);

      if (!isAppSessionLoggedIn()) {
        clearAccountSessionLocalState();
        notifyAccountSessionCleared();
      }

      const user = await this.firebaseService.loginWithEmailOrPhone(emailRaw, passwordRaw);
      const authEmail =
        (await this.firebaseService.resolveAuthLoginEmail(emailRaw)) || emailRaw.trim().toLowerCase();
      await this.firebaseService.waitForAuthInit(12000);

      if (!user?.uid) {
        throw new Error('Sign-in did not complete. Please try again.');
      }

      const userData = await this.firebaseService.getUserData(user.uid);

      localStorage.setItem('userLoggedIn', 'true');
      localStorage.setItem('userEmail', authEmail);
      localStorage.setItem('userId', user.uid);
      if (userData) {
        localStorage.setItem('userData', JSON.stringify(userData));
      }

      notifyAccountSessionChanged(user.uid);

      try {
        await this.firebaseService.ensureProgressInitialized();
      } catch {
        /* non-fatal */
      }

      const userProfile = await this.firebaseService.getUserProfile(user.uid);
      if (!userProfile) {
        await this.firebaseService.logout();
        clearAccountSessionLocalState();
        notifyAccountSessionCleared();
        alert('This account was deleted or is no longer available. You cannot sign in.');
        return;
      }
      if (
        userProfile?.role === 'caregiver' ||
        userProfile?.role === 'family_member' ||
        !userProfile?.role ||
        userProfile?.role === 'standard'
      ) {
        await this.router.navigate(['/patients-dashboard'], { replaceUrl: true });
      } else {
        await this.router.navigate(['/home'], { replaceUrl: true });
      }
    } catch (error: unknown) {
      const code = String((error as { code?: string })?.code || '');
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-email'
      ) {
        alert('Wrong email, contact number, or password. Please try again.');
      } else if (code === 'auth/too-many-requests') {
        alert('Too many attempts. Please wait a moment and try again.');
      } else if (code === 'auth/network-request-failed') {
        alert('Network error. Check your connection and try again.');
      } else {
        const msg = error instanceof Error ? error.message : 'Login failed. Please try again.';
        alert(msg);
      }
    } finally {
      this.isLoading = false;
    }
  }

  async onForgotPassword() {
    const contact = (this.email || '').trim();
    if (!contact) {
      alert('Enter your email or contact number first.');
      return;
    }
    try {
      await this.firebaseService.sendPasswordReset(contact);
      alert('Password reset email sent. Check your inbox.');
    } catch (e: unknown) {
      alert(e instanceof Error ? e.message : 'Could not send reset email.');
    }
  }

  goToLanding() {
    void this.router.navigate(['/']);
  }

  goToSignup() {
    void this.router.navigate(['/signup']);
  }
}
