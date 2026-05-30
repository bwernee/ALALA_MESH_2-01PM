
import { Injectable, inject, runInInjectionContext, Injector } from '@angular/core';
import { FirebaseApp } from '@angular/fire/app';
import {
  Auth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  User,
  onAuthStateChanged,
  PhoneAuthProvider,
  linkWithCredential,
  RecaptchaVerifier,
  updateProfile,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  updateEmail,
  reload,
  deleteUser,
} from '@angular/fire/auth';
import { Functions, httpsCallable } from '@angular/fire/functions';
import { Firestore, doc, setDoc, getDoc, addDoc, collection, query, where, orderBy, limit, getDocs, updateDoc, deleteDoc, writeBatch, deleteField } from '@angular/fire/firestore';
import { onSnapshot, Unsubscribe, type QuerySnapshot, type DocumentData } from '@firebase/firestore';
import { Storage, ref, uploadBytes, getDownloadURL, deleteObject } from '@angular/fire/storage';
import { CloudinaryService } from './cloudinary.service';
import { calculateAge, formatFullName, readPatientDetailsDisplayNameFromLocalStorage } from '../utils/patient-utils';
import { emptyCategoryStatsRows, stripAccuracyFromRecordRows } from '../utils/game-category-stats';
import { buildStatsPayloadForFirebase } from '../utils/sync-user-progress-stats';
import {
  contactNumberToAuthEmail,
  isSyntheticAuthEmail,
  resolveAuthEmailOrPhone,
} from '../utils/auth-email.utils';
import { normalizePhilippineMobile11 } from '../utils/philippine-phone.util';
import {
  getPatientCategoriesStorageKey,
  type StoredPatientCategory,
  writePatientCategoriesToStorage,
} from '../utils/patient-categories.util';
import {
  clearAccountSessionLocalState,
  notifyAccountSessionCleared,
} from '../utils/account-session.util';
import { userFacingFirebaseError } from '../utils/firebase-error-message.util';

/** Firestore UID of the caregiver who owns the selected patient's data (trusted family uses another user's patient tree). */
export const PATIENT_OWNER_CAREGIVER_LS_KEY = 'patientOwnerCaregiverId';

export type TrustedPatientInviteStatus = 'pending' | 'accepted' | 'declined' | 'cancelled';

export interface TrustedPatientInvite {
  id: string;
  caregiverId: string;
  patientId: string;
  inviteeUserId: string;
  status: TrustedPatientInviteStatus;
  caregiverName?: string;
  /** Caregiver profile image (denormalized for notifications). */
  caregiverPhotoUrl?: string;
  patientName?: string;
  /** Patient profile image for notification rows (which patient the invite is for). */
  patientPhotoUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Active trusted-family / shared access row (caregiver-owned patient). */
export interface PatientAccessGrantSummary {
  id: string;
  familyMemberId: string;
  displayName?: string;
  accountRole?: string;
  /** Profile image URL when stored on user profile */
  photoUrl?: string;
}

export type PatientFamilyAccessRequestStatus = 'pending' | 'approved' | 'rejected';

/** Trusted family member requests access using a patient join code; caregiver approves. */
export interface PatientFamilyAccessRequest {
  id: string;
  caregiverId: string;
  patientId: string;
  requesterUserId: string;
  requesterName?: string;
  /** Requester profile image (denormalized for notifications). */
  requesterPhotoUrl?: string;
  patientName?: string;
  /** Patient profile image for join-code rows (which patient access is for). */
  patientPhotoUrl?: string;
  /** Owning caregiver display name (for trusted family UI). */
  caregiverName?: string;
  /** Owning caregiver profile image (denormalized for notifications). */
  caregiverPhotoUrl?: string;
  status: PatientFamilyAccessRequestStatus;
  createdAt?: string;
  updatedAt?: string;
}

function normalizePatientJoinCodeKey(raw: string): string {
  return (raw || '').replace(/[\s-]/g, '').trim();
}

function buildRandomPatientJoinCodeDisplay(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789@#$%';
  const pick = () => chars[Math.floor(Math.random() * chars.length)];
  const seg = (n: number) => Array.from({ length: n }, pick).join('');
  return `${seg(4)}-${seg(4)}-${seg(4)}`;
}

function readNickname(
  info: Record<string, unknown> | undefined,
  fallback: Record<string, unknown> | undefined
): string | undefined {
  const src = info || {};
  const fb = fallback || {};
  const raw = (src['nickname'] ?? src['nickName'] ?? fb['nickname'] ?? fb['nickName']) as string | undefined;
  const t = (raw || '').trim();
  return t || undefined;
}

/** ISO string from Firestore string or Timestamp (shared by access-request + invite mappers). */
function coerceFirestoreIsoDate(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? v : undefined;
  }
  if (typeof v === 'object' && typeof (v as { toDate?: () => Date }).toDate === 'function') {
    try {
      return (v as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// ─── Brain game daily streak (localStorage, per caregiver + patient) ────────

interface BrainStreakState {
  count: number;
  lastYmd: string | null;
}

function brainStreakStorageKey(caregiverId: string, patientId: string): string {
  return `alala_brain_streak_v2_${caregiverId}_${patientId}`;
}

function brainStreakLocalDateYmd(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function brainStreakParseYmdUtcNoon(ymd: string): number {
  const [y, m, d] = ymd.split('-').map((x) => parseInt(x, 10));
  return Date.UTC(y, m - 1, d);
}

function brainStreakYmdDiffDays(fromYmd: string, toYmd: string): number {
  const a = brainStreakParseYmdUtcNoon(fromYmd);
  const b = brainStreakParseYmdUtcNoon(toYmd);
  return Math.round((b - a) / 86400000);
}

function readBrainStreak(caregiverId: string, patientId: string): BrainStreakState {
  try {
    const raw = localStorage.getItem(brainStreakStorageKey(caregiverId, patientId));
    if (!raw) return { count: 0, lastYmd: null };
    const j = JSON.parse(raw) as { count?: number; lastYmd?: string | null };
    return {
      count: Math.max(0, Number(j.count) || 0),
      lastYmd: typeof j.lastYmd === 'string' ? j.lastYmd : null,
    };
  } catch {
    return { count: 0, lastYmd: null };
  }
}

function writeBrainStreak(caregiverId: string, patientId: string, s: BrainStreakState): void {
  localStorage.setItem(brainStreakStorageKey(caregiverId, patientId), JSON.stringify(s));
}

function recordBrainStreakDayPlayed(caregiverId: string, patientId: string): BrainStreakState {
  const today = brainStreakLocalDateYmd();
  let { count, lastYmd } = readBrainStreak(caregiverId, patientId);

  if (lastYmd === today) {
    return { count, lastYmd: today };
  }

  if (lastYmd == null) {
    count = 1;
  } else {
    const gap = brainStreakYmdDiffDays(lastYmd, today);
    if (gap > 1) {
      count = 1;
    } else if (gap === 1) {
      count = count + 1;
    } else {
      count = 1;
    }
  }

  lastYmd = today;
  writeBrainStreak(caregiverId, patientId, { count, lastYmd });
  return { count, lastYmd };
}

/**
 * FirebaseService: central data layer for auth + Firestore + storage.
 * Sections: types, identity helpers, auth/account lifecycle, profile/roles/security, flashcards/activities,
 *           progress/sessions/stats sync, media (video memories), category match, custom categories/cards,
 *           trusted contacts & patients.
 */

// ─── Data types (interfaces) ─────────────────────────────────────────────────
// Shared shapes for user/profile/progress/sessions/cards used by the service API.
interface UserData {
  email: string;
  createdAt: string;
  phoneNumber?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  photo?: string;
  lastLoginAt?: string;
  role?: 'patient' | 'caregiver' | 'standard' | 'family_member';
  securityCode?: string;
  caregiverPassword?: string;
  caregiverPasswordSetAt?: number;
  patientInfo?: {
    name: string;
    age?: number;
    gender?: string;
    condition?: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  };
  caregiverInfo?: {
    name: string;
    relationship?: string;
    contactEmail?: string;
    contactPhone?: string;
    notes?: string;
  };
}

interface CategoryMatchSession {
  id: string;
  timestamp: string;
  correct: number;
  total: number;
  accuracy: number;
}

/** Category row shape; name kept for existing call sites (no longer written as nested `patientStats` on stats doc). */
export interface PatientStatsSnapshot {
  patientId: string;
  caregiverId?: string;
  displayName?: string;
  lastCalculated: string;
  overallStats: {
    accuracy: number;
    avgTimePerCard: number;
    totalCards: number;
    cardsMistaken: number;
  };
  categoryStats: {
    name: string;
    icon: string;
    /** Omitted for Memory Recall / Guess the Silhouettes (use `correctResponses` / `totalItems`). */
    accuracy?: number;
    cardsPlayed: number;
    avgTime: number;
    /** Memory Recall / Guess the Silhouettes: summed across sessions in period. */
    correctResponses?: number;
    totalItems?: number;
    falseSelections?: number;
    missedTotal?: number;
    recallPhaseTime?: number;
    delayedRecallPercent?: number;
  }[];
}

/** Default game rows written on every stats sync (includes brain-game titles). */
export function createDefaultCategoryStats(): PatientStatsSnapshot['categoryStats'] {
  return emptyCategoryStatsRows() as PatientStatsSnapshot['categoryStats'];
}

/** Merge Firestore/client rows with defaults so new games always appear. */
function normalizeCategoryStatsForWrite(incoming: any[] | undefined): PatientStatsSnapshot['categoryStats'] {
  const defaults = createDefaultCategoryStats();
  if (!incoming?.length) return stripAccuracyFromRecordRows(defaults.map((d) => ({ ...d })));
  const byName = new Map(incoming.map((r) => [r.name, r]));
  const merged = defaults.map((d) => {
    const got = byName.get(d.name);
    return got ? { ...d, ...got, name: d.name } : { ...d };
  });
  return stripAccuracyFromRecordRows(merged);
}

interface UserProgress {
  overallStats: {
    accuracy: number;
    avgTimePerCard: number;
    totalCards: number;
    cardsMistaken: number;
  };
  /** Legacy nested copy of overall/category stats; not written — use top-level `overallStats` / `categoryStats`. */
  patientStats?: PatientStatsSnapshot;
  categoryStats: {
    name: string;
    icon: string;
    accuracy?: number;
    cardsPlayed: number;
    avgTime: number;
    correctResponses?: number;
    totalItems?: number;
  }[];
  categoryMatch: {
    sessions: { [sessionId: string]: CategoryMatchSession };
    totalSessions: number;
    overallAccuracy: number;
  };
  lastCalculated: string;
  
  accuracyOverTime?: {
    today: number;
    week: number;
    month: number;
    allTime: number;
  };
  recentSessions?: any[];
  totalSessions?: number;
}

interface GameSession {
  category: string;
  correctAnswers: number;
  totalQuestions: number;
  totalTime: number;
  skipped: number;
  timestamp: string;
  /** Memory Recall: split statistics chart (Quick vs Personal). */
  memoryRecallMode?: 'quick' | 'personal';
  delayedRecallPercent?: number;
  falseSelections?: number;
  missedCount?: number;
  wrongPickedLabels?: string[];
  studySetSize?: number;
  items?: {
    correctAnswer: string;
    /** Personal Recall: image URL for resolving the current photo name in session history. */
    imageSrc?: string;
    selectedAnswer: string;
    isCorrect: boolean;
    durationSeconds?: number;
  }[];
  /** Memory Flip round summary (optional). */
  matchedPairs?: number;
  wrongAttempts?: number;
  completionPercentage?: number;
  totalMoves?: number;
  completed?: boolean;
}

interface UserCategory {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
  userId: string;
}

interface UserCard {
  id: string;
  categoryId: string;
  userId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt: number;
}

interface TrustedContact {
  id: string;
  patientUserId: string;
  caregiverUserId: string;
  patientName?: string;
  caregiverName?: string;
  patientEmail?: string;
  caregiverEmail?: string;
  createdAt: string;
  createdBy: string;
}

/** Result when saving email/phone with password confirmation. */
export type SignedInCredentialUpdateResult = {
  authEmailStatus: 'unchanged' | 'updated' | 'profile_only';
  loginEmail: string;
  /** Set when Firestore saved but Auth login email could not be updated. */
  authUpdateNote?: string;
};

@Injectable({
  providedIn: 'root'
})
export class FirebaseService {
 
  private auth = inject(Auth);
  private firestore = inject(Firestore);
  private storage = inject(Storage);
  private injector = inject(Injector);
  private cloudinaryService = inject(CloudinaryService);
  private functions = inject(Functions);
  private firebaseApp = inject(FirebaseApp);

  /** Maps Firebase/callable errors to text safe for confirm modals (never "internal"). */
  userFacingError(err: unknown, fallback?: string): string {
    return userFacingFirebaseError(err, fallback);
  }

  constructor() {
  }

  /**
   * Firebase Storage `uploadBytes` can hang indefinitely on some mobile networks without rejecting.
   * We time out and fall back to Cloudinary in callers, and also cap slow Firestore writes.
   */
  private async limitPromiseTime<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timeoutId = setTimeout(
        () =>
          rej(
            new Error(
              `${label} timed out after ${Math.round(ms / 1000)}s. Check your connection and try again.`
            )
          ),
        ms
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  private getCaregiverId(): string | null {
    return this.getCurrentUser()?.uid ?? null;
  }

  /**
   * Caregiver UID for patient-scoped Firestore paths. Uses {@link PATIENT_OWNER_CAREGIVER_LS_KEY} when a trusted
   * family member is working in another caregiver's patient tree; otherwise the signed-in user.
   */
  getPatientDataCaregiverId(): string | null {
    const uid = this.getCaregiverId();
    if (!uid) return null;
    try {
      const owner = localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
      if (owner && owner.trim()) return owner.trim();
    } catch {
      /* ignore */
    }
    return uid;
  }

  /** Caregiver / standard accounts can create patients and send access invites; family_member cannot. */
  async isPrimaryCaregiverAccount(): Promise<boolean> {
    const p = await this.getUserProfile();
    const r = p?.role;
    return r !== 'patient' && r !== 'family_member';
  }

  async findCaregiverProfileUidByContact(contactRaw: string): Promise<string | null> {
    const raw = (contactRaw || '').trim();
    if (!raw) return null;

    if (raw.includes('@')) {
      const authEmail = raw.trim().toLowerCase();
      const qy = query(
        collection(this.firestore, 'caregiver'),
        where('email', '==', authEmail),
        limit(1)
      );
      const snap = await getDocs(qy);
      if (!snap.empty) return snap.docs[0].id;
      return null;
    }

    const canonical = normalizePhilippineMobile11(raw);
    if (canonical) {
      try {
        const lookupSnap = await getDoc(doc(this.firestore, 'caregiverPhoneLookup', canonical));
        if (lookupSnap.exists()) {
          const owner = String(lookupSnap.data()?.['uid'] || '').trim();
          if (owner) return owner;
        }
      } catch {
        /* lookup optional */
      }
      try {
        const snap = await getDocs(
          query(collection(this.firestore, 'caregiver'), where('phoneNumber', '==', canonical), limit(1))
        );
        if (!snap.empty) return snap.docs[0].id;
      } catch {
        /* collection query may be restricted while signed in */
      }
    }

    const digits = raw.replace(/\D/g, '');
    if (digits.length < 10) return null;

    const variants = new Set<string>();
    variants.add(raw);
    variants.add(digits);
    if (canonical) variants.add(canonical);
    const last10 = digits.slice(-10);
    variants.add('0' + last10);
    variants.add('63' + last10);
    if (digits.length >= 11 && digits.startsWith('0')) {
      variants.add(digits);
    }

    for (const phone of [...variants].slice(0, 6)) {
      const snap = await getDocs(
        query(collection(this.firestore, 'caregiver'), where('phoneNumber', '==', phone), limit(1))
      );
      if (!snap.empty) return snap.docs[0].id;
    }

    return null;
  }

  /** Resolve contact input to the Firebase Auth email used at sign-in. */
  async resolveAuthLoginEmail(contactRaw: string): Promise<string | null> {
    const raw = (contactRaw || '').trim();
    if (!raw) return null;
    if (raw.includes('@')) {
      const email = raw.toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
    }
    const canonical = normalizePhilippineMobile11(raw);
    if (!canonical) return null;
    const uid = await this.findCaregiverProfileUidByContact(canonical);
    if (!uid) return null;
    const data = await this.getUserData(uid);
    const storedEmail = String((data as { email?: string })?.email || '')
      .trim()
      .toLowerCase();
    if (storedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(storedEmail)) {
      return storedEmail;
    }
    return contactNumberToAuthEmail(canonical).toLowerCase() || null;
  }

  /** Best-effort duplicate check; never blocks sign-up if lookup rules are unavailable. */
  private async isCaregiverPhoneRegistered(phoneCanonical: string, excludeUid?: string): Promise<boolean> {
    try {
      const lookupRef = doc(this.firestore, 'caregiverPhoneLookup', phoneCanonical);
      const lookupSnap = await getDoc(lookupRef);
      if (lookupSnap.exists()) {
        const owner = String(lookupSnap.data()?.['uid'] || '').trim();
        if (!owner) return true;
        if (excludeUid && owner === excludeUid) return false;
        return true;
      }
    } catch (e) {
      console.warn('isCaregiverPhoneRegistered: lookup skipped', e);
    }
    return false;
  }

  /** Optional index for phone login; failures are ignored so sign-up still completes. */
  private async reserveCaregiverPhone(phoneCanonical: string, uid: string): Promise<void> {
    const id = uid.trim();
    if (!id) return;
    try {
      const lookupRef = doc(this.firestore, 'caregiverPhoneLookup', phoneCanonical);
      const lookupSnap = await getDoc(lookupRef);
      if (lookupSnap.exists()) {
        const owner = String(lookupSnap.data()?.['uid'] || '').trim();
        if (owner && owner !== id) {
          const ownerProfile = await getDoc(doc(this.firestore, 'caregiver', owner));
          if (ownerProfile.exists()) {
            throw new Error('This contact number is already registered.');
          }
        }
      }
      await setDoc(lookupRef, {
        uid: id,
        updatedAt: new Date().toISOString(),
      });
    } catch (e) {
      const msg = String((e as { message?: string })?.message || '');
      if (msg.includes('already registered')) throw e;
      console.warn('reserveCaregiverPhone: skipped (non-fatal)', e);
    }
  }

  private async releaseCaregiverPhoneForUid(uid: string, phoneRaw?: string | null): Promise<void> {
    const id = uid.trim();
    if (!id) return;
    const canonical = phoneRaw ? normalizePhilippineMobile11(phoneRaw) : null;
    if (canonical) {
      const ref = doc(this.firestore, 'caregiverPhoneLookup', canonical);
      const snap = await getDoc(ref);
      if (snap.exists() && String(snap.data()?.['uid'] || '').trim() === id) {
        await deleteDoc(ref).catch(() => {});
      }
      return;
    }
    const profile = await getDoc(doc(this.firestore, 'caregiver', id)).catch(() => null);
    const stored = profile?.exists()
      ? normalizePhilippineMobile11(String(profile.data()?.['phoneNumber'] || ''))
      : null;
    if (stored) {
      const ref = doc(this.firestore, 'caregiverPhoneLookup', stored);
      const snap = await getDoc(ref);
      if (snap.exists() && String(snap.data()?.['uid'] || '').trim() === id) {
        await deleteDoc(ref).catch(() => {});
      }
    }
  }

  private getPatientId(override?: string): string | null {
    if (override) return override;
    const selectedPatientId = localStorage.getItem('selectedPatientId');
    if (selectedPatientId) return selectedPatientId;
    return this.getCurrentUser()?.uid ?? null;
  }

  /** Same caregiver + patient scope as game sessions / streak (for UI). */
  getBrainStreakContext(): { caregiverId: string; patientId: string } | null {
    const caregiverId = this.getPatientDataCaregiverId();
    const patientId = this.getPatientId();
    if (!caregiverId || !patientId) return null;
    return { caregiverId, patientId };
  }

  /**
   * Patient record photo only (`patientInfo/details`, then patient root).
   * Does not use the caregiver/trusted-family account `caregiver/{uid}.photo` fallback.
   * Home header uses this so caregiver avatars appear only on Patients dashboard + Account profile.
   */
  async getPatientRecordPhotoUrlForCurrentScope(): Promise<string> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return '';

    const detailsRef = doc(
      this.firestore,
      'caregiver',
      cgId,
      'patients',
      pid,
      'patientInfo',
      'details'
    );
    const detailsSnap = await getDoc(detailsRef);
    if (detailsSnap.exists()) {
      const ph = detailsSnap.data()['photo'];
      if (typeof ph === 'string' && ph.trim()) return ph.trim();
    }

    const rootRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid);
    const rootSnap = await getDoc(rootRef);
    if (rootSnap.exists()) {
      const ph = rootSnap.data()['photo'];
      if (typeof ph === 'string' && ph.trim()) return ph.trim();
    }
    return '';
  }

  /** Streak days for Brain Games UI (0 if last play was more than a day ago). */
  getBrainStreakDisplayCount(): number {
    const ctx = this.getBrainStreakContext();
    if (!ctx) return 0;
    const { count, lastYmd } = readBrainStreak(ctx.caregiverId, ctx.patientId);
    if (!lastYmd) return 0;
    const today = brainStreakLocalDateYmd();
    const gap = brainStreakYmdDiffDays(lastYmd, today);
    if (gap === 0 || gap === 1) return count;
    return 0;
  }

  // ─── Authentication & account lifecycle ─────────────────────────────────────
  // Login/signup, phone OTP, logout, current user resolution, and password reset.
  async login(email: string, password: string): Promise<User> {
    const userCredential = await signInWithEmailAndPassword(this.auth, email, password);
    return userCredential.user;
  }

  /** Sign in with email+password or 11-digit contact number+password. */
  async loginWithEmailOrPhone(contactRaw: string, password: string): Promise<User> {
    const authEmail = await this.resolveAuthLoginEmail(contactRaw);
    if (!authEmail) {
      throw Object.assign(new Error('Please enter a valid email or mobile number.'), {
        code: 'auth/invalid-email',
      });
    }
    return this.login(authEmail, password);
  }

  /** Firebase Auth login password (not the in-app Patient Mode PIN). Email sign-in only. */
  async changeSignedInUserPassword(currentPassword: string, newPassword: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const email = (user.email || '').trim();
    if (!email) {
      throw new Error('No email on this account. Password change applies to email sign-in only.');
    }
    const cur = (currentPassword || '').trim();
    const next = (newPassword || '').trim();
    if (!cur) throw new Error('Enter your current password.');
    if (next.length < 6) throw new Error('New password must be at least 6 characters.');
    const cred = EmailAuthProvider.credential(email, cur);
    await reauthenticateWithCredential(user, cred);
    await updatePassword(user, next);
  }

  /** Updates Firebase Auth login email immediately after password check (no Gmail verification link). */
  async updateSignedInUserLoginEmail(
    newEmail: string,
    currentPassword: string
  ): Promise<SignedInCredentialUpdateResult> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const current = (user.email || '').trim();
    if (!current) {
      throw new Error('No email on this account. Login email change applies to email sign-in only.');
    }
    const next = (newEmail || '').trim().toLowerCase();
    if (!next) throw new Error('Enter a valid email.');
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(next)) throw new Error('Invalid email format.');

    const cur = (currentPassword || '').trim();
    if (!cur) throw new Error('Enter your current password to change your login email.');

    const cred = EmailAuthProvider.credential(current, cur);
    await reauthenticateWithCredential(user, cred);

    if (next === current.toLowerCase()) {
      return { authEmailStatus: 'unchanged', loginEmail: current.toLowerCase() };
    }

    await this.applyAuthLoginEmailChange(user, next, cur);
    this.syncLocalAuthEmailCache(next);
    return { authEmailStatus: 'updated', loginEmail: next };
  }

  /**
   * Reauthenticates, saves profile to Firestore first, then updates Auth login email when needed.
   */
  async updateSignedInUserCredentials(
    currentPassword: string,
    profile: {
      name: string;
      email: string;
      phone: string;
      photo?: string;
    }
  ): Promise<SignedInCredentialUpdateResult> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const authEmail = this.resolveLoginEmailForCredential(user);
    if (!authEmail) {
      throw new Error('No login email on this account. Sign in with email and password to update credentials.');
    }

    const cur = (currentPassword || '').trim();
    if (!cur) throw new Error('Enter your current password.');

    const cred = EmailAuthProvider.credential(authEmail, cur);
    try {
      await reauthenticateWithCredential(user, cred);
    } catch (reauthErr: unknown) {
      const code = String((reauthErr as { code?: string })?.code || '');
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        throw new Error('Current password is incorrect.');
      }
      throw reauthErr;
    }

    const contactEmail = (profile.email || '').trim();
    const phone = (profile.phone || '').trim();
    const phoneCanonical = phone ? normalizePhilippineMobile11(phone) : null;
    if (phone && !phoneCanonical) {
      throw new Error('Please enter a valid 11-digit mobile number.');
    }
    const profileSnap = await getDoc(doc(this.firestore, 'caregiver', user.uid));
    const previousPhone = profileSnap.exists()
      ? normalizePhilippineMobile11(String(profileSnap.data()?.['phoneNumber'] || ''))
      : null;

    if (phoneCanonical && (await this.isCaregiverPhoneRegistered(phoneCanonical, user.uid))) {
      throw new Error('This contact number is already used by another account.');
    }

    const profileEmailLower = contactEmail.toLowerCase();
    const authLower = authEmail.toLowerCase();
    const syntheticLogin = isSyntheticAuthEmail(authEmail);

    await this.updateUserProfile({
      name: profile.name,
      ...(profile.photo !== undefined ? { photo: profile.photo } : {}),
      email: contactEmail || null,
      phoneNumber: phoneCanonical || null,
      caregiverInfo: {
        name: profile.name,
        contactEmail: contactEmail || null,
        contactPhone: phoneCanonical || null,
      },
    });

    if (phoneCanonical) {
      await this.reserveCaregiverPhone(phoneCanonical, user.uid);
    }
    if (previousPhone && previousPhone !== phoneCanonical) {
      await this.releaseCaregiverPhoneForUid(user.uid, previousPhone);
    }

    let targetAuthEmail: string | null = null;

    if (syntheticLogin) {
      if (contactEmail.includes('@') && !isSyntheticAuthEmail(contactEmail)) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(profileEmailLower)) throw new Error('Invalid email format.');
        if (profileEmailLower !== authLower) targetAuthEmail = profileEmailLower;
      } else if (phoneCanonical) {
        const synthetic = contactNumberToAuthEmail(phoneCanonical).toLowerCase();
        if (!synthetic) throw new Error('Enter a valid phone number.');
        if (synthetic !== authLower) targetAuthEmail = synthetic;
      }
    } else if (contactEmail.includes('@')) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(profileEmailLower)) throw new Error('Invalid email format.');
      if (profileEmailLower !== authLower) targetAuthEmail = profileEmailLower;
    }

    if (!targetAuthEmail) {
      return { authEmailStatus: 'unchanged', loginEmail: authLower };
    }

    try {
      await this.applyAuthLoginEmailChange(user, targetAuthEmail, cur);
      this.syncLocalAuthEmailCache(targetAuthEmail);
      return { authEmailStatus: 'updated', loginEmail: targetAuthEmail };
    } catch (authErr: unknown) {
      return {
        authEmailStatus: 'profile_only',
        loginEmail: authLower,
        authUpdateNote: this.userFacingError(authErr),
      };
    }
  }

  /** Login email used for EmailAuthProvider (Auth user.email or cached sign-in email). */
  private resolveLoginEmailForCredential(user: User): string {
    const fromAuth = (user.email || '').trim();
    if (fromAuth) return fromAuth;
    try {
      const cached = (localStorage.getItem('userEmail') || '').trim();
      if (cached.includes('@')) return cached;
    } catch {
      /* ignore */
    }
    return '';
  }

  /** Direct login email change — no verification email sent to Gmail. */
  private async applyAuthLoginEmailChange(
    user: User,
    nextEmail: string,
    currentPassword?: string
  ): Promise<void> {
    const next = (nextEmail || '').trim().toLowerCase();
    if (!next) throw new Error('Enter a valid email.');

    try {
      await updateEmail(user, next);
      await this.refreshAuthSessionAfterLoginEmailChange(user, next, currentPassword);
      return;
    } catch (e: unknown) {
      const code = String((e as { code?: string })?.code || '');
      const msg = String((e as { message?: string })?.message || '');
      const blockedByEnumeration =
        code === 'auth/operation-not-allowed' ||
        /verify the new email/i.test(msg) ||
        /verify.*before/i.test(msg);

      if (blockedByEnumeration) {
        try {
          await this.updateLoginEmailViaIdentityToolkit(user, next);
          await this.refreshAuthSessionAfterLoginEmailChange(user, next, currentPassword);
          return;
        } catch {
          /* same restriction as client SDK — try admin callable next */
        }

        try {
          const fn = httpsCallable<{ newEmail: string }, { email: string }>(
            this.functions,
            'updateLoginEmailDirect'
          );
          await fn({ newEmail: next });
          await this.refreshAuthSessionAfterLoginEmailChange(user, next, currentPassword);
          return;
        } catch (fnErr: unknown) {
          throw new Error(this.userFacingError(fnErr, this.userFacingError(e)));
        }
      }

      if (code === 'auth/email-already-in-use') {
        throw new Error('That email is already used by another account.');
      }
      throw new Error(this.userFacingError(e));
    }
  }

  /** Identity Toolkit REST fallback when client updateEmail is blocked. */
  private async updateLoginEmailViaIdentityToolkit(user: User, newEmail: string): Promise<void> {
    const apiKey = String(this.firebaseApp.options.apiKey || '').trim();
    if (!apiKey) throw new Error('Missing Firebase API key.');

    const idToken = await user.getIdToken(true);
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken, email: newEmail, returnSecureToken: true }),
      }
    );
    const body = (await res.json()) as {
      error?: { message?: string };
      email?: string;
    };
    if (body.error?.message) {
      const errMsg = String(body.error.message);
      if (/EMAIL_EXISTS/i.test(errMsg)) {
        throw new Error('That email is already used by another account.');
      }
      if (/OPERATION_NOT_ALLOWED|BLOCKING_FUNCTION/i.test(errMsg)) {
        throw Object.assign(new Error('Login email update blocked.'), {
          code: 'auth/operation-not-allowed',
        });
      }
      throw new Error(errMsg);
    }
    if (!body.email && !res.ok) {
      throw new Error('Could not update login email.');
    }
  }

  /** Keeps Android session in sync after login email changes (reload alone is not always enough). */
  private async refreshAuthSessionAfterLoginEmailChange(
    user: User,
    nextEmail: string,
    currentPassword?: string
  ): Promise<void> {
    const pwd = (currentPassword || '').trim();
    if (pwd) {
      try {
        await signInWithEmailAndPassword(this.auth, nextEmail, pwd);
        return;
      } catch {
        /* fall through to reload */
      }
    }
    await reload(user);
  }

  private syncLocalAuthEmailCache(email: string): void {
    try {
      localStorage.setItem('userEmail', email);
      const raw = localStorage.getItem('userData');
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        parsed['email'] = email;
        localStorage.setItem('userData', JSON.stringify(parsed));
      }
    } catch {
      /* ignore */
    }
  }

  private buildNewCaregiverProfileDoc(args: {
    email: string;
    name: string;
    phoneCanonical: string;
    profileDetails?: { firstName: string; lastName: string; dateOfBirth?: string };
    patientInfo?: {
      name: string;
      age?: number;
      gender?: string;
      condition?: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    };
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactEmail?: string;
      contactPhone?: string;
      notes?: string;
    };
    accountRole: 'caregiver' | 'family_member';
    securityCode: string;
  }): UserData & { phoneNumber: string } {
    const userData: UserData = {
      email: args.email,
      createdAt: new Date().toISOString(),
      name: args.name,
      firstName: args.profileDetails ? args.profileDetails.firstName.trim() : undefined,
      lastName: args.profileDetails
        ? (args.profileDetails.lastName || '').trim() || undefined
        : undefined,
      dateOfBirth:
        args.profileDetails && (args.profileDetails.dateOfBirth || '').trim()
          ? args.profileDetails.dateOfBirth!.trim()
          : undefined,
      role: args.accountRole === 'family_member' ? 'family_member' : 'caregiver',
      securityCode: args.securityCode,
      patientInfo: args.patientInfo ? (this.sanitizeForFirestore(args.patientInfo) as any) : undefined,
      caregiverInfo: args.caregiverInfo ? (this.sanitizeForFirestore(args.caregiverInfo) as any) : undefined,
    };
    return { ...userData, phoneNumber: args.phoneCanonical };
  }

  /**
   * Firebase Auth user exists but Firestore profile was removed (e.g. incomplete account delete).
   * Re-create the caregiver profile when sign-up credentials match the orphaned Auth user.
   */
  private async signupRecoverOrphanedAuthAccount(
    email: string,
    password: string,
    name: string,
    phoneCanonical: string,
    profileDetails?: { firstName: string; lastName: string; dateOfBirth?: string },
    patientInfo?: {
      name: string;
      age?: number;
      gender?: string;
      condition?: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    },
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactEmail?: string;
      contactPhone?: string;
      notes?: string;
    },
    accountRole: 'caregiver' | 'family_member' = 'caregiver'
  ): Promise<User> {
    let userCredential;
    try {
      userCredential = await signInWithEmailAndPassword(this.auth, email, password);
    } catch (signInErr: unknown) {
      const code = String((signInErr as { code?: string })?.code || '');
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        throw new Error(
          'This email is already registered with a different password. Log in or use Forgot password.'
        );
      }
      throw new Error('This email is already registered. Please log in.');
    }

    const uid = userCredential.user.uid;
    const existing = await getDoc(doc(this.firestore, 'caregiver', uid));
    if (existing.exists()) {
      await signOut(this.auth).catch(() => {});
      throw new Error('This email is already registered. Please log in.');
    }

    const securityCode = this.generateSecurityCodeForNewAccount();
    const caregiverDoc = this.buildNewCaregiverProfileDoc({
      email,
      name: name.trim(),
      phoneCanonical,
      profileDetails,
      patientInfo,
      caregiverInfo,
      accountRole,
      securityCode,
    });

    await setDoc(doc(this.firestore, 'caregiver', uid), this.sanitizeForFirestore(caregiverDoc as any));
    await this.reserveCaregiverPhone(phoneCanonical, uid);
    await this.createSecurityCodeEntry(uid, securityCode, { email, name: name.trim() });
    try {
      await updateProfile(userCredential.user, { displayName: name.trim() });
    } catch {
      /* ignore */
    }
    return userCredential.user;
  }

//create caregiver account
  async signup(
    email: string,
    password: string,
    name?: string,
    phoneNumber?: string,
    profileDetails?: {
      firstName: string;
      lastName: string;
      dateOfBirth?: string;
    },
    patientInfo?: {
      name: string;
      age?: number;
      gender?: string;
      condition?: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    },
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactEmail?: string;
      contactPhone?: string;
      notes?: string;
    },
    accountRole: 'caregiver' | 'family_member' = 'caregiver'
  ): Promise<User> {
    
    if (!email || typeof email !== 'string') {
      throw new Error('Valid email is required');
    }
    if (!password || typeof password !== 'string') {
      throw new Error('Valid password is required');
    }
    if (!name || typeof name !== 'string') {
      throw new Error('Valid name is required');
    }

    
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
      throw new Error('Invalid email format');
    }

    const phoneTrimmed = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
    const phoneCanonical = phoneTrimmed ? normalizePhilippineMobile11(phoneTrimmed) : null;
    if (!phoneCanonical) {
      throw new Error('Please enter a valid 11-digit mobile number.');
    }
    if (await this.isCaregiverPhoneRegistered(phoneCanonical)) {
      throw new Error('This contact number is already registered.');
    }

    
    if (name.trim().length === 0) {
      throw new Error('Name cannot be empty');
    }

    if (profileDetails) {
      const fn = (profileDetails.firstName || '').trim();
      if (!fn) {
        throw new Error('First name is required');
      }
    }

    const emailNorm = email.trim().toLowerCase();
    let userCredential;
    try {
      userCredential = await createUserWithEmailAndPassword(this.auth, emailNorm, password);
    } catch (error: unknown) {
      const code = String((error as { code?: string })?.code || '');
      if (code === 'auth/email-already-in-use') {
        return this.signupRecoverOrphanedAuthAccount(
          emailNorm,
          password,
          name,
          phoneCanonical,
          profileDetails,
          patientInfo,
          caregiverInfo,
          accountRole
        );
      }
      throw error;
    }

    const uid = userCredential.user.uid;

    const securityCode = this.generateSecurityCodeForNewAccount();
    const caregiverDoc = this.buildNewCaregiverProfileDoc({
      email: emailNorm,
      name: name.trim(),
      phoneCanonical,
      profileDetails,
      patientInfo,
      caregiverInfo,
      accountRole,
      securityCode,
    });

    try {
      await setDoc(doc(this.firestore, 'caregiver', uid), this.sanitizeForFirestore(caregiverDoc as any));
    } catch (firestoreError: unknown) {
      console.error('Firestore profile write failed during signup:', firestoreError);
      try {
        await userCredential.user.delete();
      } catch (deleteError) {
        console.error('Failed to delete Auth user after Firestore error:', deleteError);
      }
      throw firestoreError;
    }

    await this.reserveCaregiverPhone(phoneCanonical, uid);
    await this.createSecurityCodeEntry(uid, securityCode, { email: email.trim(), name: name.trim() });
    try {
      await updateProfile(userCredential.user, { displayName: name.trim() });
    } catch {
      /* ignore */
    }

    return userCredential.user;
  }

  
  async startPhoneOTP(phoneNumber: string, containerId = 'recaptcha-container'): Promise<string> {
    const auth = this.auth as any;
    const mod = await import('@angular/fire/auth');
    
    const verifier = new mod.RecaptchaVerifier(auth, containerId, { size: 'invisible' }) as RecaptchaVerifier;
    const confirmation = await mod.signInWithPhoneNumber(auth, phoneNumber, verifier as any);
    return confirmation.verificationId;
  }

  
  async verifyPhoneOTP(verificationId: string, code: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const cred = PhoneAuthProvider.credential(verificationId, code);
    await linkWithCredential(user, cred as any);
    
    try {
      const phoneNumber = (user.phoneNumber || null) as any;
      await updateDoc(doc(this.firestore, 'caregiver', user.uid), this.sanitizeForFirestore({ phoneNumber }));
    } catch {}
  }

  //create patient
  async savePatientDetails(details: {
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    sex?: string;
    nickname: string;
    relationship?: string;
    notes?: string;
    emergencyContact?: string
  }, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const firstName = (details.firstName || '').trim();
    const lastName = (details.lastName || '').trim();
    const dateOfBirth = (details.dateOfBirth || '').trim();
    const nickname = (details.nickname || '').trim();
    if (!firstName || !lastName || !dateOfBirth) {
      throw new Error('Patient first name, last name, and birthday are required');
    }
    if (!nickname) {
      throw new Error('Display name is required');
    }

    const patientDetailsRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'patientInfo', 'details');
    await setDoc(
      patientDetailsRef,
      {
        firstName,
        lastName,
        name: `${lastName}, ${firstName}`,
        dateOfBirth,
        age: null,
        sex: details.sex || null,
        nickname,
        relationship: details.relationship || null,
        notes: details.notes || null,
        emergencyContact: details.emergencyContact || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    // IMPORTANT: also update the patient root doc so patients list subscription updates immediately
    const patientRootRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid);
    await setDoc(
      patientRootRef,
      this.sanitizeForFirestore({
        firstName,
        lastName,
        name: `${lastName}, ${firstName}`,
        dateOfBirth,
        sex: details.sex || null,
        nickname,
        updatedAt: new Date().toISOString(),
      }),
      { merge: true }
    );
  }

  
  async saveAdditionalUserDetails(details: { fullName?: string; phoneNumber?: string; address?: string; secondaryEmail?: string; notes?: string; preferredLanguage?: string }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    await setDoc(doc(this.firestore, 'caregiver', user.uid), this.sanitizeForFirestore({ additional: details, phoneNumber: details.phoneNumber || undefined }), { merge: true });
  }

  // ─── Flashcards & activities ────────────────────────────────────────────────
  // Create/read/subscribe/update/delete flashcards (structured + legacy paths) and activity progress tracking.
  
  async createFlashcard(
    card: Omit<UserCard, 'id' | 'userId' | 'createdAt'> &
      { type: 'photo' | 'video' | 'manual'; category?: 'people' | 'places' | 'objects' | 'custom-category' | 'photo-memories'; categoryId?: string }
  ): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    
    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot create content');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data: any = this.sanitizeForFirestore({
      id: cardId,
      caregiverId: cgId,
      patientId: pid,
      createdAt: Date.now(),
      ...card
    });

    
    const builtinCategory = (card as any).category as string | undefined;
    const customCategoryId = (card as any).categoryId as string | undefined;

    if (builtinCategory && ['people','places','objects','custom-category','photo-memories'].includes(builtinCategory)) {
      await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', builtinCategory, 'cards', cardId), data);
    } else if (customCategoryId) {
      
      await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'custom-category', 'cards', cardId), this.sanitizeForFirestore({ ...data, categoryId: customCategoryId }));
    } else {
      
      await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'photo-memories', 'cards', cardId), data);
    }

    
    const activities = [
      { id: `nameThatMemory_${cardId}`, type: 'nameThatMemory', cardId },
      { id: `categoryMatch_${cardId}`, type: 'categoryMatch', cardId }
    ];

    for (const a of activities) {
      const activityDoc = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities', a.id);
      await setDoc(activityDoc, this.sanitizeForFirestore({
        id: a.id,
        type: a.type,
        cardId: a.cardId,
        createdAt: Date.now()
      }));
    }

    
    try {
      
    } catch (e) {
      console.warn('Failed to cache flashcard locally (cache disabled):', e);
    }

    return cardId;
  }

  /** Picture-only assets for Memory Recall (not flashcards; no activity rows). Stored per patient under caregiver. */
  async createMemoryRecallPicture(input: { label: string; src: string }): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot create content');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');

    const cardId = `mrpic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const data = this.sanitizeForFirestore({
      id: cardId,
      caregiverId: cgId,
      patientId: pid,
      kind: 'memory-recall-picture',
      label: (input.label || '').trim(),
      src: input.src,
      createdAt: Date.now(),
    });

    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'memoryRecallPictures', cardId), data);
    try {
      window.dispatchEvent(new CustomEvent('memory-recall-picture-created', { detail: { cardId } }));
    } catch {
      /* noop */
    }
    return cardId;
  }

  async updateMemoryRecallPicture(cardId: string, updates: Partial<{ label: string; src: string }>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot update content');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');

    const patch: Record<string, unknown> = {};
    if (typeof updates.label === 'string') patch['label'] = updates.label.trim();
    if (typeof updates.src === 'string') patch['src'] = updates.src;
    if (!Object.keys(patch).length) return;

    await updateDoc(
      doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'memoryRecallPictures', cardId),
      this.sanitizeForFirestore(patch) as any
    );
    try {
      window.dispatchEvent(new CustomEvent('memory-recall-picture-updated', { detail: { cardId } }));
    } catch {}
  }

  async deleteMemoryRecallPicture(cardId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot delete content');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');

    await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'memoryRecallPictures', cardId));
    try {
      window.dispatchEvent(new CustomEvent('memory-recall-picture-deleted', { detail: { cardId } }));
    } catch {}
  }

  async getMemoryRecallPicturesOnce(): Promise<Array<{ id: string; label: string; src: string; createdAt: number }>> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return [];

    try {
      const snapshot = await getDocs(
        query(
          collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'memoryRecallPictures'),
          orderBy('createdAt', 'desc')
        )
      );
      return snapshot.docs
        .map(d => {
          const x = d.data() as any;
          return {
            id: (x?.id as string) || d.id,
            label: (x?.label as string) || 'Picture',
            src: (x?.src as string) || '',
            createdAt: Number(x?.createdAt) || 0,
          };
        })
        .filter(p => !!p.src);
    } catch (e) {
      console.warn('getMemoryRecallPicturesOnce error:', e);
      return [];
    }
  }

  /** Local cache key for Memory Recall custom pictures (per login user + selected patient). */
  memoryRecallPicturesLocalStorageKey(): string {
    try {
      const user = this.getCurrentUser();
      const uid = user ? user.uid : localStorage.getItem('userId') || 'anon';
      const patientId = (this.getPatientId() || uid || '').toString().trim() || uid;
      return `alala_memory_recall_pictures_v1_${uid}_${patientId}`;
    } catch {
      return 'alala_memory_recall_pictures_v1_fallback';
    }
  }

  
  subscribeToFlashcards(onChange: (cards: any[]) => void): Unsubscribe {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) throw new Error('User not authenticated');
    const categories = ['people','places','objects','custom-category','photo-memories'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    const emit = () => {
      const merged: any[] = [];
      for (const arr of Object.values(latest)) {
        merged.push(...arr);
      }

      const mapped = merged.map((d: any) => ({
        id: d.id,
        label: d.label,
        src: d.src || d.image,
        image: d.image || d.src,
        audio: d.audio,
        category: (d.category || d._bucket || '').toString(),
        createdAt: d.createdAt || Date.now(),
      }));

      const seen = new Set<string>();
      const unique = mapped.filter((c: { label?: string; src?: string; createdAt?: number }) => {
        const k = `${(c.label || '').toLowerCase()}::${c.src || ''}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      unique.sort(
        (a: (typeof mapped)[number], b: (typeof mapped)[number]) =>
          (b.createdAt || 0) - (a.createdAt || 0)
      );
      onChange(unique);
    };
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) { console.warn('subscribeToFlashcards: no auth available'); return () => {}; }
    for (const cat of categories) {
      const qy = query(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u = onSnapshot(qy, (snap) => {
        latest[cat] = snap.docs.map(d => ({ _bucket: cat, ...(d.data() as any) }));
        emit();
      });
      unsubs.push(u);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  
  subscribeToGameFlashcards(onChange: (cards: Array<{ id: string; label: string; image: string; category: string; audio?: string; duration?: number; createdAt?: number }>) => void): Unsubscribe {
    let uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) { console.warn('subscribeToGameFlashcards: no UID available yet; will no-op.'); return () => {}; }
    const cats: Array<'people' | 'places' | 'objects' | 'custom-category'> = ['people','places','objects','custom-category'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    for (const c of cats) {
      latest[c] = [];
    }
    const bucketsReady = new Set<string>();
    const emit = () => {
      if (bucketsReady.size < cats.length) return;
      const mergedRaw: any[] = [];
      for (const arr of Object.values(latest)) {
        mergedRaw.push(...arr);
      }
      const merged = mergedRaw
        .map((d: any) => ({
          id: d.id,
          label: d.label,
          image: d.src || d.image,
          audio: d.audio || undefined,
          audioPath: d.audioPath || undefined,
          duration: d.duration || 0,
          // Card docs often omit `category`; collection path is authoritative (matches getGameFlashcardsOnce).
          category: ((d.category || '') as string).trim() || (d._bucket as string) || '',
          categoryId: d.categoryId,
          createdAt: d.createdAt,
        }))
        .filter((c: { label?: string; image?: string }) => !!c.label && !!c.image);
      const seen = new Set<string>();
      const unique = merged.filter((c: { id?: string; category: string; label: string; image: string }) => {
        const id = String(c.id || '').trim();
        if (id) {
          if (seen.has(`id:${id}`)) return false;
          seen.add(`id:${id}`);
          return true;
        }
        const k = `${c.category}::${(c.label || '').toLowerCase()}::${c.image}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      unique.sort(
        (a: (typeof merged)[number], b: (typeof merged)[number]) =>
          (b.createdAt || 0) - (a.createdAt || 0)
      );
      onChange(unique as any);
    };
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) { console.warn('subscribeToGameFlashcards: no auth available'); return () => {}; }
    for (const cat of cats) {
      const qStructured = query(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u1 = onSnapshot(qStructured, (snap) => {
        latest[cat] = snap.docs.map(d => {
          const data = d.data() as any;
          return {
            ...data,
            id: data?.id || d.id,
            _bucket: cat,
            category: (data?.category && String(data.category).trim()) || cat,
          };
        });
        bucketsReady.add(cat);
        emit();
      }, (err) => {
        console.warn('structured snapshot error', cat, err);
        latest[cat] = [];
        bucketsReady.add(cat);
        emit();
      });
      unsubs.push(u1);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  
  async getGameFlashcardsOnce(): Promise<Array<{ id: string; label: string; image: string; category: string; audio?: string; duration?: number; createdAt?: number; categoryId?: string }>> {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) return [];
    const out: any[] = [];
    const cats: Array<'people' | 'places' | 'objects' | 'custom-category'> = ['people','places','objects','custom-category'];
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return [];
    for (const cat of cats) {
      try {
        const structured = await getDocs(query(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc')));
        structured.docs.forEach(d => {
          const data = d.data() as any;
          out.push({ ...data, id: data?.id || d.id, category: cat, categoryId: data?.categoryId });
        });
      } catch (e) {
        console.warn('getGameFlashcardsOnce structured read error for', cat, e);
      }
    }
    const mapped = out
      .map((d: any) => ({ id: d.id, label: d.label, image: d.src || d.image, audio: d.audio || undefined, audioPath: d.audioPath || undefined, duration: d.duration || 0, category: (d.category || '').toString(), createdAt: d.createdAt, categoryId: d.categoryId }))
      .filter((c: any) => !!c.label && !!c.image);
    const seen = new Set<string>();
    const unique = mapped.filter((c: any) => { const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`; if (seen.has(k)) return false; seen.add(k); return true; });
    unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return unique as any;
  }

  getCachedGameFlashcards(): Array<{ id: string; label: string; image: string; category: string; createdAt?: number }> {
    try {
      return [];
    } catch { return []; }
  }

  // ─── Custom Categories (Firebase Sync) ─────────────────────────────────────
  
  async saveCustomCategory(category: { id: string; name: string; description?: string; emoji?: string; createdAt: number }): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    
    const data = this.sanitizeForFirestore({
      id: category.id,
      name: category.name,
      description: category.description || null,
      emoji: category.emoji || null,
      createdAt: category.createdAt,
      updatedAt: Date.now()
    });
    
    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'customCategories', category.id), data);
  }

  async deleteCustomCategory(categoryId: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    
    await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'customCategories', categoryId));
  }

  /** Delete all flashcards in the custom-category bucket for one category id. */
  async deleteCustomCategoryFlashcards(categoryId: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');

    const cardsRef = collection(
      this.firestore,
      'caregiver',
      cgId,
      'patients',
      pid,
      'userFlashcards',
      'custom-category',
      'cards'
    );
    const cardsSnapshot = await getDocs(cardsRef);
    const batch = writeBatch(this.firestore);
    let count = 0;
    cardsSnapshot.forEach((cardDoc) => {
      if (cardDoc.data()['categoryId'] === categoryId) {
        batch.delete(cardDoc.ref);
        count++;
      }
    });
    if (count > 0) {
      await batch.commit();
    }
    try {
      window.dispatchEvent(new CustomEvent('category-deleted', { detail: { categoryId } }));
    } catch {
      /* ignore */
    }
  }

  async getCustomCategories(): Promise<Array<{ id: string; name: string; description?: string; emoji?: string; createdAt: number }>> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return [];
    
    try {
      const snapshot = await getDocs(query(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'customCategories'),
        orderBy('createdAt', 'asc')
      ));
      
      return snapshot.docs.map(d => {
        const data = d.data();
        return {
          id: data['id'] || d.id,
          name: data['name'] || 'Untitled',
          description: data['description'] || undefined,
          emoji: data['emoji'] || undefined,
          createdAt: data['createdAt'] || Date.now()
        };
      });
    } catch (e) {
      console.warn('getCustomCategories error:', e);
      return [];
    }
  }

  /** Load categories from Firestore for the active patient and refresh local cache. */
  async refreshCustomCategoriesCache(patientId?: string): Promise<StoredPatientCategory[]> {
    const categories = await this.getCustomCategories();
    const pid = patientId ?? this.getPatientId();
    if (pid && categories.length >= 0) {
      writePatientCategoriesToStorage(categories, pid);
    }
    return categories;
  }

  getCustomCategoriesStorageKey(patientId?: string): string {
    return getPatientCategoriesStorageKey(patientId ?? this.getPatientId());
  }

  sortPatientsByNewest<T extends { id?: string; createdAt?: string | number }>(patients: T[]): T[] {
    return [...patients].sort(
      (a, b) => this.patientCreatedAtSortKey(b) - this.patientCreatedAtSortKey(a)
    );
  }

  /**
   * All roster: newest at top — own patients by profile `createdAt`, shared-access rows by `accessGrantedAt`.
   */
  sortPatientsForAllRoster<
    T extends {
      id?: string;
      createdAt?: string | number;
      accessGrantedAt?: string | number;
      ownerCaregiverId?: string;
    }
  >(patients: T[], viewerCaregiverId?: string): T[] {
    const viewer = (viewerCaregiverId || this.getCaregiverId() || '').trim();
    return [...patients].sort(
      (a, b) => this.patientAllRosterSortKey(b, viewer) - this.patientAllRosterSortKey(a, viewer)
    );
  }

  private patientAllRosterSortKey(
    p: {
      id?: string;
      createdAt?: string | number;
      accessGrantedAt?: string | number;
      ownerCaregiverId?: string;
    },
    viewerCaregiverId: string
  ): number {
    const owner = String(p.ownerCaregiverId || '').trim();
    if (viewerCaregiverId && owner && owner !== viewerCaregiverId) {
      const granted = this.parsePatientTimestamp(p.accessGrantedAt);
      if (granted > 0) return granted;
    }
    return this.patientCreatedAtSortKey(p);
  }

  private parsePatientTimestamp(v: string | number | undefined | null): number {
    if (v == null || v === '') return 0;
    const t = typeof v === 'number' ? v : Date.parse(String(v));
    return Number.isNaN(t) ? 0 : t;
  }

  private patientCreatedAtSortKey(p: { id?: string; createdAt?: string | number }): number {
    const fromCreated = this.parsePatientTimestamp(p.createdAt);
    if (fromCreated > 0) return fromCreated;
    const m = String(p.id || '').match(/patient_(\d+)_/);
    return m ? parseInt(m[1], 10) : 0;
  }

  async getCustomCategoryCards(categoryId: string): Promise<Array<{ id: string; label: string; image: string; audio?: string; audioPath?: string; duration?: number; createdAt?: number }>> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return [];
    
    try {
      const snapshot = await getDocs(query(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'custom-category', 'cards'),
        orderBy('createdAt', 'desc')
      ));
      
      return snapshot.docs
        .filter(d => d.data()['categoryId'] === categoryId)
        .map(d => {
          const data = d.data();
          return {
            id: data['id'] || d.id,
            label: data['label'] || 'Untitled',
            image: data['src'] || data['image'] || '',
            audio: data['audio'] || undefined,
            audioPath: data['audioPath'] || undefined,
            duration: data['duration'] || 0,
            createdAt: data['createdAt'] || Date.now()
          };
        })
        .filter(c => !!c.image);
    } catch (e) {
      console.warn('getCustomCategoryCards error:', e);
      return [];
    }
  }

  

  
  async addActivityProgress(activityId: string, progress: { correct: number; total: number; durationSec?: number; timestamp?: number }, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const p = this.sanitizeForFirestore({
      correct: Number(progress.correct) || 0,
      total: Number(progress.total) || 0,
      durationSec: progress.durationSec ?? null,
      timestamp: progress.timestamp ?? Date.now(),
      accuracy: (Number(progress.total) > 0) ? Number(progress.correct) / Number(progress.total) : 0
    });

    const id = `p_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities', activityId, 'progress', id), p);
  }

  
  private sanitizeForFirestore<T extends Record<string, any>>(obj: T): T {
    const out: any = {};
    Object.keys(obj || {}).forEach(k => {
      const v = (obj as any)[k];
      if (v === undefined) return;
      // Inline audio (base64/blob) can exceed Firestore's 1MB document limit.
      if (k === 'audio' && typeof v === 'string' && /^(data:|blob:)/i.test(v)) {
        console.warn('sanitizeForFirestore: dropped inline audio payload');
        return;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.sanitizeForFirestore(v);
      } else {
        out[k] = v === undefined ? null : v;
      }
    });
    return out;
  }

  /** Local code for new accounts — avoids Firestore collection queries during sign-up. */
  private generateSecurityCodeForNewAccount(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  }

  async logout(): Promise<void> {
    clearAccountSessionLocalState();
    notifyAccountSessionCleared();
    await signOut(this.auth);
  }

  private async deleteFirestoreQueryDocs(snap: { docs: { ref: unknown }[] }): Promise<void> {
    if (!snap.docs.length) return;
    const batch = writeBatch(this.firestore);
    for (const d of snap.docs) {
      batch.delete(d.ref as ReturnType<typeof doc>);
    }
    await batch.commit();
  }

  /** Re-authenticate before sensitive account actions (delete account, etc.). */
  async reauthenticateSignedInUser(currentPassword: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const email = this.resolveLoginEmailForCredential(user);
    if (!email) {
      throw new Error('No login email on this account. Sign in with email and password first.');
    }
    const cur = (currentPassword || '').trim();
    if (!cur) throw new Error('Enter your current password.');
    const cred = EmailAuthProvider.credential(email, cur);
    try {
      await reauthenticateWithCredential(user, cred);
    } catch (e: unknown) {
      const code = String((e as { code?: string })?.code || '');
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        throw new Error('Current password is incorrect.');
      }
      throw e instanceof Error ? e : new Error('Could not verify your password.');
    }
  }

  /**
   * Permanently deletes the signed-in caregiver or trusted-family account in Firestore, then Auth.
   * Each user may only delete their own account (current Firebase Auth session).
   */
  async deleteSignedInUserAccount(currentPassword: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user?.uid) throw new Error('User not authenticated');
    await this.reauthenticateSignedInUser(currentPassword);
    const uid = user.uid.trim();
    const profile = await this.getUserProfile();
    const role = profile?.role;

    if (role === 'patient') {
      throw new Error('Patient accounts cannot be deleted from this screen.');
    }

    const granteeGrants = await getDocs(
      query(collection(this.firestore, 'patientAccessGrants'), where('familyMemberId', '==', uid))
    );
    await this.deleteFirestoreQueryDocs(granteeGrants);

    const invitesToUser = await getDocs(
      query(collection(this.firestore, 'trustedPatientInvites'), where('inviteeUserId', '==', uid))
    );
    await this.deleteFirestoreQueryDocs(invitesToUser);

    const requestsByUser = await getDocs(
      query(collection(this.firestore, 'patientFamilyAccessRequests'), where('requesterUserId', '==', uid))
    );
    await this.deleteFirestoreQueryDocs(requestsByUser);

    if (role !== 'family_member') {
      const patientsSnap = await getDocs(collection(this.firestore, 'caregiver', uid, 'patients'));
      for (const pDoc of patientsSnap.docs) {
        await this.deletePatient(pDoc.id);
      }

      const invitesFromCaregiver = await getDocs(
        query(collection(this.firestore, 'trustedPatientInvites'), where('caregiverId', '==', uid))
      );
      await this.deleteFirestoreQueryDocs(invitesFromCaregiver);

      const caregiverGrants = await getDocs(
        query(collection(this.firestore, 'patientAccessGrants'), where('caregiverId', '==', uid))
      );
      await this.deleteFirestoreQueryDocs(caregiverGrants);

      const requestsForCaregiver = await getDocs(
        query(collection(this.firestore, 'patientFamilyAccessRequests'), where('caregiverId', '==', uid))
      );
      await this.deleteFirestoreQueryDocs(requestsForCaregiver);
    }

    const phoneToRelease =
      normalizePhilippineMobile11(String(profile?.phoneNumber || '')) ||
      normalizePhilippineMobile11(String(profile?.caregiverInfo?.contactPhone || ''));

    await deleteDoc(doc(this.firestore, 'caregiver', uid)).catch((e) => {
      console.warn('deleteSignedInUserAccount: caregiver doc', e);
    });
    await this.releaseCaregiverPhoneForUid(uid, phoneToRelease);

    try {
      await deleteUser(user);
    } catch (e: unknown) {
      const code = String((e as { code?: string })?.code || '');
      if (code === 'auth/requires-recent-login') {
        throw new Error('Enter your current password and try again.');
      }
      throw e instanceof Error ? e : new Error('Could not delete your login account.');
    }

    clearAccountSessionLocalState();
    notifyAccountSessionCleared();
    await signOut(this.auth).catch(() => {});
  }

  getCurrentUser(): User | null {
    
    
    const storedUserId = localStorage.getItem('userId');
    const isLoggedIn = localStorage.getItem('userLoggedIn') === 'true';
    
    
    
    if (isLoggedIn && storedUserId) {
      const firebaseUser = this.auth.currentUser;
      
      
      
      if (!firebaseUser || firebaseUser.uid !== storedUserId) {
        
        
        return null;
      }
      
      return firebaseUser;
    }
    
    return this.auth.currentUser;
  }

  /**
   * Wait until Firebase Auth has finished initializing and emitted an auth state.
   * This avoids flaky "User not authenticated" checks during app startup/refresh.
   */
  waitForAuthInit(timeoutMs = 15000): Promise<User | null> {
    return runInInjectionContext(this.injector, () => new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        try { unsub(); } catch {}
        resolve(this.auth.currentUser ?? null);
      }, Math.max(1000, timeoutMs));

      const unsub = onAuthStateChanged(this.auth, (user) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        try { unsub(); } catch {}
        resolve(user ?? null);
      });
    }));
  }

  
  async sendPasswordReset(contactRaw: string): Promise<void> {
    const authEmail = await this.resolveAuthLoginEmail(contactRaw);
    if (!authEmail) {
      throw new Error('Enter a valid email or mobile number.');
    }
    if (isSyntheticAuthEmail(authEmail)) {
      throw new Error('Password reset is sent to your email. Add a contact email in Account profile first.');
    }
    const mod = await import('@angular/fire/auth');
    await mod.sendPasswordResetEmail(this.auth as any, authEmail);
  }

  async getUserData(uid: string) {
    const docRef = doc(this.firestore, 'caregiver', uid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() : null;
  }

  // ─── Profile/roles & security ───────────────────────────────────────────────
  // User profile reads/updates, role switching, security code helpers, and caregiver password management.
  

  
  async updateUserProfile(profileData: {
    /** Convenience fields stored on the caregiver doc root. */
    name?: string;
    photo?: string;
    email?: string | null;
    phoneNumber?: string | null;
    role?: 'patient' | 'caregiver' | 'standard' | 'family_member';
    patientInfo?: {
      name: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    };
    caregiverInfo?: {
      name?: string;
      contactEmail?: string | null;
      contactPhone?: string | null;
      notes?: string;
      relationship?: string;
    };
  }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const ref = doc(this.firestore, 'caregiver', user.uid);
    const snap = await getDoc(ref);
    const existing = snap.exists() ? (snap.data() as Record<string, unknown>) : {};

    const out: Record<string, unknown> = {
      lastLoginAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    if (profileData.name !== undefined) out['name'] = profileData.name;
    if (profileData.photo !== undefined) out['photo'] = profileData.photo;
    if (profileData.email !== undefined) out['email'] = profileData.email;
    if (profileData.phoneNumber !== undefined) out['phoneNumber'] = profileData.phoneNumber;
    if (profileData.role !== undefined) out['role'] = profileData.role;

    if (profileData.patientInfo !== undefined) {
      out['patientInfo'] = {
        ...((existing['patientInfo'] as Record<string, unknown>) || {}),
        ...this.sanitizeForFirestore(profileData.patientInfo as Record<string, unknown>),
      };
    }

    if (profileData.caregiverInfo !== undefined) {
      const cgIn = profileData.caregiverInfo;
      const prevCg = (existing['caregiverInfo'] as Record<string, unknown>) || {};
      const nextCg: Record<string, unknown> = { ...prevCg };
      if (cgIn.name !== undefined) nextCg['name'] = cgIn.name;
      if (cgIn.contactEmail !== undefined) {
        const t = (cgIn.contactEmail ?? '').toString().trim();
        nextCg['contactEmail'] = t || null;
      }
      if (cgIn.contactPhone !== undefined) {
        const t = (cgIn.contactPhone ?? '').toString().trim();
        nextCg['contactPhone'] = t || null;
        out['phoneNumber'] = t || null;
      }
      if (cgIn.notes !== undefined) nextCg['notes'] = cgIn.notes;
      if (cgIn.relationship !== undefined) nextCg['relationship'] = cgIn.relationship;
      out['caregiverInfo'] = nextCg;
    }

    await setDoc(ref, this.sanitizeForFirestore(out) as unknown as UserData, { merge: true });
  }

  /**
   * Save account profile photo (caregiver / trusted family) — same pipeline as Memory Recall pictures:
   * compress to a Firestore-safe data URL, store on `caregiver/{uid}.photo` (no Storage / Cloudinary).
   */
  async updateAccountProfilePhoto(imageDataUrl: string): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const { prepareImageDataUrlForFirebase } = await import('../utils/firebase-image-prep');
    const prepared = await prepareImageDataUrlForFirebase((imageDataUrl || '').trim());
    if (!prepared.startsWith('data:image/') || prepared.length < 50) {
      throw new Error('Could not prepare the image. Please try another JPG or PNG under 5 MB.');
    }

    const ts = new Date().toISOString();

    await this.limitPromiseTime(
      setDoc(
        doc(this.firestore, 'caregiver', user.uid),
        this.sanitizeForFirestore({ photo: prepared, updatedAt: ts }),
        { merge: true }
      ),
      60000,
      'Saving account photo'
    );

    return prepared;
  }

  /** Clear account profile photo in Firestore (photo is optional). */
  async clearAccountProfilePhoto(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    await updateDoc(doc(this.firestore, 'caregiver', user.uid), {
      photo: deleteField(),
      updatedAt: new Date().toISOString()
    });
  }

  
  async getUserProfile(uid?: string): Promise<UserData | null> {
    const user = this.getCurrentUser();
    const storedUserId = localStorage.getItem('userId');
    
    
    const targetUid = uid || user?.uid || storedUserId;

    if (!targetUid) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'caregiver', targetUid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserData : null;
  }

  
  async setAsPatient(patientInfo: {
    name: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'patient',
      patientInfo
    });
  }

  
  async setAsCaregiver(caregiverInfo: {
    name: string;
    relationship?: string;
    contactPhone?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'caregiver',
      caregiverInfo
    });
  }

  
  async setAsStandard(): Promise<void> {
    await this.updateUserProfile({
      role: 'standard'
    });
  }

  // ─── Progress/sessions & stats sync ─────────────────────────────────────────
  // Game sessions storage/subscription, userProgress document, initialization, stats update, and local caching helpers.
  
  async saveGameSession(sessionData: Omit<GameSession, 'timestamp'>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const gameSession: GameSession = {
      ...sessionData,
      timestamp: new Date().toISOString()
    };

    
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    await addDoc(
      collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats', 'gameSessions'),
      gameSession
    );

    
    try {
      const pid = this.getPatientId();
      const localKey = `gameSessions_${pid || user.uid}`;
      const localSessions = JSON.parse(localStorage.getItem(localKey) || '[]');
      localSessions.push(gameSession);
      localStorage.setItem(localKey, JSON.stringify(localSessions));
    } catch (e) {
      console.warn('Failed to cache game session locally:', e);
    }

    try {
      const streakCtx = this.getBrainStreakContext();
      if (streakCtx) {
        recordBrainStreakDayPlayed(streakCtx.caregiverId, streakCtx.patientId);
      }
    } catch (e) {
      console.warn('Brain streak update skipped:', e);
    }

    try {
      let allSessions: any[] = [];
      try {
        allSessions = await this.getUserGameSessions();
      } catch {
        const localKey = `gameSessions_${pid || user.uid}`;
        try {
          allSessions = JSON.parse(localStorage.getItem(localKey) || '[]');
        } catch {
          allSessions = [];
        }
      }
      const statsData = buildStatsPayloadForFirebase(allSessions);
      await this.updateUserStats(statsData);
    } catch (e) {
      console.warn('User progress stats sync to Firebase skipped:', e);
    }
  }

  async getUserGameSessions(userId?: string): Promise<GameSession[]> {
    const cgId = this.getPatientDataCaregiverId();
    const targetPatientId = this.getPatientId(userId);
    if (!cgId || !targetPatientId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'caregiver', cgId, 'patients', targetPatientId, 'userProgress', 'stats', 'gameSessions'),
      orderBy('timestamp', 'desc'),
      limit(100)
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as GameSession);
  }

  
  subscribeToGameSessions(onChange: (sessions: GameSession[]) => void): Unsubscribe {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    const colRef = collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats', 'gameSessions');
    const qy = query(colRef, orderBy('timestamp', 'desc'), limit(500));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as GameSession);
      onChange(list);
    });
  }

  
  async updateFlashcard(cardId: string, updates: Partial<Record<string, any>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    await updateDoc(doc(this.firestore, 'caregiver', user.uid, 'flashcards', cardId), this.sanitizeForFirestore(updates));
  }

  
  async updateStructuredFlashcard(cardId: string, category: string, updates: Partial<Record<string, any>>, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const sanitized = this.sanitizeForFirestore(updates);
    await updateDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', category, 'cards', cardId), sanitized);

    
    try { window.dispatchEvent(new CustomEvent('flashcard-updated', { detail: { cardId, category, updates } })); } catch {}
  }

  /** Write (or move) a card doc at a structured bucket path, preserving the card id. */
  async setStructuredFlashcard(
    cardId: string,
    category: string,
    data: Partial<Record<string, any>>,
    patientId?: string
  ): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const sanitized = this.sanitizeForFirestore({
      id: cardId,
      createdAt: data['createdAt'] ?? Date.now(),
      ...data,
    });
    await setDoc(
      doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', category, 'cards', cardId),
      sanitized,
      { merge: true }
    );
    try {
      window.dispatchEvent(new CustomEvent('flashcard-updated', { detail: { cardId, category, updates: data } }));
    } catch {
      /* ignore */
    }
  }

  
  async deleteFlashcard(cardId: string, category?: string, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    
    if (category) {
      try {
        await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', category, 'cards', cardId));
        
        try { window.dispatchEvent(new CustomEvent('flashcard-deleted', { detail: { cardId, category } })); } catch {}
        return;
      } catch (e) {
        console.warn('Failed to delete from structured path:', e);
      }
    }

    
    const batch = writeBatch(this.firestore);

    
    batch.delete(doc(this.firestore, 'caregiver', cgId, 'flashcards', cardId));

    
    const actsQ = query(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities'), where('cardId', '==', cardId));
    const actsSnap = await getDocs(actsQ);
    for (const a of actsSnap.docs) {
      
      const progSnap = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities', a.id, 'progress'));
      progSnap.docs.forEach(p => batch.delete(p.ref));
      
      batch.delete(a.ref);
    }

    await batch.commit();

    
    try { window.dispatchEvent(new CustomEvent('flashcard-deleted', { detail: { cardId } })); } catch {}
  }

  async deleteFlashcardsByCategory(categoryName: string, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    try {
      
      const cardsRef = collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', categoryName, 'cards');
      const cardsSnapshot = await getDocs(cardsRef);
      
      
      const batch = writeBatch(this.firestore);
      cardsSnapshot.forEach((doc) => {
        batch.delete(doc.ref);
      });
      
      await batch.commit();
      
      
      try { 
        window.dispatchEvent(new CustomEvent('category-deleted', { detail: { categoryName } })); 
      } catch {}
    } catch (error) {
      console.error('Failed to delete flashcards by category:', error);
      throw error;
    }
  }

  async saveUserProgress(progressData: Partial<UserProgress>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const updatedProgress = {
      ...progressData,
      lastUpdated: new Date().toISOString()
    };

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    await setDoc(
      doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats'),
      updatedProgress,
      { merge: true }
    );
  }

  async getUserProgress(userId?: string): Promise<UserProgress | null> {
    const cgId = this.getPatientDataCaregiverId();
    const targetPatientId = this.getPatientId(userId);
    if (!cgId || !targetPatientId) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'caregiver', cgId, 'patients', targetPatientId, 'userProgress', 'stats');
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserProgress : null;
  }

  // ─── Media (video memories) ─────────────────────────────────────────────────
  // Upload/delete video memories (Cloudinary + optional Firebase Storage) and store metadata under patient.
  
  
  
  async uploadVideoToCloudinary(file: File, title?: string): Promise<{
    id: string;
    cloudinaryPublicId: string;
    videoUrl: string;
    thumbnailUrl: string;
    duration?: number;
    createdAt: number;
    title?: string;
  }> {
    const user = this.getCurrentUser();
    
    if (!user) {
      console.error(' uploadVideoToCloudinary - User not authenticated');
      throw new Error('User not authenticated');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required; video is only stored under patient.');

    try {
      const cloudinaryResult = await this.cloudinaryService.uploadVideo(file, {
        title: title || file.name || 'Untitled Video',
        folder: `alala/caregiver/${cgId}/patients/${pid}/videos`,
        userId: `${cgId}_${pid}`,
        description: `Video uploaded for patient ${pid}`
      });
      
      const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
      
      const metadata = {
        id,
        caregiverId: cgId,
        patientId: pid,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        // Use a real thumbnail (first frame) instead of the mp4 URL.
        thumbnailUrl: this.cloudinaryService.getVideoThumbnail(cloudinaryResult.publicId, { so: 0 }),
        title: title || file.name || 'Untitled Video',
        duration: cloudinaryResult.duration,
        createdAt: Date.now(),
        width: cloudinaryResult.width,
        height: cloudinaryResult.height
      };
      await runInInjectionContext(this.injector, async () => {
        const patientVideoRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', id);
        await setDoc(patientVideoRef, this.sanitizeForFirestore(metadata), { merge: true });
      });
      
      return {
        id,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: cloudinaryResult.secureUrl, 
        duration: cloudinaryResult.duration,
        createdAt: metadata.createdAt,
        title: metadata.title
      };
    } catch (error) {
      console.error(' uploadVideoToCloudinary - Upload failed:', error);
      throw error;
    }
  }

  
  async uploadVideoToCloudinaryFixed(file: File, title?: string): Promise<{
    id: string;
    cloudinaryPublicId: string;
    videoUrl: string;
    thumbnailUrl: string;
    duration?: number;
    createdAt: number;
    title?: string;
  }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required; video is only stored under patient.');

    try {
      console.log(' uploadVideoToCloudinaryFixed - Caregiver:', cgId, 'Patient:', pid);
      console.log(' uploadVideoToCloudinaryFixed - Starting Cloudinary upload...');

      const trimmedTitle = (title || '').trim();
      const cloudinaryResult = await this.cloudinaryService.uploadVideo(file, {
        title: trimmedTitle || undefined,
        folder: `alala/caregiver/${cgId}/patients/${pid}/videos`,
        userId: `${cgId}_${pid}`,
        description: `Video uploaded for patient ${pid}`,
      });
      
      console.log(' uploadVideoToCloudinaryFixed - Cloudinary upload successful:', cloudinaryResult);
      
      const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
      
      const metadata = {
        id,
        caregiverId: cgId,
        patientId: pid,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        // Use a real thumbnail (first frame) instead of the mp4 URL.
        thumbnailUrl: this.cloudinaryService.getVideoThumbnail(cloudinaryResult.publicId, { so: 0 }),
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        duration: cloudinaryResult.duration,
        createdAt: Date.now(),
        width: cloudinaryResult.width,
        height: cloudinaryResult.height
      };
      
      console.log(' uploadVideoToCloudinaryFixed - Saving metadata to Firestore subcollection:', metadata);

      try {
        await runInInjectionContext(this.injector, async () => {
          const sanitizedData = this.sanitizeForFirestore(metadata);
          const patientVideoRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', id);
          await setDoc(patientVideoRef, sanitizedData, { merge: true });
          console.log(' Video metadata saved under patient videos collection');
        });

        console.log(' uploadVideoToCloudinaryFixed - Upload complete');
      } catch (firestoreError) {
        console.error(' Firestore save failed:', firestoreError);
        throw new Error(`Failed to save video metadata to Firebase: ${firestoreError}`);
      }
      return {
        id,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: metadata.thumbnailUrl,
        duration: cloudinaryResult.duration,
        createdAt: metadata.createdAt,
        title: metadata.title
      };
    } catch (error) {
      console.error(' uploadVideoToCloudinaryFixed - Upload failed:', error);
      throw error;
    }
  }

  
  private async generateThumbnailFromVideo(videoUrl: string, fileName: string): Promise<string> {
    try {
      
      const cloudName = 'doypcw87t';
      const thumbnailUrl = `https://res.cloudinary.com/${cloudName}/image/fetch/w_300,h_auto,c_scale,f_jpg,q_auto/${encodeURIComponent(videoUrl)}`;
      
      
      const response = await fetch(thumbnailUrl, { method: 'HEAD' });
      if (response.ok) {
        return thumbnailUrl;
      } else {
        throw new Error('Thumbnail generation failed');
      }
    } catch (error) {
      console.warn('️ Cloudinary thumbnail generation failed:', error);
      throw error;
    }
  }

  
  async deleteVideoFromFirebaseStorage(videoId: string): Promise<boolean> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required.');

    try {
      console.log('️ deleteVideoFromFirebaseStorage - Deleting video:', videoId);
      const docRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
      const docSnap = await getDoc(docRef);
      if (!docSnap.exists()) {
        console.warn('️ Video document not found in patient videos');
        return false;
      }
      const metadata = docSnap.data() as any;
      if (metadata.storagePath) {
        try {
          console.log('️ Deleting from Firebase Storage:', metadata.storagePath);
          const storageRef = ref(this.storage, metadata.storagePath);
          await deleteObject(storageRef);
          console.log(' Firebase Storage file deleted successfully');
        } catch (storageError) {
          console.warn('️ Firebase Storage deletion failed:', storageError);
        }
      }
      await deleteDoc(docRef);
      console.log(' Hybrid deletion complete');
      return true;
    } catch (error) {
      console.error(' deleteVideoFromFirebaseStorage - Deletion failed:', error);
      return false;
    }
  }

  
  /** Deletes the video document from the current patient's videos subcollection (caregiver/.../patients/.../videos/{videoId}). */
  async deleteVideoFromCloudinary(videoId: string): Promise<boolean> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required.');

    try {
      console.log('️ deleteVideoFromCloudinary - Deleting video from patient videos:', videoId);
      const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
      const docSnap = await getDoc(videoDocRef);
      if (!docSnap.exists()) {
        console.warn('️ Video document not found in patient videos');
        return false;
      }
      const metadata = docSnap.data() as any;
      let cloudinaryDeleted = false;
      if (metadata.cloudinaryPublicId) {
        console.log('️ Attempting to delete from Cloudinary:', metadata.cloudinaryPublicId);
        try {
          cloudinaryDeleted = await this.cloudinaryService.deleteVideo(metadata.cloudinaryPublicId);
          console.log('️ Cloudinary deletion result:', cloudinaryDeleted);
        } catch (cloudinaryError) {
          console.warn('️ Cloudinary deletion failed with error:', cloudinaryError);
        }
      }
      console.log('️ Deleting from patient videos:', videoId);
      await deleteDoc(videoDocRef);
      
      
      if (!cloudinaryDeleted && metadata.cloudinaryPublicId) {
        console.warn('️ Video removed from app but may still exist in Cloudinary');
        console.log(' Due to browser limitations, Cloudinary deletion requires proper CORS configuration');
        console.log(' To completely remove from Cloudinary, use the Cloudinary dashboard');
        console.log(' The video is no longer visible in your app');
      }
      
      return true;
    } catch (error) {
      console.error(' deleteVideoFromCloudinary - Deletion failed:', error);
      return false;
    }
  }

  
  async updateVideoMetadata(videoId: string, updates: { title?: string; description?: string }): Promise<boolean> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required.');

    try {
      const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
      const docSnap = await getDoc(videoDocRef);
      
      if (!docSnap.exists()) {
        console.warn('️ Video document not found in subcollection');
        return false;
      }
      
      const currentMetadata = docSnap.data() as any;
      console.log(' Current video metadata:', currentMetadata);
      
      
      let cloudinaryUpdated = false;
      if (currentMetadata.cloudinaryPublicId && (updates.title || updates.description)) {
        console.log(' Attempting to update Cloudinary metadata...');
        try {
          cloudinaryUpdated = await this.cloudinaryService.updateVideoMetadata(currentMetadata.cloudinaryPublicId, {
            title: updates.title,
            description: updates.description
          });
          console.log(' Cloudinary metadata update result:', cloudinaryUpdated);
        } catch (error) {
          console.warn('️ Cloudinary metadata update failed:', error);
          console.log(' Continuing with Firestore update only');
        }
      }
      
      
      await updateDoc(videoDocRef, {
        ...this.sanitizeForFirestore(updates),
        updatedAt: Date.now()
      });
      
      console.log(' updateVideoMetadata - Update complete');
      return true;
    } catch (error) {
      console.error(' updateVideoMetadata - Update failed:', error);
      return false;
    }
  }

  
  async getCloudinaryVideos(): Promise<any[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    try {
      console.log(' Getting videos from Cloudinary for caregiver:', cgId, 'patient:', pid);
      
      const videos = await this.cloudinaryService.getUserVideos(`${cgId}_${pid}`);
      
      console.log(' Retrieved videos from Cloudinary:', videos.length);
      return videos;
    } catch (error) {
      console.error(' Failed to get videos from Cloudinary:', error);
      return [];
    }
  }

  
  subscribeToCloudinaryVideos(onChange: (videos: any[]) => void): () => void {
    const user = this.getCurrentUser();
    
    if (!user) {
      console.warn('️ subscribeToCloudinaryVideos - User not authenticated');
      onChange([]);
      return () => {}; 
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    console.log(' subscribeToCloudinaryVideos - Setting up Firestore subscription for caregiver:', cgId, 'patient:', pid);
    
    return this.subscribeToVideos(onChange);
  }

  
  async syncVideosWithCloudinary(): Promise<{
    added: number;
    updated: number;
    deleted: number;
  }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required for video sync.');

    try {
      const firestoreVideos = await this.debugGetVideos();
      let syncResult: { toAdd: any[]; toUpdate: any[]; toDelete: any[]; };
      try {
        syncResult = await this.cloudinaryService.syncVideosWithFirestore(`${cgId}_${pid}`, firestoreVideos);
      } catch (error) {
        console.warn('️ Cloudinary sync failed, operating in Firestore-only mode:', error);
        syncResult = { toAdd: [], toUpdate: [], toDelete: [] };
      }
      
      let added = 0;
      let updated = 0;
      let deleted = 0;
      
      for (const videoToAdd of syncResult.toAdd) {
        try {
          const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
          const metadata = {
            id,
            caregiverId: cgId,
            patientId: pid,
            cloudinaryPublicId: videoToAdd.cloudinaryPublicId,
            videoUrl: videoToAdd.videoUrl,
            thumbnailUrl: videoToAdd.thumbnailUrl,
            title: videoToAdd.title,
            duration: videoToAdd.duration,
            width: videoToAdd.width,
            height: videoToAdd.height,
            createdAt: videoToAdd.createdAt
          };
          await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', id), this.sanitizeForFirestore(metadata));
          added++;
        } catch (error) {
          console.error(' Failed to add video to Firestore:', error);
        }
      }
      
      for (const videoToUpdate of syncResult.toUpdate) {
        try {
          await updateDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoToUpdate.id), {
            title: videoToUpdate.title
          });
          updated++;
        } catch (error) {
          console.error(' Failed to update video in Firestore:', error);
        }
      }
      
      for (const videoToDelete of syncResult.toDelete) {
        try {
          await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoToDelete.id));
          deleted++;
        } catch (error) {
          console.error(' Failed to delete video from Firestore:', error);
        }
      }
      
      console.log(' Synchronization complete:', { added, updated, deleted });
      return { added, updated, deleted };
    } catch (error) {
      console.error(' Failed to sync videos:', error);
      return { added: 0, updated: 0, deleted: 0 };
    }
  }

  
  async forceSyncVideos(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log(' Force syncing videos...');
      const result = await this.syncVideosWithCloudinary();
      
      if (result.added > 0 || result.updated > 0 || result.deleted > 0) {
        console.log(' Sync completed with changes:', result);
        
        window.dispatchEvent(new CustomEvent('videos-synced', { detail: result }));
      } else {
        console.log(' Sync completed - no changes needed');
      }
    } catch (error) {
      console.error(' Force sync failed:', error);
    }
  }

  
  
  async uploadUserVideo(file: Blob, label?: string): Promise<{ id: string; downloadURL: string; createdAt: number; storagePath: string; label?: string; }> {
    const user = this.getCurrentUser();
    console.log(' uploadUserVideo - Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.error(' uploadUserVideo - User not authenticated');
      throw new Error('User not authenticated');
    }

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    console.log(' uploadUserVideo - Starting upload for caregiver:', cgId, 'patient:', pid);
    console.log(' uploadUserVideo - File info:', { 
      size: file.size, 
      type: file.type, 
      label: label 
    });

    const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const path = `videos/${id}.mp4`;
    const storageRef = ref(this.storage, `caregiver/${cgId}/patients/${pid}/${path}`);
    
    console.log(' uploadUserVideo - Storage path:', `caregiver/${cgId}/patients/${pid}/${path}`);
    
    try {
      console.log(' uploadUserVideo - Uploading to Firebase Storage...');
      const snapshot = await uploadBytes(storageRef, file);
      console.log(' uploadUserVideo - Upload successful, getting download URL...');
      
      const url = await getDownloadURL(snapshot.ref);
      console.log(' uploadUserVideo - Download URL obtained:', url);

      const meta = { 
        id, 
        caregiverId: cgId,
        patientId: pid, 
        storagePath: path, 
        downloadURL: url, 
        label: label || null, 
        createdAt: Date.now() 
      } as any;
      
      console.log(' uploadUserVideo - Saving metadata to Firestore:', meta);
      await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', id), this.sanitizeForFirestore(meta));
      console.log(' uploadUserVideo - Metadata saved successfully');
      
      const result = { id, downloadURL: url, createdAt: meta.createdAt, storagePath: path, label };
      console.log(' uploadUserVideo - Upload complete:', result);
      return result;
    } catch (error) {
      console.error(' uploadUserVideo - Upload failed:', error);
      throw error;
    }
  }

  
  async universalDeleteVideo(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    try {
      console.log('️ WEBHOOK-ENHANCED universal deletion triggered for video:', videoId);
      
      
      const firebaseVideos = await this.debugGetVideos();
      const videoToDelete = firebaseVideos.find(video => video.id === videoId);
      
      if (!videoToDelete) {
        console.log('️ Video not found in Firebase:', videoId);
        return false;
      }
      
      console.log('️ Video found, proceeding with WEBHOOK-ENHANCED universal deletion:', videoToDelete.label);
      
      
      console.log('️ Deleting from Firebase first for immediate UI update:', videoId);
      const firebaseDeleted = await this.deleteVideoFromFirebase(videoId);
      console.log('️ Firebase deletion result:', firebaseDeleted);
      
      
      console.log('️ Triggering immediate UI update for deleted video');
      try {
        window.dispatchEvent(new CustomEvent('video-deleted-universal', { 
          detail: { videoId, cloudinaryDeleted: false, firebaseDeleted } 
        }));
      } catch (e) {
        console.warn('️ Could not dispatch universal deletion event:', e);
      }
      
      
      let cloudinaryDeleted = false;
      if (videoToDelete.cloudinaryPublicId) {
        try {
          console.log('️ Attempting Cloudinary deletion (will fallback to Firestore trigger if CORS fails):', videoToDelete.cloudinaryPublicId);
          cloudinaryDeleted = await this.cloudinaryService.deleteVideo(videoToDelete.cloudinaryPublicId);
          console.log('️ Cloudinary deletion result:', cloudinaryDeleted);
          
          if (!cloudinaryDeleted) {
            console.log(' Cloudinary deletion failed due to CORS - Firestore trigger will handle it automatically');
          }
          
          
          try {
            window.dispatchEvent(new CustomEvent('video-deleted-universal', { 
              detail: { videoId, cloudinaryDeleted, firebaseDeleted } 
            }));
          } catch (e) {
            console.warn('️ Could not dispatch updated deletion event:', e);
          }
        } catch (error) {
          console.log(' Cloudinary deletion failed due to CORS - Firestore trigger will handle it automatically:', error);
        }
      }
      
      const success = firebaseDeleted; 
      console.log(` WEBHOOK-ENHANCED universal deletion complete: ${success ? 'SUCCESS' : 'FAILED'}`);
      return success;
      
    } catch (error) {
      console.error(' WEBHOOK-ENHANCED universal deletion failed:', error);
      return false;
    }
  }

  
  /** Deletes the video doc from the current patient's videos subcollection (caregiver/.../patients/.../videos/{videoId}). */
  private async deleteVideoFromFirebase(videoId: string): Promise<boolean> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return false;

    try {
      console.log('️ deleteVideoFromFirebase - Deleting from patient videos:', videoId);
      const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
      const docSnap = await getDoc(videoDocRef);
      if (!docSnap.exists()) {
        console.log('️ Video document not found in Firebase:', videoId);
        return false;
      }
      await deleteDoc(videoDocRef);
      console.log(' Video deleted from patient videos collection:', videoId);
      return true;
    } catch (error) {
      console.error(' Failed to delete video from Firebase:', error);
      return false;
    }
  }

  
  async detectAndSyncCloudinaryDeletions(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log(' ULTRA AGGRESSIVE Cloudinary deletion detection...');
      
      
      const firebaseVideos = await this.debugGetVideos();
      console.log(' Firebase videos to check:', firebaseVideos.length);
      
      if (firebaseVideos.length === 0) {
        console.log(' No Firebase videos to check');
        return;
      }
      
      const videosToDelete: any[] = [];
      
      
      for (const firebaseVideo of firebaseVideos) {
        if (!firebaseVideo.downloadURL && !firebaseVideo.videoURL) {
          console.log('️ Video has no URL, skipping:', firebaseVideo.id);
          continue;
        }
        
        const videoUrl = firebaseVideo.downloadURL || firebaseVideo.videoURL;
        
        try {
          
          const response = await fetch(videoUrl, { method: 'HEAD' });
          if (!response.ok) {
            console.log('️ Video not found (404/403), marking for ULTRA AGGRESSIVE deletion:', firebaseVideo.id);
            videosToDelete.push(firebaseVideo);
          } else {
            
            if (Math.random() < 0.001) {
              console.log(' Video still exists:', firebaseVideo.id);
            }
          }
        } catch (error) {
          console.log('️ Error checking video URL, assuming it exists:', firebaseVideo.id);
        }
      }
      
      if (videosToDelete.length === 0) {
        
        if (Math.random() < 0.001) {
          console.log(' No videos need ULTRA AGGRESSIVE deletion');
        }
        return;
      }
      
      console.log(' Videos to delete from all platforms (ULTRA AGGRESSIVE):', videosToDelete.length);
      
      
      for (const videoToDelete of videosToDelete) {
        console.log('️ Triggering ULTRA AGGRESSIVE universal deletion for:', videoToDelete.id);
        await this.universalDeleteVideo(videoToDelete.id);
        
        
      }
      
      console.log(` ULTRA AGGRESSIVE universal deletion triggered for ${videosToDelete.length} videos`);
      
      
      try {
        window.dispatchEvent(new CustomEvent('ultra-aggressive-ui-refresh', { 
          detail: { deletedCount: videosToDelete.length, deletedIds: videosToDelete.map(v => v.id) } 
        }));
      } catch (e) {
        console.warn('️ Could not dispatch ultra-aggressive UI refresh event:', e);
      }
      
    } catch (error) {
      console.error(' Failed to detect Cloudinary deletions (ULTRA AGGRESSIVE):', error);
    }
  }

  
  async syncDeletionsFromCloudinary(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log(' Starting deletion sync from Cloudinary...');
      
      
      const firebaseVideos = await this.debugGetVideos();
      console.log(' Firebase videos:', firebaseVideos.length);
      
      if (firebaseVideos.length === 0) {
        console.log(' No Firebase videos to sync');
        return;
      }
      
      
      const cgId = this.getPatientDataCaregiverId();
      const pid = this.getPatientId();
      const cloudinaryVideos = await this.cloudinaryService.getUserVideos(`${cgId}_${pid}`);
      console.log(' Cloudinary videos:', cloudinaryVideos.length);
      
      
      const cloudinaryPublicIds = new Set(cloudinaryVideos.map(video => video.cloudinaryPublicId));
      
      
      const videosToDelete = firebaseVideos.filter(firebaseVideo => {
        if (!firebaseVideo.cloudinaryPublicId) return false;
        return !cloudinaryPublicIds.has(firebaseVideo.cloudinaryPublicId);
      });
      
      console.log(' Videos to delete from Firebase:', videosToDelete.length);
      
      if (videosToDelete.length === 0) {
        console.log(' No videos need deletion sync');
        return;
      }
      
      if (!cgId || !pid) {
        console.warn(' No caregiver/patient context for deletion sync');
        return;
      }
      for (const video of videosToDelete) {
        try {
          const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', video.id);
          await deleteDoc(videoDocRef);
        } catch (e) {
          console.warn(' Failed to delete video from patient collection:', video.id, e);
        }
      }
      console.log(` Synced ${videosToDelete.length} deletions from Cloudinary to patient videos`);
      
      
      videosToDelete.forEach(video => {
        console.log(`️ Deleted from Firebase: ${video.id} (${video.label})`);
      });
      
      
      try {
        const deletedIds = videosToDelete.map(v => v.id);
        window.dispatchEvent(new CustomEvent('videos-synced', { detail: { added: 0, updated: 0, deleted: deletedIds.length, deletedIds } }));
      } catch (e) {
        
      }
      
    } catch (error) {
      console.error(' Failed to sync deletions from Cloudinary:', error);
    }
  }

  
  async migrateVideoUrls(): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return;

    try {
      console.log(' Starting video URL migration (patient videos only)...');
      const patientVideosRef = collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos');
      const snapshot = await getDocs(patientVideosRef);
      if (snapshot.empty) return;

      const batch = writeBatch(this.firestore);
      let updateCount = 0;
      snapshot.docs.forEach((docSnap) => {
        const videoData = docSnap.data() as any;
        const hasOldThumbnail = videoData['thumbnailUrl'] && (
          videoData['thumbnailUrl'].includes('/image/upload/format_jpg/') ||
          videoData['thumbnailUrl'].includes('/video/upload/v')
        );
        const hasOldVideoUrl = videoData['videoUrl'] && videoData['videoUrl'].includes('/video/upload/v');
        if (hasOldThumbnail || hasOldVideoUrl) {
          const publicId = videoData['cloudinaryPublicId'];
          const correctVideoUrl = publicId
            ? `https://res.cloudinary.com/doypcw87t/video/upload/${publicId}.mp4`
            : (videoData['videoUrl'] || videoData['downloadURL'] || videoData['videoURL'] || '');
          const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', docSnap.id);
          batch.update(videoDocRef, { thumbnailUrl: correctVideoUrl, videoUrl: correctVideoUrl });
          updateCount++;
        }
      });
      if (updateCount > 0) {
        await batch.commit();
        console.log(` Migrated ${updateCount} videos to use correct URLs`);
      }
    } catch (error) {
      console.error(' Migration failed:', error);
    }
  }

  
  subscribeToVideos(onChange: (videos: Array<{ id: string; downloadURL: string; label?: string; createdAt: number }>) => void): Unsubscribe {
    const user = this.getCurrentUser();
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    console.log(' subscribeToVideos - Current user:', user?.uid || 'NO USER', 'cgId:', cgId, 'pid:', pid);

    if (!user || !cgId || !pid) {
      console.warn('️ subscribeToVideos - Missing auth / caregiver / patient, returning empty subscription');

      setTimeout(() => {
        console.log(' subscribeToVideos - Calling onChange with empty array (no user/patient)');
        onChange([]);
      }, 0);

      return () => {
        console.log(' subscribeToVideos - Dummy unsubscribe called');
      };
    }

    console.log(' subscribeToVideos - Setting up patient videos subscription for caregiver/patient:', cgId, pid);

    return runInInjectionContext(this.injector, () => {
      const patientVideosCollectionRef = collection(
        this.firestore,
        'caregiver', cgId,
        'patients', pid,
        'videos'
      );

      const videoQuery = query(
        patientVideosCollectionRef,
        orderBy('createdAt', 'desc')
      );

      return onSnapshot(videoQuery, (querySnapshot) => {
        console.log(' subscribeToVideos - Query snapshot received:', querySnapshot.size, 'videos');

        const videos: any[] = [];

        querySnapshot.forEach((docSnap) => {
          const videoData = docSnap.data();
          console.log(' subscribeToVideos - Video document:', docSnap.id, videoData);

          videos.push({
            id: docSnap.id,
            downloadURL: videoData['videoUrl'] || videoData['videoURL'],
            label: videoData['title'] || undefined,
            createdAt: videoData['createdAt'],
            thumbnailUrl: videoData['thumbnailUrl'],
            duration: videoData['duration'],
            cloudinaryPublicId: videoData['cloudinaryPublicId'],
            width: videoData['width'],
            height: videoData['height']
          });
        });

        console.log(' subscribeToVideos - Processed videos:', videos.length);
        onChange(videos);
      }, (error) => {
        console.error(' subscribeToVideos - Firebase error:', error);
        onChange([]);
      });
    });
  }

  
  /** No-op: video add/delete use only patient videos collection; no migration from users collection. */
  async forceMigrateVideosToSubcollection(): Promise<void> {
    console.log(' forceMigrateVideosToSubcollection - Skipped (only patient videos collection is used)');
  }
  /** No-op: video add/delete use only patient videos collection; no migration from users collection. */
  async migrateVideosToSubcollection(): Promise<void> {
    console.log(' migrateVideosToSubcollection - Skipped (only patient videos collection is used)');
  }

  
  async verifyVideoSaved(videoId: string): Promise<boolean> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) return false;

    try {
      return await runInInjectionContext(this.injector, async () => {
        const videoDocRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
        const docSnap = await getDoc(videoDocRef);
        return docSnap.exists();
      });
    } catch (error) {
      console.error(' Error verifying video saved:', error);
      return false;
    }
  }

  async debugGetVideos(): Promise<any[]> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) {
      console.log(' debugGetVideos - No caregiver/patient context');
      return [];
    }

    try {
      const patientVideosRef = collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos');
      const videoQuery = query(patientVideosRef, orderBy('createdAt', 'desc'));
      const querySnapshot = await getDocs(videoQuery);
      const processedVideos: any[] = [];
      querySnapshot.forEach((docSnap) => {
        const videoData = docSnap.data();
        processedVideos.push({
          id: docSnap.id,
          downloadURL: videoData['videoUrl'] || videoData['videoURL'],
          label: videoData['title'] || undefined,
          createdAt: videoData['createdAt'],
          thumbnailUrl: videoData['thumbnailUrl'],
          duration: videoData['duration'],
          cloudinaryPublicId: videoData['cloudinaryPublicId'],
          width: videoData['width'],
          height: videoData['height']
        });
      });
      return processedVideos;
    } catch (error) {
      console.error(' debugGetVideos - Error:', error);
      return [];
    }
  }

  
  async deleteUserVideo(videoId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    const docRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos', videoId);
    const metaSnap = await getDoc(docRef);
    const meta: any = metaSnap.exists() ? metaSnap.data() : null;
    
    
    if (meta?.storagePath) {
      try { 
        await deleteObject(ref(this.storage, `caregiver/${cgId}/patients/${pid}/${meta.storagePath}`)); 
        console.log(' Video file deleted from Firebase Storage');
      } catch (error) {
        console.warn('️ Failed to delete video file from Storage:', error);
      }
    }
    
    
    await deleteDoc(docRef);
    console.log(' Video metadata deleted from Firestore');
  }

  
  
  async saveVideoMemory(input: { id?: string; title: string; videoURL: string; poster?: string | null }): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const title = (input.title || '').toString().trim();
    const videoURL = (input.videoURL || '').toString().trim();
    if (!title || !videoURL) throw new Error('Title and video URL are required');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('User not authenticated');
    const colRef = collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards');

    
    const [byTitleSnap, byUrlSnap] = await runInInjectionContext(this.injector, async () => {
      return await Promise.all([
        getDocs(query(colRef, where('titleLower', '==', title.toLowerCase()))),
        getDocs(query(colRef, where('videoURL', '==', videoURL)))
      ]);
    });

    if (!byTitleSnap.empty || !byUrlSnap.empty) {
      throw new Error('Duplicate video memory detected (same title or video URL)');
    }

    const id = input.id || `vm_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data = this.sanitizeForFirestore({
      id,
      caregiverId: cgId,
      patientId: pid,
      title,
      titleLower: title.toLowerCase(),
      videoURL,
      poster: input.poster || null,
      createdAt: Date.now(),
      category: 'videoMemories'
    });
    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards', id), data);
    return id;
  }

  
  subscribeToVideoMemories(onChange: (videos: Array<{ id: string; title: string; videoURL: string; poster?: string; createdAt: number }>) => void, patientId?: string): Unsubscribe {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');
    const qy = query(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards'), orderBy('createdAt', 'desc'));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as any).map(v => ({ id: v.id, title: v.title, videoURL: v.videoURL, poster: v.poster || undefined, createdAt: v.createdAt }));
      onChange(list);
    });
  }

  
  async updateVideoMemory(videoId: string, updates: { title?: string; poster?: string }, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards', videoId);
    
    const updateData: any = {};
    if (updates.title) {
      updateData.title = updates.title;
      updateData.titleLower = updates.title.toLowerCase();
    }
    if (updates.poster !== undefined) {
      updateData.poster = updates.poster;
    }
    
    await updateDoc(docRef, this.sanitizeForFirestore(updateData));
  }

  
  async deleteVideoMemory(videoId: string, patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');
    const docRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards', videoId);
    await deleteDoc(docRef);
  }

  
  async findUserBySecurityCode(securityCode: string): Promise<{ uid: string; email?: string; name?: string } | null> {
    try {
      
      const hardcodedUsers: { [key: string]: { uid: string; email?: string; name?: string } } = {
        'NW9KA3JN': {
          uid: '98he1yB8w3aeAx8ILWe9eVT56m83',
          email: 'gian@gmail.com',
          name: 'Gian Bernandino'
        }
        
      };

      
      if (hardcodedUsers[securityCode]) {
        console.log(`Found hardcoded user for security code: ${securityCode}`);
        return hardcodedUsers[securityCode];
      }

      
      try {
        const securityCodesRef = collection(this.firestore, 'securityCodes');
        const qy = query(securityCodesRef, where('code', '==', securityCode));
        const snap = await getDocs(qy);
        
        if (!snap.empty) {
          const doc = snap.docs[0];
          const data = doc.data();
          return { 
            uid: data['userId'], 
            email: data['email'], 
            name: data['name'] 
          };
        }
      } catch (securityCodesError) {
        console.log('SecurityCodes collection not accessible, trying caregiver collection...');
      }
      
      
      const usersRef = collection(this.firestore, 'caregiver');
      const userQuery = query(usersRef, where('securityCode', '==', securityCode));
      const userSnap = await getDocs(userQuery);
      
      if (!userSnap.empty) {
        const d = userSnap.docs[0];
        const data: any = d.data();
        return { uid: d.id, email: data?.email, name: data?.name };
      }
      
      return null;
    } catch (error) {
      console.error('Security code lookup failed:', error);
      return null;
    }
  }

  
  /** No longer adds to securityCodes collection. */
  async createSecurityCodeEntry(_userId: string, _securityCode: string, _userData: { email?: string; name?: string }): Promise<void> {
    // Adding to securityCodes collection has been removed.
  }

  
  async setupSecurityCodeForExistingUser(userId: string, securityCode: string): Promise<void> {
    try {
      
      const userRef = doc(this.firestore, 'caregiver', userId);
      const userSnap = await getDoc(userRef);
      
      if (userSnap.exists()) {
        const userData = userSnap.data();
        
        
        await this.createSecurityCodeEntry(userId, securityCode, {
          email: userData['email'] || '',
          name: userData['name'] || ''
        });
        
        console.log(` Security code entry created for user ${userId} with code ${securityCode}`);
      }
    } catch (error) {
      console.error('Failed to setup security code for existing user:', error);
    }
  }

  /** No longer adds or updates securityCodes collection. */
  async updateSecurityCodeEntry(_userId: string, _oldCode: string, _newCode: string, _userData: { email?: string; name?: string }): Promise<void> {
    // Adding/updating securityCodes collection has been removed.
  }

  
  async setCaregiverPassword(userId: string, password: string): Promise<void> {
    const userRef = doc(this.firestore, 'caregiver', userId);
    await updateDoc(userRef, { 
      caregiverPassword: password,
      caregiverPasswordSetAt: Date.now()
    });
  }

  async getCaregiverPassword(userId: string): Promise<string | null> {
    const userRef = doc(this.firestore, 'caregiver', userId);
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) return null;
    const data = userSnap.data();
    const raw = data?.['caregiverPassword'];
    if (raw == null) return null;
    const s = String(raw).trim();
    return s.length > 0 ? s : null;
  }

  async removeCaregiverPassword(userId: string): Promise<void> {
    const userRef = doc(this.firestore, 'caregiver', userId);
    await updateDoc(userRef, { 
      caregiverPassword: deleteField(),
      caregiverPasswordSetAt: deleteField()
    });
  }

  async verifyCaregiverPassword(userId: string, password: string): Promise<boolean> {
    const storedPassword = await this.getCaregiverPassword(userId);
    return storedPassword === password;
  }

  
  async updateUserData(userId: string, data: Partial<UserData>): Promise<void> {
    const userRef = doc(this.firestore, 'caregiver', userId);
    await updateDoc(userRef, data);
  }

  
  private async initializeUserProgress(patientId: string, caregiverId?: string): Promise<void> {
    // Use provided caregiverId or get current caregiver ID
    const cgId = caregiverId ?? this.getCaregiverId();
    if (!cgId) {
      console.warn('initializeUserProgress: No caregiver ID available');
      return;
    }
    
    // Ensure we're using the correct patient ID (not caregiver ID)
    const pid = patientId;
    if (!pid) {
      console.warn('initializeUserProgress: No patient ID provided');
      return;
    }
    
    const statsRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats');
    const existing = await getDoc(statsRef);
    if (existing.exists()) return;

    const cats = createDefaultCategoryStats();
    const zeroProgress: UserProgress = {
      overallStats: {
        accuracy: 0,
        avgTimePerCard: 0,
        totalCards: 0,
        cardsMistaken: 0
      },
      categoryStats: stripAccuracyFromRecordRows(cats.map((c) => ({ ...c }))),
      categoryMatch: {
        sessions: {},
        totalSessions: 0,
        overallAccuracy: 0
      },
      lastCalculated: new Date().toISOString()
    };

    await setDoc(statsRef, this.sanitizeForFirestore(zeroProgress));
  }

  
  async ensureProgressInitialized(): Promise<void> {
    const user = this.getCurrentUser();
    const storedUserId = localStorage.getItem('userId');
    
    
    const userId = user?.uid || storedUserId;
    
    if (!userId) throw new Error('User not authenticated');
    await this.initializeUserProgress(userId);
  }

  
  async updateUserStats(stats: {
    overallStats: any;
    categoryStats?: any[];
    recentSessions?: any[];
    /** Total game sessions for this patient (all time); not the length of `recentSessions`. */
    totalSessions?: number;
    accuracyOverTime: {
      today: number;
      week: number;
      month: number;
      allTime: number;
    };
  }): Promise<void> {
    try {
      console.log(' Firebase updateUserStats called with:', stats);
      
      const user = this.getCurrentUser();
      if (!user) {
        console.error(' User not authenticated');
        throw new Error('User not authenticated');
      }

      console.log(' User authenticated:', user.uid);

      const cgId = this.getPatientDataCaregiverId();
      const pid = this.getPatientId();
      if (!cgId || !pid) throw new Error('User not authenticated');
      const statsRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats');
      
      const categoryMerged = normalizeCategoryStatsForWrite(stats.categoryStats);

      const totalCount =
        typeof stats.totalSessions === 'number'
          ? stats.totalSessions
          : stats.recentSessions?.length ?? 0;

      const updatedStats: UserProgress = {
        overallStats: stats.overallStats,
        categoryStats: categoryMerged,
        categoryMatch: {
          sessions: {},
          totalSessions: 0,
          overallAccuracy: 0
        },
        lastCalculated: new Date().toISOString(),
        
        accuracyOverTime: stats.accuracyOverTime,
        recentSessions: stats.recentSessions?.slice(0, 10) || [], 
        totalSessions: totalCount
      };

      console.log(' Prepared stats document:', updatedStats);

      const sanitizedStats = this.sanitizeForFirestore(updatedStats);
      console.log(' Sanitized stats document:', sanitizedStats);

      await setDoc(
        statsRef,
        { ...sanitizedStats, patientStats: deleteField() },
        { merge: true }
      );
      console.log(' Updated user stats in Firebase successfully');
    } catch (error) {
      console.error(' Failed to update user stats:', error);
      throw error;
    }
  }

  
  getCachedData<T>(key: string, fallback: T): T {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cachedKey = `${key}_${uid}`;
      const cached = localStorage.getItem(cachedKey);
      return cached ? JSON.parse(cached) : fallback;
    } catch (e) {
      console.warn(`Failed to get cached data for ${key}:`, e);
      return fallback;
    }
  }

  
  cacheData<T>(key: string, data: T): void {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cacheKey = `${key}_${uid}`;
      localStorage.setItem(cacheKey, JSON.stringify(data));
    } catch (e) {
      console.warn(`Failed to cache data for ${key}:`, e);
    }
  }

  // ─── Category Match ─────────────────────────────────────────────────────────
  // Save/read/delete Category Match sessions and compute the aggregate Category Match progress block.
  

  
  async saveCategoryMatchSession(correct: number, total: number): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    if (total <= 0) throw new Error('Total answers must be greater than 0');
    if (correct < 0 || correct > total) throw new Error('Correct answers must be between 0 and total');

    const accuracy = total > 0 ? correct / total : 0;
    const sessionId = `cm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    
    const session: CategoryMatchSession = {
      id: sessionId,
      timestamp: new Date().toISOString(),
      correct,
      total,
      accuracy
    };

    
    const currentProgress = await this.getUserProgress();
    if (!currentProgress) throw new Error('User progress not found');

    
    const updatedSessions = {
      ...currentProgress.categoryMatch.sessions,
      [sessionId]: session
    };

    
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
    return sessionId;
  }

  
  async getCategoryMatchSessions(userId?: string): Promise<CategoryMatchSession[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return [];

    return Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
  }

  
  async getCategoryMatchProgress(userId?: string): Promise<{
    totalSessions: number;
    overallAccuracy: number;
    recentSessions: CategoryMatchSession[];
  } | null> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return null;

    const sessions = Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    return {
      totalSessions: progress.categoryMatch.totalSessions,
      overallAccuracy: progress.categoryMatch.overallAccuracy,
      recentSessions: sessions.slice(0, 10) 
    };
  }

  
  async deleteCategoryMatchSession(sessionId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const currentProgress = await this.getUserProgress();
    if (!currentProgress || !currentProgress.categoryMatch) throw new Error('User progress not found');

    
    const updatedSessions = { ...currentProgress.categoryMatch.sessions };
    delete updatedSessions[sessionId];

    
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
  }

  // ─── Custom categories & cards ──────────────────────────────────────────────
  // CRUD for user-defined categories and cards (separate from built-in People/Places/Objects buckets).
  

  
  async createUserCategory(categoryData: Omit<UserCategory, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const categoryId = `cat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const category = {
      id: categoryId,
      caregiverId: cgId,
      patientId: pid,
      createdAt: Date.now(),
      ...categoryData
    };

    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', categoryId), category);
    return categoryId;
  }

  
  async getUserCategories(patientId?: string): Promise<UserCategory[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const q = query(
      collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories'),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCategory);
  }

  
  async updateUserCategory(categoryId: string, updates: Partial<Omit<UserCategory, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const categoryDoc = await getDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', categoryId));
    if (!categoryDoc.exists()) {
      throw new Error('Category not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', categoryId), updates);
  }

  
  async deleteUserCategory(categoryId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const categoryDoc = await getDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', categoryId));
    if (!categoryDoc.exists()) {
      throw new Error('Category not found or access denied');
    }

    const cardsQuery = query(
      collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards'),
      where('categoryId', '==', categoryId)
    );

    const cardsSnapshot = await getDocs(cardsQuery);
    const batch = writeBatch(this.firestore);

    cardsSnapshot.docs.forEach(d => {
      batch.delete(d.ref);
    });

    batch.delete(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', categoryId));

    await batch.commit();
  }

  

  
  async createUserCard(cardData: Omit<UserCard, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const categoryDoc = await getDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories', cardData.categoryId));
    if (!categoryDoc.exists()) {
      throw new Error('Category not found or access denied');
    }

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const card = {
      id: cardId,
      caregiverId: cgId,
      patientId: pid,
      createdAt: Date.now(),
      ...cardData
    };

    await setDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards', cardId), card);
    return cardId;
  }

  
  async getUserCards(categoryId: string, patientId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const q = query(
      collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards'),
      where('categoryId', '==', categoryId),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  
  async getAllUserCards(patientId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const q = query(
      collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards'),
      orderBy('createdAt', 'desc'),
      limit(500) 
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  
  async updateUserCard(cardId: string, updates: Partial<Omit<UserCard, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const cardDoc = await getDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards', cardId));
    if (!cardDoc.exists()) {
      throw new Error('Card not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards', cardId), updates);
  }

  
  async deleteUserCard(cardId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const cardDoc = await getDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards', cardId));
    if (!cardDoc.exists()) {
      throw new Error('Card not found or access denied');
    }

    await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards', cardId));
  }

  

  
  async uploadFile(file: Blob, path: string): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const storageRef = ref(this.storage, `caregiver/${cgId}/patients/${pid}/${path}`);
    const snapshot = await uploadBytes(storageRef, file);
    return await getDownloadURL(snapshot.ref);
  }

  
  async deleteFile(path: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const storageRef = ref(this.storage, `caregiver/${cgId}/patients/${pid}/${path}`);
    await deleteObject(storageRef);
  }

  

  
  async migrateLocalDataToFirebase(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    console.log(' Starting data migration to Firebase for caregiver:', cgId, 'patient:', pid);

    const userSpecificKey = `alala_custom_categories_v1_${pid}`;
    const localCategories = localStorage.getItem(userSpecificKey);
    if (localCategories) {
      const categories = JSON.parse(localCategories);
      for (const category of categories) {
        try {
          await this.createUserCategory({
            name: category.name,
            description: category.description,
            emoji: category.emoji
          });
          console.log(` Migrated category: ${category.name}`);
        } catch (error) {
          console.error(` Failed to migrate category ${category.name}:`, error);
        }
      }
    }

    const localSessions = localStorage.getItem(`gameSessions_${pid}`) || localStorage.getItem('gameSessions');
    if (localSessions) {
      const sessions = JSON.parse(localSessions);
      for (const session of sessions) {
        try {
          await this.saveGameSession(session);
          console.log(` Migrated game session from ${session.timestamp}`);
        } catch (error) {
          console.error(` Failed to migrate game session:`, error);
        }
      }
    }

    console.log(' Data migration completed');
  }

  
  async clearAllUserData(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) throw new Error('Caregiver/patient context required');

    const batch = writeBatch(this.firestore);

    const categoriesSnapshot = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCategories'));
    categoriesSnapshot.docs.forEach(d => batch.delete(d.ref));

    const cardsSnapshot = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userCards'));
    cardsSnapshot.docs.forEach(d => batch.delete(d.ref));
    
    const acts = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities'));
    for (const a of acts.docs) {
      const prog = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities', a.id, 'progress'));
      prog.docs.forEach(p => batch.delete(p.ref));
      batch.delete(a.ref);
    }

    
    const vids = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'videos'));
    vids.docs.forEach(v => batch.delete(v.ref));

    
    const buckets = ['people','places','objects','custom-category','photo-memories','videoMemories'];
    for (const b of buckets) {
      const cards = await getDocs(collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', b, 'cards'));
      cards.docs.forEach(c => batch.delete(c.ref));
    }

    
    batch.delete(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats'));
    batch.delete(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'patientInfo', 'details'));

    await batch.commit();
  }

  

  
  // ─── Trusted contacts & patients ────────────────────────────────────────────
  // Trusted contact relationships plus caregiver-side patient CRUD and patient list subscriptions.
  async addTrustedContact(patientUserId: string, caregiverUserId: string, contactInfo: any): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    
    if (user.uid !== patientUserId && user.uid !== caregiverUserId) {
      throw new Error('Access denied');
    }

    const contactId = `${caregiverUserId}_${patientUserId}`;
    const trustedContact = {
      id: contactId,
      patientUserId,
      caregiverUserId,
      ...contactInfo,
      createdAt: new Date().toISOString(),
      createdBy: user.uid
    };

    await setDoc(doc(this.firestore, 'trustedContacts', contactId), trustedContact);
  }

  
  async getTrustedContacts(): Promise<any[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    
    const asPatientQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('patientUserId', '==', user.uid)
    );

    
    const asCaregiverQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('caregiverUserId', '==', user.uid)
    );

    const [patientSnapshot, caregiverSnapshot] = await Promise.all([
      getDocs(asPatientQuery),
      getDocs(asCaregiverQuery)
    ]);

    const contacts = [
      ...patientSnapshot.docs.map(doc => ({ ...doc.data(), role: 'patient' })),
      ...caregiverSnapshot.docs.map(doc => ({ ...doc.data(), role: 'caregiver' }))
    ];

    return contacts;
  }

  
  async removeTrustedContact(contactId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));
    if (!contactDoc.exists()) {
      throw new Error('Contact relationship not found');
    }

    const contactData = contactDoc.data() as TrustedContact;
    if (contactData?.patientUserId !== user.uid && contactData?.caregiverUserId !== user.uid) {
      throw new Error('Access denied');
    }

    await deleteDoc(doc(this.firestore, 'trustedContacts', contactId));
  }

  
  async canAccessUserData(targetUserId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    
    if (user.uid === targetUserId) return true;

    
    const contactId = `${user.uid}_${targetUserId}`;
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));

    return contactDoc.exists();
  }

  private async loadPatientSummaryUnderCaregiver(
    caregiverId: string,
    patientId: string,
    patientDocData: Record<string, unknown>
  ): Promise<{
    id: string;
    name?: string;
    nickname?: string;
    photo?: string;
    age?: number;
    gender?: string;
    dateOfBirth?: string;
    createdAt?: string;
    ownerCaregiverId?: string;
  }> {
    const patientInfoRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId, 'patientInfo', 'details');
    const patientInfoSnap = await getDoc(patientInfoRef);

    const patientData: Record<string, unknown> = {
      id: patientId,
      createdAt: patientDocData['createdAt'],
      ownerCaregiverId: caregiverId
    };

    if (patientInfoSnap.exists()) {
      const info = patientInfoSnap.data();
      const firstName = info['firstName'] || patientDocData['firstName'] || '';
      const lastName = info['lastName'] || patientDocData['lastName'] || '';
      patientData['dateOfBirth'] = info['dateOfBirth'] || patientDocData['dateOfBirth'] || undefined;
      patientData['name'] =
        formatFullName(String(lastName), String(firstName)) || info['name'] || patientDocData['name'] || undefined;
      patientData['age'] =
        calculateAge(patientData['dateOfBirth'] as string | undefined) ??
        info['age'] ??
        patientDocData['age'] ??
        undefined;
      patientData['gender'] =
        info['sex'] || info['gender'] || patientDocData['sex'] || patientDocData['gender'] || undefined;
      patientData['photo'] = info['photo'] || patientDocData['photo'] || undefined;
      patientData['nickname'] = readNickname(info as Record<string, unknown>, patientDocData as Record<string, unknown>);
    } else {
      const firstName = patientDocData['firstName'] || '';
      const lastName = patientDocData['lastName'] || '';
      patientData['dateOfBirth'] = patientDocData['dateOfBirth'] || undefined;
      patientData['name'] =
        formatFullName(String(lastName), String(firstName)) || patientDocData['name'] || undefined;
      patientData['age'] =
        calculateAge(patientData['dateOfBirth'] as string | undefined) ?? patientDocData['age'] ?? undefined;
      patientData['gender'] = patientDocData['sex'] || patientDocData['gender'] || undefined;
      patientData['photo'] = patientDocData['photo'] || undefined;
      patientData['nickname'] = readNickname(undefined, patientDocData as Record<string, unknown>);

      if (patientId === caregiverId && !patientData['name']) {
        const caregiverDoc = await getDoc(doc(this.firestore, 'caregiver', caregiverId));
        if (caregiverDoc.exists()) {
          const cgData = caregiverDoc.data();
          patientData['name'] = cgData['name'] || undefined;
          patientData['photo'] = cgData['photo'] || undefined;
        }
      }
    }

    return patientData as any;
  }

  /**
   * Patients the signed-in user can open via an active `patientAccessGrants` row (`familyMemberId` is grantee uid).
   * Used for trusted family and for secondary caregivers invited or approved onto another caregiver’s patient.
   */
  private async loadPatientsFromActiveAccessGrantsForUid(uid: string): Promise<
    Array<{
      id: string;
      name?: string;
      nickname?: string;
      photo?: string;
      age?: number;
      gender?: string;
      dateOfBirth?: string;
      createdAt?: string;
      accessGrantedAt?: string;
      ownerCaregiverId?: string;
    }>
  > {
    const qy = query(
      collection(this.firestore, 'patientAccessGrants'),
      where('familyMemberId', '==', uid),
      where('status', '==', 'active')
    );
    const snap = await getDocs(qy);
    const patients: Array<{
      id: string;
      name?: string;
      nickname?: string;
      photo?: string;
      age?: number;
      gender?: string;
      dateOfBirth?: string;
      createdAt?: string;
      accessGrantedAt?: string;
      ownerCaregiverId?: string;
    }> = [];

    for (const grantDoc of snap.docs) {
      const g = grantDoc.data() as { caregiverId?: string; patientId?: string; createdAt?: string };
      const caregiverId = g.caregiverId;
      const patientId = g.patientId;
      if (!caregiverId || !patientId) continue;

      const patientRootRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId);
      const patientRootSnap = await getDoc(patientRootRef);
      const patientDocData = patientRootSnap.exists() ? (patientRootSnap.data() as Record<string, unknown>) : {};
      const row = await this.loadPatientSummaryUnderCaregiver(caregiverId, patientId, patientDocData);
      const grantAt = typeof g.createdAt === 'string' && g.createdAt.trim() ? g.createdAt.trim() : undefined;
      patients.push({ ...row, accessGrantedAt: grantAt });
    }

    return patients;
  }

  private mergeOwnPatientsWithCrossCaregiverGrantPatients<
    T extends { id: string; ownerCaregiverId?: string }
  >(own: T[], fromGrants: T[], selfCaregiverId: string): T[] {
    const keyOf = (p: T) => `${String(p.ownerCaregiverId || selfCaregiverId).trim()}__${String(p.id || '').trim()}`;
    const seen = new Set(own.map(keyOf));
    const out = [...own];
    for (const s of fromGrants) {
      const owner = String(s.ownerCaregiverId || '').trim();
      if (!owner || owner === selfCaregiverId) continue;
      const k = keyOf(s);
      if (!seen.has(k)) {
        out.push(s);
        seen.add(k);
      }
    }
    return out;
  }

  private async getPatientsForFamilyMember(): Promise<
    Array<{
      id: string;
      name?: string;
      nickname?: string;
      photo?: string;
      age?: number;
      gender?: string;
      dateOfBirth?: string;
      createdAt?: string;
      accessGrantedAt?: string;
      ownerCaregiverId?: string;
    }>
  > {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');
    const rows = await this.loadPatientsFromActiveAccessGrantsForUid(uid);
    return this.sortPatientsForAllRoster(rows, uid);
  }

  private mapTrustedPatientInviteDoc(d: { id: string; data: () => Record<string, unknown> }): TrustedPatientInvite {
    const x = d.data() as Record<string, unknown>;
    const st = String(x['status'] || '').trim().toLowerCase();
    const status: TrustedPatientInviteStatus =
      st === 'accepted' || st === 'declined' || st === 'pending' || st === 'cancelled'
        ? st
        : 'pending';
    const cn = x['caregiverName'];
    const pn = x['patientName'];
    const cph = x['caregiverPhotoUrl'];
    const pph = x['patientPhotoUrl'];
    return {
      id: d.id,
      caregiverId: String(x['caregiverId'] || ''),
      patientId: String(x['patientId'] || ''),
      inviteeUserId: String(x['inviteeUserId'] || ''),
      status,
      caregiverName: typeof cn === 'string' && cn.trim() ? cn.trim() : undefined,
      caregiverPhotoUrl:
        typeof cph === 'string' && cph.trim() ? cph.trim() : undefined,
      patientName: typeof pn === 'string' && pn.trim() ? pn.trim() : undefined,
      patientPhotoUrl: typeof pph === 'string' && pph.trim() ? pph.trim() : undefined,
      createdAt: coerceFirestoreIsoDate(x['createdAt']),
      updatedAt: coerceFirestoreIsoDate(x['updatedAt'])
    };
  }

  async listPendingTrustedPatientInvites(): Promise<TrustedPatientInvite[]> {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');

    const qy = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('inviteeUserId', '==', uid),
      where('status', '==', 'pending')
    );
    const snap = await getDocs(qy);
    return snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
  }

  /** Pending invites you sent for a specific patient (caregiver dashboard / settings). */
  async listTrustedInvitesSentForPatient(patientId: string): Promise<TrustedPatientInvite[]> {
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');
    const pid = (patientId || '').trim();
    if (!pid) return [];

    const qy = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', pid),
      where('status', '==', 'pending')
    );
    const snap = await getDocs(qy);
    return snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
  }

  /** Accepted or declined caregiver invitations for the signed-in trusted family account. */
  async listMyTrustedPatientInvitesHistory(limitCount = 40): Promise<TrustedPatientInvite[]> {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');
    const fetchCap = Math.min(120, Math.max(60, limitCount * 3));
    const qy = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('inviteeUserId', '==', uid),
      limit(fetchCap)
    );
    const snap = await getDocs(qy);
    const rows = snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
    const done = rows.filter(
      (r) => r.status === 'accepted' || r.status === 'declined' || r.status === 'cancelled'
    );
    done.sort((a, b) => {
      const ta = Date.parse(String(a.updatedAt || a.createdAt || '')) || 0;
      const tb = Date.parse(String(b.updatedAt || b.createdAt || '')) || 0;
      return tb - ta;
    });
    return done.slice(0, limitCount);
  }

  /** Accepted or declined email/phone invitations you sent as primary caregiver (all patients). */
  async listTrustedPatientInvitesSentHistoryByCaregiver(limitCount = 40): Promise<TrustedPatientInvite[]> {
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');
    const fetchCap = Math.min(200, Math.max(80, limitCount * 4));
    const qy = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('caregiverId', '==', caregiverId),
      limit(fetchCap)
    );
    const snap = await getDocs(qy);
    const rows = snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
    const done = rows.filter(
      (r) => r.status === 'accepted' || r.status === 'declined' || r.status === 'cancelled'
    );
    done.sort((a, b) => {
      const ta = Date.parse(String(a.updatedAt || a.createdAt || '')) || 0;
      const tb = Date.parse(String(b.updatedAt || b.createdAt || '')) || 0;
      return tb - ta;
    });
    return done.slice(0, limitCount);
  }

  /** Live pending caregiver→trusted-family invitations for the signed-in invitee. */
  subscribePendingTrustedPatientInvites(onChange: (rows: TrustedPatientInvite[]) => void): Unsubscribe {
    const uid = this.getCaregiverId();
    if (!uid) {
      return () => {};
    }
    return runInInjectionContext(this.injector, () => {
      const qy = query(
        collection(this.firestore, 'trustedPatientInvites'),
        where('inviteeUserId', '==', uid),
        where('status', '==', 'pending'),
        limit(40)
      );
      return onSnapshot(
        qy,
        (snap) => {
          const rows = snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
          onChange(rows);
        },
        (err) => console.warn('subscribePendingTrustedPatientInvites:', err)
      );
    });
  }

  /** Live pending invitations you sent as caregiver (email/phone) — all patients, status pending. */
  subscribePendingTrustedPatientInvitesSentByCaregiver(
    onChange: (rows: TrustedPatientInvite[]) => void
  ): Unsubscribe {
    const uid = this.getCaregiverId();
    if (!uid) {
      return () => {};
    }
    return runInInjectionContext(this.injector, () => {
      const qy = query(
        collection(this.firestore, 'trustedPatientInvites'),
        where('caregiverId', '==', uid),
        where('status', '==', 'pending'),
        limit(50)
      );
      return onSnapshot(
        qy,
        (snap) => {
          const rows = snap.docs.map((d) => this.mapTrustedPatientInviteDoc(d));
          onChange(rows);
        },
        (err) => console.warn('subscribePendingTrustedPatientInvitesSentByCaregiver:', err)
      );
    });
  }

  /** People with active shared access to this patient under your caregiver account. */
  async listActivePatientAccessGrantsForPatient(patientId: string): Promise<PatientAccessGrantSummary[]> {
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');
    const pid = (patientId || '').trim();
    if (!pid) return [];

    const qy = query(
      collection(this.firestore, 'patientAccessGrants'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', pid),
      where('status', '==', 'active')
    );
    const snap = await getDocs(qy);
    const rows: PatientAccessGrantSummary[] = [];
    for (const d of snap.docs) {
      const x = d.data() as Record<string, unknown>;
      const fid = String(x['familyMemberId'] || '');
      if (!fid) continue;
      let displayName: string | undefined;
      let accountRole: string | undefined;
      let photoUrl: string | undefined;
      try {
        const prof = await this.getUserProfile(fid);
        displayName = (prof?.name || prof?.firstName || '').trim() || undefined;
        accountRole = prof?.role;
        const ph = prof?.photo;
        photoUrl = typeof ph === 'string' && ph.trim() ? ph.trim() : undefined;
      } catch {
        /* ignore */
      }
      rows.push({
        id: d.id,
        familyMemberId: fid,
        displayName: displayName || undefined,
        accountRole,
        photoUrl
      });
    }
    return rows;
  }

  async sendTrustedPatientAccessInvite(patientId: string, contactRaw: string): Promise<void> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Only the primary caregiver can send access invitations.');
    }
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    const pid = (patientId || '').trim();
    if (!pid) throw new Error('Patient is required');

    const inviteeUid = await this.findCaregiverProfileUidByContact(contactRaw);
    if (!inviteeUid) throw new Error('No account found for that email or contact number.');
    if (inviteeUid === caregiverId) throw new Error('You cannot invite your own account.');

    const inviteeProfile = await this.getUserProfile(inviteeUid);
    if (inviteeProfile?.role === 'patient') {
      throw new Error('Patient accounts cannot be given this type of access.');
    }

    const grantQ = query(
      collection(this.firestore, 'patientAccessGrants'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', pid),
      where('familyMemberId', '==', inviteeUid),
      where('status', '==', 'active'),
      limit(1)
    );
    const grantSnap = await getDocs(grantQ);
    if (!grantSnap.empty) {
      throw new Error('This person already has access to this patient.');
    }

    const dupQ = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', pid),
      where('inviteeUserId', '==', inviteeUid),
      where('status', '==', 'pending'),
      limit(1)
    );
    const dup = await getDocs(dupQ);
    if (!dup.empty) {
      throw new Error(
        'An invitation is already pending for this person. They should open My Patients → Notifications (bell). ' +
          'If nothing appears, cancel the pending invite in Settings → Contacts (or wait a moment after login), then send again.'
      );
    }

    const pendingReqQ = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', pid),
      where('requesterUserId', '==', inviteeUid),
      where('status', '==', 'pending'),
      limit(1)
    );
    const pendingReq = await getDocs(pendingReqQ);
    if (!pendingReq.empty) {
      throw new Error(
        'This person already requested access to this patient. Open Notifications to approve or decline their request before sending an invitation.'
      );
    }

    const [cgProfile, patientLabel] = await Promise.all([
      this.getUserProfile(caregiverId),
      this.getSelectedPatientDisplayNameForCaregiverPatient(caregiverId, pid),
    ]);
    const caregiverPhoto =
      typeof cgProfile?.photo === 'string' && cgProfile.photo.trim() ? cgProfile.photo.trim() : undefined;

    await addDoc(
      collection(this.firestore, 'trustedPatientInvites'),
      this.sanitizeForFirestore({
        caregiverId,
        patientId: pid,
        inviteeUserId: inviteeUid,
        status: 'pending',
        caregiverName: (cgProfile?.name || cgProfile?.firstName || '').trim(),
        caregiverPhotoUrl: caregiverPhoto,
        patientName: patientLabel,
        createdAt: new Date().toISOString()
      }) as Record<string, unknown>
    );
  }

  /**
   * Caregiver removes a pending trusted-family email invite (e.g. wrong contact or stuck state).
   * Invite must belong to this caregiver and be `pending`.
   */
  async cancelPendingTrustedPatientInviteAsCaregiver(inviteId: string): Promise<void> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Only the caregiver can cancel invitations.');
    }
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');
    const id = (inviteId || '').trim();
    if (!id) throw new Error('Invite is required');

    const ref = doc(this.firestore, 'trustedPatientInvites', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) throw new Error('Invitation not found.');
    const d = snap.data() as Record<string, unknown>;
    if (String(d['caregiverId'] || '') !== caregiverId) {
      throw new Error('You can’t cancel this invitation.');
    }
    if (String(d['status'] || '') !== 'pending') {
      throw new Error('This invitation is no longer pending.');
    }
    await updateDoc(ref, {
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    });
  }

  private async getSelectedPatientDisplayNameForCaregiverPatient(
    caregiverId: string,
    patientId: string
  ): Promise<string> {
    try {
      const patientInfoRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId, 'patientInfo', 'details');
      const patientInfoSnap = await getDoc(patientInfoRef);
      const patientRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId);
      const patientSnap = await getDoc(patientRef);
      const patientDocData = patientSnap.exists() ? (patientSnap.data() as Record<string, unknown>) : {};

      if (patientInfoSnap.exists()) {
        const info = patientInfoSnap.data() as Record<string, unknown>;
        const nick = readNickname(info, patientDocData);
        if (nick) return nick;
      }
      const nick = readNickname(undefined, patientDocData);
      if (nick) return nick;
      const name = String(patientDocData['name'] || '').trim();
      if (name) return name;
    } catch {
      /* ignore */
    }
    return 'Patient';
  }

  /** Patient root `photo` under `caregiver/{caregiverId}/patients/{patientId}` (notification avatars). */
  async getPatientProfilePhotoForCaregiverPatient(caregiverId: string, patientId: string): Promise<string> {
    const cg = (caregiverId || '').trim();
    const pid = (patientId || '').trim();
    if (!cg || !pid) return '';
    try {
      const patientRef = doc(this.firestore, 'caregiver', cg, 'patients', pid);
      const snap = await getDoc(patientRef);
      if (!snap.exists()) return '';
      const ph = (snap.data() as Record<string, unknown>)['photo'];
      return typeof ph === 'string' && ph.trim() ? ph.trim() : '';
    } catch {
      return '';
    }
  }

  async acceptTrustedPatientInvite(inviteId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const inviteRef = doc(this.firestore, 'trustedPatientInvites', inviteId);
    const inviteSnap = await getDoc(inviteRef);
    if (!inviteSnap.exists()) throw new Error('Invitation not found');
    const d = inviteSnap.data() as Record<string, unknown>;
    if (d['inviteeUserId'] !== user.uid) throw new Error('This invitation is not for your account.');
    if (d['status'] !== 'pending') throw new Error('This invitation was already handled.');

    const caregiverId = d['caregiverId'] as string;
    const patientId = d['patientId'] as string;
    const grantId = `${caregiverId}__${patientId}__${user.uid}`;

    const batch = writeBatch(this.firestore);
    batch.update(inviteRef, { status: 'accepted', updatedAt: new Date().toISOString() });
    batch.set(doc(this.firestore, 'patientAccessGrants', grantId), {
      caregiverId,
      patientId,
      familyMemberId: user.uid,
      status: 'active',
      createdAt: new Date().toISOString()
    });
    await batch.commit();
  }

  async declineTrustedPatientInvite(inviteId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const inviteRef = doc(this.firestore, 'trustedPatientInvites', inviteId);
    const inviteSnap = await getDoc(inviteRef);
    if (!inviteSnap.exists()) throw new Error('Invitation not found');
    const d = inviteSnap.data() as Record<string, unknown>;
    if (d['inviteeUserId'] !== user.uid) throw new Error('This invitation is not for your account.');
    if (d['status'] !== 'pending') return;

    await updateDoc(inviteRef, { status: 'declined', updatedAt: new Date().toISOString() });
  }

  /**
   * Removes a trusted-patient invite when the signed-in user is the caregiver or invitee.
   * Firestore rules allow delete for both parties.
   */
  async deleteTrustedPatientInviteIfPermitted(inviteId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const id = (inviteId || '').trim();
    if (!id) throw new Error('Invitation is required');
    const inviteRef = doc(this.firestore, 'trustedPatientInvites', id);
    const inviteSnap = await getDoc(inviteRef);
    if (!inviteSnap.exists()) return;
    const d = inviteSnap.data() as Record<string, unknown>;
    const cg = String(d['caregiverId'] || '');
    const inv = String(d['inviteeUserId'] || '');
    if (cg !== user.uid && inv !== user.uid) {
      throw new Error('You can’t remove this invitation.');
    }
    await deleteDoc(inviteRef);
  }

  /**
   * Deletes a join-code / family access request when the user is caregiver or requester.
   */
  async deletePatientFamilyAccessRequestIfPermitted(requestId: string): Promise<void> {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');
    const id = (requestId || '').trim();
    if (!id) throw new Error('Request is required');
    const ref = doc(this.firestore, 'patientFamilyAccessRequests', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    const d = snap.data() as Record<string, unknown>;
    const cg = String(d['caregiverId'] || '');
    const rq = String(d['requesterUserId'] || '');
    if (cg !== uid && rq !== uid) {
      throw new Error('You can’t remove this request.');
    }
    await deleteDoc(ref);
  }

  private normalizePatientFamilyAccessRequestStatus(v: unknown): PatientFamilyAccessRequestStatus {
    const s = String(v || '').trim().toLowerCase();
    if (s === 'approved' || s === 'rejected' || s === 'pending') return s;
    if (s === 'declined' || s === 'denied') return 'rejected';
    return 'pending';
  }

  private sortPatientFamilyAccessRequestsNewestFirst(rows: PatientFamilyAccessRequest[]): PatientFamilyAccessRequest[] {
    return [...rows].sort((a, b) => {
      const ta = Date.parse(String(a.updatedAt || a.createdAt || '')) || 0;
      const tb = Date.parse(String(b.updatedAt || b.createdAt || '')) || 0;
      return tb - ta;
    });
  }

  private mapPatientFamilyAccessRequestDoc(d: { id: string; data: () => Record<string, unknown> }): PatientFamilyAccessRequest {
    const x = d.data() || {};
    const cgNameRaw = x['caregiverName'];
    const rqPh = x['requesterPhotoUrl'];
    const cgPh = x['caregiverPhotoUrl'];
    const ptPh = x['patientPhotoUrl'];
    return {
      id: d.id,
      caregiverId: String(x['caregiverId'] || ''),
      patientId: String(x['patientId'] || ''),
      requesterUserId: String(x['requesterUserId'] || ''),
      requesterName: x['requesterName'] as string | undefined,
      requesterPhotoUrl:
        typeof rqPh === 'string' && rqPh.trim() ? rqPh.trim() : undefined,
      patientName: x['patientName'] as string | undefined,
      patientPhotoUrl: typeof ptPh === 'string' && ptPh.trim() ? ptPh.trim() : undefined,
      caregiverName: typeof cgNameRaw === 'string' && cgNameRaw.trim() ? cgNameRaw.trim() : undefined,
      caregiverPhotoUrl:
        typeof cgPh === 'string' && cgPh.trim() ? cgPh.trim() : undefined,
      status: this.normalizePatientFamilyAccessRequestStatus(x['status']),
      createdAt: coerceFirestoreIsoDate(x['createdAt']),
      updatedAt: coerceFirestoreIsoDate(x['updatedAt'])
    };
  }

  /** Permanent join code for the selected patient; only returned when the signed-in user owns that patient tree. */
  async getPatientJoinCodeForOwningCaregiverProfile(): Promise<string | null> {
    const authUid = this.getCaregiverId();
    const cgId = this.getPatientDataCaregiverId();
    const patientId = this.getPatientId();
    if (!authUid || !cgId || !patientId) return null;
    if (authUid !== cgId) return null;
    const profile = await this.getUserProfile(authUid);
    if (profile?.role === 'family_member') return null;

    await this.ensurePatientJoinCodeIfAbsent(cgId, patientId);
    const patientRef = doc(this.firestore, 'caregiver', cgId, 'patients', patientId);
    const snap = await getDoc(patientRef);
    if (!snap.exists()) return null;
    const code = (snap.data() as Record<string, unknown>)['patientJoinCode'];
    return typeof code === 'string' && code.trim() ? code.trim() : null;
  }

  private async assignPatientJoinCodeForPatient(caregiverId: string, patientId: string): Promise<string> {
    const patientRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId);
    for (let attempt = 0; attempt < 12; attempt++) {
      const display = buildRandomPatientJoinCodeDisplay();
      const lookupKey = normalizePatientJoinCodeKey(display);
      if (!lookupKey) continue;
      const lookRef = doc(this.firestore, 'patientJoinCodeLookup', lookupKey);
      const existingLook = await getDoc(lookRef);
      if (existingLook.exists()) continue;

      const ts = new Date().toISOString();
      const batch = writeBatch(this.firestore);
      batch.set(
        patientRef,
        this.sanitizeForFirestore({
          patientJoinCode: display,
          patientJoinCodeLookupKey: lookupKey,
          updatedAt: ts
        }),
        { merge: true }
      );
      batch.set(
        lookRef,
        this.sanitizeForFirestore({
          caregiverId,
          patientId,
          displayCode: display,
          createdAt: ts
        })
      );
      try {
        await batch.commit();
        return display;
      } catch {
        /* collision or race; retry */
      }
    }
    throw new Error('Could not generate a unique patient code. Please try again.');
  }

  /** Ensures `patientJoinCode` exists on the patient root document (legacy patients). */
  async ensurePatientJoinCodeIfAbsent(caregiverId: string, patientId: string): Promise<void> {
    const pid = (patientId || '').trim();
    const cg = (caregiverId || '').trim();
    if (!pid || !cg) return;
    const patientRef = doc(this.firestore, 'caregiver', cg, 'patients', pid);
    const snap = await getDoc(patientRef);
    if (!snap.exists()) return;
    const data = snap.data() as Record<string, unknown>;
    const existing = (data['patientJoinCode'] as string | undefined)?.trim();
    if (existing) return;
    await this.assignPatientJoinCodeForPatient(cg, pid);
  }

  /** Request shared access using the patient’s join code (caregiver must approve). Caregivers and trusted family use the same flow. */
  async submitPatientAccessRequestByJoinCode(codeRaw: string): Promise<void> {
    const requester = this.getCurrentUser();
    if (!requester) throw new Error('User not authenticated');
    const profile = await this.getUserProfile(requester.uid);
    const role = profile?.role;
    if (role === 'patient') {
      throw new Error('Patient accounts cannot request shared access with a patient code.');
    }

    const key = normalizePatientJoinCodeKey(codeRaw || '');
    if (!key) throw new Error('Enter a patient code.');

    const lookRef = doc(this.firestore, 'patientJoinCodeLookup', key);
    const lookSnap = await getDoc(lookRef);
    if (!lookSnap.exists()) throw new Error('That patient code was not found. Check the code and try again.');

    const look = lookSnap.data() as Record<string, unknown>;
    const caregiverId = String(look['caregiverId'] || '').trim();
    const patientId = String(look['patientId'] || '').trim();
    if (!caregiverId || !patientId) throw new Error('Invalid patient code record.');

    if (caregiverId === requester.uid) {
      throw new Error('You can’t request access to your own patients with a code.');
    }

    const grantQ = query(
      collection(this.firestore, 'patientAccessGrants'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', patientId),
      where('familyMemberId', '==', requester.uid),
      where('status', '==', 'active'),
      limit(1)
    );
    const grantSnap = await getDocs(grantQ);
    if (!grantSnap.empty) {
      throw new Error('You already have access to this patient.');
    }

    const dupQ = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', patientId),
      where('requesterUserId', '==', requester.uid),
      where('status', '==', 'pending'),
      limit(1)
    );
    const dupSnap = await getDocs(dupQ);
    if (!dupSnap.empty) {
      throw new Error('You already have a pending request for this patient.');
    }

    const pendingInviteQ = query(
      collection(this.firestore, 'trustedPatientInvites'),
      where('caregiverId', '==', caregiverId),
      where('patientId', '==', patientId),
      where('inviteeUserId', '==', requester.uid),
      where('status', '==', 'pending'),
      limit(1)
    );
    const pendingInviteSnap = await getDocs(pendingInviteQ);
    if (!pendingInviteSnap.empty) {
      throw new Error(
        'You already have a pending invitation for this patient. Open Notifications to accept or decline it before sending a request.'
      );
    }

    const requesterName = (
      profile?.name ||
      profile?.firstName ||
      requester.displayName ||
      requester.email ||
      (role === 'family_member' ? 'A family member' : 'A caregiver')
    ).trim();
    const patientName = await this.getSelectedPatientDisplayNameForCaregiverPatient(caregiverId, patientId);
    let caregiverName = '';
    let caregiverPhoto: string | undefined;
    try {
      const cgProf = await this.getUserProfile(caregiverId);
      caregiverName = String(
        (cgProf as { caregiverInfo?: { name?: string } } | null)?.caregiverInfo?.name ||
          cgProf?.name ||
          cgProf?.firstName ||
          ''
      ).trim();
      caregiverPhoto =
        typeof cgProf?.photo === 'string' && cgProf.photo.trim() ? cgProf.photo.trim() : undefined;
    } catch {
      caregiverName = '';
    }
    const requesterPhoto =
      typeof profile?.photo === 'string' && profile.photo.trim() ? profile.photo.trim() : undefined;
    const ts = new Date().toISOString();

    let patientPhoto: string | undefined;
    try {
      const patientRef = doc(this.firestore, 'caregiver', caregiverId, 'patients', patientId);
      const patientSnap = await getDoc(patientRef);
      if (patientSnap.exists()) {
        const ph = (patientSnap.data() as Record<string, unknown>)['photo'];
        if (typeof ph === 'string' && ph.trim()) patientPhoto = ph.trim();
      }
    } catch {
      patientPhoto = undefined;
    }

    await addDoc(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      this.sanitizeForFirestore({
        caregiverId,
        patientId,
        requesterUserId: requester.uid,
        requesterName,
        requesterPhotoUrl: requesterPhoto,
        patientName,
        patientPhotoUrl: patientPhoto,
        caregiverName: caregiverName ? caregiverName : undefined,
        caregiverPhotoUrl: caregiverPhoto,
        status: 'pending',
        createdAt: ts,
        source: 'join_code'
      }) as Record<string, unknown>
    );
  }

  async listPendingPatientFamilyAccessRequestsForCaregiver(): Promise<PatientFamilyAccessRequest[]> {
    if (!(await this.isPrimaryCaregiverAccount())) return [];
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    const qy = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('caregiverId', '==', caregiverId),
      where('status', '==', 'pending'),
      limit(50)
    );
    const snap = await getDocs(qy);
    const rows = snap.docs.map((d) => this.mapPatientFamilyAccessRequestDoc(d));
    return this.sortPatientFamilyAccessRequestsNewestFirst(rows);
  }

  async listPatientFamilyAccessRequestHistoryForCaregiver(limitCount = 40): Promise<PatientFamilyAccessRequest[]> {
    if (!(await this.isPrimaryCaregiverAccount())) return [];
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    // Single-field equality + limit avoids composite-index requirements; sort client-side.
    const fetchCap = Math.min(200, Math.max(80, limitCount * 4));
    const qy = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('caregiverId', '==', caregiverId),
      limit(fetchCap)
    );
    const snap = await getDocs(qy);
    const rows = snap.docs.map((d) => this.mapPatientFamilyAccessRequestDoc(d));
    return this.sortPatientFamilyAccessRequestsNewestFirst(rows).slice(0, limitCount);
  }

  async listMyPatientFamilyAccessRequestsAsRequester(limitCount = 40): Promise<PatientFamilyAccessRequest[]> {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');

    const fetchCap = Math.min(200, Math.max(80, limitCount * 4));
    const qy = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('requesterUserId', '==', uid),
      limit(fetchCap)
    );
    const snap = await getDocs(qy);
    const rows = snap.docs.map((d) => this.mapPatientFamilyAccessRequestDoc(d));
    return this.sortPatientFamilyAccessRequestsNewestFirst(rows).slice(0, limitCount);
  }

  async approvePatientFamilyAccessRequest(requestId: string): Promise<void> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Only the caregiver can approve access requests.');
    }
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    const reqRef = doc(this.firestore, 'patientFamilyAccessRequests', requestId);
    const reqSnap = await getDoc(reqRef);
    if (!reqSnap.exists()) throw new Error('Request not found');
    const d = reqSnap.data() as Record<string, unknown>;
    if (d['caregiverId'] !== caregiverId) throw new Error('You can’t manage this request.');
    if (d['status'] !== 'pending') throw new Error('This request was already handled.');

    const patientId = String(d['patientId'] || '');
    const familyMemberId = String(d['requesterUserId'] || '');
    if (!patientId || !familyMemberId) throw new Error('Invalid request data.');

    const grantId = `${caregiverId}__${patientId}__${familyMemberId}`;
    const ts = new Date().toISOString();
    const batch = writeBatch(this.firestore);
    batch.update(reqRef, { status: 'approved', updatedAt: ts });
    batch.set(doc(this.firestore, 'patientAccessGrants', grantId), {
      caregiverId,
      patientId,
      familyMemberId,
      status: 'active',
      createdAt: ts
    });
    await batch.commit();
  }

  async rejectPatientFamilyAccessRequest(requestId: string): Promise<void> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Only the caregiver can reject access requests.');
    }
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    const reqRef = doc(this.firestore, 'patientFamilyAccessRequests', requestId);
    const reqSnap = await getDoc(reqRef);
    if (!reqSnap.exists()) throw new Error('Request not found');
    const d = reqSnap.data() as Record<string, unknown>;
    if (d['caregiverId'] !== caregiverId) throw new Error('You can’t manage this request.');
    if (d['status'] !== 'pending') return;

    await updateDoc(reqRef, { status: 'rejected', updatedAt: new Date().toISOString() });
  }

  /** Primary caregiver revokes a family member’s active access to one of their patients. */
  async revokePatientAccessGrantAsCaregiver(grantId: string): Promise<void> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Only the primary caregiver can remove access.');
    }
    const caregiverId = this.getCaregiverId();
    if (!caregiverId) throw new Error('User not authenticated');

    const gid = (grantId || '').trim();
    if (!gid) throw new Error('Access grant is required.');

    const grantRef = doc(this.firestore, 'patientAccessGrants', gid);
    const snap = await getDoc(grantRef);
    if (!snap.exists()) throw new Error('Access grant not found.');
    const d = snap.data() as Record<string, unknown>;
    if (d['caregiverId'] !== caregiverId) {
      throw new Error('You can’t remove access for this patient.');
    }
    if (String(d['status'] || '') !== 'active') {
      throw new Error('Access is not active.');
    }
    await deleteDoc(grantRef);
  }

  /** Remove the signed-in user’s active shared access grant (trusted family or another caregiver). Does not change patient records. */
  async revokeMyPatientAccessGrant(caregiverId: string, patientId: string): Promise<void> {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');
    const profile = await this.getUserProfile(uid);
    if (profile?.role === 'patient') {
      throw new Error('Patient accounts cannot remove shared access here.');
    }
    const cg = (caregiverId || '').trim();
    const pid = (patientId || '').trim();
    if (!cg || !pid) throw new Error('Patient is required');

    const grantId = `${cg}__${pid}__${uid}`;
    const grantRef = doc(this.firestore, 'patientAccessGrants', grantId);
    const snap = await getDoc(grantRef);
    if (!snap.exists()) {
      throw new Error('No shared access found for this patient.');
    }
    const d = snap.data() as Record<string, unknown>;
    if (String(d['status'] || '') !== 'active') {
      throw new Error('Shared access is not active.');
    }
    await deleteDoc(grantRef);
  }

  subscribePendingPatientFamilyAccessRequests(onChange: (rows: PatientFamilyAccessRequest[]) => void): Unsubscribe {
    const uid = this.getCaregiverId();
    if (!uid) {
      return () => {};
    }
    return runInInjectionContext(this.injector, () => {
      // Avoid requiring a composite index: (caregiverId,status,createdAt).
      // We'll sort on the client instead.
      const qy = query(
        collection(this.firestore, 'patientFamilyAccessRequests'),
        where('caregiverId', '==', uid),
        where('status', '==', 'pending'),
        limit(50)
      );
      return onSnapshot(
        qy,
        (snap) => {
          const rows = snap.docs.map((d) => this.mapPatientFamilyAccessRequestDoc(d));
          rows.sort((a, b) => (String(b.createdAt || '').localeCompare(String(a.createdAt || ''))));
          onChange(rows);
        },
        (err) => console.warn('subscribePendingPatientFamilyAccessRequests:', err)
      );
    });
  }

  /**
   * Trusted family: live list of join-code requests; optional callback when a row moves to approved/rejected
   * (skips the initial snapshot).
   */
  subscribeMyPatientFamilyAccessRequestsAsRequester(
    onRows: (rows: PatientFamilyAccessRequest[]) => void,
    onOutcome?: (kind: 'approved' | 'rejected') => void
  ): Unsubscribe {
    const uid = this.getCaregiverId();
    if (!uid) {
      return () => {};
    }
    const qy = query(
      collection(this.firestore, 'patientFamilyAccessRequests'),
      where('requesterUserId', '==', uid),
      limit(50)
    );
    let first = true;
    return onSnapshot(
      qy,
      (snap) => {
        const rows = this.sortPatientFamilyAccessRequestsNewestFirst(
          snap.docs.map((d) => this.mapPatientFamilyAccessRequestDoc(d))
        );
        onRows(rows);
        if (first) {
          first = false;
          return;
        }
        for (const ch of snap.docChanges()) {
          if (ch.type !== 'modified') continue;
          const st = String((ch.doc.data() as Record<string, unknown>)['status'] || '');
          if (st === 'approved') onOutcome?.('approved');
          else if (st === 'rejected') onOutcome?.('rejected');
        }
      },
      (err) => console.warn('subscribeMyPatientFamilyAccessRequestsAsRequester:', err)
    );
  }

  /** Get all patients for the current caregiver */
  async getPatients(): Promise<
    Array<{
      id: string;
      name?: string;
      nickname?: string;
      photo?: string;
      age?: number;
      gender?: string;
      dateOfBirth?: string;
      createdAt?: string;
      accessGrantedAt?: string;
      ownerCaregiverId?: string;
    }>
  > {
    const uid = this.getCaregiverId();
    if (!uid) throw new Error('User not authenticated');

    const profile = await this.getUserProfile(uid);
    if (profile?.role === 'family_member') {
      return this.getPatientsForFamilyMember();
    }

    const cgId = uid;

    try {
      const patients: Array<{
        id: string;
        name?: string;
        nickname?: string;
        photo?: string;
        age?: number;
        gender?: string;
        dateOfBirth?: string;
        createdAt?: string;
        ownerCaregiverId?: string;
      }> = [];

      const patientsRef = collection(this.firestore, 'caregiver', cgId, 'patients');
      const patientsSnapshot = await getDocs(patientsRef);

      for (const patientDoc of patientsSnapshot.docs) {
        const patientId = patientDoc.id;
        const patientDocData = patientDoc.data() as Record<string, unknown>;
        const row = await this.loadPatientSummaryUnderCaregiver(cgId, patientId, patientDocData);
        patients.push(row);
      }

      const ownPatientInfoRef = doc(this.firestore, 'caregiver', cgId, 'patients', cgId, 'patientInfo', 'details');
      const ownPatientInfoSnap = await getDoc(ownPatientInfoRef);

      if (ownPatientInfoSnap.exists() && !patients.find((p) => p.id === cgId)) {
        const info = ownPatientInfoSnap.data();
        const caregiverDoc = await getDoc(doc(this.firestore, 'caregiver', cgId));
        const cgData = caregiverDoc.exists() ? caregiverDoc.data() : {};
        const firstName = info['firstName'] || cgData['firstName'] || '';
        const lastName = info['lastName'] || cgData['lastName'] || '';
        const dateOfBirth = info['dateOfBirth'] || cgData['dateOfBirth'] || null;

        patients.push({
          id: cgId,
          name: formatFullName(String(lastName), String(firstName)) || info['name'] || cgData['name'],
          dateOfBirth: dateOfBirth || undefined,
          age: calculateAge(dateOfBirth) ?? info['age'],
          gender: info['sex'] || info['gender'],
          photo: info['photo'] || cgData['photo'],
          createdAt: cgData['createdAt'],
          nickname: readNickname(info as Record<string, unknown>, cgData as Record<string, unknown>),
          ownerCaregiverId: cgId
        });
      }

      void Promise.all(patients.map((p) => this.ensurePatientJoinCodeIfAbsent(cgId, p.id))).catch((e) =>
        console.warn('ensurePatientJoinCodeIfAbsent:', e)
      );

      const fromGrants = await this.loadPatientsFromActiveAccessGrantsForUid(cgId);
      return this.sortPatientsForAllRoster(
        this.mergeOwnPatientsWithCrossCaregiverGrantPatients(patients, fromGrants, cgId),
        cgId
      );
    } catch (error) {
      console.error('Error getting patients:', error);
      throw error;
    }
  }

  /** Add a new patient to the caregiver's patients collection */
  async addPatient(patientData: {
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    gender?: string;
    nickname: string;
    medicalId?: string;
    notes?: string;
    photo?: string;
  }): Promise<string> {
    if (!(await this.isPrimaryCaregiverAccount())) {
      throw new Error('Trusted family accounts cannot create new patient profiles.');
    }
    const cgId = this.getCaregiverId();
    if (!cgId) throw new Error('User not authenticated');

    try {
      const firstName = (patientData.firstName || '').trim();
      const lastName = (patientData.lastName || '').trim();
      const dateOfBirth = (patientData.dateOfBirth || '').trim();
      if (!firstName || !lastName || !dateOfBirth) {
        throw new Error('Patient first name, last name, and birthday are required');
      }
      const nickname = (patientData.nickname || '').trim();
      if (!nickname) {
        throw new Error('Display name is required');
      }
      const displayName = `${lastName}, ${firstName}`;

      // Generate a unique patient ID
      const patientId = `patient_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      
      // Create patient document (can be empty, just to establish the path)
      const patientRef = doc(this.firestore, 'caregiver', cgId, 'patients', patientId);
      await setDoc(patientRef, {
        createdAt: new Date().toISOString(),
        createdBy: cgId,
        firstName,
        lastName,
        name: displayName,
        dateOfBirth,
        sex: patientData.gender || null,
        nickname,
        updatedAt: new Date().toISOString()
      });

      // Create patientInfo document
      const patientInfoRef = doc(this.firestore, 'caregiver', cgId, 'patients', patientId, 'patientInfo', 'details');
      await setDoc(patientInfoRef, this.sanitizeForFirestore({
        firstName,
        lastName,
        name: displayName,
        dateOfBirth,
        age: null,
        sex: patientData.gender || null,
        nickname,
        medicalId: patientData.medicalId || null,
        notes: patientData.notes || null,
        photo: patientData.photo || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }));

      // Initialize userProgress for the patient (with correct caregiver ID)
      await this.initializeUserProgress(patientId, cgId);

      await this.assignPatientJoinCodeForPatient(cgId, patientId);

      return patientId;
    } catch (error) {
      console.error('Error adding patient:', error);
      throw error;
    }
  }

  /**
   * Display name for the selected patient (nickname preferred, then formatted name),
   * aligned with Patients dashboard. Use for caregiver flows where `selectedPatientId` is set.
   */
  async getSelectedPatientDisplayName(): Promise<string> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId();
    if (!cgId || !pid) {
      return readPatientDetailsDisplayNameFromLocalStorage() || 'there';
    }
    try {
      const patientInfoRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'patientInfo', 'details');
      const patientInfoSnap = await getDoc(patientInfoRef);
      const patientRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid);
      const patientSnap = await getDoc(patientRef);
      const patientDocData = patientSnap.exists() ? patientSnap.data() : {};
      const root = patientDocData as Record<string, unknown>;

      if (patientInfoSnap.exists()) {
        const info = patientInfoSnap.data() as Record<string, unknown>;
        const nick = readNickname(info, root);
        if (nick) return nick;
        const firstName = String(info['firstName'] || root['firstName'] || '');
        const lastName = String(info['lastName'] || root['lastName'] || '');
        const formatted = formatFullName(lastName, firstName);
        if (formatted) return formatted;
        const name = String(info['name'] || root['name'] || '').trim();
        if (name) return name;
      } else if (patientSnap.exists()) {
        const nick = readNickname(undefined, root);
        if (nick) return nick;
        const name = String(root['name'] || '').trim();
        if (name) return name;
      }
    } catch (e) {
      console.warn('getSelectedPatientDisplayName:', e);
    }
    const cached = readPatientDetailsDisplayNameFromLocalStorage();
    if (cached) return cached;
    return 'there';
  }

  /** Subscribe to patients list changes */
  subscribeToPatients(
    onChange: (
      patients: Array<{
        id: string;
        name?: string;
        nickname?: string;
        photo?: string;
        age?: number;
        gender?: string;
        dateOfBirth?: string;
        ownerCaregiverId?: string;
      }>
    ) => void
  ): Unsubscribe {
    const uid = this.getCaregiverId();
    if (!uid) {
      console.warn('subscribeToPatients: no auth available');
      return () => {};
    }

    let innerUnsub: Unsubscribe | null = null;
    let cancelled = false;

    void this.getUserProfile(uid).then((profile) => {
      if (cancelled) return;

      if (profile?.role === 'family_member') {
        const qy = query(
          collection(this.firestore, 'patientAccessGrants'),
          where('familyMemberId', '==', uid),
          where('status', '==', 'active')
        );
        innerUnsub = onSnapshot(qy, async () => {
          try {
            onChange(
              this.sortPatientsForAllRoster(await this.getPatientsForFamilyMember(), uid)
            );
          } catch (e) {
            console.warn('subscribeToPatients (family):', e);
          }
        });
        return;
      }

      const cgId = uid;
      const patientsRef = collection(this.firestore, 'caregiver', cgId, 'patients');

      const buildOwnPatientsFromSnapshot = async (snapshot: QuerySnapshot<DocumentData>) => {
        const patients: Array<{
          id: string;
          name?: string;
          nickname?: string;
          photo?: string;
          age?: number;
          gender?: string;
          dateOfBirth?: string;
          ownerCaregiverId?: string;
        }> = [];

        for (const patientDoc of snapshot.docs) {
          const patientId = patientDoc.id;
          const patientDocData = patientDoc.data() as Record<string, unknown>;
          try {
            const row = await this.loadPatientSummaryUnderCaregiver(cgId, patientId, patientDocData);
            patients.push(row);
          } catch (err) {
            console.warn(`Error loading patient ${patientId}:`, err);
          }
        }

        try {
          const ownPatientInfoRef = doc(this.firestore, 'caregiver', cgId, 'patients', cgId, 'patientInfo', 'details');
          const ownPatientInfoSnap = await getDoc(ownPatientInfoRef);

          if (ownPatientInfoSnap.exists() && !patients.find((p) => p.id === cgId)) {
            const info = ownPatientInfoSnap.data();
            const caregiverDoc = await getDoc(doc(this.firestore, 'caregiver', cgId));
            const cgData = caregiverDoc.exists() ? caregiverDoc.data() : {};
            const firstName = info['firstName'] || cgData['firstName'] || '';
            const lastName = info['lastName'] || cgData['lastName'] || '';
            const dateOfBirth = info['dateOfBirth'] || cgData['dateOfBirth'] || null;
            patients.push({
              id: cgId,
              name: formatFullName(String(lastName), String(firstName)) || info['name'] || cgData['name'],
              dateOfBirth: dateOfBirth || undefined,
              age: calculateAge(dateOfBirth) ?? info['age'],
              gender: info['sex'] || info['gender'],
              photo: info['photo'] || cgData['photo'],
              nickname: readNickname(info as Record<string, unknown>, cgData as Record<string, unknown>),
              ownerCaregiverId: cgId
            });
          }
        } catch (err) {
          console.warn('Error checking own patientInfo:', err);
        }

        return patients;
      };

      let lastOwnSnap: QuerySnapshot<DocumentData> | null = null;
      let grantsUnsub: Unsubscribe | null = null;

      const emitMerged = async () => {
        if (cancelled || !lastOwnSnap) return;
        try {
          const own = await buildOwnPatientsFromSnapshot(lastOwnSnap);
          const fromGrants = await this.loadPatientsFromActiveAccessGrantsForUid(cgId);
          onChange(
            this.sortPatientsForAllRoster(
              this.mergeOwnPatientsWithCrossCaregiverGrantPatients(own, fromGrants, cgId),
              cgId
            )
          );
        } catch (e) {
          console.warn('subscribeToPatients (caregiver):', e);
        }
      };

      const patientsUnsub = onSnapshot(patientsRef, (snap) => {
        lastOwnSnap = snap;
        void emitMerged();
      });

      const grantsQy = query(
        collection(this.firestore, 'patientAccessGrants'),
        where('familyMemberId', '==', uid),
        where('status', '==', 'active')
      );
      grantsUnsub = onSnapshot(grantsQy, () => {
        void emitMerged();
      });

      innerUnsub = () => {
        try {
          patientsUnsub();
        } catch {
          /* ignore */
        }
        try {
          grantsUnsub?.();
        } catch {
          /* ignore */
        }
      };
    });

    return () => {
      cancelled = true;
      try {
        innerUnsub?.();
      } catch {
        /* ignore */
      }
    };
  }

  /**
   * Resize/compress a patient profile image before upload. Call this **before** showing a “Saving…”
   * loader so heavy canvas work does not block the UI thread (which prevents the spinner from
   * painting and can stall timeouts).
   */
  async preparePatientProfilePhotoDataUrl(dataUrl: string): Promise<string> {
    if (typeof document === 'undefined' || !dataUrl.startsWith('data:image/')) {
      return dataUrl;
    }
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    const maxCharsBeforeResample = 180000;
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Invalid image'));
        el.src = dataUrl;
      });
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      const maxDim = 1280;
      const needsResize = w > maxDim || h > maxDim;
      const needsShrinkBySize = dataUrl.length >= maxCharsBeforeResample;
      if (!needsResize && !needsShrinkBySize) {
        return dataUrl;
      }
      if (needsResize) {
        const ratio = w / h;
        if (w >= h) {
          w = maxDim;
          h = Math.round(maxDim / ratio);
        } else {
          h = maxDim;
          w = Math.round(maxDim * ratio);
        }
      }
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, w);
      canvas.height = Math.max(1, h);
      const ctx = canvas.getContext('2d');
      if (!ctx) return dataUrl;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.82) || dataUrl;
    } catch {
      return dataUrl;
    }
  }

  /**
   * Save patient profile photo — same pipeline as Memory Recall / flashcards:
   * compress to a Firestore-safe data URL on patient details + patient root (no Storage / Cloudinary).
   *
   * @param ownerCaregiverIdOverride Firestore caregiver UID that owns this patient when localStorage scope may be stale.
   */
  async updatePatientProfilePhoto(
    patientId: string,
    imageDataUrl: string,
    ownerCaregiverIdOverride?: string | null
  ): Promise<string> {
    const fromLs = this.getPatientDataCaregiverId();
    const cgId = (ownerCaregiverIdOverride && String(ownerCaregiverIdOverride).trim()) || fromLs;
    if (!cgId) throw new Error('User not authenticated');
    const pid = (patientId || '').trim();
    if (!pid) throw new Error('Patient is required');

    const { prepareImageDataUrlForFirebase } = await import('../utils/firebase-image-prep');
    const prepared = await prepareImageDataUrlForFirebase(imageDataUrl.trim());
    if (!prepared.startsWith('data:image/') || prepared.length < 50) {
      throw new Error('Could not prepare the image. Please try another JPG or PNG under 5 MB.');
    }

    const ts = new Date().toISOString();

    const patientDetailsRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'patientInfo', 'details');
    const patientRootRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid);
    await this.limitPromiseTime(
      Promise.all([
        setDoc(
          patientDetailsRef,
          this.sanitizeForFirestore({ photo: prepared, updatedAt: ts }),
          { merge: true }
        ),
        setDoc(patientRootRef, this.sanitizeForFirestore({ photo: prepared, updatedAt: ts }), { merge: true })
      ]),
      60000,
      'Saving patient photo'
    );

    return prepared;
  }

  /** Remove stored patient profile photo (photo is optional). */
  async clearPatientProfilePhoto(patientId?: string): Promise<void> {
    const cgId = this.getPatientDataCaregiverId();
    const pid = this.getPatientId(patientId);
    if (!cgId || !pid) throw new Error('User not authenticated');

    const ts = new Date().toISOString();
    const patch = { photo: deleteField(), updatedAt: ts };

    const patientDetailsRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'patientInfo', 'details');
    const patientRootRef = doc(this.firestore, 'caregiver', cgId, 'patients', pid);

    await setDoc(patientDetailsRef, patch, { merge: true });
    await setDoc(patientRootRef, patch, { merge: true });
  }

  /** Delete a patient and all their data */
  private async deleteFirestoreCollectionDocs(colRef: ReturnType<typeof collection>): Promise<void> {
    const snap = await getDocs(colRef);
    if (!snap.docs.length) return;
    const batch = writeBatch(this.firestore);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }

  /** Remove all Firestore + Cloudinary data for one patient before deleting the patient doc. */
  private async purgePatientStoredData(caregiverId: string, patientId: string): Promise<void> {
    const cgId = caregiverId;
    const pid = patientId;
    const flashcardCategories = [
      'people',
      'places',
      'objects',
      'custom-category',
      'photo-memories',
      'videoMemories',
    ];

    const prevCg = localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
    const prevPid = localStorage.getItem('selectedPatientId');
    try {
      localStorage.setItem(PATIENT_OWNER_CAREGIVER_LS_KEY, cgId);
      localStorage.setItem('selectedPatientId', pid);

      const videoSnap = await getDocs(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'videoMemories', 'cards')
      );
      for (const vDoc of videoSnap.docs) {
        const data = vDoc.data() as Record<string, unknown>;
        const publicId = String(data['cloudinaryPublicId'] || '').trim();
        if (publicId) {
          await this.cloudinaryService.deleteVideo(publicId).catch(() => false);
        }
        await deleteDoc(vDoc.ref).catch(() => {});
      }

      for (const cat of flashcardCategories) {
        if (cat === 'videoMemories') continue;
        await this.deleteFlashcardsByCategory(cat, pid).catch((e) => {
          console.warn(`purgePatientStoredData: ${cat}`, e);
        });
      }

      await this.deleteFirestoreCollectionDocs(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'memoryRecallPictures')
      );

      await this.deleteFirestoreCollectionDocs(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats', 'gameSessions')
      );

      const actsSnap = await getDocs(
        collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities')
      );
      for (const act of actsSnap.docs) {
        await this.deleteFirestoreCollectionDocs(
          collection(this.firestore, 'caregiver', cgId, 'patients', pid, 'activities', act.id, 'progress')
        );
        await deleteDoc(act.ref).catch(() => {});
      }

      await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'stats')).catch(() => {});
      await deleteDoc(doc(this.firestore, 'caregiver', cgId, 'patients', pid, 'userProgress', 'progress')).catch(() => {});
    } finally {
      if (prevCg) localStorage.setItem(PATIENT_OWNER_CAREGIVER_LS_KEY, prevCg);
      else localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
      if (prevPid) localStorage.setItem('selectedPatientId', prevPid);
      else localStorage.removeItem('selectedPatientId');
    }
  }

  async deletePatient(patientId: string): Promise<void> {
    const selfId = this.getCaregiverId();
    if (!selfId) throw new Error('User not authenticated');
    const profile = await this.getUserProfile();
    if (profile?.role === 'family_member') {
      throw new Error('Trusted family accounts cannot delete a patient record.');
    }
    const cgId = selfId;

    try {
      const patientRefPre = doc(this.firestore, 'caregiver', cgId, 'patients', patientId);
      const patientSnapPre = await getDoc(patientRefPre);
      if (patientSnapPre.exists()) {
        const pd = patientSnapPre.data() as Record<string, unknown>;
        const lk = (pd['patientJoinCodeLookupKey'] as string | undefined)?.trim();
        if (lk) {
          await deleteDoc(doc(this.firestore, 'patientJoinCodeLookup', lk)).catch(() => {});
        } else {
          const code = (pd['patientJoinCode'] as string | undefined)?.trim();
          if (code) {
            const derived = normalizePatientJoinCodeKey(code);
            if (derived) {
              await deleteDoc(doc(this.firestore, 'patientJoinCodeLookup', derived)).catch(() => {});
            }
          }
        }
      }

      await this.purgePatientStoredData(cgId, patientId);

      const patientInfoRef = doc(this.firestore, 'caregiver', cgId, 'patients', patientId, 'patientInfo', 'details');
      await deleteDoc(patientInfoRef).catch(() => {});

      const patientRef = doc(this.firestore, 'caregiver', cgId, 'patients', patientId);
      await deleteDoc(patientRef);

      const selectedPatientId = localStorage.getItem('selectedPatientId');
      if (selectedPatientId === patientId) {
        localStorage.removeItem('selectedPatientId');
        localStorage.removeItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
      }
    } catch (error) {
      console.error('Error deleting patient:', error);
      throw error;
    }
  }
}