/**
 * Option A: disable Firebase Email enumeration protection for project alala-4e814.
 * After this, client updateEmail() works after password reauth (no verification email).
 *
 * Run once (from repo root):
 *   cd functions
 *   node scripts/disable-email-enumeration.js
 *
 * Requires Google credentials with Firebase Admin / Identity Platform config permission:
 *   - gcloud auth application-default login
 *   - OR set GOOGLE_APPLICATION_CREDENTIALS to a service account JSON key
 */
const { initializeApp, applicationDefault, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

const PROJECT_ID = 'alala-4e814';

async function main() {
  if (!getApps().length) {
    initializeApp({
      credential: applicationDefault(),
      projectId: PROJECT_ID,
    });
  }

  const auth = getAuth();
  const before = await auth.projectConfigManager().getProjectConfig();
  const wasOn = !!before?.emailPrivacyConfig?.enableImprovedEmailPrivacy;

  const updated = await auth.projectConfigManager().updateProjectConfig({
    emailPrivacyConfig: {
      enableImprovedEmailPrivacy: false,
    },
  });

  const nowOff = !updated?.emailPrivacyConfig?.enableImprovedEmailPrivacy;
  console.log(`Project: ${PROJECT_ID}`);
  console.log(`Email enumeration protection was: ${wasOn ? 'ON' : 'OFF'}`);
  console.log(`Email enumeration protection now: ${nowOff ? 'OFF (OK)' : 'still ON — check permissions'}`);
  if (!nowOff) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('Failed to update project config.');
  console.error(e?.message || e);
  console.error('');
  console.error('Manual fallback (30 seconds):');
  console.error(
    `  https://console.firebase.google.com/project/${PROJECT_ID}/authentication/settings`
  );
  console.error('  → Settings → turn OFF "Email enumeration protection" → Save');
  console.error('');
  console.error('Then run: gcloud auth application-default login');
  console.error('Or set GOOGLE_APPLICATION_CREDENTIALS to your Firebase Admin SDK key.');
  process.exitCode = 1;
});
