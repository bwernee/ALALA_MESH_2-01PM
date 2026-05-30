import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import {
  getFlashcardAudioCache,
  warmFlashcardAudioCacheFromFile,
} from './flashcard-audio-cache';

const FS_BASE64 = ((): string => {
  try {
    const enc = Encoding as unknown as { BASE64?: string };
    if (enc?.BASE64) return enc.BASE64;
  } catch {
    /* noop */
  }
  return 'base64';
})();

const AUDIO_FILE_EXT = '(m4a|mp3|wav|ogg|webm|aac|mp4)';

/** Plain filesystem filename saved as audioPath (e.g. aud_123.m4a). */
export function isFlashcardAudioFilename(src: string): boolean {
  const plain = (src || '').trim().replace(/^.*[/\\]/, '');
  return (
    new RegExp(`^aud_[^/?#]+\\.${AUDIO_FILE_EXT}$`, 'i').test(plain) ||
    new RegExp(`^voice_recording_[^/?#]+\\.${AUDIO_FILE_EXT}$`, 'i').test(plain)
  );
}

/** Resolve audioPath / legacy URL to a bare filename under Directory.Data. */
export function normalizeFilesystemAudioKey(hint: string | null | undefined): string | null {
  const trimmed = (hint || '').trim();
  if (!trimmed) return null;
  if (isFlashcardAudioFilename(trimmed)) {
    return trimmed.replace(/^.*[/\\]/, '');
  }
  const extracted = extractFlashcardAudioFilename(trimmed);
  if (extracted) return extracted;
  return null;
}

/**
 * Convert video/octet-stream data URLs (e.g. MP4 from Downloads) to audio/* so
 * HTMLAudioElement can play them in the WebView.
 */
export function normalizeFlashcardAudioDataUrl(
  dataUrl: string,
  fileName?: string | null
): string {
  const trimmed = (dataUrl || '').trim();
  const m = /^data:([^;]+);base64,(.+)$/i.exec(trimmed);
  if (!m) return trimmed;

  let mime = (m[1] || '').toLowerCase();
  const b64 = m[2];
  if (mime.startsWith('audio/')) return trimmed;

  const ext = (fileName || '').split('.').pop()?.toLowerCase() || '';
  const shouldRetype =
    mime.startsWith('video/') ||
    mime === 'application/octet-stream' ||
    !mime.startsWith('audio/');

  if (!shouldRetype) return trimmed;

  if (ext === 'mp3') mime = 'audio/mpeg';
  else if (ext === 'wav') mime = 'audio/wav';
  else if (ext === 'ogg') mime = 'audio/ogg';
  else if (ext === 'webm') mime = 'audio/webm';
  else if (ext === 'aac') mime = 'audio/aac';
  else mime = 'audio/mp4';

  return `data:${mime};base64,${b64}`;
}

/** Whether a stored flashcard audio reference might be playable. */
export function isValidFlashcardAudioSource(src: string): boolean {
  if (!src) return false;
  if (isFlashcardAudioFilename(src)) return true;
  if (src.startsWith('data:audio/')) return true;
  if (src.startsWith('blob:')) return true;
  if (/^https?:\/\//i.test(src)) return true;
  if (src.startsWith('file://')) return true;
  if (/capacitor:|_capacitor_file_/i.test(src)) return true;
  return false;
}

function extToMime(ext: string): string {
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
    case 'mp4':
    case 'm4a':
    default:
      return 'audio/mp4';
  }
}

function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Pull `aud_*.m4a` filename from a capacitor/webview URL or plain path. */
export function extractFlashcardAudioFilename(src: string): string | null {
  const decoded = (() => {
    try {
      return decodeURIComponent(src);
    } catch {
      return src;
    }
  })();
  const patterns = [
    new RegExp(`(aud_[^/?#]+\\.${AUDIO_FILE_EXT})`, 'i'),
    new RegExp(`(voice_recording_[^/?#]+\\.${AUDIO_FILE_EXT})`, 'i'),
  ];
  for (const pattern of patterns) {
    const m = decoded.match(pattern);
    if (m) return m[1];
  }
  const plain = decoded.replace(/^.*[/\\]/, '');
  if (new RegExp(`^aud_.+\\.${AUDIO_FILE_EXT}$`, 'i').test(plain)) return plain;
  if (new RegExp(`^voice_recording_.+\\.${AUDIO_FILE_EXT}$`, 'i').test(plain)) return plain;
  return null;
}

async function readAudioBlobFromFilesystem(filename: string): Promise<string | null> {
  if (!Capacitor.isPluginAvailable('Filesystem')) return null;
  for (const directory of [Directory.Data, Directory.Cache]) {
    try {
      const read = await Filesystem.readFile({
        path: filename,
        directory,
        encoding: FS_BASE64 as Encoding,
      });
      const data = typeof read.data === 'string' ? read.data : '';
      if (!data) continue;
      const ext = filename.split('.').pop() || 'm4a';
      return URL.createObjectURL(base64ToBlob(data, extToMime(ext)));
    } catch (e) {
      console.warn('readAudioBlobFromFilesystem failed:', filename, directory, e);
    }
  }
  return null;
}

async function readAudioViaFilesystemUri(filename: string): Promise<string | null> {
  if (!Capacitor.isPluginAvailable('Filesystem')) return null;
  try {
    const { uri } = await Filesystem.getUri({ path: filename, directory: Directory.Data });
    const webSrc = Capacitor.convertFileSrc(uri);
    return (await tryFetchAsBlobUrl(webSrc)) || webSrc;
  } catch (e) {
    console.warn('readAudioViaFilesystemUri failed:', filename, e);
    return null;
  }
}

async function tryFetchAsBlobUrl(src: string): Promise<string | null> {
  try {
    const res = await fetch(src);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size) return null;
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/**
 * Resolve stored flashcard audio (data URL, capacitor URL, or filesystem path)
 * to a URL the HTMLAudioElement can play in the current session.
 */
async function resolveFromFilesystemKey(
  filename: string,
  cardId?: string | null
): Promise<string | null> {
  const key = filename.trim();
  if (!key) return null;
  const fromFs = await readAudioBlobFromFilesystem(key);
  if (fromFs) {
    if (cardId) void warmFlashcardAudioCacheFromFile(cardId, key);
    return fromFs;
  }
  const fromUri = await readAudioViaFilesystemUri(key);
  if (fromUri && cardId) void warmFlashcardAudioCacheFromFile(cardId, key);
  return fromUri;
}

export async function resolveFlashcardAudioUrl(
  src: string | null | undefined,
  audioPath?: string | null,
  cardId?: string | null
): Promise<string | null> {
  const trimmed = typeof src === 'string' ? src.trim() : '';

  // Uploaded / recorded clip in memory (edit modal, fresh save).
  if (trimmed.startsWith('data:')) {
    return normalizeFlashcardAudioDataUrl(trimmed);
  }
  if (trimmed.startsWith('blob:')) {
    return trimmed;
  }

  const pathKey =
    normalizeFilesystemAudioKey(audioPath) ||
    normalizeFilesystemAudioKey(trimmed) ||
    '';

  if (pathKey) {
    const fromPath = await resolveFromFilesystemKey(pathKey, cardId);
    if (fromPath) return fromPath;
  }

  // IndexedDB clip (survives expired Capacitor URLs on old flashcards).
  if (cardId) {
    const cached = await getFlashcardAudioCache(cardId);
    if (cached) return cached;
  }

  if (!trimmed) return null;

  if (!isValidFlashcardAudioSource(trimmed)) {
    console.warn('resolveFlashcardAudioUrl: unsupported format', trimmed.substring(0, 80));
    return null;
  }

  const filename =
    pathKey || normalizeFilesystemAudioKey(trimmed) || extractFlashcardAudioFilename(trimmed);
  if (filename) {
    const fromFile = await resolveFromFilesystemKey(filename, cardId);
    if (fromFile) return fromFile;
  }

  const isRemoteOrLocalUrl =
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('file://') ||
    /^capacitor:/i.test(trimmed) ||
    trimmed.includes('_capacitor_file_');

  if (isRemoteOrLocalUrl) {
    const blobUrl = await tryFetchAsBlobUrl(trimmed);
    if (blobUrl) return blobUrl;
    if (filename) {
      const fromFs = await resolveFromFilesystemKey(filename, cardId);
      if (fromFs) return fromFs;
    }
    // https:// Firebase / storage URLs may still stream without fetch-to-blob.
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return null;
  }

  return trimmed;
}

export function revokeFlashcardAudioBlobUrl(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* noop */
    }
  }
}

/**
 * Attach load listeners + enable slider when duration is known (fixes grey disabled range).
 * Returns cleanup for timers/listeners.
 */
export function wireFlashcardAudioPlayback(
  audio: HTMLAudioElement,
  hooks: {
    storedDuration?: number;
    cardId?: string | null;
    onReady: () => void;
    onDuration?: () => void;
    onError?: () => void;
    onTimeUpdate?: (time: number) => void;
    onEnded?: () => void;
  }
): () => void {
  let cacheRetried = false;

  const markReady = () => hooks.onReady();
  const bumpDuration = () => hooks.onDuration?.();

  const tryCacheFallback = async () => {
    const id = (hooks.cardId || '').trim();
    if (cacheRetried || !id) return false;
    cacheRetried = true;
    const cached = await getFlashcardAudioCache(id);
    if (!cached) return false;
    applyFlashcardAudioElementSrc(audio, cached);
    try {
      audio.load();
    } catch {
      /* noop */
    }
    return true;
  };

  const onLoadedMeta = () => {
    bumpDuration();
    markReady();
  };

  const onCanPlay = () => {
    bumpDuration();
    markReady();
  };

  const onError = () => {
    void tryCacheFallback().then((ok) => {
      if (!ok) hooks.onError?.();
    });
  };

  const onTimeUpdate = () => {
    const t = Math.round((audio.currentTime || 0) * 100) / 100;
    hooks.onTimeUpdate?.(t);
  };

  audio.addEventListener('loadedmetadata', onLoadedMeta);
  audio.addEventListener('durationchange', bumpDuration);
  audio.addEventListener('canplay', onCanPlay);
  audio.addEventListener('error', onError);
  audio.addEventListener('timeupdate', onTimeUpdate);
  if (hooks.onEnded) {
    audio.addEventListener('ended', hooks.onEnded);
  }

  const fallbackTimer = window.setTimeout(() => {
    const dur = Number(hooks.storedDuration || audio.duration || 0);
    if (audio.src && dur > 0) {
      markReady();
    }
  }, 2200);

  return () => {
    window.clearTimeout(fallbackTimer);
    audio.removeEventListener('loadedmetadata', onLoadedMeta);
    audio.removeEventListener('durationchange', bumpDuration);
    audio.removeEventListener('canplay', onCanPlay);
    audio.removeEventListener('error', onError);
    audio.removeEventListener('timeupdate', onTimeUpdate);
    if (hooks.onEnded) {
      audio.removeEventListener('ended', hooks.onEnded);
    }
  };
}

/** Apply src for playback (no crossOrigin — breaks many legacy Firebase/https clips). */
export function applyFlashcardAudioElementSrc(audio: HTMLAudioElement, src: string): void {
  audio.removeAttribute('crossorigin');
  const playable = src.startsWith('data:') ? normalizeFlashcardAudioDataUrl(src) : src;
  audio.src = playable;
}
