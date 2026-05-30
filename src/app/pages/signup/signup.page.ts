import { Component } from '@angular/core';
import { Router } from '@angular/router';
import { ViewWillEnter } from '@ionic/angular';
import { FirebaseService } from '../../services/firebase.service';
import {
  clearAccountSessionLocalState,
  notifyAccountSessionChanged,
} from '../../utils/account-session.util';
import { normalizePhilippineMobile11 } from '../../utils/philippine-phone.util';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

@Component({
  selector: 'app-signup',
  templateUrl: './signup.page.html',
  styleUrls: ['./signup.page.scss'],
  standalone: false
})
export class SignupPage implements ViewWillEnter {
  email: string = '';
  lastName: string = '';
  firstName: string = '';
  phoneNumber: string = '';
  password: string = '';
  confirmPassword: string = '';
  showPassword = false;
  showConfirmPassword = false;
  /** Set after user picks on the role sheet. */
  accountRole: 'caregiver' | 'family_member' | null = null;
  isLoading: boolean = false;

  constructor(
    private router: Router,
    private firebaseService: FirebaseService
  ) {}

  /** Show role picker whenever the user opens Sign up (landing or deep link). */
  ionViewWillEnter(): void {
    this.accountRole = null;
    this.email = '';
    this.lastName = '';
    this.firstName = '';
    this.phoneNumber = '';
    this.password = '';
    this.confirmPassword = '';
  }

  pickAccountRole(role: 'caregiver' | 'family_member'): void {
    this.accountRole = role;
  }

  changeAccountType(): void {
    this.accountRole = null;
  }

  async signup() {
    const email = (this.email || '').trim().toLowerCase();
    const lastName = (this.lastName || '').trim();
    const firstName = (this.firstName || '').trim();
    const phoneNumber = (this.phoneNumber || '').trim();
    const password = this.password || '';
    const confirmPassword = this.confirmPassword || '';

    if (!email) {
      alert('Please enter your email');
      return;
    }
    if (!EMAIL_RE.test(email)) {
      alert('Please enter a valid email address');
      return;
    }
    if (!lastName) {
      alert('Please enter your last name');
      return;
    }
    if (!firstName) {
      alert('Please enter your first name');
      return;
    }
    if (!phoneNumber) {
      alert('Please enter your contact number');
      return;
    }
    if (!password) {
      alert('Please enter a password');
      return;
    }
    if (!confirmPassword) {
      alert('Please confirm your password');
      return;
    }

    const phoneCanonical = normalizePhilippineMobile11(phoneNumber);
    if (!phoneCanonical) {
      alert('Please enter a valid 11-digit mobile number.');
      return;
    }

    if (password !== confirmPassword) {
      alert('Passwords do not match');
      return;
    }

    if (this.accountRole !== 'caregiver' && this.accountRole !== 'family_member') {
      return;
    }

    const displayName = `${lastName}, ${firstName}`;

    this.isLoading = true;

    try {
      const user = await this.firebaseService.signup(
        email,
        password,
        displayName,
        phoneCanonical,
        {
          firstName,
          lastName
        },
        undefined,
        undefined,
        this.accountRole as 'caregiver' | 'family_member'
      );

      const userData = {
        firstName,
        lastName,
        name: displayName,
        email,
        phoneNumber: phoneCanonical,
        createdAt: new Date().toISOString()
      };

      clearAccountSessionLocalState();

      localStorage.setItem('userData', JSON.stringify(userData));
      localStorage.setItem('userLoggedIn', 'true');
      localStorage.setItem('userEmail', email);
      localStorage.setItem('userId', user.uid);

      notifyAccountSessionChanged(user.uid);

      this.router.navigate(['/patients-dashboard'], {
        queryParams: { first: '1' },
        replaceUrl: true,
      });
    } catch (error: any) {
      console.error('Signup error:', error);
      const code = error?.code || '';
      if (code === 'auth/email-already-in-use') {
        alert('This email is already registered. Please log in.');
      } else if (error?.message?.includes('already registered')) {
        alert(error.message);
      } else if (code === 'auth/weak-password') {
        alert('Password is too weak. Please use a stronger password.');
      } else if (code === 'auth/invalid-email') {
        alert('Invalid email format. Please try again.');
      } else if (
        error?.message?.includes('Missing or insufficient permissions') ||
        error?.code === 'permission-denied'
      ) {
        alert(
          'We could not finish creating your account. Please try again. If this continues, update the app or contact support.'
        );
      } else {
        alert(error.message || 'Signup failed. Please try again.');
      }
    } finally {
      this.isLoading = false;
    }
  }

  goToLogin() {
    this.router.navigate(['/login']);
  }

  goToLanding() {
    this.router.navigate(['/']);
  }
}
