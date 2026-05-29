export const ACCOUNT_SESSION_CLEARED_EVENT = 'alala-account-session-cleared';
export const ACCOUNT_SESSION_CHANGED_EVENT = 'alala-account-session-changed';
/** Full reset of notifications sheet state (tab, caches, loading flags) without changing Firebase uid. */
export const NOTIFICATION_UI_RESET_EVENT = 'alala-notification-ui-reset';
/** Caregiver cancelled an invite from Settings — refresh notification History tab. */
export const NOTIFICATION_HISTORY_REFRESH_EVENT = 'alala-notification-history-refresh';

/** Remove patient/access/session keys so the next login cannot show stale data. */
export function clearAccountSessionLocalState(): void {
  const keysToRemove: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (
        k === 'userLoggedIn' ||
        k === 'userEmail' ||
        k === 'userId' ||
        k === 'userData' ||
        k === 'selectedPatientId' ||
        k === 'patientDetails' ||
        k === 'patientMode' ||
        k === 'patientOwnerCaregiverId' ||
        k === 'gameSessions' ||
        k.startsWith('gameSessions:') ||
        k === 'peopleCards' ||
        k === 'placesCards' ||
        k === 'objectsCards' ||
        k.startsWith('peopleCards_') ||
        k.startsWith('placesCards_') ||
        k.startsWith('objectsCards_') ||
        k.startsWith('alala_cards_') ||
        k.startsWith('alala_custom_categories_v1') ||
        k.startsWith('Cards_')
      ) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    /* ignore */
  }
}

export function notifyAccountSessionCleared(): void {
  try {
    window.dispatchEvent(new CustomEvent(ACCOUNT_SESSION_CLEARED_EVENT));
  } catch {
    /* ignore */
  }
}

/** True when local session flags indicate a signed-in caregiver/patient session. */
export function isAppSessionLoggedIn(): boolean {
  try {
    return localStorage.getItem('userLoggedIn') === 'true' && !!(localStorage.getItem('userId') || '').trim();
  } catch {
    return false;
  }
}

export function notifyAccountSessionChanged(uid: string): void {
  try {
    window.dispatchEvent(new CustomEvent(ACCOUNT_SESSION_CHANGED_EVENT, { detail: { uid } }));
  } catch {
    /* ignore */
  }
}

export function notifyNotificationUiReset(): void {
  try {
    window.dispatchEvent(new CustomEvent(NOTIFICATION_UI_RESET_EVENT));
  } catch {
    /* ignore */
  }
}
