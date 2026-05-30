import { FirebaseService } from '../services/firebase.service';
import type { FlashcardListRow } from './flashcard-list-sync.util';
import {
  flashcardAudioPathFromSrc,
  prepareFlashcardAudioForSave,
} from './flashcard-audio-persist.util';

export type BuiltinFlashcardCategory = 'people' | 'objects' | 'places';

export type BuiltinFlashcardEditAudio = {
  /** Raw audio from edit modal (data URL, blob URL, filename, etc.) */
  source: string | null;
  duration: number;
};

export type BuiltinFlashcardEditResult = {
  src: string;
  audio: string | null;
  audioPath: string | null;
  duration: number;
};

async function buildFlashcardEditPayload(
  label: string,
  image: string,
  audioEdit?: BuiltinFlashcardEditAudio
): Promise<{ updates: Record<string, unknown>; result: BuiltinFlashcardEditResult }> {
  let src = (image || '').trim();
  if (src.startsWith('data:image/')) {
    const { prepareImageDataUrlForFirebase } = await import('./firebase-image-prep');
    src = await prepareImageDataUrlForFirebase(src);
  }

  const updates: Record<string, unknown> = {
    label: label.trim(),
    src,
  };

  let audio: string | null = null;
  let audioPath: string | null = null;
  let duration = 0;

  if (audioEdit) {
    const persisted = await prepareFlashcardAudioForSave(audioEdit.source);
    if (audioEdit.source?.trim() && !persisted) {
      throw new Error('Could not process audio for save');
    }
    audio = persisted;
    audioPath = flashcardAudioPathFromSrc(persisted);
    duration = audioEdit.source?.trim() ? Number(audioEdit.duration || 0) : 0;
    updates['audio'] = audio;
    updates['audioPath'] = audioPath;
    updates['duration'] = duration;
  }

  return { updates, result: { src, audio, audioPath, duration } };
}

/** Saves built-in category flashcard edit (people / objects / places). */
export async function saveBuiltinFlashcardEdit(
  firebase: FirebaseService,
  category: BuiltinFlashcardCategory,
  cardId: string,
  label: string,
  image: string,
  audioEdit?: BuiltinFlashcardEditAudio
): Promise<BuiltinFlashcardEditResult> {
  const { updates, result } = await buildFlashcardEditPayload(label, image, audioEdit);
  await firebase.updateStructuredFlashcard(cardId, category, updates);
  return result;
}

/** Saves custom-category flashcard edit. */
export async function saveCustomCategoryFlashcardEdit(
  firebase: FirebaseService,
  cardId: string,
  label: string,
  image: string,
  audioEdit?: BuiltinFlashcardEditAudio
): Promise<BuiltinFlashcardEditResult> {
  const { updates, result } = await buildFlashcardEditPayload(label, image, audioEdit);
  await firebase.updateStructuredFlashcard(cardId, 'custom-category', updates);
  return result;
}

export function patchFlashcardInList(
  list: FlashcardListRow[],
  cardId: string,
  label: string,
  image: string,
  audio?: string | null,
  audioPath?: string | null,
  duration?: number
): FlashcardListRow[] {
  const idx = list.findIndex((c) => c.id === cardId);
  if (idx < 0) return list;
  const next = [...list];
  const row = { ...next[idx], label: label.trim(), image };
  if (audio !== undefined) {
    row.audio = audio || undefined;
    row.audioPath = audioPath || undefined;
    row.duration = duration ?? 0;
  }
  next[idx] = row;
  return next;
}

export function dispatchFlashcardUpdated(
  cardId: string,
  category: BuiltinFlashcardCategory,
  label: string,
  image: string,
  audio?: string | null,
  audioPath?: string | null,
  duration?: number
): void {
  try {
    const updates: Record<string, unknown> = { label: label.trim(), src: image };
    if (audio !== undefined) {
      updates['audio'] = audio;
      updates['audioPath'] = audioPath;
      updates['duration'] = duration ?? 0;
    }
    window.dispatchEvent(
      new CustomEvent('flashcard-updated', {
        detail: { cardId, category, updates },
      })
    );
  } catch {
    /* noop */
  }
}
