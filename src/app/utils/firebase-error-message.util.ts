import { FirebaseError } from 'firebase/app';

const GENERIC_SAVE =
  'Could not save your changes. Check your connection and try again.';

const LOGIN_EMAIL_BLOCKED =
  'Your name and contact details were saved, but your sign-in email could not be updated. ' +
  'Turn off Email enumeration protection in Firebase Console → Authentication → Settings, then try again. ' +
  'If that does not help, deploy the updateLoginEmailDirect Cloud Function for this project.';

/** Never show raw Firebase/internal codes in modals. */
export function userFacingFirebaseError(err: unknown, fallback = GENERIC_SAVE): string {
  if (!err) return fallback;

  if (err instanceof Error && err.message?.trim()) {
    const fromError = normalizeMessage(err.message, err);
    if (fromError) return fromError;
  }

  if (typeof err === 'object' && err !== null) {
    const fe = err as FirebaseError & { details?: unknown };
    const fromFirebase = normalizeMessage(String(fe.message || ''), fe);
    if (fromFirebase) return fromFirebase;

    const code = String(fe.code || '');
    if (code) {
      const mapped = mapAuthOrFunctionsCode(code, fe);
      if (mapped) return mapped;
    }
  }

  return fallback;
}

function normalizeMessage(message: string, err: unknown): string | null {
  const msg = (message || '').trim();
  if (!msg) return null;

  const lower = msg.toLowerCase();
  if (lower === 'internal' || lower === 'internal error') return null;
  if (lower.startsWith('functions/')) return mapAuthOrFunctionsCode(msg, err) || null;
  if (/^auth\//.test(msg)) return mapAuthOrFunctionsCode(msg, err) || null;

  if (lower.includes('network') || lower.includes('offline') || lower.includes('failed to fetch')) {
    return 'Network error. Check your connection and try again.';
  }
  if (lower.includes('permission-denied') || lower.includes('permission denied')) {
    return 'You do not have permission to do that.';
  }

  return msg;
}

function mapAuthOrFunctionsCode(code: string, err: unknown): string | null {
  const c = code.toLowerCase();
  const fe = err as { message?: string };

  switch (c) {
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Current password is incorrect.';
    case 'auth/email-already-in-use':
    case 'functions/already-exists':
      return 'That email is already used by another account.';
    case 'auth/invalid-email':
    case 'functions/invalid-argument':
      return fe.message && !isOpaqueFunctionsMessage(fe.message)
        ? fe.message
        : 'Enter a valid email address.';
    case 'auth/operation-not-allowed':
      return LOGIN_EMAIL_BLOCKED;
    case 'auth/requires-recent-login':
      return 'For security, sign out, sign in again, then retry.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'functions/not-found':
    case 'functions/unavailable':
      return LOGIN_EMAIL_BLOCKED;
    case 'functions/internal':
    case 'functions/unknown':
      return LOGIN_EMAIL_BLOCKED;
    case 'functions/failed-precondition':
      return fe.message && !isOpaqueFunctionsMessage(fe.message)
        ? fe.message
        : LOGIN_EMAIL_BLOCKED;
    case 'functions/unauthenticated':
      return 'Your session expired. Sign in again and retry.';
    default:
      return null;
  }
}

function isOpaqueFunctionsMessage(message: string): boolean {
  const m = (message || '').trim().toLowerCase();
  return !m || m === 'internal' || m.startsWith('functions/');
}
