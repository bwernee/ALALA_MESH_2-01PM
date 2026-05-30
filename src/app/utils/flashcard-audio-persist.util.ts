import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { extractFlashcardAudioFilename, isFlashcardAudioFilename } from './flashcard-audio.util';

// Capacitor Encoding.BASE64 typing varies by version; match add-flashcard fallback.
const FS_BASE64 = ((): string => {
  try {
    const enc = Encoding as unknown as { BASE64?: string };
    if (enc?.BASE64) return enc.BASE64;
  } catch {
    /* noop */
  }
  return 'base64';
})();

function dataUrlToBase64(dataUrl: string): string {
  const i = dataUrl.indexOf(',');
  return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as string);
    fr.onerror = () => reject(new Error('read blob'));
    fr.readAsDataURL(blob);
  });
}

async function persistAudioDataUrlToFilesystem(dataUrl: string, fallbackExt: string): Promise<string> {
  const match = /^data:([^;]+)/.exec(dataUrl);
  const mime = match?.[1] || '';
  const extFromMime =
    mime.includes('ogg')
      ? 'ogg'
      : mime.includes('webm')
        ? 'webm'
        : mime.includes('mp3')
          ? 'mp3'
          : mime.includes('m4a')
            ? 'm4a'
            : mime.includes('aac')
              ? 'aac'
              : fallbackExt;

  const filename = `aud_${Date.now()}_${Math.random().toString(36).slice(2)}.${extFromMime}`;
  const base64 = dataUrlToBase64(dataUrl);

  const write = await Filesystem.writeFile({
    path: filename,
    data: base64,
    directory: Directory.Data,
    encoding: FS_BASE64,
    recursive: true,
  } as any);

  return Capacitor.convertFileSrc(
    (write as { uri?: string; path?: string }).uri || (write as { path?: string }).path || ''
  );
}

/** Convert edit-time audio (data URL, blob, capacitor) to a storable reference for Firestore. */
export async function prepareFlashcardAudioForSave(
  src: string | null | undefined
): Promise<string | null> {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed) return null;

  if (isFlashcardAudioFilename(trimmed)) {
    return trimmed;
  }

  if (trimmed.startsWith('blob:')) {
    try {
      const blob = await fetch(trimmed).then((r) => r.blob());
      const dataUrl = await blobToDataUrl(blob);
      return await persistAudioDataUrlToFilesystem(dataUrl, 'm4a');
    } catch (e) {
      console.warn('prepareFlashcardAudioForSave blob failed', e);
      return null;
    }
  }

  if (trimmed.startsWith('data:')) {
    return await persistAudioDataUrlToFilesystem(trimmed, 'm4a');
  }

  if (/^(capacitor:|file:)/i.test(trimmed)) {
    try {
      const blob = await fetch(trimmed).then((r) => r.blob());
      const dataUrl = await blobToDataUrl(blob);
      return await persistAudioDataUrlToFilesystem(dataUrl, 'm4a');
    } catch (e) {
      console.warn('prepareFlashcardAudioForSave capacitor/file failed', e);
      return null;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  return trimmed;
}

export function flashcardAudioPathFromSrc(audioSrc: string | null | undefined): string | null {
  if (!audioSrc) return null;
  return extractFlashcardAudioFilename(audioSrc) || (isFlashcardAudioFilename(audioSrc) ? audioSrc : null);
}
