import { Component, ElementRef, OnDestroy, OnInit, ViewChild, ChangeDetectorRef, NgZone } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, ActionSheetController, LoadingController } from '@ionic/angular';
import { withDeletingSpinner, withSavingSpinner } from '../../utils/delete-loading.util';
import { Location } from '@angular/common';
import { FirebaseService } from '../../services/firebase.service';
import { ConfirmService } from '../../services/confirm.service';
import {
  applyFlashcardAudioElementSrc,
  resolveFlashcardAudioUrl,
  revokeFlashcardAudioBlobUrl,
  wireFlashcardAudioPlayback,
} from '../../utils/flashcard-audio.util';
import {
  readPatientCategoriesFromStorage,
  removeCategoryCardsFromStorage,
  writePatientCategoriesToStorage,
} from '../../utils/patient-categories.util';
import { getDuplicateFlashcardLabelToast } from '../../utils/flashcard-label-validation.util';
import { syncFlashcardAudioCacheAfterEdit } from '../../utils/flashcard-audio-cache';
import { isFlashcardEditAudioChanged } from '../../utils/flashcard-edit-audio.util';
import { saveCustomCategoryFlashcardEdit } from '../../utils/flashcard-page-edit.util';

type UUID = string;

interface UserCategory {
  id: UUID;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
}

interface RawFlashcard {
  id: UUID;
  categoryId: UUID;
  type: 'photo' | 'video' | 'manual';
  src: string;
  label?: string;
  audio?: string | null;
  audioPath?: string | null;
  duration?: number; 
  createdAt: number;
}

interface DisplayCard {
  id: UUID;
  label: string;
  image: string;       
  audio?: string | null;
  audioPath?: string | null;
  duration?: number;   
}

const CATEGORIES_KEY = 'alala_custom_categories_v1';
const CARDS_PREFIX   = 'alala_cards_';

@Component({
  selector: 'app-custom-category',
  templateUrl: './custom-category.page.html',
  styleUrls: ['./custom-category.page.scss'],
  standalone: false
})
export class CustomCategoryPage implements OnInit, OnDestroy {
  @ViewChild('photoInput') photoInput!: ElementRef<HTMLInputElement>;
  @ViewChild('videoInput') videoInput!: ElementRef<HTMLInputElement>;
  id = '';
  title = 'Category';
  description?: string;
  emoji = '️';
  
  get categoryName() { return this.title; }
  get categoryDescription() { return this.description; }

  isPatientMode = localStorage.getItem('patientMode') === 'true';

  displayCards: DisplayCard[] = [];
  currentCard: DisplayCard | null = null;
  currentIndex = 0;

  currentAudio: HTMLAudioElement | null = null;
  isPlaying = false;
  currentTime = 0;
  duration = 0;
  audioReady = false;
  private rafId: number | null = null;
  private resolvedAudioUrl: string | null = null;
  private buildPlayerSeq = 0;
  private playbackUnwire: (() => void) | null = null;

  skipCount = 0;
  skippedCardIds: string[] = [];

  // Modal states
  isImageModalOpen = false;
  showEditModal = false;
  showCardMenu = false;
  editCardLabel = '';
  editCardImage = '';
  editCardAudio: string | null = null;
  editCardAudioDuration = 0;

  stopAudioForEditPreview = (): void => {
    this.stopAudio();
  };

  get canSaveCardEdit(): boolean {
    if (!this.currentCard?.id) return false;
    const nextLabel = (this.editCardLabel || '').trim();
    const prevLabel = (this.currentCard.label || '').trim();
    const nextImg = (this.editCardImage || '').trim();
    const prevImg = (this.currentCard.image || '').trim();
    const audioChanged = isFlashcardEditAudioChanged(
      this.currentCard,
      this.editCardAudio,
      this.editCardAudioDuration
    );
    return (
      !!nextLabel &&
      (nextLabel !== prevLabel || nextImg !== prevImg || audioChanged)
    );
  }

  private modeListener = (e: any) => {
    this.isPatientMode = !!e?.detail;
  };

  private onFlashcardUpdated = () => {
    void this.loadDisplayCards(this.currentCard?.id);
  };

  private onFlashcardAdded = () => {
    void this.loadDisplayCards(this.currentCard?.id);
  };

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private alertCtrl: AlertController,
    private actionSheetCtrl: ActionSheetController,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private location: Location,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private loadingCtrl: LoadingController
  ) {}

  async ngOnInit() {
    window.addEventListener('patientMode-changed', this.modeListener);
    
    window.addEventListener('flashcard-updated', this.onFlashcardUpdated);
    window.addEventListener('flashcard-added', this.onFlashcardAdded);
    

    this.id = this.route.snapshot.paramMap.get('id') || '';

    const state = this.router.getCurrentNavigation()?.extras?.state as { categoryName?: string } | undefined;
    if (state?.categoryName) {
      this.title = state.categoryName;
    }

    // Try to load category info from Firebase first
    try {
      const categories = await this.firebaseService.getCustomCategories();
      const cat = categories.find(c => c.id === this.id);
      if (cat) {
        this.title = cat.name || this.title;
        this.description = cat.description;
        this.emoji = cat.emoji || this.emoji;
      }
    } catch (e) {
      // Fallback to localStorage
      const cat = this.findCategoryById(this.id);
      if (cat) {
        this.title = cat.name || this.title;
        this.description = cat.description;
        this.emoji = cat.emoji || this.emoji;
      }
    }

    await this.loadDisplayCards();
    this.applyFocusCardFromQuery();
  }

  ionViewWillEnter() {
    void this.loadDisplayCards().then(() => this.applyFocusCardFromQuery());
  }

  ngOnDestroy() {
    window.removeEventListener('patientMode-changed', this.modeListener);
    window.removeEventListener('flashcard-updated', this.onFlashcardUpdated);
    window.removeEventListener('flashcard-added', this.onFlashcardAdded);
    this.stopAudio();
    this.stopRaf();
  }

  
  private getAllCategories(): UserCategory[] {
    return readPatientCategoriesFromStorage() as UserCategory[];
  }
  private findCategoryById(id: string): UserCategory | undefined {
    return this.getAllCategories().find(c => c.id === id);
  }
  private cardsKey(): string {
    return `${CARDS_PREFIX}${this.id}`;
  }

  private async loadDisplayCards(preserveCardId?: string | null) {
    const focusId = preserveCardId ?? this.currentCard?.id ?? null;
    // Try loading from Firebase first (synced across devices)
    try {
      const firebaseCards = await this.firebaseService.getCustomCategoryCards(this.id);
      
      if (firebaseCards.length > 0) {
        this.displayCards = firebaseCards.map(c => ({
          id: c.id,
          label: c.label || 'Untitled',
          image: c.image,
          audio: c.audio || null,
          audioPath: c.audioPath || null,
          duration: c.duration || 0
        }));
      } else {
        // Fallback to localStorage
        const raw = this.getRawCards();
        const photos = raw.filter(c => c.type === 'photo');
        const sortedPhotos = photos.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        
        this.displayCards = sortedPhotos.map(c => ({
          id: c.id,
          label: c.label || 'Untitled',
          image: c.src,
          audio: c.audio || null,
          audioPath: c.audioPath || null,
          duration: c.duration || 0
        }));
      }
    } catch (e) {
      console.warn('Failed to load from Firebase, falling back to localStorage:', e);
      // Fallback to localStorage
      const raw = this.getRawCards();
      const photos = raw.filter(c => c.type === 'photo');
      const sortedPhotos = photos.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      
      this.displayCards = sortedPhotos.map(c => ({
        id: c.id,
        label: c.label || 'Untitled',
        image: c.src,
        audio: c.audio || null,
        audioPath: c.audioPath || null,
        duration: c.duration || 0
      }));
    }

    console.log('Custom Category loaded cards:', this.displayCards.map(c => ({ 
      label: c.label, 
      hasAudio: !!c.audio, 
      audioSrc: c.audio?.substring(0, 50),
      duration: c.duration 
    })));

    if (this.displayCards.length > 0) {
      if (focusId) {
        const idx = this.displayCards.findIndex((c) => c.id === focusId);
        this.setCard(idx >= 0 ? idx : 0);
      } else {
        this.setCard(0);
      }
    } else {
      this.currentCard = null;
      this.stopAudio();
    }
  }

  private applyFocusCardFromQuery(): void {
    const id = this.route.snapshot.queryParamMap.get('focusCard');
    if (!id || !this.displayCards.length) return;
    const idx = this.displayCards.findIndex(c => c.id === id);
    if (idx >= 0) {
      this.setCard(idx);
    }
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { focusCard: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private getRawCards(): RawFlashcard[] {
    try {
      const raw = localStorage.getItem(this.cardsKey());
      return raw ? (JSON.parse(raw) as RawFlashcard[]) : [];
    } catch { return []; }
  }
  private saveRawCards(list: RawFlashcard[]) {
    localStorage.setItem(this.cardsKey(), JSON.stringify(list));
  }

  

  async onDeleteCategory() {
    if (this.isPatientMode) return;

    const ok = await this.confirmService.confirm({
      title: 'Delete category?',
      message: `Delete “${this.title}”? All cards in this category will be removed everywhere.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      await withDeletingSpinner(this.loadingCtrl, async () => {
        await this.firebaseService.deleteCustomCategory(this.id);
        await this.firebaseService.deleteCustomCategoryFlashcards(this.id);

        const list = this.getAllCategories().filter(c => c.id !== this.id);
        writePatientCategoriesToStorage(list);
        removeCategoryCardsFromStorage(this.id);
        localStorage.removeItem(this.cardsKey());

        window.dispatchEvent(new CustomEvent('categories-updated', { detail: list }));
      });
      this.presentToast('Category deleted', 'success');
      this.router.navigate(['/memory-categories'], { replaceUrl: true });
    } catch (err) {
      console.error('onDeleteCategory failed:', err);
      await this.confirmService.notify('Could not delete this category. Please try again.', 'Couldn’t delete');
    }
  }

  async deleteCurrentCard() {
    if (!this.currentCard) return;

    this.closeImageModal();
    this.closeCardMenu();
    this.showEditModal = false;

    const ok = await this.confirmService.confirm({
      title: 'Delete memory?',
      message: `Remove “${this.currentCard.label || 'this memory'}”? This can’t be undone.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;

    const deletedId = this.currentCard?.id;
    const categoryId = this.id;

    try {
      await withDeletingSpinner(this.loadingCtrl, async () => {
        if (this.currentCard?.id) {
          await this.firebaseService.deleteFlashcard(this.currentCard.id, 'custom-category');
        }

        const raw = this.getRawCards();
        const idxInRaw = raw.findIndex(r => r.id === deletedId);
        if (idxInRaw >= 0) {
          raw.splice(idxInRaw, 1);
          this.saveRawCards(raw);
        }

        const prevIndex = this.currentIndex;
        this.loadDisplayCards();
        if (this.displayCards.length > 0) {
          this.setCard(Math.min(prevIndex, this.displayCards.length - 1));
        } else {
          this.currentCard = null;
          this.stopAudio();
        }

        window.dispatchEvent(
          new CustomEvent('card-deleted', { detail: { cardId: deletedId, category: categoryId } })
        );
      });
      await this.confirmService.notify('Memory was deleted.', 'Deleted');
    } catch (err) {
      console.error('Failed to delete card:', err);
      await this.confirmService.notify('Could not delete this memory. Please try again.', 'Couldn’t delete');
    }
  }

  async editCurrentCard() {
    if (!this.currentCard) return;

    
    this.router.navigate(['/add-flashcard'], {
      queryParams: {
        defaultCategoryId: this.id,
        editCardId: this.currentCard.id,
        editLabel: this.currentCard.label
      }
    });
  }

  toggleCardMenu(ev: Event): void {
    try { ev.stopPropagation(); } catch {}
    if (this.isPatientMode || !this.currentCard) return;
    this.showCardMenu = !this.showCardMenu;
  }

  closeCardMenu(): void {
    this.showCardMenu = false;
  }

  onMenuEdit(): void {
    this.closeCardMenu();
    this.openEditModal();
  }

  onMenuDelete(): void {
    this.closeCardMenu();
    void this.deleteCurrentCard();
  }

  goBack() {
    this.location.back();
  }

  
  setCard(index: number) {
    if (this.displayCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      return;
    }
    this.currentIndex = (index + this.displayCards.length) % this.displayCards.length;
    this.currentCard = this.displayCards[this.currentIndex];

    const storedDur = Number(this.currentCard?.duration ?? 0);
    this.duration = storedDur > 0 ? storedDur : 0;
    this.audioReady = false;
    void this.buildPlayer(
      this.currentCard?.audio || null,
      storedDur,
      this.currentCard?.audioPath || undefined,
      this.currentCard?.id
    );
  }
  nextCard() { this.setCard(this.currentIndex + 1); }
  prevCard() { this.setCard(this.currentIndex - 1); }

  
  skipCurrent() {
    if (!this.currentCard) return;
    this.skipCount++;
    if (this.currentCard.id) this.skippedCardIds.push(this.currentCard.id);
    this.nextCard();
  }

  
  private async buildPlayer(
    src: string | null,
    storedDuration?: number,
    audioPath?: string,
    cardId?: string
  ) {
    const seq = ++this.buildPlayerSeq;
    this.stopAudio(false);
    this.audioReady = false;

    if (!src && !audioPath && !cardId) {
      this.duration = 0;
      this.cdr.markForCheck();
      return;
    }
    const playable = await resolveFlashcardAudioUrl(src, audioPath, cardId);
    if (seq !== this.buildPlayerSeq) {
      revokeFlashcardAudioBlobUrl(playable);
      return;
    }
    if (!playable) {
      this.duration = 0;
      this.cdr.markForCheck();
      return;
    }

    this.resolvedAudioUrl = playable;
    this.currentAudio = new Audio();
    applyFlashcardAudioElementSrc(this.currentAudio, playable);
    this.currentAudio.preload = 'auto';
    this.currentAudio.playbackRate = 1.0;
    this.isPlaying = false;
    this.currentTime = 0;
    if (storedDuration && isFinite(storedDuration) && storedDuration > 0) {
      this.duration = storedDuration;
    }

    this.playbackUnwire?.();
    this.playbackUnwire = wireFlashcardAudioPlayback(this.currentAudio, {
      storedDuration,
      cardId,
      onReady: () => {
        this.audioReady = true;
        this.cdr.markForCheck();
      },
      onDuration: () => {
        const metaDur = Number(this.currentAudio?.duration || 0);
        if (isFinite(metaDur) && metaDur > 0) {
          this.duration = metaDur;
          this.cdr.markForCheck();
        }
      },
      onError: () => {
        this.audioReady = false;
        this.isPlaying = false;
        this.stopRaf();
        this.cdr.markForCheck();
      },
      onTimeUpdate: (t) => {
        if (Math.abs(t - this.currentTime) >= 0.1) {
          this.currentTime = t;
          this.cdr.markForCheck();
        }
      },
      onEnded: () => {
        this.isPlaying = false;
        this.stopRaf();
      },
    });

    try {
      this.currentAudio.load();
    } catch {}
    this.cdr.markForCheck();
  }

  private async waitForAudioReady(timeoutMs = 3000): Promise<void> {
    if (!this.currentAudio || this.audioReady) return;
    const el = this.currentAudio;
    await new Promise<void>((resolve) => {
      if (this.audioReady) {
        resolve();
        return;
      }
      const done = () => {
        el.removeEventListener('canplay', done);
        el.removeEventListener('loadeddata', done);
        resolve();
      };
      el.addEventListener('canplay', done, { once: true });
      el.addEventListener('loadeddata', done, { once: true });
      setTimeout(done, timeoutMs);
    });
  }

  async toggleAudio() {
    if (!this.currentCard?.audio && !this.currentCard?.audioPath && !this.currentCard?.id) return;

    if (!this.currentAudio) {
      const storedDur = Number(this.currentCard?.duration ?? 0);
      await this.buildPlayer(
        this.currentCard?.audio || null,
        storedDur,
        this.currentCard?.audioPath || undefined,
        this.currentCard?.id
      );
    }
    if (!this.currentAudio) return;
    if (!this.audioReady) await this.waitForAudioReady();

    if (this.isPlaying) {
      this.currentAudio.pause();
      this.isPlaying = false;
      this.stopRaf();
    } else {
      this.currentAudio.play()
        .then(() => {
          this.isPlaying = true;
          this.startRaf();
        })
        .catch(err => {
          console.error('Audio play failed:', err);
          this.isPlaying = false;
          this.stopRaf();
        });
    }
  }

  private startRaf() {
    
    
  }
  private stopRaf() {
    
  }

  stopAudio(invalidatePending = true) {
    if (invalidatePending) this.buildPlayerSeq++;
    this.playbackUnwire?.();
    this.playbackUnwire = null;
    this.stopRaf();
    if (this.currentAudio) {
      try { this.currentAudio.pause(); } catch {}
      try { this.currentAudio.src = ''; } catch {}
      this.currentAudio = null;
    }
    revokeFlashcardAudioBlobUrl(this.resolvedAudioUrl);
    this.resolvedAudioUrl = null;
    this.isPlaying = false;
    this.currentTime = 0;
    this.audioReady = false;
  }

  seekAudio(event: any) {
    if (!this.currentAudio) return;
    const t = Number(event.detail.value ?? 0);
    if (isFinite(t)) {
      this.currentAudio.currentTime = t;
      this.currentTime = Math.round(t * 100) / 100;
      this.cdr.markForCheck();
    }
  }

  formatTime(time: number): string {
    if (!isFinite(time) || isNaN(time) || time < 0) return '0:00';
    const total = Math.floor(time + 0.5);
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return `${min}:${sec < 10 ? '0' : ''}${sec}`;
  }

  
  private async presentToast(
    message: string,
    _color: 'success' | 'warning' | 'danger' | 'primary' = 'primary'
  ) {
    // Toasts removed for defense UI consistency (use consistent modals instead).
    await this.confirmService.notify(message);
  }

  // Image Modal Methods
  openImageModal() {
    this.isImageModalOpen = true;
  }

  closeImageModal() {
    this.isImageModalOpen = false;
  }

  // Edit Modal Methods
  openEditModal() {
    if (!this.currentCard) return;
    this.editCardLabel = this.currentCard.label || '';
    this.editCardImage = this.currentCard.image || '';
    this.editCardAudio = this.currentCard.audio || this.currentCard.audioPath || null;
    this.editCardAudioDuration = Number(this.currentCard.duration || 0);
    this.closeImageModal();
    this.showEditModal = true;
  }

  closeEditModal() {
    this.showEditModal = false;
    this.editCardLabel = '';
    this.editCardImage = '';
    this.editCardAudio = null;
    this.editCardAudioDuration = 0;
  }

  async saveCardEdit() {
    if (!this.currentCard?.id) return;

    const label = (this.editCardLabel || '').trim();
    if (!label) {
      await this.confirmService.notify('Please enter a name before saving.', 'Name required');
      return;
    }

    const dupToast = getDuplicateFlashcardLabelToast(
      this.displayCards,
      label,
      this.currentCard.id,
      'memory-card'
    );
    if (dupToast) {
      await this.confirmService.notify(dupToast.message, dupToast.title);
      return;
    }

    const ok = await this.confirmService.confirm({
      title: 'Save changes?',
      message: `Update “${label}”?`,
      confirmText: 'Save',
      cancelText: 'Cancel',
    });
    if (!ok) return;

    const cardId = this.currentCard.id;
    const audioSourceForCache = this.editCardAudio;
    const audioEdit = isFlashcardEditAudioChanged(
      this.currentCard,
      this.editCardAudio,
      this.editCardAudioDuration
    )
      ? { source: this.editCardAudio, duration: this.editCardAudioDuration }
      : undefined;

    try {
      await withSavingSpinner(this.loadingCtrl, async () => {
        const saved = await saveCustomCategoryFlashcardEdit(
          this.firebaseService,
          cardId,
          label,
          this.editCardImage,
          audioEdit
        );

        const raw = this.getRawCards();
        const cardIndex = raw.findIndex((c) => c.id === cardId);
        if (cardIndex >= 0) {
          raw[cardIndex].label = label;
          raw[cardIndex].src = saved.src;
          if (audioEdit) {
            raw[cardIndex].audio = saved.audio;
            raw[cardIndex].audioPath = saved.audioPath;
            raw[cardIndex].duration = saved.duration;
          }
          this.saveRawCards(raw);
        }

        this.currentCard!.label = label;
        this.currentCard!.image = saved.src;
        if (audioEdit) {
          this.currentCard!.audio = saved.audio;
          this.currentCard!.audioPath = saved.audioPath;
          this.currentCard!.duration = saved.duration;
        }

        if (audioEdit) {
          await syncFlashcardAudioCacheAfterEdit(cardId, audioSourceForCache);
        }

        await this.loadDisplayCards(cardId);
        this.closeEditModal();

        window.dispatchEvent(
          new CustomEvent('flashcard-updated', {
            detail: {
              cardId,
              category: this.id,
              updates: {
                label,
                src: saved.src,
                ...(audioEdit
                  ? {
                      audio: saved.audio,
                      audioPath: saved.audioPath,
                      duration: saved.duration,
                    }
                  : {}),
              },
            },
          })
        );
      });
      await this.confirmService.notify('Memory was updated.', 'Saved');
    } catch (err) {
      console.error('Failed to save edit:', err);
      await this.confirmService.notify('Could not save changes. Please try again.', 'Couldn’t save');
    }
  }
}
