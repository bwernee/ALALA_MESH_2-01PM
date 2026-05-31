/** Routes patients may open while Patient Mode is on (from Home tiles and games). */
const PATIENT_MODE_ALLOWED: (string | RegExp)[] = [
  '/home',
  '/brain-games',
  /^\/brain-game-category\//,
  '/memory-categories',
  '/people',
  '/places',
  '/objects',
  /^\/category\//,
  '/media-albums',
  '/photo-memories',
  '/video-memories',
  '/memory-recall',
  '/memory-recall-personal',
  '/memory-recall-challenge',
  '/memory-flip',
  '/memory-flip-play',
  '/name-that-memory',
  '/category-match',
  '/guess-the-silhouettes',
  '/memory-matching',
  '/color-sequence',
  '/word-association',
  '/mini-games',
];

/** Always reachable (auth / onboarding). */
const PATIENT_MODE_AUTH_PREFIXES = ['/', '/login', '/signup', '/patient-details'];

export function normalizePatientModePath(url: string): string {
  const path = (url || '').split('?')[0].split('#')[0].trim();
  if (!path || path === '/') return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

export function isPatientModeRouteAllowed(url: string): boolean {
  const path = normalizePatientModePath(url);
  if (PATIENT_MODE_AUTH_PREFIXES.some((p) => path === p || (p !== '/' && path.startsWith(p)))) {
    return true;
  }
  return PATIENT_MODE_ALLOWED.some((rule) =>
    typeof rule === 'string' ? path === rule : rule.test(path)
  );
}
