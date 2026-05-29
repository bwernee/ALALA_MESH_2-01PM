export type MemoryRecallPictureRow = { id?: string; label: string; src: string };

/** Normalize image URLs for stable src → label lookup (strip query/hash). */
export function normalizeMemoryRecallSrc(src: string): string {
  const s = (src || '').trim();
  if (!s) return '';
  try {
    if (/^https?:\/\//i.test(s) || s.startsWith('blob:')) {
      const u = new URL(s);
      return `${u.origin}${u.pathname}`;
    }
  } catch {
    /* use raw */
  }
  const noHash = s.split('#')[0];
  return noHash.split('?')[0];
}

export function buildMemoryRecallLabelBySrc(
  pictures: MemoryRecallPictureRow[]
): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of pictures || []) {
    const label = (p.label || '').trim();
    const src = (p.src || '').trim();
    if (!label || !src) continue;
    map.set(normalizeMemoryRecallSrc(src), label);
    map.set(src, label);
  }
  return map;
}

export function memoryRecallLabelForSrc(
  src: string,
  labelBySrc: Map<string, string>,
  storedLabel?: string
): string {
  const trimmedStored = (storedLabel || '').trim();
  if (trimmedStored && trimmedStored !== 'Personal photo') {
    const fromMap = labelBySrc.get(normalizeMemoryRecallSrc(src)) ?? labelBySrc.get(src);
    if (fromMap) return fromMap;
    return trimmedStored;
  }
  const fromMap = labelBySrc.get(normalizeMemoryRecallSrc(src)) ?? labelBySrc.get(src);
  if (fromMap) return fromMap;
  if (trimmedStored) return trimmedStored;
  return 'Photo';
}

export function resolveMemoryRecallSessionItemLabel(
  item: { correctAnswer?: string; imageSrc?: string; assetSrc?: string },
  labelBySrc: Map<string, string>
): string {
  const src = (item?.imageSrc || item?.assetSrc || '').trim();
  if (src) {
    return memoryRecallLabelForSrc(src, labelBySrc, item?.correctAnswer);
  }
  const stored = (item?.correctAnswer || '').trim();
  if (stored && stored !== 'Personal photo') return stored;
  return stored || 'Photo';
}
