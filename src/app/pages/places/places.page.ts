import { Component, OnInit, OnDestroy, ChangeDetectorRef, NgZone } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, LoadingController } from '@ionic/angular';
import { withDeletingSpinner, withSavingSpinner } from '../../utils/delete-loading.util';
import { FirebaseService, PATIENT_OWNER_CAREGIVER_LS_KEY } from '../../services/firebase.service';
import { Location } from '@angular/common';
import type { Unsubscribe } from '@firebase/firestore';
import { ConfirmService } from '../../services/confirm.service';
import { PatientModeService } from '../../services/patient-mode.service';
import { trySaveFlashcardListToLocalStorage } from '../../utils/flashcard-local-cache.util';
import {
  applyFlashcardAudioElementSrc,
  resolveFlashcardAudioUrl,
  revokeFlashcardAudioBlobUrl,
  wireFlashcardAudioPlayback,
} from '../../utils/flashcard-audio.util';
import {
  applyFlashcardWindowEvent,
  flashcardDisplayImage,
  mapFirestoreFlashcardRow,
  mergeFlashcardLists,
  type FlashcardWindowEventDetail,
} from '../../utils/flashcard-list-sync.util';
import {
  dispatchFlashcardUpdated,
  patchFlashcardInList,
  saveBuiltinFlashcardEdit,
} from '../../utils/flashcard-page-edit.util';
import { getDuplicateFlashcardLabelToast } from '../../utils/flashcard-label-validation.util';
import { syncFlashcardAudioCacheAfterEdit } from '../../utils/flashcard-audio-cache';
import { isFlashcardEditAudioChanged } from '../../utils/flashcard-edit-audio.util';

interface PlaceCard {
  id?: string;
  label?: string;
  image?: string;
  audio?: string;
  audioPath?: string;
  duration?: number; 
}

@Component({
  selector: 'app-places',
  templateUrl: './places.page.html',
  styleUrls: ['./places.page.scss'],
  standalone: false
})
export class PlacesPage implements OnInit, OnDestroy {
  placeCards: PlaceCard[] = [];
  currentCard: PlaceCard | null = null;
  currentIndex = 0;

  isPatientMode = false;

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

  
  isImageModalOpen = false;
  isPageLoading = false;

  // Edit modal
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
    const prevImg = (flashcardDisplayImage(this.currentCard) || '').trim();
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

  
  private audioContext: AudioContext | null = null;

  private modeListener = (e: any) => {
    this.isPatientMode = !!e?.detail;
  };

  private flashcardsUnsub?: Unsubscribe;

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private alertCtrl: AlertController,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private patientModeService: PatientModeService,
    private loadingCtrl: LoadingController,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private location: Location
  ) {}


  ngOnInit() {
    this.loadPatientMode();
    this.placeCards = this.getCards();
    if (this.placeCards.length > 0) this.setCard(0);

    
    window.addEventListener('patientMode-changed', this.modeListener);

    
    this.attachFlashcardsSubscription();

    
    window.addEventListener('user-logged-in', (e: any) => {
      
      this.placeCards = this.getCards();
      if (this.placeCards.length > 0) this.setCard(0);
      this.attachFlashcardsSubscription();
    });

    
    window.addEventListener('flashcard-added', (e: any) => {
      if (e.detail?.category === 'places') {
        this.applyFlashcardEventDetail(e.detail);
      }
    });

    window.addEventListener('flashcard-updated', (e: any) => {
      if (e.detail?.category === 'places') {
        this.applyFlashcardEventDetail(e.detail);
      }
    });

    window.addEventListener('flashcard-deleted', (e: any) => {
      if ((e.detail?.category || '').toLowerCase() !== 'places') return;
      this.applyFlashcardDeleted(e.detail?.cardId);
    });
  }

  ionViewWillLeave(): void {
    this.stopAudio();
    this.closeCardMenu();
  }

  ionViewWillEnter() {
    this.loadPatientMode();
    const cached = this.getCards();
    if (cached.length) {
      this.placeCards = cached;
    }
    if (this.placeCards.length === 0) {
      this.isPageLoading = true;
    }
    const focusId = this.route.snapshot.queryParamMap.get('focusCard');
    if (this.placeCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
    } else if (focusId) {
      const idx = this.placeCards.findIndex((c) => c.id === focusId);
      this.setCard(idx >= 0 ? idx : 0);
    } else if (!this.currentCard) {
      this.setCard(0);
    } else {
      const idx = Math.min(this.currentIndex, this.placeCards.length - 1);
      this.setCard(idx);
    }
    this.applyFocusCardFromQuery();
    this.refreshAudioForCurrentCard();
  }

  private refreshAudioForCurrentCard(): void {
    if (!this.currentCard) return;
    const storedDur = Number(this.currentCard.duration ?? 0);
    void this.buildPlayer(
      this.currentCard.audio,
      storedDur,
      this.currentCard.audioPath,
      this.currentCard.id
    );
  }

  ngOnDestroy() {
    window.removeEventListener('patientMode-changed', this.modeListener);
    try { this.flashcardsUnsub?.(); } catch {}
    this.stopAudio();
    this.persistSessionHistory();
  }

  
  private loadPatientMode() {
    this.isPatientMode = this.patientModeService.isPatientModeEnabled();
  }

  
  private storageKey(): string {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    // Include patient ID in cache key to ensure data isolation
    const patientId = localStorage.getItem('selectedPatientId') || uid;
    return `placesCards_${uid}_${patientId}`;
  }
  private getCards(): PlaceCard[] {
    try { return JSON.parse(localStorage.getItem(this.storageKey()) || '[]'); }
    catch { return []; }
  }
  private saveCards(cards: PlaceCard[]) {
    trySaveFlashcardListToLocalStorage(this.storageKey(), cards);
  }

  private syncCurrentCardFromList(cards: PlaceCard[]): void {
    if (cards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      return;
    }
    const wantedId = this.currentCard?.id;
    let idx = wantedId ? cards.findIndex((c) => c.id === wantedId) : -1;
    if (idx < 0) idx = Math.min(this.currentIndex, cards.length - 1);
    this.setCard(idx);
  }

  
  setCard(index: number) {
    if (this.placeCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      return;
    }
    this.currentIndex = (index + this.placeCards.length) % this.placeCards.length;
    this.currentCard = this.placeCards[this.currentIndex];

    const storedDur = Number(this.currentCard?.duration ?? 0);
    this.duration = storedDur > 0 ? storedDur : 0;
    this.audioReady = false;
    void this.buildPlayer(
      this.currentCard?.audio,
      storedDur,
      this.currentCard?.audioPath,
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
    src?: string,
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
    const playable = await resolveFlashcardAudioUrl(src || null, audioPath, cardId);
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
        this.currentCard?.audio,
        storedDur,
        this.currentCard?.audioPath,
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

  async deleteCurrentCard() {
    if (!this.currentCard) return;

    this.closeImageModal();
    this.closeCardMenu();
    this.showEditModal = false;

    const ok = await this.confirmService.confirm({
      title: 'Delete place?',
      message: `Remove “${this.currentCard.label || 'this place'}”? This can’t be undone.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      const deletedId = this.currentCard?.id;
      const idx = this.currentIndex;
      await withDeletingSpinner(this.loadingCtrl, async () => {
        if (deletedId) {
          await this.firebaseService.deleteFlashcard(deletedId, 'places');
        }

        // flashcard-deleted may have already updated the list — avoid double-removal via stale localStorage
        const stillPresent = !!deletedId && this.placeCards.some((c) => c.id === deletedId);
        if (stillPresent) {
          this.applyFlashcardDeleted(deletedId);
        } else if (!deletedId) {
          const list = [...this.placeCards];
          list.splice(idx, 1);
          this.placeCards = list;
          this.saveCards(list);
          if (list.length > 0) {
            this.setCard(Math.min(idx, list.length - 1));
          } else {
            this.currentCard = null;
            this.stopAudio();
          }
        }

        window.dispatchEvent(
          new CustomEvent('card-deleted', { detail: { cardId: deletedId, category: 'places' } })
        );
        this.cdr.detectChanges();
      });
      await this.confirmService.notify('Place was deleted.', 'Deleted');
    } catch (err) {
      console.error('Failed to delete card:', err);
      await this.confirmService.notify('Could not delete this place. Please try again.', 'Couldn’t delete');
    }
  }

  async editCurrentCard() {
    if (!this.currentCard) return;
    this.openEditModal();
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
    void this.editCurrentCard();
  }

  onMenuDelete(): void {
    this.closeCardMenu();
    void this.deleteCurrentCard();
  }

  openEditModal() {
    if (!this.currentCard) return;
    this.closeImageModal();
    this.closeCardMenu();
    this.editCardLabel = this.currentCard.label || '';
    this.editCardImage = flashcardDisplayImage(this.currentCard) || '';
    this.editCardAudio = this.currentCard.audio || this.currentCard.audioPath || null;
    this.editCardAudioDuration = Number(this.currentCard.duration || 0);
    this.showEditModal = true;
  }

  closeEditModal() {
    this.showEditModal = false;
    this.showCardMenu = false;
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
      this.placeCards,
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
    const image = this.editCardImage || '';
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
        const saved = await saveBuiltinFlashcardEdit(
          this.firebaseService,
          'places',
          cardId,
          label,
          image,
          audioEdit
        );

        const list = patchFlashcardInList(
          this.placeCards,
          cardId,
          label,
          saved.src,
          audioEdit ? saved.audio : undefined,
          audioEdit ? saved.audioPath : undefined,
          audioEdit ? saved.duration : undefined
        );
        this.placeCards = list;
        this.saveCards(list);

        if (audioEdit) {
          await syncFlashcardAudioCacheAfterEdit(cardId, audioSourceForCache);
        }

        this.syncCurrentCardFromList(list);
        this.refreshAudioForCurrentCard();
        dispatchFlashcardUpdated(
          cardId,
          'places',
          label,
          saved.src,
          audioEdit ? saved.audio : undefined,
          audioEdit ? saved.audioPath : undefined,
          audioEdit ? saved.duration : undefined
        );

        this.cdr.detectChanges();
        this.closeEditModal();
      });
      await this.confirmService.notify('Place was updated.', 'Saved');
    } catch (err) {
      console.error('Failed to update card:', err);
      await this.confirmService.notify('Could not save changes. Please try again.', "Couldn't save");
    }
  }

  private async toast(message: string, _color: string = 'primary') {
    await this.confirmService.notify(message);
  }

  goBack() {
    this.location.back();
  }

  
  private persistSessionHistory() {
    try {
      const key = 'placesViewHistory';
      const history: any[] = JSON.parse(localStorage.getItem(key) || '[]');
      history.push({
        endedAt: new Date().toISOString(),
        totalCards: this.placeCards.length,
        skipCount: this.skipCount,
        skippedCardIds: this.skippedCardIds
      });
      localStorage.setItem(key, JSON.stringify(history));
    } catch {}
  }

  private applyFocusCardFromQuery(): void {
    const id = this.route.snapshot.queryParamMap.get('focusCard');
    if (!id || !this.placeCards.length) return;
    const idx = this.placeCards.findIndex(c => c.id === id);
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

  trackByCardId(_index: number, card: PlaceCard): string {
    return card.id || `${card.label || ''}::${card.image || ''}`;
  }

  cardImgSrc(card: PlaceCard | null | undefined): string {
    return flashcardDisplayImage(card);
  }

  openGridCard(card: PlaceCard): void {
    const idx = card.id ? this.placeCards.findIndex((c) => c.id === card.id) : -1;
    if (idx >= 0) {
      this.setCard(idx);
    } else {
      this.currentCard = card;
    }
    this.openImageModal();
  }

  private attachFlashcardsSubscription() {
    try {
      this.flashcardsUnsub?.();

      const user = this.firebaseService.getCurrentUser();

      if (!user) {
        console.warn(' Places page: No authenticated user, cannot load flashcards');
        this.isPageLoading = false;
        return;
      }

      this.flashcardsUnsub = this.firebaseService.subscribeToGameFlashcards((all: any[]) => {
        this.ngZone.run(() => {
          this.isPageLoading = false;
          const places = (all || []).filter((c: any) => (c?.category || '').toLowerCase() === 'places');

          const seen = new Set<string>();
          const mapped = places
            .map((c: any) => mapFirestoreFlashcardRow(c as Record<string, unknown>))
            .filter((c: any) => {
              const key = c.id ? String(c.id) : `${(c.label || '').toLowerCase()}::${c.image || ''}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });

          const merged = mergeFlashcardLists(this.placeCards, mapped);
          this.saveCards(merged);
          this.placeCards = merged;
          this.syncCurrentCardFromList(merged);
          this.applyFocusCardFromQuery();
          this.cdr.markForCheck();
        });
      });
    } catch (e) {
      console.error('Failed to attach flashcards subscription:', e);
    }
  }

  
  openImageModal() {
    if (this.currentCard && (this.cardImgSrc(this.currentCard) || this.currentCard.label)) {
      this.isImageModalOpen = true;
    }
  }

  closeImageModal() {
    this.isImageModalOpen = false;
  }

  private applyFlashcardDeleted(cardId: string | undefined): void {
    if (!cardId) return;
    this.ngZone.run(() => {
      const list = this.placeCards.filter((c) => c.id !== cardId);
      if (list.length === this.placeCards.length) return;
      this.placeCards = list;
      this.saveCards(list);
      if (list.length > 0) {
        this.setCard(Math.min(this.currentIndex, list.length - 1));
      } else {
        this.currentCard = null;
        this.stopAudio();
      }
      this.cdr.markForCheck();
    });
  }

  private applyFlashcardEventDetail(detail: unknown): void {
    this.ngZone.run(() => {
      const { list, focusId } = applyFlashcardWindowEvent(
        this.placeCards,
        detail as FlashcardWindowEventDetail,
        this.currentCard?.id
      );
      this.placeCards = list;
      this.saveCards(list);
      if (focusId) {
        const idx = list.findIndex((c) => c.id === focusId);
        if (idx >= 0) {
          this.setCard(idx);
        } else {
          this.syncCurrentCardFromList(list);
        }
      } else {
        this.syncCurrentCardFromList(list);
      }
      this.cdr.markForCheck();
    });
  }

  reloadFromLocalStorage() {
    
    const previousCount = this.placeCards.length;
    this.placeCards = this.getCards();
    
    
    
    if (previousCount !== this.placeCards.length) {
      if (this.placeCards.length > 0 && !this.currentCard) {
        this.setCard(0);
      } else if (this.placeCards.length === 0) {
        this.currentCard = null;
        this.stopAudio();
      }
      
      
      this.cdr.detectChanges();
    }
  }

  
  async refreshData() {
    
    this.placeCards = this.getCards();
    if (this.placeCards.length > 0) {
      this.setCard(0);
    } else {
      this.currentCard = null;
      this.stopAudio();
    }
    this.attachFlashcardsSubscription();
    
    
    if (this.placeCards.length === 0) {
      
      await this.loadFlashcardsDirectly();
    }
  }

  
  async loadFlashcardsDirectly() {
    try {
      const user = this.firebaseService.getCurrentUser();
      if (!user) {
        console.warn(' Places page: No user for direct loading');
        return;
      }

      
      
      
      const { getDocs, collection, query, orderBy } = await import('@angular/fire/firestore');
      const { getFirestore } = await import('@angular/fire/firestore');
      
      const firestore = getFirestore();
      const uid = this.firebaseService.getCurrentUser()?.uid;
      if (!uid) return;
      const owner = localStorage.getItem(PATIENT_OWNER_CAREGIVER_LS_KEY);
      const cgId = (owner && owner.trim()) || uid;
      // Get selected patient ID from localStorage, fallback to caregiver's own ID
      const selectedPatientId = localStorage.getItem('selectedPatientId') || uid;
      const pid = selectedPatientId;
      if (!pid) return;
      const placesRef = collection(firestore, 'caregiver', cgId, 'patients', pid, 'userFlashcards', 'places', 'cards');
      const q = query(placesRef, orderBy('createdAt', 'desc'));
      
      const snapshot = await getDocs(q);
      const cards = snapshot.docs.map(doc => ({
        id: doc.id,
        label: doc.data()['label'],
        image: doc.data()['src'] || doc.data()['image'],
        audio: doc.data()['audio'],
        duration: doc.data()['duration'] || 0
      }));

      
      
      if (cards.length > 0) {
        this.placeCards = cards;
        this.saveCards(cards);
        if (!this.currentCard) this.setCard(0);
      }
    } catch (error) {
      console.error(' Places page: Direct loading failed:', error);
    }
  }
}
