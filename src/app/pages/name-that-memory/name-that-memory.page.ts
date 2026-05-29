/**
 * NAME THAT MEMORY GAME
 * 
 * This game shows a flashcard image and asks the user to identify it by name.
 * Each question provides 4 options (1 correct + 3 incorrect).
 * 
 * FLOW:
 * 1. Open the game → the category picker modal appears
 * 2. Choose a category (People/Places/Objects/Custom)
 * 3. Load cards from Firebase and local storage
 * 4. For each question: show the image + 4 shuffled options
 * 5. Answer or skip → show result → continue
 * 6. Finish → show final score and save progress
 */

import { Component, OnInit, OnDestroy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { FirebaseService } from '../../services/firebase.service';
import { ProgressPage } from '../progress/progress.page';
import { AlertController, Platform } from '@ionic/angular';
import { ConfirmService } from '../../services/confirm.service';
import { PatientModeService } from '../../services/patient-mode.service';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPE DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════════

/** Category can be built-in (people/places/objects) or a custom category name */
type Category = 'people' | 'places' | 'objects' | string;

/** Raw card shape from local storage (supports legacy field names) */
interface RawCard {
  id?: string;
  label?: string;
  name?: string;
  image?: string;
  photo?: string;
  photoUrl?: string;
  imagePath?: string;
  category?: string;
}

/** Normalized game card used by the gameplay logic */
interface GameCard {
  id?: string;
  label: string;    // The answer/label for this card
  image: string;    // Image URL or base64
  audio?: string | null;
  duration?: number;
  category: Category;
}

/** Custom category shape stored in local storage */
interface CustomCategory {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  createdAt?: number;
}

/** Raw custom card stored in local storage */
interface RawCustomCard {
  id: string;
  categoryId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt?: number;
}

/** The selected category filter (built-in or custom) */
type Selection =
  | { type: 'builtin'; value: 'people' | 'places' | 'objects' }
  | { type: 'custom'; value: string };

// Local storage keys for custom categories
const CATEGORIES_KEY = 'alala_custom_categories_v1';
const CARDS_PREFIX = 'alala_cards_';
/** Gameplay needs four distinct photo labels (one correct + three choices). */
const MIN_PHOTOS_TO_PLAY = 4;
/** Session is always 10 rounds (with reuse when needed). */
const SESSION_ROUNDS = 10;

// ═══════════════════════════════════════════════════════════════════════════════
// COMPONENT
// ═══════════════════════════════════════════════════════════════════════════════

@Component({
  selector: 'app-name-that-memory',
  templateUrl: './name-that-memory.page.html',
  styleUrls: ['./name-that-memory.page.scss'],
  standalone: false,
})
export class NameThatMemoryPage implements OnInit, OnDestroy {
  
  // ─────────────────────────────────────────────────────────────────────────────
  // UI STATE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Whether patient mode is enabled (hides some controls) */
  isPatientMode = false;
  
  /** List of user-created custom categories */
  userCategories: CustomCategory[] = [];
  
  /** Currently selected category filter (null if none selected yet) */
  selectedFilter: Selection | null = null;

  // ─────────────────────────────────────────────────────────────────────────────
  // CARD COUNTS (for the category picker UI)
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Card counts per category */
  counts: {
    people: number;
    places: number;
    objects: number;
    custom: Record<string, number>;
  } = { people: 0, places: 0, objects: 0, custom: {} };

  // ─────────────────────────────────────────────────────────────────────────────
  // GAME DATA
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** All cards loaded for the selected category */
  allCards: GameCard[] = [];
  
  /** Filtered/deduplicated cards used by the game */
  gameCards: GameCard[] = [];
  
  /** Cards received from Firebase */
  private firebaseCards: GameCard[] = [];

  // ─────────────────────────────────────────────────────────────────────────────
  // CURRENT QUESTION STATE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** The card shown for the current question */
  currentCard: GameCard | null = null;

  /** Intro screen before starting */
  showIntro = true;
  
  /** 4 answer options (shuffled, includes the correct answer) */
  options: string[] = [];
  
  /** Current question number (starts at 1) */
  currentQuestion = 0;
  
  /** Total questions in this game session */
  totalQuestions = SESSION_ROUNDS;
  
  /** Number of correct answers */
  correctAnswers = 0;

  // ─────────────────────────────────────────────────────────────────────────────
  // RESULT/COMPLETION STATE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Whether to show the result panel (correct/incorrect) */
  showResult = false;
  
  /** Whether the last answer was correct */
  isCorrect = false;
  
  /** Whether to show the game-complete modal */
  showGameComplete = false;

  fullscreenImageOpen = false;
  
  /** Flag to complete the game after showing the result */
  private shouldCompleteAfterResult = false;

  // ─────────────────────────────────────────────────────────────────────────────
  // SKIP TRACKING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Number of skipped questions */
  skipCount = 0;
  
  /** IDs of skipped cards */
  skippedCardIds: string[] = [];
  
  /** Labels that have already been asked (to reduce repeats) */
  private askedLabels = new Set<string>();

  /** Pre-generated 10-round schedule for this session (cards can repeat). */
  private sessionDeck: GameCard[] = [];
  private sessionDeckIndex = 0;
  private lastDeckLabel = '';
  
  /** Timestamp when the game started (for duration tracking) */
  private gameStartTime = 0;

  /** Timestamp when the current question started (per-card timing). */
  private questionStartTime = 0;

  /** Per-question details for Recent Sessions drill-down. */
  private sessionItems: Array<{
    /** The correct label for this flashcard. */
    correctAnswer: string;
    /** What the user picked (or null if skipped). */
    selectedAnswer: string | null;
    /** Whether user got it correct (false if skipped). */
    isCorrect: boolean;
    /** Time spent on this question in seconds. */
    durationSeconds: number;
  }> = [];

  /** Guard to avoid recording a question twice. */
  private recordedThisQuestion = false;

  /** Prevents stacked “How to play” modals when setup runs more than once. */
  private introModalBusy = false;

  private introScheduleGen = 0;

  /** Suppress intro after leaving or during play-again restart. */
  private skipIntroOnNextSetup = false;

  private endingGame = false;

  // ─────────────────────────────────────────────────────────────────────────────
  // SUBSCRIPTIONS & TIMERS
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Firebase subscription cleanup function */
  private flashcardsUnsub?: any;

  // NOTE: No fallback names. All answer choices must come from uploaded flashcards only.

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private firebaseService: FirebaseService,
    private alertCtrl: AlertController,
    private platform: Platform,
    private confirmService: ConfirmService,
    private patientModeService: PatientModeService
  ) {}
  
  private hwBackSub?: { unsubscribe: () => void };

  // ═══════════════════════════════════════════════════════════════════════════════
  // LIFECYCLE HOOKS
  // ═══════════════════════════════════════════════════════════════════════════════

  ngOnInit() {
    this.loadPatientModeFromStorage();
    this.userCategories = this.getAllUserCategories();
    this.attachFirebaseFlashcards();

    const qp = this.route.snapshot.queryParamMap;
    const legacy = qp.get('category');
    const hasBuiltin =
      qp.get('builtin') === 'people' ||
      qp.get('builtin') === 'places' ||
      qp.get('builtin') === 'objects' ||
      legacy === 'people' ||
      legacy === 'places' ||
      legacy === 'objects';
    const hasCustom = !!qp.get('custom');
    if (!hasBuiltin && !hasCustom) {
      void this.router.navigate(['/brain-game-category', 'name-that-memory'], { replaceUrl: true });
      return;
    }

    void this.primeFromFirebaseOnce().then(() => {
      this.computeCounts();
      this.applyRouteSelectionFromParams();
    });

    window.addEventListener('card-deleted', () => {
      this.computeCounts();
    });
  }

  ionViewWillEnter() {
    this.userCategories = this.getAllUserCategories();
    this.computeCounts();

    // Hardware back button confirmation.
    try {
      this.hwBackSub?.unsubscribe();
      this.hwBackSub = this.platform.backButton.subscribeWithPriority(10, () => {
        void this.onBackTapped();
      });
    } catch {}
  }

  ngOnDestroy() {
    try { this.flashcardsUnsub?.(); } catch {}
    window.removeEventListener('card-deleted', () => {});
    try { this.hwBackSub?.unsubscribe(); } catch {}
  }

  /** Apply ?builtin= / ?custom= / legacy ?category= after Firebase prime. */
  private applyRouteSelectionFromParams(): void {
    const qp = this.route.snapshot.queryParamMap;
    const legacy = qp.get('category');
    const builtinRaw =
      qp.get('builtin') ||
      (legacy === 'people' || legacy === 'places' || legacy === 'objects' ? legacy : null);
    const custom = qp.get('custom');
    if (builtinRaw === 'people' || builtinRaw === 'places' || builtinRaw === 'objects') {
      this.selectedFilter = { type: 'builtin', value: builtinRaw };
      this.setupNewRun();
    } else if (custom) {
      this.selectedFilter = { type: 'custom', value: custom };
      this.setupNewRun();
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // PATIENT MODE
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Toggle patient mode on/off */
  private loadPatientModeFromStorage() {
    this.isPatientMode = this.patientModeService.isPatientModeEnabled();
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // GAME SETUP
  // ═══════════════════════════════════════════════════════════════════════════════

  /**
   * Initialize a new game run using the selected category.
   * - Loads cards from Firebase/local storage
   * - Filters and deduplicates cards
   * - Resets all game state
   * - Starts the first question
   */
  private setupNewRun() {
    if (!this.selectedFilter) {
      void this.router.navigate(['/brain-game-category', 'name-that-memory']);
      return;
    }

    // Load all cards for the selected category
    this.allCards = this.loadCardsByFilter(this.selectedFilter);

    // Remove duplicate cards (same label + image)
    const seen = new Set<string>();
    this.gameCards = this.allCards.filter(c => {
      const key = `${c.category}::${(c.label || '').toLowerCase()}::${c.image}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return !!c.label && !!c.image; // Require label and image
    });

    // Set total questions (always 10 rounds, with randomized reuse)
    const uniqueCount = new Set(this.gameCards.map(c => c.label.toLowerCase())).size;
    if (uniqueCount < MIN_PHOTOS_TO_PLAY) {
      this.gameCards = [];
      this.totalQuestions = 0;
      void this.confirmService.notify(
        `Add at least ${MIN_PHOTOS_TO_PLAY} photos in this category to play.`,
        'Not enough photos'
      );
      void this.router.navigate(['/brain-game-category', 'name-that-memory'], { replaceUrl: true });
      return;
    }
    this.totalQuestions = SESSION_ROUNDS;

    // Reset all game state
    this.currentCard = null;
    this.options = [];
    this.currentQuestion = 0;
    this.correctAnswers = 0;
    this.skipCount = 0;
    this.skippedCardIds = [];
    this.showResult = false;
    this.isCorrect = false;
    this.showGameComplete = false;
    this.shouldCompleteAfterResult = false;
    this.askedLabels.clear();
    this.sessionDeck = [];
    this.sessionDeckIndex = 0;
    this.lastDeckLabel = '';
    this.sessionItems = [];
    this.questionStartTime = 0;
    this.recordedThisQuestion = false;
    this.endingGame = false;
    this.gameStartTime = Date.now();

    if (this.skipIntroOnNextSetup) {
      this.skipIntroOnNextSetup = false;
      this.showIntro = false;
      if (this.gameCards.length > 0 && this.totalQuestions > 0) {
        this.buildSessionDeck();
        this.startNewQuestion();
      }
      return;
    }

    this.showIntro = true;
    this.scheduleHowToPlayIntro();
  }

  private scheduleHowToPlayIntro(): void {
    this.introScheduleGen++;
    const gen = this.introScheduleGen;
    queueMicrotask(() => {
      if (gen !== this.introScheduleGen) return;
      void this.presentHowToPlayModal();
    });
  }

  startGameFromIntro() {
    this.showIntro = false;
    if (this.gameCards.length > 0 && this.totalQuestions > 0) {
      this.buildSessionDeck();
      this.startNewQuestion();
    }
  }

  private async presentHowToPlayModal(): Promise<void> {
    if (this.gameCards.length === 0 || this.totalQuestions <= 0) return;
    if (!this.showIntro) return;
    if (this.showGameComplete) return;
    if (this.introModalBusy) return;

    this.introModalBusy = true;
    let ok = false;
    try {
      ok = await this.confirmService.confirm({
      title: 'How to play',
      message: [
        'Read this first:',
        '',
        '• Look at the photo.',
        '• Tap the correct name.',
        '• No timer. Take your time.',
      ].join('\n'),
      confirmText: 'Start',
      cancelText: 'Back',
      showDismiss: true,
      });
    } finally {
      this.introModalBusy = false;
    }

    if (!ok) {
      void this.router.navigate(['/brain-games']);
      return;
    }

    this.startGameFromIntro();
  }

  /**
   * Load cards based on the selected filter.
   * - Built-in: load from Firebase or fall back to local storage
   * - Custom: load from local storage
   */
  private loadCardsByFilter(filter: Selection): GameCard[] {
    // Helper to get Firebase cards for a built-in category
    const byCat = (cat: 'people' | 'places' | 'objects') => 
      this.firebaseCards.filter(c => c.category === cat);
    
    // Read cards for each built-in category (Firebase first, local fallback)
    const people = byCat('people').length > 0 ? byCat('people') : this.readCardsWithFallbacks('people');
    const places = byCat('places').length > 0 ? byCat('places') : this.readCardsWithFallbacks('places');
    const objects = byCat('objects').length > 0 ? byCat('objects') : this.readCardsWithFallbacks('objects');

    // Return cards for the selected built-in category
    if (filter.type === 'builtin') {
      const map: Record<'people' | 'places' | 'objects', GameCard[]> = { people, places, objects };
      return map[filter.value].map(c => ({ ...c, category: filter.value }));
    }

    // Return cards for the selected custom category
    if (filter.type === 'custom') {
      const id = filter.value;
      const cats = this.getAllUserCategories();
      const cat = cats.find(c => c.id === id);
      if (!cat) return [];
      
      // Load and filter custom cards (photos only)
      const raw = this.readCustomCards(id).filter(c => c.type === 'photo');
      return raw
        .filter(r => !!r.label && !!r.src)
        .map(r => ({
          id: r.id,
          label: (r.label || 'Untitled').toString().trim(),
          image: (r.src || '').toString().trim(),
          audio: (r as any).audio || null,
          duration: (r as any).duration || 0,
          category: (cat.name || 'custom').toString().trim().toLowerCase()
        }));
    }

    return [];
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // FIREBASE DATA LOADING
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Mag-subscribe sa Firebase flashcards para real-time updates */
  private attachFirebaseFlashcards() {
    try {
      this.flashcardsUnsub?.();
      
      this.flashcardsUnsub = (this.firebaseService as any).subscribeToGameFlashcards?.((cards: any[]) => {
        // Deduplicate and normalize the cards
        const seen = new Set<string>();
        this.firebaseCards = (cards || [])
          .map((c: any) => ({
            id: c.id,
            label: (c.label || '').toString().trim(),
            image: (c.image || c.src || '').toString().trim(),
            audio: c.audio || null,
            duration: c.duration || 0,
            category: (c.category || '').toString().trim().toLowerCase() as Category
          }))
          .filter(c => !!c.label && !!c.image)
          .filter(c => {
            const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });

        // I-cache locally para offline use
        this.cacheGameCardsLocally(this.firebaseCards);
        
        // Update counts
        this.computeCounts();
        
        // Refresh the game if a category is already selected
        if (this.selectedFilter) this.setupNewRun();
      });
    } catch (e) {
      console.error('Failed to attach Firebase flashcards:', e);
    }
  }

  /** Fetch cards from Firebase once (initial load) */
  private async primeFromFirebaseOnce() {
    try {
      const initial = await (this.firebaseService as any).getGameFlashcardsOnce?.();
      if (Array.isArray(initial) && initial.length > 0) {
        this.firebaseCards = initial.map((c: any) => ({
          id: c.id,
          label: c.label,
          image: c.image,
          category: (c.category || '').toString().trim().toLowerCase() as Category
        }));
      } else {
        // Fallback sa cached cards
        const cached = (this.firebaseService as any).getCachedGameFlashcards?.() || [];
        if (cached.length > 0) {
          this.firebaseCards = cached.map((c: any) => ({
            id: c.id,
            label: c.label,
            image: c.image,
            category: (c.category || '').toString().trim().toLowerCase() as Category
          }));
        }
      }
    } catch {}
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // LOCAL STORAGE DATA LOADING
  // ═══════════════════════════════════════════════════════════════════════════════

  /**
   * Read cards from local storage using multiple key fallbacks.
   * This supports legacy naming conventions used in older versions.
   */
  private readCardsWithFallbacks(category: Category): GameCard[] {
    const keys = this.buildKeyCandidates(category);
    const result: GameCard[] = [];
    const seen = new Set<string>();

    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;

      let arr: RawCard[] = [];
      try { arr = JSON.parse(raw); } catch { arr = []; }
      if (!Array.isArray(arr)) continue;

      for (const r of arr) {
        const card = this.normalizeCard(r, category);
        if (!card.label || !card.image) continue;
        
        // Mag-deduplicate
        const k = `${card.label.toLowerCase()}::${card.image}`;
        if (seen.has(k)) continue;
        seen.add(k);
        result.push(card);
      }
    }
    return result;
  }

  /** Maghimo ug possible local storage keys para sa category */
  private buildKeyCandidates(cat: string): string[] {
    const singular = cat.endsWith('s') ? cat.slice(0, -1) : cat;
    return [
      `${cat}Cards`, `${singular}Cards`,
      cat, `${cat}_cards`, `${singular}_cards`,
      `${cat}List`, `${singular}List`,
    ];
  }

  /** Mag-normalize sa raw card data ngadto sa GameCard format */
  private normalizeCard(r: RawCard, category: Category): GameCard {
    const label = (r.label || r.name || '').toString().trim();
    const image = (r.image ?? r.photoUrl ?? r.photo ?? r.imagePath ?? '').toString();
    const audio = (r as any).audio || null;
    const duration = (r as any).duration || 0;
    return { id: r.id, label, image, audio, duration, category };
  }

  /** Get all custom categories from local storage */
  private getAllUserCategories(): CustomCategory[] {
    try {
      const user = this.firebaseService.getCurrentUser();
      const userSpecificKey = user ? `${CATEGORIES_KEY}_${user.uid}` : CATEGORIES_KEY;
      const raw = localStorage.getItem(userSpecificKey);
      const arr = raw ? (JSON.parse(raw) as CustomCategory[]) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { 
      return []; 
    }
  }

  /** Mag-read ug cards para sa specific custom category */
  private readCustomCards(categoryId: string): RawCustomCard[] {
    try {
      const raw = localStorage.getItem(`${CARDS_PREFIX}${categoryId}`);
      return raw ? (JSON.parse(raw) as RawCustomCard[]) : [];
    } catch { 
      return []; 
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // QUESTION GENERATION
  // ═══════════════════════════════════════════════════════════════════════════════

  /**
   * Mag-generate ug bag-o nga pangutana
   * - Magpili ug random unasked card
   * - Maghimo ug 4 ka answer options (1 sakto + 3 sayop)
   * - Shuffles options randomly
   */
  private startNewQuestion() {
    if (this.gameCards.length === 0) {
      this.endGame();
      return;
    }
    if (this.sessionItems.length >= this.totalQuestions) {
      this.endGame();
      return;
    }

    this.currentQuestion = this.sessionItems.length + 1;

    if (!this.sessionDeck.length) {
      this.buildSessionDeck();
    }
    const next = this.sessionDeck[this.sessionDeckIndex] || this.sessionDeck[0];
    this.sessionDeckIndex = Math.min(this.sessionDeckIndex + 1, this.sessionDeck.length);
    this.currentCard = next;
    this.questionStartTime = Date.now();
    this.recordedThisQuestion = false;

    // Maghimo ug sayop nga answer options
    const correct = next.label;
    const distinct = Array.from(
      new Set(this.gameCards.map(c => (c.label || '').trim()).filter(Boolean))
    );
    const wrongPool = distinct.filter(l => l !== correct);
    const wrongs = this.sampleWithoutReplacement(wrongPool, 3);
    const four = [correct, ...wrongs];
    this.options = this.shuffle(four);
    
    // Reset result state
    this.showResult = false;
    this.isCorrect = false;
    this.shouldCompleteAfterResult = false;
  }

  /** Build a 10-round deck using uploaded flashcards only (randomized reuse). */
  private buildSessionDeck(): void {
    const byLabel = new Map<string, GameCard[]>();
    for (const c of this.gameCards) {
      const label = (c.label || '').trim();
      if (!label) continue;
      const key = label.toLowerCase();
      const arr = byLabel.get(key) || [];
      arr.push(c);
      byLabel.set(key, arr);
    }
    const labelKeys = Array.from(byLabel.keys());
    if (labelKeys.length < MIN_PHOTOS_TO_PLAY) {
      this.sessionDeck = [];
      this.sessionDeckIndex = 0;
      return;
    }

    // Choose up to 10 distinct labels for the session.
    const chosenLabelKeys =
      labelKeys.length > SESSION_ROUNDS
        ? this.sampleWithoutReplacement(labelKeys, SESSION_ROUNDS)
        : [...labelKeys];

    // Expand to exactly 10 rounds with reuse and avoid immediate repetition.
    const schedule: string[] = [];
    let last = (this.lastDeckLabel || '').toLowerCase();
    while (schedule.length < SESSION_ROUNDS) {
      const chunk = this.shuffle(chosenLabelKeys);
      for (const lk of chunk) {
        if (schedule.length >= SESSION_ROUNDS) break;
        if (lk === last && chunk.length > 1) continue;
        schedule.push(lk);
        last = lk;
      }
      if (chunk.length === 1 && schedule.length < SESSION_ROUNDS) {
        // Only one label in play (shouldn't happen with MIN=4), but guard anyway.
        schedule.push(chunk[0]);
      }
    }

    this.sessionDeck = schedule.map((lk) => {
      const choices = byLabel.get(lk) || [];
      return choices.length ? choices[Math.floor(Math.random() * choices.length)] : this.gameCards[0];
    });
    this.sessionDeckIndex = 0;
    this.lastDeckLabel = schedule[schedule.length - 1] || '';
  }

  private sampleWithoutReplacement<T>(arr: T[], n: number): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, Math.max(0, Math.min(n, a.length)));
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // ANSWER HANDLING
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Handle when the user selects an answer */
  selectAnswer(choice: string) {
    if (!this.currentCard) return;
    
    const correct = this.currentCard.label;
    
    // Check correctness (exact match or similar)
    this.isCorrect = this.isSimilar(choice, correct) || choice === correct;
    if (this.isCorrect) this.correctAnswers++;

    this.recordQuestion(choice, false);

    // Check whether this is the last question
    this.shouldCompleteAfterResult = this.sessionItems.length >= this.totalQuestions;
    this.showResult = true;
  }

  /** Handle when the user skips the current question */
  skipCurrent() {
    if (!this.currentCard) return;
    
    this.skipCount++;
    if (this.currentCard.id) this.skippedCardIds.push(this.currentCard.id);

    this.recordQuestion(null, true);

    if (this.sessionItems.length >= this.totalQuestions) {
      this.endGame();
    } else {
      this.startNewQuestion();
    }
  }

  /** Continue to the next question after showing the result */
  continueGame() {
    this.showResult = false;

    if (this.shouldCompleteAfterResult || this.sessionItems.length >= this.totalQuestions) {
      this.shouldCompleteAfterResult = false;
      this.endGame();
    } else {
      this.startNewQuestion();
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // GAME COMPLETION
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Get the name of the currently selected category */
  private getCategoryName(): string {
    if (!this.selectedFilter) return 'unknown';
    if (this.selectedFilter.type === 'builtin') {
      return this.selectedFilter.value;
    } else {
      const customCategory = this.userCategories.find(c => c.id === this.selectedFilter!.value);
      return customCategory ? customCategory.name.toLowerCase() : 'custom';
    }
  }

  /** End the game and save progress */
  async endGame() {
    if (this.endingGame || this.showGameComplete) return;
    this.endingGame = true;

    this.showResult = false;
    this.showGameComplete = true;

    const totalTimeSeconds =
      this.gameStartTime > 0 ? Math.round((Date.now() - this.gameStartTime) / 1000) : 0;

    const sessionData = {
      category: this.getCategoryName(),
      totalQuestions: this.totalQuestions,
      correctAnswers: this.correctAnswers,
      skipped: this.skipCount,
      totalTime: totalTimeSeconds,
      items: this.sessionItems.slice(),
      timestamp: Date.now(),
    };

    void this.persistGameSession(sessionData);
  }

  private async persistGameSession(sessionData: {
    category: string;
    totalQuestions: number;
    correctAnswers: number;
    skipped: number;
    totalTime: number;
    items: Array<{
      correctAnswer: string;
      selectedAnswer: string | null;
      isCorrect: boolean;
      durationSeconds: number;
    }>;
    timestamp: number;
  }): Promise<void> {
    try {
      await ProgressPage.saveGameSession(
        this.firebaseService,
        sessionData,
        (window as any).progressPageInstance
      );
    } catch (error) {
      console.error('Error saving Name That Memory session:', error);
    }

    try {
      const key = 'nameThatMemoryHistory';
      const history: any[] = JSON.parse(localStorage.getItem(key) || '[]');
      history.push({
        endedAt: new Date().toISOString(),
        totalQuestions: sessionData.totalQuestions,
        correctAnswers: sessionData.correctAnswers,
        skipCount: sessionData.skipped,
        skippedCardIds: this.skippedCardIds,
        filter: this.selectedFilter,
      });
      localStorage.setItem(key, JSON.stringify(history));
    } catch {
      /* ignore */
    }
  }

  private recordQuestion(selectedAnswer: string | null, skipped: boolean): void {
    if (this.recordedThisQuestion) return;
    if (!this.currentCard) return;

    const startedAt = Number(this.questionStartTime || 0);
    const elapsed = startedAt > 0 ? (Date.now() - startedAt) / 1000 : 0;
    const durationSeconds = Number.isFinite(elapsed) ? Math.max(0, Number(elapsed.toFixed(1))) : 0;

    const correctAnswer = (this.currentCard.label || '').toString();
    const isCorrect = skipped ? false : (selectedAnswer != null ? (this.isSimilar(selectedAnswer, correctAnswer) || selectedAnswer === correctAnswer) : false);

    this.sessionItems.push({
      correctAnswer,
      selectedAnswer,
      isCorrect,
      durationSeconds,
    });

    this.recordedThisQuestion = true;
  }

  /** Close the game complete modal and navigate Home */
  finishGame() {
    this.showGameComplete = false;
    this.showResult = false;
    this.shouldCompleteAfterResult = false;
    void this.router.navigate(['/brain-games']);
  }

  /** Mag-navigate sa add flashcard page */
  goToAddFlashcard() {
    const filter = this.selectedFilter;

    if (filter && filter.type === 'builtin') {
      this.router.navigate(['/add-flashcard'], {
        queryParams: { defaultCategory: filter.value }
      });
      return;
    }

    if (filter && filter.type === 'custom') {
      const cat = this.userCategories.find(c => c.id === filter.value);
      this.router.navigate(['/add-flashcard'], {
        state: {
          defaultCategoryId: filter.value,
          defaultCategoryName: cat?.name ?? null
        }
      });
      return;
    }

    this.router.navigate(['/add-flashcard']);
  }

  /** Restart the game using the same category (no How to play loop). */
  playAgain() {
    this.introScheduleGen++;
    this.showGameComplete = false;
    this.showResult = false;
    this.shouldCompleteAfterResult = false;
    this.skipIntroOnNextSetup = true;
    this.setupNewRun();
  }

  /** Mag-navigate balik sa home */
  goBack() {
    void this.onBackTapped();
  }

  async onBackTapped() {
    // If no question started yet, allow leaving without prompt.
    const midGame =
      (this.currentQuestion > 0) ||
      this.showResult ||
      this.showGameComplete ||
      (this.correctAnswers > 0) ||
      (this.skipCount > 0);

    if (!midGame) {
      this.resetForRestart();
      void this.router.navigate(['/brain-games'], { replaceUrl: true });
      return;
    }

    const leave = await this.confirmService.confirmGameLeave();
    if (leave) {
      this.resetForRestart();
      void this.router.navigate(['/brain-games'], { replaceUrl: true });
    }
  }

  private resetForRestart() {
    this.introScheduleGen++;
    this.currentCard = null;
    this.options = [];
    this.currentQuestion = 0;
    this.totalQuestions = 10;
    this.correctAnswers = 0;
    this.skipCount = 0;
    this.skippedCardIds = [];
    this.sessionItems = [];
    this.showResult = false;
    this.isCorrect = false;
    this.showGameComplete = false;
    this.shouldCompleteAfterResult = false;
    this.askedLabels.clear();
    this.gameStartTime = 0;
    this.endingGame = false;
    this.skipIntroOnNextSetup = false;
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // PROGRESS TRACKING
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Get how many questions have been answered so far */
  private getAnsweredCount(): number {
    if (this.totalQuestions <= 0) return 0;
    if (this.showGameComplete) return this.totalQuestions;
    return Math.min(this.sessionItems.length, this.totalQuestions);
  }

  /** Progress bar percentage (0-100) */
  get progressPct(): number {
    if (this.totalQuestions <= 0) return 0;
    const pct = (this.getAnsweredCount() / this.totalQuestions) * 100;
    return Math.min(100, Math.max(0, Math.round(pct)));
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // UTILITY FUNCTIONS
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Get the image source for the card */
  imgSrc(card: GameCard | null): string {
    return card?.image || '';
  }

  openFullscreenImage(): void {
    if (this.currentCard && this.imgSrc(this.currentCard)) {
      this.fullscreenImageOpen = true;
    }
  }

  closeFullscreenImage(): void {
    this.fullscreenImageOpen = false;
  }

  /** Fisher-Yates shuffle algorithm */
  private shuffle<T>(arr: T[]): T[] {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /** Mag-normalize sa string para comparison (lowercase, walay diacritics, alphanumeric lang) */
  private normalizeToken(s: string): string {
    return s
      .toLowerCase()
      .normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9]/g, '');
  }

  /** Compare two strings for answer matching */
  private isSimilar(a: string, b: string): boolean {
    const na = this.normalizeToken(a);
    const nb = this.normalizeToken(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    
    // Substring similarity check
    if (na.includes(nb) || nb.includes(na)) {
      if (Math.abs(na.length - nb.length) <= 2) return true;
    }
    
    // Levenshtein distance check
    const d = this.levenshtein(na, nb);
    if (Math.max(na.length, nb.length) <= 5) return d <= 1;
    return d <= 2;
  }

  /** Check whether a name is similar to any entry in the set */
  private isSimilarToAny(name: string, normalizedUserSet: Set<string>): boolean {
    const n = this.normalizeToken(name);
    if (normalizedUserSet.has(n)) return true;
    
    for (const u of normalizedUserSet) {
      const d = this.levenshtein(n, u);
      if (Math.max(n.length, u.length) <= 5 ? d <= 1 : d <= 2) return true;
      if (n.includes(u) || u.includes(n)) {
        if (Math.abs(n.length - u.length) <= 2) return true;
      }
    }
    return false;
  }

  /** Compute Levenshtein distance between two strings */
  private levenshtein(a: string, b: string): number {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    
    const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,     // deletion
          dp[i][j - 1] + 1,     // insertion
          dp[i - 1][j - 1] + cost // substitution
        );
      }
    }
    return dp[m][n];
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // CARD COUNT COMPUTATION
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Mag-compute ug card counts para sa tanan nga categories (gamiton sa category picker) */
  private computeCounts() {
    // Read cards from Firebase
    const firebasePeople = this.firebaseCards.filter(c => c.category === 'people');
    const firebasePlaces = this.firebaseCards.filter(c => c.category === 'places');
    const firebaseObjects = this.firebaseCards.filter(c => c.category === 'objects');

    // Read cards from local storage
    const localPeople = this.readCardsWithFallbacks('people');
    const localPlaces = this.readCardsWithFallbacks('places');
    const localObjects = this.readCardsWithFallbacks('objects');

    // Merge and deduplicate counts
    const mergeCounts = (firebase: GameCard[], local: GameCard[]) => {
      const seen = new Set<string>();
      const all = [...firebase, ...local];
      return all.filter(c => {
        const key = `${c.category}::${(c.label || '').toLowerCase()}::${c.image}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).length;
    };

    // Count custom-category cards
    const customCounts: Record<string, number> = {};
    const cats = this.getAllUserCategories();
    for (const c of cats) {
      const list = this.readCustomCards(c.id).filter(r => r.type === 'photo' && r.label && r.src);
      customCounts[c.id] = list.length;
    }

    this.counts = {
      people: mergeCounts(firebasePeople, localPeople),
      places: mergeCounts(firebasePlaces, localPlaces),
      objects: mergeCounts(firebaseObjects, localObjects),
      custom: customCounts
    };
  }

  /** Cache game cards locally for offline access */
  private cacheGameCardsLocally(cards: GameCard[]) {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user ? user.uid : 'anon';
      const cacheKey = `nameThatMemoryCache_${uid}`;
      localStorage.setItem(cacheKey, JSON.stringify(cards));
    } catch (e) {
      console.warn('Failed to cache game cards locally:', e);
    }
  }

  /** Get the appropriate icon for a custom category */
  getCategoryIcon(category: CustomCategory): string {
    const iconMap: { [key: string]: string } = {
      'people': 'people-outline',
      'places': 'location-outline',
      'objects': 'cube-outline',
      'default': 'grid-outline'
    };

    // Mag-map ug emojis to icons
    if (category.emoji) {
      const emojiToIcon: { [key: string]: string } = {
        '👥': 'people-outline',
        '🏠': 'home-outline',
        '📍': 'location-outline',
        '📦': 'cube-outline',
        '⭐': 'star-outline',
        '❤️': 'heart-outline',
        '🎯': 'target-outline',
        '🎨': 'color-palette-outline',
        '🎵': 'musical-notes-outline',
        '🍎': 'nutrition-outline',
        '🚗': 'car-outline',
        '📚': 'library-outline',
        '🎮': 'game-controller-outline',
        '🏆': 'trophy-outline',
        '💎': 'diamond-outline',
        '🎪': 'color-wand-outline'
      };
      return emojiToIcon[category.emoji] || iconMap[category.name?.toLowerCase()] || iconMap['default'];
    }

    return iconMap[category.name?.toLowerCase()] || iconMap['default'];
  }
}
