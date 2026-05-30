/** Shared audio pick/upload helpers (Add Flashcard + edit modal). */

export type PickedAudioAsset = {
  url: string;
  base64?: string;
  mimeType: string;
  fileName?: string;
};

export async function blobUrlToAudioDataUrl(blobUrl: string): Promise<string> {
  const res = await fetch(blobUrl);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as string);
    fr.onerror = () => reject(new Error('read blob'));
    fr.readAsDataURL(blob);
  });
}

/** Normalize FilePicker / hidden-input result to a playable data URL when possible. */
export async function playableUrlFromPickedAudio(asset: PickedAudioAsset): Promise<string> {
  const base64 = (asset.base64 || '').trim();
  if (base64.startsWith('data:audio/') || base64.startsWith('data:')) {
    return base64;
  }

  const url = (asset.url || '').trim();
  if (!url) {
    throw new Error('No audio selected');
  }

  if (url.startsWith('data:audio/') || url.startsWith('data:')) {
    return url;
  }

  if (url.startsWith('blob:')) {
    return blobUrlToAudioDataUrl(url);
  }

  if (/^(capacitor:|file:|https?:)/i.test(url) || url.includes('_capacitor_file_')) {
    try {
      const blob = await fetch(url).then((r) => r.blob());
      if (blob.size > 0) {
        const dataUrl = await blobToAudioDataUrlFromBlob(blob);
        if (dataUrl) return dataUrl;
      }
    } catch (e) {
      console.warn('playableUrlFromPickedAudio fetch failed, using raw url', e);
    }
  }

  return url;
}

async function blobToAudioDataUrlFromBlob(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => {
      const result = fr.result;
      resolve(typeof result === 'string' && result.startsWith('data:') ? result : null);
    };
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(blob);
  });
}

async function tryDecodeDuration(url: string): Promise<number | null> {
  try {
    const res = await fetch(url);
    const buf = await res.arrayBuffer();
    const AC: typeof AudioContext | undefined =
      (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC();
    const decode = (data: ArrayBuffer) =>
      new Promise<AudioBuffer>((resolve, reject) => {
        const ret = ctx.decodeAudioData(
          data.slice(0),
          (b) => resolve(b),
          (e) => reject(e)
        );
        if (ret && typeof (ret as Promise<AudioBuffer>).then === 'function') {
          (ret as Promise<AudioBuffer>).then(resolve).catch(reject);
        }
      });
    const audioBuffer = await decode(buf);
    const dur = audioBuffer?.duration ?? 0;
    try {
      await ctx.close();
    } catch {
      /* noop */
    }
    return dur && isFinite(dur) ? dur : null;
  } catch {
    return null;
  }
}

async function computeDetachedDuration(url: string): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    const el = new Audio();
    el.preload = 'metadata';
    el.src = url;
    const cleanup = () => {
      el.removeAttribute('src');
      el.load();
    };
    el.onloadedmetadata = () => {
      if (isFinite(el.duration) && el.duration > 0) {
        const d = el.duration;
        cleanup();
        resolve(d);
      } else {
        el.onseeked = () => {
          const d = isFinite(el.duration) ? el.duration : 0;
          cleanup();
          resolve(d > 0 ? d : null);
        };
        try {
          el.currentTime = 1e6;
        } catch {
          cleanup();
          resolve(null);
        }
      }
    };
    el.onerror = () => {
      cleanup();
      resolve(null);
    };
    window.setTimeout(() => {
      cleanup();
      resolve(null);
    }, 12000);
  });
}

/** Measure clip length (same strategy as Add Flashcard). */
export async function measureFlashcardAudioDuration(url: string): Promise<number | null> {
  const decoded = await tryDecodeDuration(url);
  if (decoded && isFinite(decoded) && decoded > 0) {
    return decoded;
  }
  const meta = await computeDetachedDuration(url);
  return meta != null && isFinite(meta) && meta > 0 ? meta : null;
}
