import type { FirebaseService } from '../services/firebase.service';

export type FlashcardLabelRow = { id?: string; label?: string };

export function normalizeFlashcardLabelKey(label: string): string {
  return (label || '').trim().toLowerCase();
}

export function findDuplicateFlashcardLabel(
  cards: FlashcardLabelRow[],
  label: string,
  excludeId?: string | null
): FlashcardLabelRow | null {
  const key = normalizeFlashcardLabelKey(label);
  if (!key) return null;
  return (
    cards.find(
      (c) =>
        normalizeFlashcardLabelKey(c.label || '') === key &&
        (!excludeId || c.id !== excludeId)
    ) ?? null
  );
}

export function flashcardLabelDuplicateToast(
  existingName: string,
  context: 'memory-recall' | 'memory-card'
): { title: string; message: string } {
  const name = (existingName || '').trim() || 'This name';
  if (context === 'memory-recall') {
    return {
      title: 'Name already used',
      message: `"${name}" is already saved. Delete that photo from Personal Recall first if you want to use this name again.`,
    };
  }
  return {
    title: 'Name already used',
    message: `"${name}" already exists in this category. Delete that card first or choose a different name.`,
  };
}

export function getDuplicateFlashcardLabelToast(
  cards: FlashcardLabelRow[],
  label: string,
  excludeId: string | null | undefined,
  context: 'memory-recall' | 'memory-card'
): { title: string; message: string } | null {
  const dup = findDuplicateFlashcardLabel(cards, label, excludeId);
  if (!dup) return null;
  return flashcardLabelDuplicateToast((dup.label || label).trim(), context);
}

export async function loadAllMemoryRecallPictures(
  firebaseService: FirebaseService
): Promise<Array<{ id: string; label: string; src: string; createdAt: number }>> {
  const remote = await firebaseService.getMemoryRecallPicturesOnce().catch(() => []);
  const key = firebaseService.memoryRecallPicturesLocalStorageKey();
  let local: Array<{ id: string; label: string; src: string; createdAt: number }> = [];
  try {
    const raw = localStorage.getItem(key);
    local = raw ? (JSON.parse(raw) as typeof local) : [];
  } catch {
    local = [];
  }
  const byId = new Map<string, (typeof remote)[number]>();
  for (const p of remote) byId.set(p.id, p);
  for (const p of local) byId.set(p.id, p);
  return [...byId.values()];
}
