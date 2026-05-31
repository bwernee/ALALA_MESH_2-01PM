/**
 * Aggregates session lists into per-game rows for Progress / Statistics / Firestore.
 * Memory Recall and Guess the Silhouettes total correctResponses / totalItems across every
 * session in the list (selected period).
 */

function getSessionMillis(s: any): number {
  const t = s?.timestamp ?? s?.createdAt;
  if (t == null) return 0;
  if (typeof t === 'number' && !isNaN(t)) return t;
  if (typeof t?.toMillis === 'function') return t.toMillis();
  if (typeof t?.seconds === 'number') return t.seconds * 1000 + (t.nanoseconds || 0) / 1e6;
  const d = new Date(t);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

/** Most recent session in the list (by timestamp); list is usually already filtered by period. */
function pickLatestSession(sArr: any[]): any | null {
  if (!sArr.length) return null;
  let best = sArr[0];
  let bestMs = getSessionMillis(best);
  for (let i = 1; i < sArr.length; i++) {
    const ms = getSessionMillis(sArr[i]);
    if (ms >= bestMs) {
      best = sArr[i];
      bestMs = ms;
    }
  }
  return best;
}

export function isRecordStatCategory(row: { name: string }): boolean {
  return (
    row.name === 'Quick recall' ||
    row.name === 'Personal recall' ||
    row.name === 'Guess the Silhouettes'
  );
}

export function normalizeSessionCategory(s: any): string {
  return (s?.category || '').toString().toLowerCase().trim().replace(/\s+/g, '-');
}

/** Classic (built-in) vs My Photos — mirrors memoryRecallMode for Memory Flip sessions. */
export function normalizeMemoryFlipMode(session: any): 'classic' | 'my-photos' {
  const m = String(session?.memoryFlipMode ?? 'classic').toLowerCase();
  if (m === 'my-photos' || m === 'personal') return 'my-photos';
  return 'classic';
}

export function isMemoryFlipClassicSession(session: any): boolean {
  if (normalizeSessionCategory(session) !== 'memory-flip') return false;
  return normalizeMemoryFlipMode(session) === 'classic';
}

export function isMemoryFlipMyPhotosSession(session: any): boolean {
  if (normalizeSessionCategory(session) !== 'memory-flip') return false;
  return normalizeMemoryFlipMode(session) === 'my-photos';
}

/** Never rolls into overall accuracy / cards reviewed — those metrics are flashcards + Category Match only. */
const EXCLUDED_FROM_OVERALL_STATS = new Set([
  'memory-recall-challenge',
  'memory-recall',
  'memory-flip',
  'guess-the-silhouettes',
  'guess-the-silhouette',
]);

const INCLUDED_IN_OVERALL_STATS = new Set([
  'people',
  'name-that-memory-people',
  'places',
  'name-that-memory-places',
  'objects',
  'name-that-memory-objects',
  'category-match',
  'categorymatch',
]);

/**
 * Only Name That Memory (People/Places/Objects) and Category Match sessions roll into
 * `overallStats`. Memory Recall and Guess the Silhouettes are excluded.
 */
export function isSessionCountingTowardOverallStats(s: any): boolean {
  const n = normalizeSessionCategory(s);
  if (EXCLUDED_FROM_OVERALL_STATS.has(n)) return false;
  return INCLUDED_IN_OVERALL_STATS.has(n);
}

export function filterSessionsForOverallStats(sessions: any[] | null | undefined): any[] {
  return (sessions || []).filter(isSessionCountingTowardOverallStats);
}

/** Statistics page: switch between Flashcards aggregate, Memory Recall, Guess the Silhouettes, or Memory Flip. */
export type StatisticsGameTab = 'flashcards' | 'memory-recall' | 'silhouettes' | 'memory-flip';

export function filterSessionsForStatisticsTab(
  sessions: any[] | null | undefined,
  tab: StatisticsGameTab
): any[] {
  const list = sessions || [];
  if (tab === 'flashcards') {
    return filterSessionsForOverallStats(list);
  }
  if (tab === 'memory-recall') {
    return list.filter((s) => {
      const n = normalizeSessionCategory(s);
      return n === 'memory-recall-challenge' || n === 'memory-recall';
    });
  }
  if (tab === 'memory-flip') {
    return list.filter((s) => normalizeSessionCategory(s) === 'memory-flip');
  }
  return list.filter((s) => {
    const n = normalizeSessionCategory(s);
    return n === 'guess-the-silhouettes' || n === 'guess-the-silhouette';
  });
}

/** Drop legacy % `accuracy` on recall rows — they use delayedRecallPercent instead. */
export function stripAccuracyFromRecordRows(rows: any[]): any[] {
  return rows.map((r) => {
    if (r.name !== 'Quick recall' && r.name !== 'Personal recall') return r;
    const out = { ...r };
    delete out.accuracy;
    return out;
  });
}

/** Default rows (all zeros); same shape as {@link buildGameCategoryStatsRows}. */
export function emptyCategoryStatsRows(): any[] {
  return buildGameCategoryStatsRows([]);
}

export function buildGameCategoryStatsRows(sessions: any[]): any[] {
  const rows = [
    { name: 'People', icon: '', accuracy: 0, cardsPlayed: 0, avgTime: 0, sessionsPlayed: 0 },
    { name: 'Places', icon: '', accuracy: 0, cardsPlayed: 0, avgTime: 0, sessionsPlayed: 0 },
    { name: 'Objects', icon: '', accuracy: 0, cardsPlayed: 0, avgTime: 0, sessionsPlayed: 0 },
    { name: 'Category Match', icon: '', accuracy: 0, cardsPlayed: 0, avgTime: 0, sessionsPlayed: 0 },
    {
      name: 'Quick recall',
      icon: '',
      cardsPlayed: 0,
      avgTime: 0,
      sessionsPlayed: 0,
      correctResponses: 0,
      totalItems: 0,
      studySetSize: 0,
      recordCorrect: 0,
      recordTotal: 0,
      falseSelections: 0,
      missedTotal: 0,
      recallPhaseTime: 0,
      delayedRecallPercent: 0,
    },
    {
      name: 'Personal recall',
      icon: '',
      cardsPlayed: 0,
      avgTime: 0,
      sessionsPlayed: 0,
      correctResponses: 0,
      totalItems: 0,
      studySetSize: 0,
      recordCorrect: 0,
      recordTotal: 0,
      falseSelections: 0,
      missedTotal: 0,
      recallPhaseTime: 0,
      delayedRecallPercent: 0,
    },
    {
      name: 'Guess the Silhouettes',
      icon: '',
      cardsPlayed: 0,
      avgTime: 0,
      sessionsPlayed: 0,
      accuracy: 0,
      correctResponses: 0,
      totalItems: 0,
    },
    {
      name: 'Classic',
      icon: '',
      accuracy: 0,
      cardsPlayed: 0,
      avgTime: 0,
      sessionsPlayed: 0,
      matchedPairsTotal: 0,
      wrongAttemptsTotal: 0,
      totalMovesTotal: 0,
      flipRoundsPlayed: 0,
      totalFlipTimeSeconds: 0,
    },
    {
      name: 'My photos',
      icon: '',
      accuracy: 0,
      cardsPlayed: 0,
      avgTime: 0,
      sessionsPlayed: 0,
      matchedPairsTotal: 0,
      wrongAttemptsTotal: 0,
      totalMovesTotal: 0,
      flipRoundsPlayed: 0,
      totalFlipTimeSeconds: 0,
    },
  ];

  const byName = (name: string) => rows.find((c) => c.name === name)!;

  const accumulate = (catName: string, sArr: any[]) => {
    if (sArr.length === 0) return;
    let totalQuestions = 0;
    let totalCorrect = 0;
    let totalTime = 0;
    sArr.forEach((s) => {
      totalQuestions += s.totalQuestions || 0;
      totalCorrect += s.correctAnswers || 0;
      totalTime += s.totalTime || 0;
    });
    const row = byName(catName);
    row.cardsPlayed = totalQuestions;
    row.sessionsPlayed = sArr.length;
    row.accuracy = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;
    row.avgTime = totalQuestions > 0 ? Number((totalTime / totalQuestions).toFixed(1)) : 0;
  };

  /** One evaluation per game: use only the latest session (no cross-session sums). */
  const applyRecordFromLatestSession = (catName: string, sArr: any[]) => {
    const row = byName(catName);
    const latest = pickLatestSession(sArr);
    if (!latest) {
      row.correctResponses = 0;
      row.totalItems = 0;
      row.cardsPlayed = 0;
      row.avgTime = 0;
      return;
    }
    const totalQuestions = latest.totalQuestions || 0;
    const totalCorrect = latest.correctAnswers || 0;
    const totalTime = latest.totalTime || 0;
    row.correctResponses = totalCorrect;
    row.totalItems = totalQuestions;
    row.cardsPlayed = totalQuestions;
    row.avgTime = totalQuestions > 0 ? Number((totalTime / totalQuestions).toFixed(1)) : 0;
  };

  /** Sum every session’s correct/total/time (fraction + weighted avg time). */
  const accumulateRecordSessions = (catName: string, sArr: any[]) => {
    const row = byName(catName);
    if (sArr.length === 0) {
      row.correctResponses = 0;
      row.totalItems = 0;
      row.cardsPlayed = 0;
      row.sessionsPlayed = 0;
      row.accuracy = 0;
      row.avgTime = 0;
      return;
    }
    let totalQuestions = 0;
    let totalCorrect = 0;
    let totalTime = 0;
    sArr.forEach((s) => {
      totalQuestions += s.totalQuestions || 0;
      totalCorrect += s.correctAnswers || 0;
      totalTime += s.totalTime || 0;
    });
    row.correctResponses = totalCorrect;
    row.totalItems = totalQuestions;
    row.cardsPlayed = totalQuestions;
    row.sessionsPlayed = sArr.length;
    row.accuracy = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;
    row.avgTime = totalQuestions > 0 ? Number((totalTime / totalQuestions).toFixed(1)) : 0;
  };

  /** Memory Recall (quick or personal): sum totals + delayed recall %, false selections, recall time. */
  const accumulateMemoryRecallSessions = (catName: string, sArr: any[]) => {
    const row = byName(catName);
    if (sArr.length === 0) {
      row.correctResponses = 0;
      row.totalItems = 0;
      row.cardsPlayed = 0;
      row.sessionsPlayed = 0;
      row.avgTime = 0;
      row.studySetSize = 0;
      row.recordCorrect = 0;
      row.recordTotal = 0;
      row.falseSelections = 0;
      row.missedTotal = 0;
      row.recallPhaseTime = 0;
      row.delayedRecallPercent = 0;
      return;
    }

    let totalQuestions = 0;
    let totalCorrect = 0;
    let totalTime = 0;
    let totalFalseSelections = 0;
    let totalMissed = 0;
    sArr.forEach((s) => {
      totalQuestions += s.totalQuestions || 0;
      totalCorrect += s.correctAnswers || 0;
      totalTime += s.totalTime || 0;
      totalFalseSelections += s.falseSelections || 0;
      const missedStored = s.missedCount;
      if (Number.isFinite(missedStored) && missedStored >= 0) {
        totalMissed += missedStored;
      } else {
        totalMissed += Math.max(0, (s.totalQuestions || 0) - (s.correctAnswers || 0));
      }
    });

    row.correctResponses = totalCorrect;
    row.totalItems = totalQuestions;
    row.cardsPlayed = totalQuestions;
    row.sessionsPlayed = sArr.length;
    row.avgTime = totalQuestions > 0 ? Number((totalTime / totalQuestions).toFixed(1)) : 0;

    row.studySetSize = totalQuestions;
    row.recordCorrect = totalCorrect;
    row.recordTotal = totalQuestions;
    row.falseSelections = totalFalseSelections;
    row.missedTotal = totalMissed;
    row.recallPhaseTime = Number((totalTime / Math.max(1, sArr.length)).toFixed(1));
    row.delayedRecallPercent = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;
  };

  const norm = (s: any) => normalizeSessionCategory(s);
  const peopleSessions = sessions.filter((s) => norm(s) === 'people' || norm(s) === 'name-that-memory-people');
  const placesSessions = sessions.filter((s) => norm(s) === 'places' || norm(s) === 'name-that-memory-places');
  const objectsSessions = sessions.filter((s) => norm(s) === 'objects' || norm(s) === 'name-that-memory-objects');
  const cmSessions = sessions.filter((s) => norm(s) === 'category-match' || norm(s) === 'categorymatch');
  const memoryRecallSessions = sessions.filter(
    (s) => norm(s) === 'memory-recall-challenge' || norm(s) === 'memory-recall'
  );
  const silhouetteSessions = sessions.filter(
    (s) => norm(s) === 'guess-the-silhouettes' || norm(s) === 'guess-the-silhouette'
  );
  const memoryFlipSessions = sessions.filter((s) => norm(s) === 'memory-flip');

  accumulate('People', peopleSessions);
  accumulate('Places', placesSessions);
  accumulate('Objects', objectsSessions);
  accumulate('Category Match', cmSessions);
  const quickRecallSessions = memoryRecallSessions.filter(
    (s) => String(s?.memoryRecallMode ?? 'quick').toLowerCase() !== 'personal'
  );
  const personalRecallSessions = memoryRecallSessions.filter(
    (s) => String(s?.memoryRecallMode ?? '').toLowerCase() === 'personal'
  );
  accumulateMemoryRecallSessions('Quick recall', quickRecallSessions);
  accumulateMemoryRecallSessions('Personal recall', personalRecallSessions);
  accumulateRecordSessions('Guess the Silhouettes', silhouetteSessions);

  const classicFlipSessions = memoryFlipSessions.filter((s) => normalizeMemoryFlipMode(s) === 'classic');
  const myPhotosFlipSessions = memoryFlipSessions.filter((s) => normalizeMemoryFlipMode(s) === 'my-photos');

  const accumulateMemoryFlipSessions = (catName: string, sArr: any[]) => {
    const flipRow = byName(catName);
    if (sArr.length === 0) {
      flipRow.accuracy = 0;
      flipRow.cardsPlayed = 0;
      flipRow.avgTime = 0;
      flipRow.sessionsPlayed = 0;
      flipRow.matchedPairsTotal = 0;
      flipRow.wrongAttemptsTotal = 0;
      flipRow.totalMovesTotal = 0;
      flipRow.flipRoundsPlayed = 0;
      flipRow.totalFlipTimeSeconds = 0;
      return;
    }
    let mpSum = 0;
    let waSum = 0;
    let movesSum = 0;
    let tSum = 0;
    let matchDenominator = 0;
    sArr.forEach((s) => {
      const mp = s.matchedPairs ?? s.correctAnswers ?? 0;
      mpSum += mp;
      waSum += s.wrongAttempts ?? 0;
      movesSum += s.totalMoves ?? 0;
      tSum += s.totalTime || 0;
      matchDenominator += s.totalQuestions ?? mp + (s.wrongAttempts ?? 0);
    });
    flipRow.matchedPairsTotal = mpSum;
    flipRow.wrongAttemptsTotal = waSum;
    flipRow.totalMovesTotal = movesSum;
    flipRow.totalFlipTimeSeconds = tSum;
    flipRow.flipRoundsPlayed = sArr.length;
    flipRow.sessionsPlayed = sArr.length;
    flipRow.accuracy =
      matchDenominator > 0 ? Math.max(0, Math.min(100, Math.round((mpSum / matchDenominator) * 100))) : 0;
    flipRow.cardsPlayed = 0;
    flipRow.avgTime = mpSum > 0 ? Number((tSum / mpSum).toFixed(2)) : 0;
  };

  accumulateMemoryFlipSessions('Classic', classicFlipSessions);
  accumulateMemoryFlipSessions('My photos', myPhotosFlipSessions);

  return stripAccuracyFromRecordRows(rows);
}
