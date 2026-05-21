/** Synthetic email domain for accounts created with phone-only signup (Firebase requires an email). */
export const SIGNUP_AUTH_EMAIL_DOMAIN = 'signup.alala.app';

export function isSyntheticAuthEmail(email: string): boolean {
  const t = (email || '').trim().toLowerCase();
  return !!t && t.endsWith(`@${SIGNUP_AUTH_EMAIL_DOMAIN}`);
}

export function contactNumberToAuthEmail(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  return digits ? `p${digits}@${SIGNUP_AUTH_EMAIL_DOMAIN}` : '';
}

/** If input has @, use as email; otherwise treat as contact number and map to synthetic email. */
export function resolveAuthEmailOrPhone(input: string): string {
  const t = (input || '').trim();
  if (!t) return '';
  if (t.includes('@')) return t;
  return contactNumberToAuthEmail(t);
}
