/** True when edit-modal audio differs from the saved card. */
export function isFlashcardEditAudioChanged(
  prev: { audio?: string | null; audioPath?: string | null; duration?: number } | null | undefined,
  nextAudio: string | null | undefined,
  nextDuration: number
): boolean {
  const next = (nextAudio || '').trim();
  const previous = ((prev?.audio || prev?.audioPath || '') as string).trim();
  const nextDur = Number(nextDuration || 0);
  const prevDur = Number(prev?.duration ?? 0);
  return next !== previous || nextDur !== prevDur;
}
