import { normalizeFilesystemAudioKey } from './flashcard-audio.util';

/** Normalized flashcard row used by People / Objects / Places pages. */
export interface FlashcardListRow {
  id?: string;
  label?: string;
  image?: string;
  audio?: string;
  audioPath?: string;
  duration?: number;
}

export function flashcardDisplayImage(card: FlashcardListRow | null | undefined): string {
  if (!card) return '';
  const img = (card.image || '').trim();
  if (!img) return '';
  if (img.startsWith('data:image/')) return img;
  if (/^(https?:|blob:|capacitor:|file:)/i.test(img)) return img;
  return img;
}

export function mapFirestoreFlashcardRow(c: Record<string, unknown>): FlashcardListRow {
  const audioRaw = typeof c['audio'] === 'string' ? (c['audio'] as string).trim() : '';
  const audioPath =
    normalizeFilesystemAudioKey(
      typeof c['audioPath'] === 'string' ? (c['audioPath'] as string) : ''
    ) ||
    normalizeFilesystemAudioKey(audioRaw) ||
    undefined;
  const audio =
    audioRaw && !/^(data:|blob:)/i.test(audioRaw) ? audioRaw : audioPath ? undefined : audioRaw || undefined;
  const imgRaw = String(c['src'] || c['image'] || '').trim();
  return {
    id: (c['id'] as string) || undefined,
    label: (c['label'] as string) || undefined,
    image: imgRaw || undefined,
    audio,
    audioPath,
    duration: Number(c['duration'] || 0),
  };
}

/** Merge remote/Firestore rows without wiping a known-good image (Android stale snapshot fix). */
export function mergeFlashcardLists(
  preferred: FlashcardListRow[],
  incoming: FlashcardListRow[]
): FlashcardListRow[] {
  const prefById = new Map<string, FlashcardListRow>();
  for (const p of preferred) {
    if (p.id) prefById.set(p.id, p);
  }
  const out: FlashcardListRow[] = [];
  const seen = new Set<string>();
  for (const row of incoming) {
    if (!row.id) continue;
    seen.add(row.id);
    const prev = prefById.get(row.id);
    const incomingImg = flashcardDisplayImage(row);
    const prevImg = flashcardDisplayImage(prev);
    const image = incomingImg || prevImg || undefined;
    const incomingHasAudio = !!(row.audioPath || row.audio);
    const prevHasAudio = !!(prev?.audioPath || prev?.audio);
    const prevDur = Number(prev?.duration ?? 0);
    const incomingDur = Number(row.duration ?? 0);
    // Keep fresher local audio when Firestore snapshot lags behind a just-saved edit.
    const keepPrevAudio =
      prevHasAudio && (!incomingHasAudio || prevDur > incomingDur + 0.25);
    const audio = keepPrevAudio
      ? prev?.audio
      : incomingHasAudio
        ? row.audio || prev?.audio
        : prev?.audio;
    const audioPath = keepPrevAudio
      ? prev?.audioPath
      : incomingHasAudio
        ? row.audioPath || prev?.audioPath
        : prev?.audioPath;
    const duration = keepPrevAudio ? prevDur : row.duration ?? prev?.duration ?? 0;
    out.push({
      ...prev,
      ...row,
      image,
      audio,
      audioPath,
      duration,
      label: row.label || prev?.label,
    });
  }
  for (const p of preferred) {
    if (p.id && !seen.has(p.id)) out.push(p);
  }
  return out;
}

/** Apply `{ cardId, updates }` from flashcard-updated / Firebase (keeps list order). */
export function patchFlashcardFromUpdateEvent(
  list: FlashcardListRow[],
  cardId: string,
  updates: Record<string, unknown>
): FlashcardListRow[] {
  const idx = list.findIndex((c) => c.id === cardId);
  if (idx < 0) return list;
  const next = [...list];
  const row = { ...next[idx] };
  if (typeof updates['label'] === 'string') {
    row.label = (updates['label'] as string).trim();
  }
  if (typeof updates['src'] === 'string') {
    row.image = (updates['src'] as string).trim() || undefined;
  }
  if (updates['audio'] !== undefined) {
    const audio = updates['audio'];
    row.audio =
      typeof audio === 'string' && audio.trim() && !/^(data:|blob:)/i.test(audio.trim())
        ? audio.trim()
        : undefined;
  }
  if (updates['audioPath'] !== undefined) {
    const audioPath = updates['audioPath'];
    row.audioPath = typeof audioPath === 'string' && audioPath.trim() ? audioPath.trim() : undefined;
  }
  if (updates['duration'] !== undefined) {
    row.duration = Number(updates['duration'] || 0);
  }
  next[idx] = row;
  return next;
}

export type FlashcardWindowEventDetail = {
  cardId?: string;
  category?: string;
  updates?: Record<string, unknown>;
  card?: {
    id?: string;
    label?: string;
    image?: string | null;
    src?: string | null;
    audio?: string | null;
    audioPath?: string | null;
    duration?: number;
  };
};

/** Merge add/update window event; returns list and id to keep selected. */
export function applyFlashcardWindowEvent(
  cards: FlashcardListRow[],
  detail: FlashcardWindowEventDetail | null | undefined,
  preserveCardId?: string | null
): { list: FlashcardListRow[]; focusId: string | null } {
  const focusId = detail?.card?.id ?? detail?.cardId ?? preserveCardId ?? null;

  if (detail?.cardId && detail?.updates) {
    return {
      list: patchFlashcardFromUpdateEvent(cards, detail.cardId, detail.updates),
      focusId: detail.cardId,
    };
  }

  const list = upsertFlashcardFromEvent(cards, detail);
  return { list, focusId };
}

/** Apply add/update event payload immediately so UI does not wait for Firestore round-trip. */
export function upsertFlashcardFromEvent(
  cards: FlashcardListRow[],
  detail: {
    card?: {
      id?: string;
      label?: string;
      image?: string | null;
      src?: string | null;
      audio?: string | null;
      audioPath?: string | null;
      duration?: number;
    };
  } | null | undefined
): FlashcardListRow[] {
  const raw = detail?.card;
  if (!raw?.id) return cards;
  const image = (raw.image || raw.src || '').trim() || undefined;
  const audioPath =
    typeof raw.audioPath === 'string' && raw.audioPath.trim() ? raw.audioPath.trim() : undefined;
  const audioRaw = (raw.audio || '').trim();
  const audio =
    audioRaw && !/^(data:|blob:)/i.test(audioRaw) ? audioRaw : audioPath ? undefined : audioRaw || undefined;
  const row: FlashcardListRow = {
    id: raw.id,
    label: raw.label,
    image,
    audio,
    audioPath,
    duration: Number(raw.duration || 0),
  };
  const list = [...cards];
  const idx = list.findIndex((c) => c.id === row.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...row, image: image || list[idx].image };
  else list.unshift(row);
  return list;
}
