const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

initializeApp();

/**
 * Updates the signed-in user's login email immediately (no verification email).
 * Callable only when the client is already authenticated (after password reauth in app).
 */
exports.updateLoginEmailDirect = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'You must be signed in.');
  }

  const newEmail = String(request.data?.newEmail || '')
    .trim()
    .toLowerCase();
  if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    throw new HttpsError('invalid-argument', 'Enter a valid email address.');
  }

  try {
    await getAuth().updateUser(request.auth.uid, {
      email: newEmail,
      emailVerified: true,
    });
    return { email: newEmail };
  } catch (e) {
    const code = String(e?.code || e?.errorInfo?.code || '');
    const detail = String(e?.message || e?.errorInfo?.message || '').trim();
    if (code === 'auth/email-already-exists') {
      throw new HttpsError('already-exists', 'That email is already used by another account.');
    }
    if (code === 'auth/invalid-email') {
      throw new HttpsError('invalid-argument', 'That email address is not valid.');
    }
    if (code === 'auth/user-not-found') {
      throw new HttpsError('not-found', 'Account not found. Sign out and sign in again.');
    }
    // Do not use HttpsError('internal') — production clients only see the word "internal".
    throw new HttpsError(
      'failed-precondition',
      detail || 'Could not update login email. Check Firebase Authentication settings.'
    );
  }
});
