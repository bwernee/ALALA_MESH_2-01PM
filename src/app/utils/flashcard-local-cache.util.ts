import { safeSetLocalStorageItem } from './safe-local-storage.util';

/** Keep flashcard list caches small: never store base64 audio in localStorage. */

export interface FlashcardCacheRow {
  id?: string;
  label?: string;
  image?: string | null;
  audio?: string | null;
  audioPath?: string | null;
  duration?: number;
}

function isInlineDataUrl(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.startsWith('data:');
}

/** Max base64 image size we keep in localStorage per card (Android instant grid display). */
const MAX_CACHED_IMAGE_BYTES = 900_000;

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return dataUrl.length;
  const b64 = dataUrl.slice(comma + 1).trim();
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** Strip huge base64 audio from cache rows; keep images under size cap for immediate Android render. */
export function toLightweightFlashcardCacheRow<T extends FlashcardCacheRow>(card: T): T {
  const out = { ...card } as T;
  if (isInlineDataUrl(out.audio)) {
    delete (out as FlashcardCacheRow).audio;
  }
  // Keep audioPath even when inline audio is stripped — it points at the filesystem copy.
  if (!(out as FlashcardCacheRow).audioPath && typeof out.audio === 'string') {
    const m = out.audio.match(
      /((?:aud_|voice_recording_)[^/?#]+\.(m4a|mp3|wav|ogg|webm|aac|mp4))/i
    );
    if (m) (out as FlashcardCacheRow).audioPath = m[1];
  }
  if (isInlineDataUrl(out.image) && out.image) {
    const bytes = estimateDataUrlBytes(out.image);
    if (bytes > MAX_CACHED_IMAGE_BYTES) {
      delete (out as FlashcardCacheRow).image;
    }
  }
  return out;
}

export type BuiltinCardsPrefix = 'peopleCards' | 'placesCards' | 'objectsCards';

/** Scoped localStorage key (matches People / Places / Objects pages). */
export function builtinFlashcardStorageKey(
  prefix: BuiltinCardsPrefix,
  uid: string,
  patientId?: string | null
): string {
  const pid = (patientId || uid).trim() || uid;
  return `${prefix}_${uid}_${pid}`;
}

export function builtinFlashcardLegacyStorageKey(prefix: BuiltinCardsPrefix, uid: string): string {
  return `${prefix}_${uid}`;
}

/** Remove a card from scoped + legacy builtin caches. */
export function removeBuiltinFlashcardFromLocalStorage(
  prefix: BuiltinCardsPrefix,
  uid: string,
  cardId: string,
  patientId?: string | null
): void {
  const keys = [
    builtinFlashcardStorageKey(prefix, uid, patientId),
    builtinFlashcardLegacyStorageKey(prefix, uid),
  ];
  for (const key of keys) {
    try {
      const existing = JSON.parse(localStorage.getItem(key) || '[]') as FlashcardCacheRow[];
      const updated = existing.filter((item) => item.id !== cardId);
      if (updated.length !== existing.length) {
        trySaveFlashcardListToLocalStorage(key, updated as FlashcardCacheRow[], 0);
      }
    } catch {
      /* ignore */
    }
  }
}

export function trySaveFlashcardListToLocalStorage<T extends FlashcardCacheRow>(
  key: string,
  cards: T[],
  minKeep = 1
): void {
  let copy = cards.map((c) => toLightweightFlashcardCacheRow(c));
  while (copy.length >= minKeep) {
    if (safeSetLocalStorageItem(key, JSON.stringify(copy))) {
      return;
    }
    {
      const remove = Math.min(3, copy.length - minKeep);
      if (remove <= 0) break;
      copy = copy.slice(0, copy.length - remove);
      if (copy.length < minKeep) break;
    }
  }
  const keepNewest =
    copy.length >= minKeep ? copy.slice(0, minKeep) : cards.slice(0, minKeep).map(toLightweightFlashcardCacheRow);
  if (!safeSetLocalStorageItem(key, JSON.stringify(keepNewest))) {
    console.warn('flashcard localStorage cache save failed (quota):', key);
  }
}
