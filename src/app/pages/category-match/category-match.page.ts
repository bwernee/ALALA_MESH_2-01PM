/**
 * CATEGORY MATCH GAME
 * 
 * This game shows a flashcard image and asks the user to identify its category.
 * Each question provides 4 category options (1 correct + 3 incorrect).
 * 
 * FLOW:
 * 1. Open the game → the category picker modal appears
 * 2. Choose a category (People/Places/Objects/Custom)
 * 3. Load cards from Firebase and local storage
 * 4. For each question: show the image + 4 shuffled category options
 * 5. Answer or skip → show result → continue
 * 6. Finish → show final score and save progress
 */

import { Component, OnInit, OnDestroy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { FirebaseService } from '../../services/firebase.service';
import { ProgressPage } from '../progress/progress.page';
import { AlertController, ModalController, Platform } from '@ionic/angular';
import { ConfirmService } from '../../services/confirm.service';
import { PatientModeService } from '../../services/patient-mode.service';
import {
  CATEGORY_MATCH_MIN_PER_CATEGORY,
  CATEGORY_MATCH_NOT_ENOUGH_MESSAGE,
  evaluateCategoryMatchReadiness,
} from '../../utils/category-match-readiness.util';
import { removeBuiltinFlashcardFromLocalStorage } from '../../utils/flashcard-local-cache.util';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPE DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════════

/** Category is stored as a plain string */
type Category = string;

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
  label: string;      // Card label/answer
  image: string;      // Image URL or base64
  audio?: string | null;
  duration?: number;
  category: Category; // Card category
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

// Local storage keys for custom categories
const CATEGORIES_KEY = 'alala_custom_categories_v1';
const CARDS_PREFIX = 'alala_cards_';
/** Session is always 10 rounds (with reuse when needed). */
const SESSION_ROUNDS = 10;
/** Fixed answer choices for Category Match. */
const BUILTIN_CATEGORY_OPTIONS = ['People', 'Places', 'Objects'] as const;

// ═══════════════════════════════════════════════════════════════════════════════
// COMPONENT
// ═══════════════════════════════════════════════════════════════════════════════

@Component({
  selector: 'app-category-match',
  templateUrl: './category-match.page.html',
  styleUrls: ['./category-match.page.scss'],
  standalone: false,
})
export class CategoryMatchPage implements OnInit, OnDestroy {
  
  // ─────────────────────────────────────────────────────────────────────────────
  // UI STATE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Whether patient mode is enabled (hides some controls) */
  isPatientMode = false;
  
  /** List of user-created custom categories */
  userCategories: CustomCategory[] = [];
  
  /** Currently selected category filter */
  selectedFilter: { type: 'builtin' | 'custom'; value: string } | null = null;

  // ─────────────────────────────────────────────────────────────────────────────
  // CARD COUNTS (for the category picker UI)
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** Card counts per category */
  counts: { 
    people: number; 
    places: number; 
    objects: number; 
    custom: Record<string, number> 
  } = { people: 0, places: 0, objects: 0, custom: {} };

  /** Shown while Firebase + local cards are loading. */
  cardsLoading = true;

  /** Per-category counts for the not-enough screen. */
  requirementCounts = { people: 0, places: 0, objects: 0 };

  readonly minPerCategory = CATEGORY_MATCH_MIN_PER_CATEGORY;
  readonly notEnoughMessage = CATEGORY_MATCH_NOT_ENOUGH_MESSAGE;

  private initialCardsPrimed = false;

  // ─────────────────────────────────────────────────────────────────────────────
  // GAME DATA
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** All cards available for the game */
  gameCards: GameCard[] = [];
  
  /** Tanan nga available nga categories */
  allCategories: string[] = [];
  
  /** Cards received from Firebase */
  private firebaseCards: GameCard[] = [];

  // ─────────────────────────────────────────────────────────────────────────────
  // CURRENT QUESTION STATE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /** The card shown for the current question */
  currentCard: GameCard | null = null;

  /** Intro screen before starting */
  showIntro = true;
  
  /** 4 category options (shuffled, includes the correct answer) */
  options: string[] = [];
  
  /** Karon nga pangutana number (nagsugod sa 1) */
  currentQuestion = 0;
  
  /** Total questions in this game session */
  totalQuestions = SESSION_ROUNDS;
  
  /** Pila na ka sakto nga tubag */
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
  
  /** Mga ID sa gi-skip nga cards */
  skippedCardIds: string[] = [];
  
  /** Mga labels nga na-pangutana na (para di mausab) */
  private askedLabels = new Set<string>();

  /** Pre-generated 10-round schedule for this session (cards can repeat). */
  private sessionDeck: GameCard[] = [];
  private sessionDeckIndex = 0;
  private lastDeckKey = '';

  /** Timestamp when the game started (for total duration tracking). */
  private gameStartTime = 0;

  /** Timestamp when the current question started (per-card timing). */
  private questionStartTime = 0;

  /** Per-question details for Recent Sessions drill-down. */
  private sessionItems: Array<{
    correctAnswer: string;
    selectedAnswer: string | null;
    isCorrect: boolean;
    durationSeconds: number;
  }> = [];

  /** Guard to avoid recording a question twice. */
  private recordedThisQuestion = false;

  /** Coalesce multiple rapid setupNewRun + intro (Firebase + ionView both fire). */
  private introScheduleGen = 0;

  /** Prevents stacking two “How to play” confirms when setup runs twice before the first await yields. */
  private introModalBusy = false;

  /** True while navigating away — suppress How to play after Leave / back. */
  private navigatingAway = false;

  private endingGame = false;

  // NOTE: No default/fake categories. All choices must come from uploaded flashcards only.

  /** Firebase subscription cleanup function */
  private gcUnsub?: any;

  private readonly onFlashcardDeleted = (e: Event): void => {
    const detail = (e as CustomEvent<{ cardId?: string; category?: string }>).detail;
    const cardId = detail?.cardId;
    const category = (detail?.category || '').toLowerCase();

    if (cardId) {
      this.firebaseCards = this.firebaseCards.filter((c) => c.id !== cardId);
      this.cacheGameCardsLocally(this.firebaseCards);

      const user = this.firebaseService.getCurrentUser();
      const uid = user?.uid;
      if (uid) {
        const prefixByCategory: Record<string, 'peopleCards' | 'placesCards' | 'objectsCards'> = {
          people: 'peopleCards',
          places: 'placesCards',
          objects: 'objectsCards',
        };
        const prefix = prefixByCategory[category];
        if (prefix) {
          removeBuiltinFlashcardFromLocalStorage(
            prefix,
            uid,
            cardId,
            localStorage.getItem('selectedPatientId')
          );
        }
      }
    }

    this.refreshGameCardsAfterDeletion();
  };

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private firebaseService: FirebaseService,
    private alertCtrl: AlertController,
    private modalCtrl: ModalController,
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
    this.attachFirebaseFlashcards();
    this.loadUserCategories();

    void this.primeFromFirebaseOnce().then(() => {
      this.initialCardsPrimed = true;
      this.cardsLoading = false;
      this.computeCounts();
      this.applyRouteSelectionFromParams();
      if (!this.navigatingAway) {
        this.setupNewRun();
      }
    });

    window.addEventListener('flashcard-deleted', this.onFlashcardDeleted);
    window.addEventListener('card-deleted', this.onFlashcardDeleted);
  }

  ngOnDestroy(): void {
    try { this.gcUnsub?.(); } catch {}
    try { this.hwBackSub?.unsubscribe(); } catch {}
    window.removeEventListener('flashcard-deleted', this.onFlashcardDeleted);
    window.removeEventListener('card-deleted', this.onFlashcardDeleted);
  }

  ionViewWillEnter() {
    this.navigatingAway = false;
    this.loadUserCategories();

    if (this.initialCardsPrimed) {
      this.computeCounts();
      this.applyRouteSelectionFromParams();
      if (this.shouldStartFreshRun()) {
        this.setupNewRun();
      }
    } else {
      this.cardsLoading = true;
    }

    // Hardware back button confirmation.
    try {
      this.hwBackSub?.unsubscribe();
      this.hwBackSub = this.platform.backButton.subscribeWithPriority(10, () => {
        void this.onBackTapped();
      });
    } catch {}
  }

  ionViewWillLeave() {
    this.navigatingAway = true;
    this.introScheduleGen++;
  }

  private async dismissTopOverlayModal(): Promise<void> {
    try {
      const top = await this.modalCtrl.getTop();
      await top?.dismiss();
    } catch {
      /* ignore */
    }
  }

  private applyRouteSelectionFromParams(): void {
    const qp = this.route.snapshot.queryParamMap;
    const legacy = qp.get('category');
    const builtinRaw =
      qp.get('builtin') ||
      (legacy === 'people' || legacy === 'places' || legacy === 'objects' ? legacy : null);
    const custom = qp.get('custom');
    // Category Match should work without forcing a "Pick memory set" screen.
    // If params exist, honor them; otherwise default to built-in sets only.
    if (builtinRaw === 'people' || builtinRaw === 'places' || builtinRaw === 'objects') {
      this.selectedFilter = { type: 'builtin', value: builtinRaw };
    } else if (custom) {
      this.selectedFilter = { type: 'custom', value: custom };
    } else {
      this.selectedFilter = null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // PATIENT MODE
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Load patient mode (set via bottom nav + confirmation on Home / Settings / Profile / Progress). */
  private loadPatientModeFromStorage() {
    this.isPatientMode = this.patientModeService.isPatientModeEnabled();
  }

  /** Load user categories from local storage */
  private loadUserCategories() {
    try {
      const user = this.firebaseService.getCurrentUser();
      const userSpecificKey = user ? `${CATEGORIES_KEY}_${user.uid}` : CATEGORIES_KEY;
      const raw = localStorage.getItem(userSpecificKey);
      this.userCategories = raw ? JSON.parse(raw) as CustomCategory[] : [];
    } catch { 
      this.userCategories = []; 
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // GAME SETUP
  // ═══════════════════════════════════════════════════════════════════════════════

  private shouldStartFreshRun(): boolean {
    return (
      !this.showGameComplete &&
      !this.showResult &&
      this.sessionItems.length === 0 &&
      this.currentQuestion === 0 &&
      !this.currentCard
    );
  }

  /**
   * Mag-initialize ug bag-o nga game run
   * - Mag-load ug tanan nga cards
   * - Mag-filter base sa gipili nga category
   * - Mag-reset sa tanan nga game state
   * - Starts the first question when requirements are met
   */
  private setupNewRun() {
    if (!this.initialCardsPrimed) return;

    this.loadAllCardsAndCategories();
    this.applyBuiltinCardFilter();

    const uniqueCards = this.uniqueCardsForSession(this.gameCards);
    const readiness = evaluateCategoryMatchReadiness(uniqueCards);
    this.requirementCounts = {
      people: readiness.people,
      places: readiness.places,
      objects: readiness.objects,
    };

    if (!readiness.ready) {
      this.gameCards = [];
      this.totalQuestions = 0;
      this.showIntro = false;
      this.currentCard = null;
      this.sessionDeck = [];
      return;
    }

    this.gameCards = uniqueCards;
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
    this.lastDeckKey = '';
    this.sessionItems = [];
    this.gameStartTime = Date.now();
    this.questionStartTime = 0;
    this.recordedThisQuestion = false;
    this.endingGame = false;
    this.showIntro = false;
    this.introScheduleGen++;

    this.buildSessionDeck();
    this.startNewQuestion();
  }

  private scheduleHowToPlayIntro(): void {
    this.introScheduleGen++;
    const gen = this.introScheduleGen;
    queueMicrotask(() => {
      if (gen !== this.introScheduleGen || this.navigatingAway) return;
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
    if (this.navigatingAway) return;
    if (this.gameCards.length === 0 || this.totalQuestions <= 0) return;
    if (!this.showIntro) return;
    if (this.introModalBusy) return;

    this.introModalBusy = true;
    let ok = false;
    try {
      ok = await this.confirmService.confirm({
        title: 'Ready to play?',
        message: [
          'Read this first:',
          '',
          '• Look at the photo.',
          '• Tap People, Places, or Objects.',
          '• No timer. Take your time.',
        ].join('\n'),
        confirmText: 'Start',
        cancelText: 'Back',
        showDismiss: true,
      });
    } finally {
      this.introModalBusy = false;
    }

    if (this.navigatingAway) return;

    if (!ok) {
      this.navigatingAway = true;
      this.introScheduleGen++;
      void this.router.navigate(['/brain-games']);
      return;
    }

    this.startGameFromIntro();
  }

  /** Filter cards based on the selected category */
  private filterCardsBySelection() {
    if (!this.selectedFilter) return;
    
    if (this.selectedFilter.type === 'builtin') {
      // Para sa builtin categories, i-filter base sa normalized category
      const cat = this.selectedFilter.value;
      this.gameCards = this.gameCards.filter(c => 
        this.normalizeCategoryForStorage(c.category) === cat
      );
    } else if (this.selectedFilter.type === 'custom') {
      // For custom categories, load cards from local storage
      const categoryId = this.selectedFilter.value;
      const customCards = this.readCustomCards(categoryId);
      const catName = this.userCategories.find(uc => uc.id === categoryId)?.name || categoryId;
      
      this.gameCards = customCards
        .filter(c => c.label && c.src)
        .map(c => ({
          id: c.id,
          label: c.label || '',
          image: c.src,
          audio: c.audio || null,
          duration: c.duration || 0,
          category: catName
        }));
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // FIREBASE DATA LOADING
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Mag-subscribe sa Firebase flashcards para real-time updates */
  private attachFirebaseFlashcards() {
    try {
      this.gcUnsub?.();
      
      this.gcUnsub = this.firebaseService.subscribeToGameFlashcards((cards) => {
        this.firebaseCards = (cards || []).map((c: any) => ({
          id: c.id,
          label: c.label,
          image: c.image || c.src || '',
          category: (c.category || '').toString(),
        }));

        this.cacheGameCardsLocally(this.firebaseCards);

        const midGame =
          this.sessionItems.length > 0 ||
          this.showResult ||
          this.showGameComplete ||
          (this.currentQuestion > 0 && !!this.currentCard);

        if (midGame) {
          this.refreshGameCardsAfterDeletion();
          return;
        }

        if (!this.navigatingAway && this.initialCardsPrimed) {
          this.setupNewRun();
        }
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
        this.firebaseCards = this.mapFirebaseRows(initial);
        return;
      }
    } catch {
      /* fall through to cache */
    }

    const cached = this.loadCachedFirebaseCards();
    if (cached.length > 0) {
      this.firebaseCards = cached;
    }
  }

  private mapFirebaseRows(rows: any[]): GameCard[] {
    return (rows || []).map((c: any) => ({
      id: c.id,
      label: c.label,
      image: c.image || c.src || '',
      category: (c.category || '').toString(),
    }));
  }

  private loadCachedFirebaseCards(): GameCard[] {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user?.uid || localStorage.getItem('userId') || 'anon';
      const raw = localStorage.getItem(`categoryMatchCache_${uid}`);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return this.mapFirebaseRows(arr).filter((c) => !!c.label && !!c.image);
    } catch {
      return [];
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // CARD LOADING (Local Storage + Firebase)
  // ═══════════════════════════════════════════════════════════════════════════════

  /**
   * Mag-load ug tanan nga cards ug categories
   * - Merges Firebase cards and local storage cards
   * - Deduplicates
   * - Builds the allCategories list
   */
  private loadAllCardsAndCategories() {
    // Start with Firebase cards
    let merged: GameCard[] = this.firebaseCards.slice();
    const seen = new Set<string>(merged.map(c => `${c.label.toLowerCase()}::${c.image}::${c.category}`));

    // Mga possible local storage keys nga i-scan (incl. patient-scoped keys like peopleCards_uid_pid)
    const keysToScan = [
      // People
      'peopleCards', 'personCards', 'people', 'people_cards', 'person_cards', 'peopleList', 'personList',
      // Places
      'placesCards', 'placeCards', 'places', 'places_cards', 'place_cards', 'placesList', 'placeList',
      // Objects
      'objectsCards', 'objectCards', 'objects', 'objects_cards', 'object_cards', 'objectsList', 'objectList',
      // Generic
      'cards', 'memories', 'memoryCards'
    ];

    // Add any dynamic keys currently in storage that match our prefixes (e.g., peopleCards_uid_pid).
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) || '';
        if (/^(people|places|objects)Cards_/i.test(k)) keysToScan.push(k);
      }
    } catch {}

    // Helper function para mu-add ug card
    const pushCard = (r: RawCard, fallbackCategory: string | null) => {
      const label = (r.label || r.name || '').toString().trim();
      const image = (r.image ?? r.photoUrl ?? r.photo ?? r.imagePath ?? '').toString().trim();
      const rawCat = (r.category ?? fallbackCategory ?? '').toString().trim();
      const cat = this.normalizeCategoryForStorage(rawCat) || 'uncategorized';
      if (!label || !image) return;
      
      // Skip duplicates
      const key = `${label.toLowerCase()}::${image}::${cat}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push({ id: r.id, label, image, category: cat });
    };

    // Mag-scan sa tanan nga local storage keys
    for (const key of keysToScan) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      
      let arr: RawCard[] = [];
      try { arr = JSON.parse(raw); } catch { arr = []; }
      if (!Array.isArray(arr)) continue;

      // Determine fallback category based on the key name
      let fallback: string | null = null;
      if (/people|person/i.test(key)) fallback = 'people';
      else if (/place/i.test(key)) fallback = 'places';
      else if (/object/i.test(key)) fallback = 'objects';

      for (const r of arr) pushCard(r, fallback);
    }

    // Mag-load ug custom category cards
    const { cards: customCards, categories: customDisplayCats } = this.loadCustomGameCardsAndCats();
    for (const c of customCards) {
      const key = `${c.label.toLowerCase()}::${c.image}::${c.category}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(c);
      }
    }

    this.gameCards = merged;

    // Build the allCategories list (used for wrong-answer options) — uploaded only.
    this.allCategories = Array.from(
      new Set(merged.map((c) => this.displayCategory(c.category)).filter(Boolean))
    );
  }

  /** Compute card counts for all categories */
  private computeCounts() {
    this.loadAllCardsAndCategories();
    this.counts = { people: 0, places: 0, objects: 0, custom: {} };
    
    // Count built-in categories
    for (const c of this.gameCards) {
      const norm = this.normalizeCategoryForStorage(c.category);
      if (norm === 'people') this.counts.people++;
      else if (norm === 'places') this.counts.places++;
      else if (norm === 'objects') this.counts.objects++;
    }
    
    // Count custom categories
    for (const cat of this.userCategories) {
      const cards = this.readCustomCards(cat.id);
      this.counts.custom[cat.id] = cards.length;
    }

    const readiness = evaluateCategoryMatchReadiness(this.gameCards);
    this.requirementCounts = {
      people: readiness.people,
      places: readiness.places,
      objects: readiness.objects,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // LOCAL STORAGE HELPERS
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Get all custom categories from local storage */
  private getAllUserCategories(): CustomCategory[] {
    try {
      const user = this.firebaseService.getCurrentUser();
      const userSpecificKey = user ? `${CATEGORIES_KEY}_${user.uid}` : CATEGORIES_KEY;
      const raw = localStorage.getItem(userSpecificKey);
      const arr = raw ? JSON.parse(raw) as CustomCategory[] : [];
      return Array.isArray(arr) ? arr : [];
    } catch { 
      return []; 
    }
  }

  /** Mag-read ug cards para sa specific custom category */
  private readCustomCards(categoryId: string): RawCustomCard[] {
    try {
      const raw = localStorage.getItem(`${CARDS_PREFIX}${categoryId}`);
      return raw ? JSON.parse(raw) as RawCustomCard[] : [];
    } catch { 
      return []; 
    }
  }

  /**
   * Mag-load ug custom game cards ug categories
   * Returns: cards array ug categories array
   */
  private loadCustomGameCardsAndCats(): { cards: GameCard[]; categories: string[] } {
    const cats = this.getAllUserCategories();
    if (cats.length === 0) return { cards: [], categories: [] };

    const cards: GameCard[] = [];
    const categories = new Set<string>();

    for (const cat of cats) {
      const display = this.displayCategory(cat.name || 'Custom');
      categories.add(display);

      // Load and filter custom cards (photos only)
      const raw = this.readCustomCards(cat.id).filter(c => c.type === 'photo');

      for (const r of raw) {
        const label = (r.label || 'Untitled').toString().trim();
        const image = (r.src || '').toString().trim();
        if (!label || !image) continue;

        const norm = this.normalizeCategoryForStorage(cat.name || 'custom');
        cards.push({
          id: r.id,
          label,
          image,
          audio: r.audio || null,
          duration: r.duration || 0,
          category: norm
        });
      }
    }

    return { cards, categories: Array.from(categories) };
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // CATEGORY HELPERS
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Format a category for display (capitalize words) */
  private displayCategory(cat: string): string {
    const cleaned = (cat || '').toString().trim().toLowerCase().replace(/\s+/g, ' ');
    if (!cleaned) return 'Uncategorized';
    return cleaned.replace(/\b\w/g, m => m.toUpperCase());
  }

  /** Normalize a category for storage (lowercase, alphanumeric) */
  private normalizeCategoryForStorage(cat: string): string {
    return (cat || '')
      .toString()
      .trim()
      .toLowerCase()
      .normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, ' ');
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // QUESTION GENERATION
  // ═══════════════════════════════════════════════════════════════════════════════

  /**
   * Mag-generate ug bag-o nga pangutana
   * - Magpili ug random card gikan sa session deck
   * - Always shows People, Places, and Objects as choices
   */
  private startNewQuestion() {
    if (this.currentQuestion >= this.totalQuestions || this.gameCards.length === 0) {
      this.endGame();
      return;
    }

    this.currentQuestion = this.sessionItems.length + 1;

    if (!this.sessionDeck.length) {
      this.buildSessionDeck();
    }
    const card = this.sessionDeck[this.sessionDeckIndex] || this.sessionDeck[0];
    this.sessionDeckIndex = Math.min(this.sessionDeckIndex + 1, this.sessionDeck.length);
    this.currentCard = card;
    this.questionStartTime = Date.now();
    this.recordedThisQuestion = false;

    this.options = this.shuffle([...BUILTIN_CATEGORY_OPTIONS]);

    this.showResult = false;
    this.isCorrect = false;
    this.shouldCompleteAfterResult = false;
  }

  private cardSessionKey(card: GameCard | null | undefined): string {
    if (!card) return '';
    return `${(card.label || '').trim().toLowerCase()}::${(card.image || '').trim()}::${(card.category || '').trim().toLowerCase()}`;
  }

  private applyBuiltinCardFilter(): void {
    if (!this.selectedFilter) {
      const allowed = new Set(['people', 'places', 'objects']);
      this.gameCards = this.gameCards.filter((c) => allowed.has(this.normalizeCategoryForStorage(c.category)));
    } else {
      this.filterCardsBySelection();
    }
  }

  /** Drop deleted memory cards from the active game immediately. */
  private refreshGameCardsAfterDeletion(): void {
    if (this.navigatingAway || this.showGameComplete) return;

    this.loadAllCardsAndCategories();
    this.applyBuiltinCardFilter();
    this.computeCounts();

    const uniqueCards = this.uniqueCardsForSession(this.gameCards);
    const readiness = evaluateCategoryMatchReadiness(uniqueCards);
    this.requirementCounts = {
      people: readiness.people,
      places: readiness.places,
      objects: readiness.objects,
    };

    if (!readiness.ready) {
      this.gameCards = [];
      this.totalQuestions = 0;
      this.sessionDeck = [];
      this.currentCard = null;
      this.showIntro = false;
      this.showResult = false;
      this.showGameComplete = false;
      return;
    }

    this.gameCards = uniqueCards;

    const validKeys = new Set(this.gameCards.map((c) => this.cardSessionKey(c)));
    this.sessionDeck = this.sessionDeck.filter((c) => validKeys.has(this.cardSessionKey(c)));

    if (this.currentCard && !validKeys.has(this.cardSessionKey(this.currentCard))) {
      if (this.showResult) {
        this.showResult = false;
      }
      if (!this.showIntro && !this.showGameComplete) {
        if (!this.sessionDeck.length) {
          this.buildSessionDeck();
        }
        this.startNewQuestion();
      }
    }
  }

  private uniqueCardsForSession(cards: GameCard[]): GameCard[] {
    const out: GameCard[] = [];
    const seen = new Set<string>();
    for (const c of cards || []) {
      const k = `${(c.label || '').trim().toLowerCase()}::${(c.image || '').trim()}::${(c.category || '').trim().toLowerCase()}`;
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
    return out;
  }

  /** Build a 10-round deck — unique images, balanced across categories. */
  private buildSessionDeck(): void {
    const base = this.uniqueCardsForSession(this.gameCards);
    if (!base.length) {
      this.sessionDeck = [];
      this.sessionDeckIndex = 0;
      return;
    }

    const pools: Record<'people' | 'places' | 'objects', GameCard[]> = {
      people: [],
      places: [],
      objects: [],
    };
    for (const c of base) {
      const cat = this.normalizeCategoryForStorage(c.category) as 'people' | 'places' | 'objects';
      if (pools[cat]) pools[cat].push(c);
    }
    for (const cat of ['people', 'places', 'objects'] as const) {
      pools[cat] = this.shuffle(pools[cat]);
    }

    const schedule: GameCard[] = [];
    const usedKeys = new Set<string>();
    const cats = ['people', 'places', 'objects'] as const;
    let catOffset = 0;

    while (schedule.length < SESSION_ROUNDS) {
      let picked = false;
      for (let i = 0; i < cats.length; i++) {
        const cat = cats[(catOffset + i) % cats.length];
        const next = pools[cat].find((c) => !usedKeys.has(this.cardSessionKey(c)));
        if (!next) continue;
        schedule.push(next);
        usedKeys.add(this.cardSessionKey(next));
        catOffset = (catOffset + i + 1) % cats.length;
        picked = true;
        break;
      }

      if (!picked) {
        const remaining = base.filter((c) => !usedKeys.has(this.cardSessionKey(c)));
        if (!remaining.length) break;
        const next = remaining[0];
        schedule.push(next);
        usedKeys.add(this.cardSessionKey(next));
      }
    }

    this.sessionDeck = this.shuffle(schedule);
    this.sessionDeckIndex = 0;
    this.lastDeckKey = this.cardSessionKey(this.sessionDeck[this.sessionDeck.length - 1] || this.sessionDeck[0]);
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
    
    const correctDisplay = this.displayCategory(this.currentCard.category);
    
    // Check whether the answer is correct
    this.isCorrect = this.isSimilar(choice, correctDisplay) || 
                     this.normalizeToken(choice) === this.normalizeToken(correctDisplay);
    if (this.isCorrect) this.correctAnswers++;

    this.recordQuestion(choice, false);

    // Check whether this is the last question
    this.shouldCompleteAfterResult = (this.currentQuestion >= this.totalQuestions);
    this.showResult = true;
  }

  /** Handle when the user skips the current question */
  skipCurrent() {
    if (!this.currentCard) return;
    
    this.skipCount++;
    if (this.currentCard.id) this.skippedCardIds.push(this.currentCard.id);
    this.recordQuestion(null, true);

    // Continue to the next question or end the game
    if (this.currentQuestion >= this.totalQuestions) {
      this.endGame();
    } else {
      this.startNewQuestion();
    }
  }

  /** Continue to the next question after showing the result */
  continueGame() {
    this.showResult = false;

    if (this.shouldCompleteAfterResult || this.currentQuestion >= this.totalQuestions) {
      this.shouldCompleteAfterResult = false;
      this.endGame();
    } else {
      this.startNewQuestion();
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // GAME COMPLETION
  // ═══════════════════════════════════════════════════════════════════════════════

  /** End the game and save progress */
  async endGame() {
    if (this.endingGame || this.showGameComplete) return;
    this.endingGame = true;

    const totalTimeSeconds =
      this.gameStartTime > 0 ? Math.max(0, Math.round((Date.now() - this.gameStartTime) / 1000)) : 0;
    const sessionData = {
      category: 'category-match',
      totalQuestions: this.totalQuestions,
      correctAnswers: this.correctAnswers,
      skipped: this.skipCount,
      totalTime: totalTimeSeconds,
      items: this.sessionItems.slice(),
      timestamp: Date.now()
    };

    this.showResult = false;
    this.showGameComplete = true;

    void (async () => {
      try {
        const key = 'categoryMatchHistory';
        const history: any[] = JSON.parse(localStorage.getItem(key) || '[]');
        history.push(sessionData);
        localStorage.setItem(key, JSON.stringify(history));
        window.dispatchEvent(new CustomEvent('categoryMatchFinished', { detail: sessionData }));
      } catch (error) {
        console.error('Error sa pag-save sa Category Match session:', error);
      }

      try {
        await ProgressPage.saveGameSession(
          this.firebaseService,
          sessionData as any,
          (window as any).progressPageInstance
        );
      } catch (e) {
        console.warn('Progress save/refresh failed:', e);
      }
    })();
  }

  private recordQuestion(selectedAnswer: string | null, skipped: boolean): void {
    if (this.recordedThisQuestion) return;
    if (!this.currentCard) return;

    const startedAt = Number(this.questionStartTime || 0);
    const elapsed = startedAt > 0 ? (Date.now() - startedAt) / 1000 : 0;
    const durationSeconds = Number.isFinite(elapsed) ? Math.max(0, Number(elapsed.toFixed(1))) : 0;

    const correctAnswer = this.displayCategory(this.currentCard.category);
    const isCorrect = skipped
      ? false
      : selectedAnswer != null
        ? this.isSimilar(selectedAnswer, correctAnswer) ||
          this.normalizeToken(selectedAnswer) === this.normalizeToken(correctAnswer)
        : false;

    this.sessionItems.push({
      correctAnswer,
      selectedAnswer,
      isCorrect,
      durationSeconds,
    });

    this.recordedThisQuestion = true;
  }

  /** Close the game complete modal and navigate to Brain Games */
  finishGame() {
    this.showGameComplete = false;
    this.showResult = false;
    this.shouldCompleteAfterResult = false;
    this.router.navigate(['/brain-games']);
  }

  /** Restart the game using the same category */
  playAgain() {
    this.introScheduleGen++;
    this.showGameComplete = false;
    this.showResult = false;
    this.shouldCompleteAfterResult = false;
    this.setupNewRun();
  }

  /** Back from Category Match */
  goBack() {
    void this.onBackTapped();
  }

  async onBackTapped() {
    const midGame =
      (this.currentQuestion > 0) ||
      this.showResult ||
      this.showGameComplete ||
      (this.correctAnswers > 0) ||
      (this.skipCount > 0);

    if (!midGame) {
      this.navigatingAway = true;
      this.introScheduleGen++;
      void this.dismissTopOverlayModal().then(() =>
        this.router.navigate(['/brain-games'], { replaceUrl: true })
      );
      return;
    }

    const leave = await this.confirmService.confirmGameLeave();
    if (leave) {
      this.navigatingAway = true;
      this.introScheduleGen++;
      void this.dismissTopOverlayModal().then(() =>
        this.router.navigate(['/brain-games'], { replaceUrl: true })
      );
    }
  }

  /** Mag-navigate sa add flashcard page */
  goToAddFlashcard() {
    const filter = this.selectedFilter;
    if (filter?.type === 'builtin') {
      this.router.navigate(['/add-flashcard'], {
        queryParams: { defaultCategory: filter.value },
      });
      return;
    }
    if (filter?.type === 'custom') {
      const cat = this.userCategories.find((c) => c.id === filter.value);
      this.router.navigate(['/add-flashcard'], {
        queryParams: { defaultCategoryId: filter.value },
        state: { defaultCategoryName: cat?.name ?? null },
      });
      return;
    }
    this.router.navigate(['/add-flashcard']);
  }

  // ═══════════════════════════════════════════════════════════════════════════════
  // PROGRESS TRACKING
  // ═══════════════════════════════════════════════════════════════════════════════

  /** Get how many questions have been answered so far */
  private getAnsweredCount(): number {
    if (this.totalQuestions <= 0) return 0;
    if (this.showGameComplete) return this.totalQuestions;
    if (this.showResult) return this.currentQuestion;
    return Math.max(0, this.currentQuestion - 1);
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

  /** Mag-normalize sa string para comparison */
  private normalizeToken(s: string): string {
    return s
      .toLowerCase()
      .normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9]/g, '');
  }

  /** Compare two strings for category matching */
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

  /** Cache game cards locally for offline access */
  private cacheGameCardsLocally(cards: GameCard[]) {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user ? user.uid : 'anon';
      const cacheKey = `categoryMatchCache_${uid}`;
      localStorage.setItem(cacheKey, JSON.stringify(cards));
    } catch (e) {
      console.warn('Failed to cache game cards locally:', e);
    }
  }
}
