// Angular core: Component decorator + lifecycle hook types
import { Component, OnDestroy } from '@angular/core';
// Navigation service (lakaw gikan niini nga page padung lain route)
import { ActivatedRoute, Router } from '@angular/router';
// Ionic: dialogs + page lifecycle (pag-sulod sa screen → fresh game kung gikan Brain Games)
import { AlertController, ViewWillEnter } from '@ionic/angular';
// App service para ma-connect sa Firebase / patient context
import { FirebaseService } from '../../services/firebase.service';
// Helper para ma-save ang game session results (Progress tracking)
import { ProgressPage } from '../progress/progress.page';
import { ConfirmService } from '../../services/confirm.service';
import { MemoryRecallPersonalSessionService } from '../../services/memory-recall-personal-session.service';
import { MEMORY_RECALL_QUICK_IMAGE_POOL } from '../../constants/memory-recall-quick-image-pool';
import {
  memoryRecallLabelForSrc,
  normalizeMemoryRecallSrc,
} from '../../utils/memory-recall-picture-labels.util';


// Unsa nga “screen/step” ang active karon (gipadagan sa HTML nga `*ngIf="phase === ..."`)
type Phase = 'study' | 'distraction' | 'recall' | 'result';
/** Quick calm task — color match (saved for analytics). */
// Unsa nga klase sa distraction ang gigamit (karon: color match lang)
type DistractionType = 'color';

/** Distinct solids only — no similar shades (red / blue / green / yellow). */
// ID sa distraction colors (limit lang para di confusing ang parehong shades)
type CalmColorId = 'red' | 'blue' | 'green' | 'yellow';

// Usa ka distraction button (naa sulod ang color paint + label + id para logic)
interface CalmColorOption {
  id: CalmColorId; // logical key (mo-match sa referenceColorId)
  hex: string; // CSS color string para sa button background (`[style.background-color]`)
  label: string; // text para sa accessibility (`aria-label`)
}

// Usa ka card sa recall grid (tap para select)
interface RecallCard {
  id: number; // index ID para ma-identify ang card sa click handler
  /** Image URL under `src/assets/` (e.g. `assets/memory-recall/apple.png`). */
  emoji: string; // NOTE: ngalan lang ni nga "emoji" pero string path gihapon sa image
  isSelected: boolean; // user tapped this card in recall phase
  isCorrect?: boolean; // optional flag after submit (kung sakto ba gikan sa studyCards)
}

/** Result screen (imperfect): usa ka column = study slot — top/bottom aligned */
interface ResultAlignedColumn {
  yourSrc: string;
  correctSrc: string;
  /** True when top image is not the studied card for this slot (sayop — red border). */
  yourWrong: boolean;
}

@Component({
  selector: 'app-memory-recall-challenge',
  templateUrl: './memory-recall-challenge.page.html',
  styleUrls: ['./memory-recall-challenge.page.scss'],
  standalone: false,
})
export class MemoryRecallChallengePage implements OnDestroy, ViewWillEnter {
  /** `quick` = built-in pictures (3 study / 6 recall). `personal` = caregiver photos only (3 study / 6 recall). */
  private mode: 'quick' | 'personal' = 'quick';
  /** For personal mode: caregiver-selected image URLs (6–9); study uses 3, recall adds 3 distractors from the rest. */
  private personalSourcePool: string[] | null = null;
  private personalLabelsBySrc = new Map<string, string>();

  get isPersonalMode(): boolean {
    return this.mode === 'personal';
  }

  // =============================================================================
  // Duwa = 4 nga "pages" (parehas sa `phase` sa HTML). Sunod-sunod ni sa flow:
  //   1) study        — tan-awa ang 3 pictures
  //   2) distraction  — color match (calm break)
  //   3) recall       — pilia ang 3 gikan sa 6 cards
  //   4) result       — score + message + Play again / back
  // =============================================================================
  phase: Phase = 'study';

  // --- PAGE 1 — STUDY (unang screen sa round) ---
  // Lista sa 3 image paths nga kinahanglan tan-awon sa study phase
  studyCards: string[] = [];
  /** Quick mode: built-in catalog under `assets/memory-recall/`. */
  private readonly imagePool = MEMORY_RECALL_QUICK_IMAGE_POOL;

  // --- PAGE 2 — DISTRACTION (ikaduhang screen: color match) ---
  distractionType: DistractionType = 'color';
  distractionPrompt = ''; // instruction text nga makita sa distraction UI
  distractionCompleted = false; // na-human ba ang distraction task (para ma-save sa analytics)
  /** Simple colors: klaro kaayo ang kalainan (easy for elderly users). */
  readonly calmColorOptions: CalmColorOption[] = [
    { id: 'red', hex: '#C62828', label: 'Red' },
    { id: 'blue', hex: '#1565C0', label: 'Blue' },
    { id: 'green', hex: '#2E7D32', label: 'Green' },
    { id: 'yellow', hex: '#F9A825', label: 'Yellow' },
  ];
  referenceColorId: CalmColorId = 'red'; // unsa nga color ang target nga dapat tapaton (na-random sa setupDistraction)
  wrongHighlightId: CalmColorId | null = null; // kung sayop ang tap, highlight gamay ang wrong swatch

  // --- PAGE 3 — RECALL (ikatulong screen: 6 cards, max 3 pilion) ---
  // Lista sa 6 recall cards (3 gikan study + 3 distractions)
  recallCards: RecallCard[] = [];
  // Lista sa IDs nga napili na sa recall (para ma-limit ang pilian)
  selectedAnswers: number[] = [];
  /** Order the user tapped cards on (last 3 kept in sync when they change picks) — for result review row. */
  private selectionOrderIds: number[] = [];

  // --- PAGE 4 — RESULT (ikaupat nga screen) + data para sa save ---
  score = 0; // pila ka sakto nga napili
  falseSelections = 0; // pila ka sayop nga napili (gikan sa selected set)
  isPerfectRun = false; // true kung 100% (lahi ang message sa HTML)
  /** Recall-phase duration shown on the result screen (seconds). */
  resultRecallTimeSeconds = 0;

  // Result helpers (so user can learn correct answers)
  correctAnswerCards: string[] = [];
  missedAnswerCards: string[] = [];
  wrongPickedCards: string[] = [];
  /** Imperfect run only: three submitted picks in tap order, `wrong` = not in study set. */
  resultUserPicks: { src: string; wrong: boolean }[] = [];
  /** Imperfect run: columns follow study order — sakto nga napili naka-align sa correct sa ubos. */
  resultAlignedColumns: ResultAlignedColumn[] = [];

  // --- SHARED (gigamit sa daghan nga step) ---
  isBusy = false; // i-lock ang buttons para di ma-double tap
  feedbackMessage = ''; // gamay nga text (dili ang main title sa result — naa sa HTML)
  private feedbackTimeoutId: number | null = null; // browser timer ID — auto-clear sa feedback; i-cancel on leave
  private recallStartedAtMs: number | null = null; // recall start — mao ni basehan sa "Total Time" (recall phase only)

  constructor(
    private router: Router, // page navigation
    private route: ActivatedRoute,
    private alertCtrl: AlertController, // confirmation dialogs
    private firebaseService: FirebaseService, // dependency para ma-save ang session
    private confirmService: ConfirmService,
    private memoryRecallPersonalSession: MemoryRecallPersonalSessionService
  ) {}

  // =============================================================================
  // LIFECYCLE & NAVIGATION (dili “page” sa duwa, pero related sa page)
  // =============================================================================
  ngOnDestroy() {
    // Important: clear timers kung mo-exit sa page (para walay "ghost" message mu-pop later)
    this.clearTimers();
  }

  ionViewWillEnter() {
    const modeParam = this.route.snapshot.queryParamMap.get('mode');
    this.mode = modeParam === 'personal' ? 'personal' : 'quick';
    if (this.isPersonalMode) {
      const srcs = this.memoryRecallPersonalSession.getPersonalGameSources();
      if (!srcs || srcs.length < 6) {
        void this.router.navigate(['/memory-recall-personal']);
        return;
      }
      this.personalSourcePool = srcs.length > 9 ? srcs.slice(0, 9) : [...srcs];
      this.personalLabelsBySrc = this.memoryRecallPersonalSession.getPersonalLabelsBySrc();
      void this.mergePersonalLabelsFromSavedPictures();
    } else {
      this.personalSourcePool = null;
      this.personalLabelsBySrc = new Map();
    }
    // Pag-open niini nga game gikan Brain Games (o bisan unsang pag-balik dinhi): always “Ready?” — dili magpadayon sa recall/distraction nga gihuman sa miaging sulod
    this.resetToReadyScreen();
    void this.presentReadyIntroModal();
  }

  async onBackTapped() {
    // If the round hasn't started yet (still at the initial "Ready?" state), exit immediately.
    if (this.phase === 'study' && (this.studyCards || []).length === 0) {
      this.leaveToMemoryRecallSelection();
      return;
    }

    const leave =
      this.phase === 'result'
        ? await this.confirmService.confirmGameExitAfterComplete()
        : await this.confirmService.confirmGameLeave();
    if (leave) this.leaveToMemoryRecallSelection();
  }

  backToMemoryRecallSelection() {
    this.leaveToMemoryRecallSelection();
  }

  /** I-reset ang tanan ngadto sa initial “Ready?” screen (`studyCards` walay sulod) — walay mid-game nga ma-save. */
  private resetToReadyScreen() {
    this.clearTimers();
    this.recallStartedAtMs = null;
    this.phase = 'study';
    this.isBusy = false;
    this.feedbackMessage = '';
    this.isPerfectRun = false;
    this.studyCards = [];
    this.recallCards = [];
    this.selectedAnswers = [];
    this.score = 0;
    this.falseSelections = 0;
    this.correctAnswerCards = [];
    this.missedAnswerCards = [];
    this.wrongPickedCards = [];
    this.resultUserPicks = [];
    this.resultAlignedColumns = [];
    this.selectionOrderIds = [];
    this.distractionType = 'color';
    this.distractionPrompt = '';
    this.distractionCompleted = false;
    this.wrongHighlightId = null;
    this.referenceColorId = 'red';
  }

  /** Exit challenge → Memory Recall choice screen (Quick vs Personal), not Brain Games. */
  private leaveToMemoryRecallSelection() {
    if (this.isPersonalMode) {
      this.memoryRecallPersonalSession.clear();
    }
    this.resetToReadyScreen();
    void this.router.navigate(['/memory-recall']);
  }

  private async presentReadyIntroModal(): Promise<void> {
    // Only show at the initial "Ready?" state.
    if (this.phase !== 'study') return;
    if ((this.studyCards || []).length !== 0) return;

    const lines = this.isPersonalMode
      ? [
          'Read this first:',
          '',
          '• Study 3 of your photos (no timer).',
          '• Do a quick calm color match.',
          '• Pick the same 3 photos from 6 choices (your other photos mixed in).',
        ]
      : [
          'Read this first:',
          '',
          '• Study 3 cards (no timer).',
          '• Do a quick calm color match.',
          '• Pick the same 3 cards you saw earlier.',
        ];

    const ok = await this.confirmService.confirm({
      title: 'Ready?',
      message: lines.join('\n'),
      confirmText: 'Start',
      cancelText: 'Back',
      showDismiss: true,
    });

    if (!ok) {
      this.leaveToMemoryRecallSelection();
      return;
    }

    this.startNewRound();
  }

  // =============================================================================
  // PAGE 1 — STUDY
  // =============================================================================
  startNewRound() {
    // Bag-ong round (gigamit sa "Start" sa first screen ug "Play Again" sa result screen)
    this.clearTimers();
    this.recallStartedAtMs = null;

    this.phase = 'study';
    this.isBusy = false;
    this.feedbackMessage = '';
    this.isPerfectRun = false;

    const studyN = 3;
    this.studyCards = this.pickUniqueImages(studyN);
    this.recallCards = [];
    this.selectedAnswers = [];
    this.score = 0;
    this.falseSelections = 0;
    this.correctAnswerCards = [];
    this.missedAnswerCards = [];
    this.wrongPickedCards = [];
    this.resultUserPicks = [];
    this.resultAlignedColumns = [];
    this.selectionOrderIds = [];

    this.distractionCompleted = false;
    // I-prepare ang distraction (random color target) bisan wala pa mo "Done" sa study
    this.setupDistraction();
  }

  doneStudying() {
    // "Done" button: gikan study -> distraction
    if (this.phase !== 'study') return;
    if (!this.studyCards.length) return;

    // `setupDistraction()` gicall na sa `startNewRound()` (ready na ang target color)
    this.phase = 'distraction';
    this.isBusy = false;
    this.feedbackMessage = '';
  }

  /** Study phase: `count` images (3). Personal = from caregiver pool only; quick = built-in pool. */
  private pickUniqueImages(count: number): string[] {
    if (this.isPersonalMode && (this.personalSourcePool?.length || 0) > 0) {
      const pool = this.personalSourcePool as string[];
      const n = Math.min(count, pool.length);
      return this.shuffle([...pool]).slice(0, n);
    }
    return this.shuffle([...this.imagePool]).slice(0, count);
  }

  // =============================================================================
  // PAGE 2 — DISTRACTION
  // =============================================================================
  get referenceColorHex(): string {
    // Used by HTML to render the "target" color swatch
    // `c` = usa ka entry gikan `calmColorOptions`; gipangita ang match sa `referenceColorId` para makuha ang `hex`
    return this.calmColorOptions.find(c => c.id === this.referenceColorId)?.hex ?? '#1565C0';
  }

  // `choice` = unsa nga color ang gi-tap sa user (ikumpara sa `referenceColorId`)
  onCalmColorPick(choice: CalmColorId) {
    // Distraction step: gikan distraction -> recall (kung sakto ang color)
    if (this.phase !== 'distraction') return;
    if (this.isBusy) return;
    if (this.distractionCompleted) return;

    if (choice === this.referenceColorId) {
      this.isBusy = true;
      this.wrongHighlightId = null;
      this.distractionCompleted = true;
      // Gamay nga positive feedback una, dayon molarga ug recall
      this.setFeedback('Good job!', 900);
      window.setTimeout(() => this.goToRecall(), 900);
      return;
    }

    this.isBusy = true;
    this.wrongHighlightId = choice;
    this.feedbackMessage = 'That was a good try';
    if (this.feedbackTimeoutId !== null) {
      window.clearTimeout(this.feedbackTimeoutId);
    }
    this.feedbackTimeoutId = window.setTimeout(() => {
      this.feedbackMessage = '';
      this.wrongHighlightId = null;
      this.isBusy = false;
      this.feedbackTimeoutId = null;
    }, 1500);
  }

  private setupDistraction() {
    // I-random ang target color + i-set ang instruction text
    this.distractionType = 'color';
    this.distractionCompleted = false;
    this.isBusy = false;
    this.wrongHighlightId = null;
    const roll = Math.floor(Math.random() * this.calmColorOptions.length); // random index sa calmColorOptions
    this.referenceColorId = this.calmColorOptions[roll].id;
    this.distractionPrompt = 'Tap the same color below.';
  }

  // =============================================================================
  // PAGE 3 — RECALL (gawas gikan distraction → mosulod dinhi)
  // =============================================================================
  private goToRecall() {
    // Distraction -> recall: build ang 6-card deck
    this.isBusy = false;
    this.feedbackMessage = '';
    this.wrongHighlightId = null;
    this.phase = 'recall';
    // Start timer for recall phase only (mao ni gamiton sa Total Time)
    this.recallStartedAtMs = Date.now();
    this.buildRecallDeck();
  }

  private buildRecallDeck() {
    const correct = [...this.studyCards];

    if (!this.isPersonalMode) {
      const distractors = this.imagePool.filter(e => !correct.includes(e));
      const deckEmojis = this.shuffle([...correct, ...distractors.slice(0, 3)]);
      this.recallCards = deckEmojis.map((emoji, idx) => ({
        id: idx,
        emoji,
        isSelected: false,
      }));
      this.selectedAnswers = [];
      this.selectionOrderIds = [];
      return;
    }

    const pool = this.personalSourcePool || [];
    const others = pool.filter(e => !correct.includes(e));
    const distractors = this.shuffle([...others]).slice(0, 3);
    if (distractors.length < 3) {
      console.warn('Personal recall: expected ≥6 images in pool for 3 study + 3 distractors.');
    }
    const deckEmojis = this.shuffle([...correct, ...distractors]);
    this.recallCards = deckEmojis.map((emoji, idx) => ({
      id: idx,
      emoji,
      isSelected: false,
    }));
    this.selectedAnswers = [];
    this.selectionOrderIds = [];
  }

  // `cardId` = `RecallCard.id` gikan sa template click (kung unsa nga card ang gi-tap)
  toggleRecallCard(cardId: number) {
    // Recall step: tap lang para select/unselect (dili ang tanan, limit = 3)
    if (this.phase !== 'recall') return;
    if (this.isBusy) return;

    const card = this.recallCards.find(c => c.id === cardId); // pangitaon ang card nga gi-tap
    if (!card) return;

    const alreadySelected = card.isSelected; // kung naka-select na ba daan
    const maxSelectable = this.studyCards.length; // dapat pareho ra og pilipaon sa recall ug study count (usually 3)

    if (!alreadySelected && this.selectedAnswers.length >= maxSelectable) {
      // Calm hint — no penalties.
      this.setFeedback(`Select ${maxSelectable} cards only 😊`, 1200);
      return;
    }

    card.isSelected = !card.isSelected;
    if (card.isSelected) {
      this.selectionOrderIds.push(cardId);
    } else {
      this.selectionOrderIds = this.selectionOrderIds.filter(id => id !== cardId);
    }
    // Keep a simple list of selected IDs so we can enforce limits easily
    this.selectedAnswers = this.recallCards.filter(c => c.isSelected).map(c => c.id);
  }

  submitRecall() {
    // Submit: compute score -> (1) gamay nga text sa `feedbackMessage` -> (2) `result` screen
    if (this.phase !== 'recall') return;
    if (this.isBusy) return;

    // Required: dapat kompleto ang selection (3) before submit
    const requiredCount = this.studyCards.length;
    if (this.selectedAnswers.length !== requiredCount) {
      this.setFeedback(`Select ${requiredCount} cards before submitting 😊`, 1400);
      return;
    }

    this.isBusy = true;

    const selected = this.recallCards.filter(c => c.isSelected); // tanan napili
    const correct = selected.filter(c => this.studyCards.includes(c.emoji)); // napili nga sakto
    const falseSelected = selected.filter(c => !this.studyCards.includes(c.emoji)); // napili nga sayop
    const missed = this.studyCards.filter(img => !selected.some(s => s.emoji === img));

    this.score = correct.length;
    this.falseSelections = falseSelected.length;

    // Build "review" lists for the result screen
    this.correctAnswerCards = this.studyCards.slice(0);
    this.missedAnswerCards = missed.slice(0);
    this.wrongPickedCards = falseSelected.map(c => c.emoji);

    this.resultUserPicks = this.selectionOrderIds
      .map((id) => this.recallCards.find((c) => c.id === id))
      .filter((c): c is RecallCard => !!c)
      .map((c) => ({
        src: c.emoji,
        wrong: !this.studyCards.includes(c.emoji),
      }));

    this.recallCards.forEach(c => {
      // `c` = usa ka recall card; i-flag ang `isCorrect` para makita sa result UI kung sakto ba ang image gikan study
      c.isCorrect = this.studyCards.includes(c.emoji);
    });

    const percent = Math.round((this.score / this.studyCards.length) * 100); // overall accuracy sa recall
    this.isPerfectRun = percent === 100;
    if (this.isPerfectRun) {
      this.resultUserPicks = [];
      this.resultAlignedColumns = [];
    } else {
      this.buildResultAlignedColumns();
    }

    // NOTE: Kani kay gamay nga message lang while still in recall phase (mobalik blank later).
    // Ang "dagko nga title" sa RESULT screen anaa sa `.page.html` (pero pareho gihapon encouragement style).
    if (percent === 100) this.setFeedback('Good job 😊', 1200);
    else if (percent >= 50) this.setFeedback('Nice try 😊', 1200);
    else this.setFeedback('It’s okay 😊 try again gently', 1200);

    window.setTimeout(() => {
      // Human og gamay nga delay para makita ang encouragement una
      const sessionData = this.buildSessionData();
      this.resultRecallTimeSeconds = Number(sessionData.totalTimeSeconds ?? sessionData.totalTime ?? 0);
      this.phase = 'result';
      this.isBusy = false;
      void ProgressPage.saveGameSession(this.firebaseService, sessionData as any).catch(() => {});
    }, 900);
  }

  // =============================================================================
  // PAGE 4 — RESULT
  // =============================================================================
  /** Imperfect result: study order columns — sakto nga card naka-align sa ubos; sayop nga slot gipuno sa wrong pick. */
  private buildResultAlignedColumns(): void {
    const study = this.correctAnswerCards;
    const picked = new Set(this.recallCards.filter((c) => c.isSelected).map((c) => c.emoji));
    const wrongQueue = this.resultUserPicks.filter((r) => r.wrong).map((r) => r.src);

    this.resultAlignedColumns = study.map((correctSrc) => {
      if (picked.has(correctSrc)) {
        return { yourSrc: correctSrc, correctSrc, yourWrong: false };
      }
      const w = wrongQueue.shift();
      const yourSrc = w ?? correctSrc;
      return { yourSrc, correctSrc, yourWrong: yourSrc !== correctSrc };
    });
  }

  playAgain() {
    // Result -> bag-ong round (balik sa study)
    this.startNewRound();
  }

  get recallPercent(): number {
    // Used for saving results (percent-based metric)
    if (!this.studyCards.length) return 0;
    return Math.round((this.score / this.studyCards.length) * 100);
  }

  get retentionRate(): number {
    // Same as recall percent for this design.
    return this.recallPercent;
  }

  private buildSessionData() {
    // Session data for progress tracking (Firebase)
    const recallDurationSeconds = this.recallStartedAtMs
      ? Math.max(0, Math.round((Date.now() - this.recallStartedAtMs) / 1000))
      : 0;

    const perItemSeconds =
      this.studyCards.length > 0 ? Number((recallDurationSeconds / this.studyCards.length).toFixed(1)) : 0;

    const toLabel = (asset: string): string => {
      if (this.isPersonalMode) {
        return memoryRecallLabelForSrc(asset, this.personalLabelsBySrc);
      }
      const a = asset || '';
      const parts = a.split('/');
      const last = parts[parts.length - 1] || '';
      const base = last.replace(/\.[a-z0-9]+$/i, '');
      return base.replace(/[-_]+/g, ' ').trim() || asset;
    };

    // For Memory Recall: "correct answers" are the studied cards. "patient choice" is whether they selected it.
    const selectedSet = new Set(this.recallCards.filter(c => c.isSelected).map(c => c.emoji));
    const missedCount = Math.max(0, this.studyCards.length - this.score);
    const wrongPickedLabels = this.wrongPickedCards.map((src) => toLabel(src));

    const items = this.studyCards.map((emoji) => {
      const picked = selectedSet.has(emoji);
      return {
        correctAnswer: toLabel(emoji),
        imageSrc: emoji,
        selectedAnswer: picked ? 'Selected' : 'Not selected',
        isCorrect: picked,
        durationSeconds: perItemSeconds,
      };
    });

    return {
      category: 'memory-recall-challenge',
      /** Split Quick vs Personal on the Statistics accuracy chart. */
      memoryRecallMode: this.mode,
      // Canonical fields used by statistics/progress pages
      totalQuestions: this.studyCards.length, // Study Set Size
      correctAnswers: this.score, // Correct Answers
      missedCount,
      wrongPickedLabels,
      skipped: 0, // wala tay skip mechanic ani
      totalTime: recallDurationSeconds, // Total Time = recall phase only
      delayedRecallPercent: this.recallPercent, // Delayed Recall %
      falseSelections: this.falseSelections, // False Selections
      retentionRate: this.retentionRate, // Retention Rate
      distractionCompleted: this.distractionCompleted,
      distractionType: this.distractionType,
      timestamp: Date.now(),
      items,

      // Aliases that match the Memory Recall record schema wording exactly
      studySetSize: this.studyCards.length,
      correctAnswersCount: this.score,
      falseSelectionsCount: this.falseSelections,
      totalTimeSeconds: recallDurationSeconds,
    };
  }

  // =============================================================================
  // HELPERS (gigamit sa multiple pages)
  // =============================================================================
  private async mergePersonalLabelsFromSavedPictures(): Promise<void> {
    if (!this.isPersonalMode) return;
    try {
      const remote = await this.firebaseService.getMemoryRecallPicturesOnce();
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      let local: Array<{ label: string; src: string }> = [];
      try {
        const raw = localStorage.getItem(key);
        local = raw ? (JSON.parse(raw) as typeof local) : [];
      } catch {
        local = [];
      }
      const bySrc = new Map<string, string>();
      for (const p of [...remote, ...local]) {
        const label = (p.label || '').trim();
        const src = (p.src || '').trim();
        if (!label || !src) continue;
        bySrc.set(normalizeMemoryRecallSrc(src), label);
        bySrc.set(src, label);
      }
      bySrc.forEach((label, src) => this.personalLabelsBySrc.set(src, label));
    } catch (e) {
      console.warn('mergePersonalLabelsFromSavedPictures', e);
    }
  }

  private shuffle<T>(arr: T[]): T[] {
    // Mix order fairly (random shuffle)
    const a = [...arr]; // ayaw mutate ang original array diretso
    // Fisher–Yates shuffle: `i` = gikan ubos padung taas; `j` = random index para i-swap uban `i`
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1)); // random swap partner
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // `message` = text nga ipakita sa `feedbackMessage`; `clearAfterMs` = milliseconds before ma-clear automatically
  private setFeedback(message: string, clearAfterMs: number) {
    // Show message, then auto-clear after X ms
    this.feedbackMessage = message;
    if (this.feedbackTimeoutId !== null) window.clearTimeout(this.feedbackTimeoutId);
    this.feedbackTimeoutId = window.setTimeout(() => {
      this.feedbackMessage = '';
      this.feedbackTimeoutId = null;
    }, clearAfterMs);
  }

  private clearTimers() {
    // Safety: stop any pending timeout
    if (this.feedbackTimeoutId !== null) {
      window.clearTimeout(this.feedbackTimeoutId);
      this.feedbackTimeoutId = null;
    }
  }
}
