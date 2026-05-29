import { normalizeSessionCategory } from './game-category-stats';
import {
  buildMemoryRecallLabelBySrc,
  resolveMemoryRecallSessionItemLabel,
  type MemoryRecallPictureRow,
} from './memory-recall-picture-labels.util';

export function isMemoryRecallSession(session: any): boolean {
  const c = normalizeSessionCategory(session);
  return c === 'memory-recall-challenge' || c === 'memory-recall';
}

/** Study cards not selected (saved on new sessions; derived for legacy). */
export function memoryRecallMissedCount(session: any): number {
  const stored = Number(session?.missedCount);
  if (Number.isFinite(stored) && stored >= 0) return Math.round(stored);
  const total = Number(session?.totalQuestions ?? session?.studySetSize ?? 0);
  const correct = Number(session?.correctAnswers ?? session?.correctAnswersCount ?? 0);
  return Math.max(0, Math.round(total - correct));
}

export function memoryRecallFalseSelections(session: any): number {
  const n = Number(session?.falseSelections ?? session?.falseSelectionsCount ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export function memoryRecallWrongPickedLabels(session: any): string[] {
  const raw = session?.wrongPickedLabels;
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x || '').trim()).filter(Boolean);
}

/** Badge text for per-study-card rows in session history. */
export function memoryRecallStudyItemBadge(item: any): string {
  if (item?.isCorrect) return 'Selected';
  return 'Missed';
}

export function loadMemoryRecallPicturesFromLocalStorage(
  storageKey: string
): MemoryRecallPictureRow[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as MemoryRecallPictureRow[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mergeMemoryRecallPictureRows(
  remote: MemoryRecallPictureRow[],
  local: MemoryRecallPictureRow[]
): MemoryRecallPictureRow[] {
  const byId = new Map<string, MemoryRecallPictureRow>();
  for (const p of remote || []) {
    if (p?.id) byId.set(p.id, p);
    else if (p?.src) byId.set(p.src, p);
  }
  for (const p of local || []) {
    if (p?.id) byId.set(p.id, p);
    else if (p?.src) byId.set(p.src, p);
  }
  return [...byId.values()];
}

/** Label shown in session summary — uses current picture names when personal mode. */
export function memoryRecallSessionItemDisplayLabel(
  item: any,
  session: any,
  labelBySrc: Map<string, string>
): string {
  const mode = String(session?.memoryRecallMode ?? '').toLowerCase();
  if (mode === 'personal') {
    return resolveMemoryRecallSessionItemLabel(item, labelBySrc);
  }
  const stored = (item?.correctAnswer || '').trim();
  return stored || 'None';
}

export function buildMemoryRecallLabelMapFromRows(
  rows: MemoryRecallPictureRow[]
): Map<string, string> {
  return buildMemoryRecallLabelBySrc(rows);
}

export function memoryRecallListMeta(session: any, formatSeconds: (s: number) => string): string {
  const correct = Number(session?.correctAnswers ?? 0);
  const total = Number(session?.totalQuestions ?? 0);
  const falseSel = memoryRecallFalseSelections(session);
  const time = formatSeconds(Number(session?.durationSeconds ?? session?.totalTime ?? 0));
  return `${correct}/${total} correct • ${falseSel} false • ${time} recall`;
}
