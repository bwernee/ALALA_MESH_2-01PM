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
  const audioPath =
    typeof c['audioPath'] === 'string' && (c['audioPath'] as string).trim()
      ? (c['audioPath'] as string).trim()
      : undefined;
  const audioRaw = typeof c['audio'] === 'string' ? (c['audio'] as string).trim() : '';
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
    const audio = row.audio || prev?.audio;
    const audioPath = row.audioPath || prev?.audioPath;
    out.push({
      ...prev,
      ...row,
      image,
      audio,
      audioPath,
      duration: row.duration ?? prev?.duration ?? 0,
      label: row.label || prev?.label,
    });
  }
  for (const p of preferred) {
    if (p.id && !seen.has(p.id)) out.push(p);
  }
  return out;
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
