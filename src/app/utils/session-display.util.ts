import { normalizeMemoryFlipMode, normalizeSessionCategory } from './game-category-stats';

/** Readable title for Recent Sessions / lists (not raw `category` slug). */
export function getGameSessionListLabel(session: any): string {
  const c = normalizeSessionCategory(session);
  if (c === 'memory-recall-challenge' || c === 'memory-recall') {
    const mode = String(session?.memoryRecallMode ?? 'quick').toLowerCase();
    return mode === 'personal' ? 'Memory recall · Personal recall' : 'Memory recall · Quick recall';
  }
  if (c === 'memory-flip') {
    const mode = normalizeMemoryFlipMode(session);
    return mode === 'my-photos' ? 'Memory flip · My photos' : 'Memory flip · Classic';
  }
  if (c === 'guess-the-silhouettes' || c === 'guess-the-silhouette') return 'Guess the silhouettes';
  if (c === 'people' || c === 'name-that-memory-people') return 'Name that memory — People';
  if (c === 'places' || c === 'name-that-memory-places') return 'Name that memory — Places';
  if (c === 'objects' || c === 'name-that-memory-objects') return 'Name that memory — Objects';
  if (c === 'category-match' || c === 'categorymatch') return 'Category match';
  const raw = (session?.category || '').toString().trim();
  if (!raw) return 'Unknown';
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}
