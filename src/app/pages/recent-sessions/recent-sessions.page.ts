import { Component, OnInit } from '@angular/core';
import { FirebaseService } from '../../services/firebase.service';
import { Location } from '@angular/common';
import { getGameSessionListLabel } from '../../utils/session-display.util';
import { normalizeSessionCategory } from '../../utils/game-category-stats';
import { sessionTimestampToMillis } from '../../utils/session-timestamp.util';
import {
  buildMemoryRecallLabelMapFromRows,
  isMemoryRecallSession,
  loadMemoryRecallPicturesFromLocalStorage,
  memoryRecallFalseSelections,
  memoryRecallListMeta,
  memoryRecallSessionItemDisplayLabel,
  memoryRecallStudyItemBadge,
  mergeMemoryRecallPictureRows,
} from '../../utils/memory-recall-session.util';

@Component({
  selector: 'app-recent-sessions',
  templateUrl: './recent-sessions.page.html',
  styleUrls: ['./recent-sessions.page.scss'],
  standalone: false
})
export class RecentSessionsPage implements OnInit {
  isLoading = true;
  recentSessions: any[] = [];
  selectedSession: any | null = null;
  isSessionModalOpen = false;
  readonly sessionsPageSize = 5;
  visibleSessionCount = 5;
  private memoryRecallLabelsBySrc = new Map<string, string>();

  constructor(
    private firebaseService: FirebaseService,
    private location: Location
  ) {}

  async ngOnInit() {
    // Render immediately; load data in background.
    void this.loadRecentSessions();
    void this.loadMemoryRecallPictureLabels();
  }

  private async loadMemoryRecallPictureLabels(): Promise<void> {
    try {
      const remote = await this.firebaseService.getMemoryRecallPicturesOnce();
      const local = loadMemoryRecallPicturesFromLocalStorage(
        this.firebaseService.memoryRecallPicturesLocalStorageKey()
      );
      const merged = mergeMemoryRecallPictureRows(remote, local);
      this.memoryRecallLabelsBySrc = buildMemoryRecallLabelMapFromRows(merged);
    } catch (e) {
      console.warn('loadMemoryRecallPictureLabels', e);
    }
  }

  async loadRecentSessions() {
    this.isLoading = true;
    try {
      const sessions = await this.firebaseService.getUserGameSessions();
      this.processRecentSessions(sessions);
    } catch (error) {
      console.error('Error loading recent sessions:', error);

      const pid = localStorage.getItem('selectedPatientId') || localStorage.getItem('userId');
      const uid = localStorage.getItem('userId');
      const keyPatient = pid ? `gameSessions_${pid}` : 'gameSessions';
      const keyLegacy = uid ? `gameSessions:${uid}` : 'gameSessions';
      const sessionsData = localStorage.getItem(keyPatient) || localStorage.getItem(keyLegacy);
      if (sessionsData) {
        const sessions = JSON.parse(sessionsData);
        this.processRecentSessions(sessions);
      }
    } finally {
      this.isLoading = false;
    }
  }

  /** Denominator for avg time: matched pairs (Memory Flip) or questions/items (other games). */
  private sessionAvgTimeUnitCount(session: any): number {
    const cat = normalizeSessionCategory(session);
    if (cat === 'memory-flip') {
      const mp = Number(session?.matchedPairs ?? session?.correctAnswers ?? 0);
      return Math.max(1, mp > 0 ? mp : 4);
    }
    const tq = Number(session?.totalQuestions ?? 0);
    return Math.max(1, tq);
  }

  get visibleRecentSessions(): any[] {
    return this.recentSessions.slice(0, this.visibleSessionCount);
  }

  get showSessionsListToggle(): boolean {
    return this.recentSessions.length > this.sessionsPageSize;
  }

  get sessionsListToggleLabel(): string {
    return this.visibleSessionCount < this.recentSessions.length ? 'Show more' : 'Show less';
  }

  toggleSessionsList(): void {
    if (this.visibleSessionCount < this.recentSessions.length) {
      this.visibleSessionCount = Math.min(
        this.visibleSessionCount + this.sessionsPageSize,
        this.recentSessions.length
      );
    } else {
      this.visibleSessionCount = Math.min(this.sessionsPageSize, this.recentSessions.length);
    }
  }

  isMemoryFlipSession(session: any): boolean {
    return String(session?.category || '').toLowerCase() === 'memory-flip';
  }

  isMemoryRecallSession(session: any): boolean {
    return isMemoryRecallSession(session);
  }

  memoryRecallListMeta(session: any): string {
    return memoryRecallListMeta(session, (s) => this.formatSeconds(s, 0));
  }

  memoryRecallFalseSelections(session: any): number {
    return memoryRecallFalseSelections(session);
  }

  memoryRecallStudyItemBadge(item: any): string {
    return memoryRecallStudyItemBadge(item);
  }

  memoryRecallItemLabel(item: any, session: any): string {
    return memoryRecallSessionItemDisplayLabel(item, session, this.memoryRecallLabelsBySrc);
  }

  processRecentSessions(sessions: any[]) {
    const sortedSessions = (sessions || [])
      .filter((session) =>
        Number.isFinite(sessionTimestampToMillis(session.timestamp ?? session.createdAt))
      )
      .sort(
        (a, b) =>
          sessionTimestampToMillis(b.timestamp ?? b.createdAt) -
          sessionTimestampToMillis(a.timestamp ?? a.createdAt)
      )
      .slice(0, 20);

    this.recentSessions = sortedSessions.map((session) => {
      const totalTimeRaw = Number(session.totalTime || 0);
      const totalTimeSeconds = Number.isFinite(totalTimeRaw) ? Math.max(0, totalTimeRaw) : 0;
      const units = this.sessionAvgTimeUnitCount(session);
      const avgTimePerPairSeconds = units > 0 ? totalTimeSeconds / units : 0;
      const rawTs = session.timestamp ?? session.createdAt;
      const ms = sessionTimestampToMillis(rawTs);

      return {
        ...session,
        date: new Date(ms),
        accuracy: this.calculateSessionAccuracy(session),
        durationSeconds: totalTimeSeconds,
        avgTimePerPairSeconds,
      };
    });
    this.visibleSessionCount = this.sessionsPageSize;
  }

  formatSeconds(seconds: number, decimals: number = 1): string {
    const s = Number(seconds);
    const safe = Number.isFinite(s) ? Math.max(0, s) : 0;
    return `${safe.toFixed(decimals)}s`;
  }

  /** Human-readable game name (Memory recall includes Quick vs Personal). */
  sessionListLabel(session: any): string {
    return getGameSessionListLabel(session);
  }

  openSessionDetails(session: any): void {
    if (!session) return;
    this.selectedSession = { ...session };
    this.isSessionModalOpen = true;
    if (isMemoryRecallSession(session) && String(session?.memoryRecallMode ?? '').toLowerCase() === 'personal') {
      void this.loadMemoryRecallPictureLabels();
    }
  }

  closeSessionDetails(): void {
    this.isSessionModalOpen = false;
    this.selectedSession = null;
  }

  hasSessionItemDetails(session: any): boolean {
    return Array.isArray(session?.items) && session.items.length > 0;
  }

  memoryFlipMatchedPairs(session: any): number {
    const matched = Number(session?.matchedPairs ?? session?.correctAnswers ?? 0);
    return Number.isFinite(matched) ? Math.max(0, matched) : 0;
  }

  memoryFlipWrongAttempts(session: any): number {
    const wrong = Number(session?.wrongAttempts ?? 0);
    if (Number.isFinite(wrong) && wrong >= 0) return wrong;
    const total = Number(session?.totalQuestions ?? 0);
    const matched = this.memoryFlipMatchedPairs(session);
    return Math.max(0, total - matched);
  }

  memoryFlipTotalMoves(session: any): number {
    const moves = Number(session?.totalMoves ?? 0);
    return Number.isFinite(moves) ? Math.max(0, moves) : 0;
  }

  calculateSessionAccuracy(session: any): number {
    if (!session.totalQuestions || session.totalQuestions === 0) return 0;
    return Math.round(((session.correctAnswers || 0) / session.totalQuestions) * 100);
  }

  getAccuracyClass(accuracy: number): string {
    if (accuracy >= 80) return 'excellent';
    if (accuracy >= 60) return 'good';
    if (accuracy >= 40) return 'fair';
    return 'poor';
  }

  goBack() {
    this.location.back();
  }
}

