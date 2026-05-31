import { Component, OnDestroy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ModalController, ViewWillEnter, ViewWillLeave } from '@ionic/angular';

import {
  MEMORY_FLIP_CARD_COUNT,
  MEMORY_FLIP_IMAGE_POOL,
  MEMORY_FLIP_PAIR_COUNT,
} from '../../constants/memory-flip-image-pool';
import { ConfirmService } from '../../services/confirm.service';
import { FirebaseService } from '../../services/firebase.service';
import { ProgressPage } from '../progress/progress.page';
import { MemoryRecallPersonalSessionService } from '../../services/memory-recall-personal-session.service';
import { memoryRecallLabelForSrc } from '../../utils/memory-recall-picture-labels.util';
type Phase = 'menu' | 'play' | 'complete';

interface MemoryFlipCard {
  id: number;
  imageSrc: string;
  imageLabel: string;
  faceUp: boolean;
  matched: boolean;
}

@Component({
  selector: 'app-memory-flip',
  templateUrl: './memory-flip.page.html',
  styleUrls: ['./memory-flip.page.scss'],
  standalone: false,
})
export class MemoryFlipPage implements OnDestroy, ViewWillEnter, ViewWillLeave {
  private readonly imagePool = MEMORY_FLIP_IMAGE_POOL;
  private mode: 'quick' | 'personal' = 'quick';
  private personalSourcePool: string[] | null = null;
  private personalLabelsBySrc = new Map<string, string>();

  get isPersonalMode(): boolean {
    return this.mode === 'personal';
  }
  readonly pairCount = MEMORY_FLIP_PAIR_COUNT;
  readonly cardCount = MEMORY_FLIP_CARD_COUNT;

  phase: Phase = 'menu';
  cards: MemoryFlipCard[] = [];

  isBusy = false;
  private flipBackTimeoutId: number | null = null;
  private completeTimeoutId: number | null = null;
  private firstPickId: number | null = null;

  private introModalBusy = false;
  private routeIntroMicrotaskQueued = false;
  private viewLifecycleActive = false;

  /** Progress / statistics (one saved row per completed round). */
  private roundStartMs: number | null = null;
  private wrongAttempts = 0;
  private totalMoves = 0;

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private alertCtrl: AlertController,
    private confirmService: ConfirmService,
    private modalCtrl: ModalController,
    private firebaseService: FirebaseService,
    private memoryRecallPersonalSession: MemoryRecallPersonalSessionService,
  ) {}
  ngOnDestroy(): void {
    this.clearFlipTimer();
    this.clearCompleteTimer();
  }
  ionViewWillEnter(): void {
    const modeParam = this.route.snapshot.queryParamMap.get('mode');
    this.mode = modeParam === 'personal' ? 'personal' : 'quick';

    if (this.isPersonalMode) {
      const srcs = this.memoryRecallPersonalSession.getPersonalGameSources();
      if (!srcs || srcs.length < this.pairCount) {
        void this.router.navigate(['/memory-recall-personal'], {
          queryParams: { game: 'memory-flip' },
        });
        return;
      }
      this.personalSourcePool = [...srcs];
      this.personalLabelsBySrc = this.memoryRecallPersonalSession.getPersonalLabelsBySrc();
    } else {
      this.personalSourcePool = null;
      this.personalLabelsBySrc = new Map();
    }

    this.viewLifecycleActive = true;
    this.resetToMenu();
    this.enqueueIntroFromRouteEntry();
  }

  async ionViewWillLeave(): Promise<void> {
    this.viewLifecycleActive = false;
    await this.dismissTopConfirmModalIfAny();
  }

  get allMatched(): boolean {
    return this.cards.length === this.cardCount && this.cards.every((c) => c.matched);
  }

  private resetToMenu(): void {
    this.clearFlipTimer();
    this.clearCompleteTimer();
    this.phase = 'menu';
    this.cards = [];
    this.isBusy = false;
    this.firstPickId = null;
  }

  /**
   * Same pattern as Guess the Silhouettes: coalesce route enter so only one intro modal queues.
   */
  private enqueueIntroFromRouteEntry(): void {
    if (!this.viewLifecycleActive || this.phase !== 'menu') return;
    if (this.routeIntroMicrotaskQueued) return;
    this.routeIntroMicrotaskQueued = true;
    queueMicrotask(() => {
      this.routeIntroMicrotaskQueued = false;
      if (!this.viewLifecycleActive || this.phase !== 'menu') return;
      void this.presentReadyIntroModal();
    });
  }

  private async dismissTopConfirmModalIfAny(): Promise<void> {
    try {
      const top = await this.modalCtrl.getTop();
      if (top) await top.dismiss();
    } catch {
      /* ignore */
    }
  }

  /**
   * Instructions = same ConfirmService sheet as Guess the Silhouettes (`app-confirm-modal`).
   */
  private async presentReadyIntroModal(): Promise<void> {
    if (this.phase !== 'menu' || this.introModalBusy) return;
    this.introModalBusy = true;
    try {
      const ok = await this.confirmService.confirm({
        title: 'Ready to play?',
        message: (this.isPersonalMode
          ? [
              'Read this first:',
              '',
              `• You will see ${this.cardCount} cards with your family photos.`,
              '• Tap two cards to try to find matching pairs.',
              '• When two cards match, they stay open.',
              '• No timer — take your time.',
            ]
          : [
              'Read this first:',
              '',
              `• You will see ${this.cardCount} cards with hidden pictures.`,
              '• Tap two cards to try to find matching pairs.',
              '• When two cards match, they stay open.',
              '• No timer — take your time.',
            ]
        ).join('\n'),
        confirmText: 'Start',
        cancelText: 'Back',
        showDismiss: true,
      });

      if (!ok) {
        void this.backToBrainGames();
        return;
      }

      this.startGame();
    } finally {
      this.introModalBusy = false;
    }
  }

  startGame(): void {
    this.clearFlipTimer();
    this.clearCompleteTimer();
    this.firstPickId = null;
    this.isBusy = false;
    this.wrongAttempts = 0;
    this.totalMoves = 0;
    this.roundStartMs = Date.now();
    this.cards = this.buildDeckWithFallback();
    this.phase = 'play';
  }

  /**
   * Picks 4 random images, duplicates to pairs, shuffles to 8 cards.
   * Regenerates until exactly 8 cards (defensive).
   */
  private buildDeckWithFallback(): MemoryFlipCard[] {
    for (let attempt = 0; attempt < 12; attempt++) {
      const deck = this.buildDeckOnce();
      if (deck.length === this.cardCount) return deck;
    }
    return this.buildDeckDeterministicFallback();
  }
  private getActiveImagePool(): string[] {
    if (this.isPersonalMode && (this.personalSourcePool?.length || 0) >= this.pairCount) {
      return this.personalSourcePool as string[];
    }
    return [...this.imagePool];
  }

  private buildDeckOnce(): MemoryFlipCard[] {
    const pool = this.getActiveImagePool();
    if (pool.length < this.pairCount) return [];

    const picked = this.shuffle([...pool]).slice(0, this.pairCount);
    if (picked.length < this.pairCount) return [];

    const pairItems = [...picked, ...picked];
    const shuffled = this.shuffle(pairItems);

    return shuffled.map((item, index) => this.toCard(index, item));
  }

  /** Last-resort ordered deck so the UI never stays empty. */
  private buildDeckDeterministicFallback(): MemoryFlipCard[] {
    const base = this.getActiveImagePool().slice(0, this.pairCount);
    const pairItems = [...base, ...base];
    return pairItems.map((item, index) => this.toCard(index, item));
  }

  private toCard(id: number, imageSrc: string): MemoryFlipCard {
    return {
      id,
      imageSrc,
      imageLabel: this.labelForSrc(imageSrc),
      faceUp: false,
      matched: false,
    };
  }

  /** Same filename → label pattern as Memory Recall quick mode. */
  private labelForSrc(src: string): string {
    if (this.isPersonalMode) {
      return memoryRecallLabelForSrc(src, this.personalLabelsBySrc);
    }
    const parts = (src || '').split('/');
    const last = parts[parts.length - 1] || '';
    const base = last.replace(/\.[a-z0-9]+$/i, '');
    const words = base.replace(/[-_]+/g, ' ').trim();
    if (!words) return 'Picture';
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  private shuffle<T>(arr: T[]): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  trackByCardId(_index: number, card: MemoryFlipCard): number {
    return card.id;
  }

  onCardTap(card: MemoryFlipCard): void {
    if (this.phase !== 'play') return;
    if (this.isBusy) return;
    if (card.matched) return;
    if (card.faceUp) return;

    card.faceUp = true;
    this.totalMoves += 1;

    if (this.firstPickId === null) {
      this.firstPickId = card.id;
      return;
    }

    const first = this.cards.find((c) => c.id === this.firstPickId);
    this.firstPickId = null;

    if (!first || first.id === card.id) return;

    if (first.imageSrc === card.imageSrc) {
      first.matched = true;
      card.matched = true;
      if (this.allMatched) {
        const elapsedSec =
          this.roundStartMs != null ? Math.max(0, Math.round((Date.now() - this.roundStartMs) / 1000)) : 0;
        this.clearCompleteTimer();
        this.completeTimeoutId = window.setTimeout(() => {
          this.phase = 'complete';
          this.completeTimeoutId = null;
          void this.saveCompletedRoundToProgress(elapsedSec);
        }, 400);
      }
      return;
    }

    this.wrongAttempts += 1;
    this.isBusy = true;
    this.clearFlipTimer();
    this.flipBackTimeoutId = window.setTimeout(() => {
      first.faceUp = false;
      card.faceUp = false;
      this.isBusy = false;
      this.flipBackTimeoutId = null;
    }, 950);
  }

  playAgain(): void {
    this.startGame();
  }

  async backToBrainGames(): Promise<void> {
    if (this.isPersonalMode) {
      this.memoryRecallPersonalSession.clear();
    }
    await this.dismissTopConfirmModalIfAny();
    this.resetToMenu();
    void this.router.navigate(['/memory-flip']);
  }

  /** Alias — delegates to `backToBrainGames`. */
  goBackToBrainGames(): void {
    void this.backToBrainGames();
  }

  async onBackTapped(): Promise<void> {
    if (this.phase === 'menu') {
      await this.dismissTopConfirmModalIfAny();
      void this.backToBrainGames();
      return;
    }

    const leave = await this.confirmService.confirmGameLeave();
    if (leave) void this.backToBrainGames();
  }

  private clearFlipTimer(): void {
    if (this.flipBackTimeoutId !== null) {
      window.clearTimeout(this.flipBackTimeoutId);
      this.flipBackTimeoutId = null;
    }
  }

  private clearCompleteTimer(): void {
    if (this.completeTimeoutId !== null) {
      window.clearTimeout(this.completeTimeoutId);
      this.completeTimeoutId = null;
    }
  }

  private async saveCompletedRoundToProgress(totalTimeSeconds: number): Promise<void> {
    if (!this.allMatched) return;
    const matchedPairs = this.pairCount;
    const wrongAttempts = this.wrongAttempts;
    const totalMoves = this.totalMoves;
    const totalQuestions = matchedPairs + wrongAttempts;

    const sessionData = {
      category: 'memory-flip',
      /** Split Classic vs My Photos on Statistics / Category Performance (same pattern as memoryRecallMode). */
      memoryFlipMode: this.isPersonalMode ? 'my-photos' : 'classic',
      matchedPairs,
      wrongAttempts,
      completionPercentage: 100,
      totalMoves,
      totalTime: totalTimeSeconds,
      completed: true,
      skipped: 0,
      totalQuestions,
      correctAnswers: matchedPairs,
    };

    try {
      await ProgressPage.saveGameSession(this.firebaseService, sessionData as any);
    } catch {
      /* non-blocking — same pattern as Memory Recall */
    }
  }
}
