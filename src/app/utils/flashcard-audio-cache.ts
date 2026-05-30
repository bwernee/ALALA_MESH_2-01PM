/** Per-card audio cache (IndexedDB) so playback works after Capacitor URL/session changes. */

import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { normalizeFlashcardAudioDataUrl } from './flashcard-audio.util';

const DB_NAME = 'alala_flashcard_audio_v1';

const FS_BASE64 = ((): string => {
  try {
    const enc = Encoding as unknown as { BASE64?: string };
    if (enc?.BASE64) return enc.BASE64;
  } catch {
    /* noop */
  }
  return 'base64';
})();

function extToCacheMime(ext: string): string {
  switch ((ext || '').toLowerCase()) {
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'webm':
      return 'audio/webm';
    case 'mp3':
      return 'audio/mpeg';
    case 'aac':
      return 'audio/aac';
    default:
      return 'audio/mp4';
  }
}
const STORE = 'clips';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('indexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'cardId' });
      }
    };
  });
}

async function blobToAudioDataUrl(blob: Blob): Promise<string | null> {
  if (!blob.size) return null;
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => {
      const result = fr.result;
      if (typeof result !== 'string' || !result.startsWith('data:')) {
        resolve(null);
        return;
      }
      resolve(normalizeFlashcardAudioDataUrl(result));
    };
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(blob);
  });
}

/** Cache playable audio for a card (data URL or blob URL) so playback survives app restarts. */
export async function cacheFlashcardAudioForCard(cardId: string, src: string | null | undefined): Promise<void> {
  if (!cardId || !src) return;
  const trimmed = src.trim();
  if (trimmed.startsWith('data:')) {
    await putFlashcardAudioCache(cardId, trimmed);
    return;
  }
  if (trimmed.startsWith('blob:')) {
    try {
      const blob = await fetch(trimmed).then((r) => r.blob());
      const dataUrl = await blobToAudioDataUrl(blob);
      if (dataUrl) await putFlashcardAudioCache(cardId, dataUrl);
    } catch (e) {
      console.warn('cacheFlashcardAudioForCard blob failed', cardId, e);
    }
    return;
  }

  if (/^(capacitor:|file:)/i.test(trimmed) || trimmed.includes('_capacitor_file_')) {
    try {
      const blob = await fetch(trimmed).then((r) => r.blob());
      const dataUrl = await blobToAudioDataUrl(blob);
      if (dataUrl) await putFlashcardAudioCache(cardId, dataUrl);
    } catch (e) {
      console.warn('cacheFlashcardAudioForCard file url failed', cardId, e);
    }
  }
}

/** Remove cached clip after audio is deleted from a card. */
export async function removeFlashcardAudioCache(cardId: string): Promise<void> {
  if (!cardId) return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE).delete(cardId);
    });
  } catch (e) {
    console.warn('removeFlashcardAudioCache failed', cardId, e);
  }
}

/**
 * Update IndexedDB playback cache from edit modal *before* rebuilding the player.
 * Prevents resolveFlashcardAudioUrl from returning the previous clip.
 */
export async function syncFlashcardAudioCacheAfterEdit(
  cardId: string,
  source: string | null | undefined
): Promise<void> {
  if (!cardId) return;
  const trimmed = (source || '').trim();
  if (!trimmed) {
    await removeFlashcardAudioCache(cardId);
    return;
  }
  await cacheFlashcardAudioForCard(cardId, trimmed);
}

export async function putFlashcardAudioCache(cardId: string, dataUrl: string): Promise<void> {
  if (!cardId || !dataUrl?.trim().startsWith('data:')) return;
  const normalized = normalizeFlashcardAudioDataUrl(dataUrl.trim());
  if (!normalized.startsWith('data:')) return;
  dataUrl = normalized;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
      tx.objectStore(STORE).put({ cardId, dataUrl, updatedAt: Date.now() });
    });
  } catch (e) {
    console.warn('putFlashcardAudioCache failed', cardId, e);
  }
}

/**
 * Copy on-device audio into IndexedDB so old flashcards keep playing after
 * Capacitor URLs expire (one-time warm per card).
 */
export async function warmFlashcardAudioCacheFromFile(
  cardId: string,
  filename: string
): Promise<void> {
  const id = (cardId || '').trim();
  const name = (filename || '').trim();
  if (!id || !name) return;
  if (await getFlashcardAudioCache(id)) return;
  if (!Capacitor.isPluginAvailable('Filesystem')) return;

  for (const directory of [Directory.Data, Directory.Cache]) {
    try {
      const read = await Filesystem.readFile({
        path: name,
        directory,
        encoding: FS_BASE64 as Encoding,
      });
      const data = typeof read.data === 'string' ? read.data : '';
      if (!data) continue;
      const ext = name.split('.').pop() || 'm4a';
      await putFlashcardAudioCache(id, `data:${extToCacheMime(ext)};base64,${data}`);
      return;
    } catch {
      /* try next directory */
    }
  }
}

export async function getFlashcardAudioCache(cardId: string): Promise<string | null> {
  if (!cardId) return null;
  try {
    const db = await openDb();
    return await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      tx.oncomplete = () => db.close();
      tx.onerror = () => reject(tx.error);
      const req = tx.objectStore(STORE).get(cardId);
      req.onsuccess = () => {
        const row = req.result as { dataUrl?: string } | undefined;
        const raw = row?.dataUrl?.trim();
        if (!raw?.startsWith('data:')) {
          resolve(null);
          return;
        }
        resolve(normalizeFlashcardAudioDataUrl(raw));
      };
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.warn('getFlashcardAudioCache failed', cardId, e);
    return null;
  }
}
