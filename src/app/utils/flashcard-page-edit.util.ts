import { FirebaseService } from '../services/firebase.service';
import type { FlashcardListRow } from './flashcard-list-sync.util';

export type BuiltinFlashcardCategory = 'people' | 'objects' | 'places';

/** Saves flashcard edit; returns the `src` value written (compressed when needed). */
export async function saveBuiltinFlashcardEdit(
  firebase: FirebaseService,
  category: BuiltinFlashcardCategory,
  cardId: string,
  label: string,
  image: string
): Promise<string> {
  let src = (image || '').trim();
  if (src.startsWith('data:image/')) {
    const { prepareImageDataUrlForFirebase } = await import('./firebase-image-prep');
    src = await prepareImageDataUrlForFirebase(src);
  }
  await firebase.updateStructuredFlashcard(cardId, category, {
    label: label.trim(),
    src,
  });
  return src;
}

export function patchFlashcardInList(
  list: FlashcardListRow[],
  cardId: string,
  label: string,
  image: string
): FlashcardListRow[] {
  const idx = list.findIndex((c) => c.id === cardId);
  if (idx < 0) return list;
  const next = [...list];
  next[idx] = { ...next[idx], label: label.trim(), image };
  return next;
}

export function dispatchFlashcardUpdated(
  cardId: string,
  category: BuiltinFlashcardCategory,
  label: string,
  image: string
): void {
  try {
    window.dispatchEvent(
      new CustomEvent('flashcard-updated', {
        detail: { cardId, category, updates: { label: label.trim(), src: image } },
      })
    );
  } catch {
    /* noop */
  }
}
