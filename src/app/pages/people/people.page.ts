import { Component, OnInit, OnDestroy, ChangeDetectorRef, NgZone } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AlertController, LoadingController } from '@ionic/angular';
import { withDeletingSpinner, withSavingSpinner } from '../../utils/delete-loading.util';
import { FirebaseService } from '../../services/firebase.service';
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

interface PeopleCard {
  id?: string;
  label?: string;
  image?: string;
  audio?: string;
  audioPath?: string;
  duration?: number; 
}

@Component({
  selector: 'app-people',
  templateUrl: './people.page.html',
  styleUrls: ['./people.page.scss'],
  standalone: false
})
export class PeoplePage implements OnInit, OnDestroy {
  peopleCards: PeopleCard[] = [];
  currentCard: PeopleCard | null = null;
  currentIndex = 0;

  isPatientMode = false;

  currentAudio: HTMLAudioElement | null = null;
  isPlaying = false;

  currentTime = 0;
  duration = 0;
  audioReady = false; 
  private rafId: number | null = null;

  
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

    const labelOk = !!nextLabel;
    const audioChanged = isFlashcardEditAudioChanged(
      this.currentCard,
      this.editCardAudio,
      this.editCardAudioDuration
    );
    const changed =
      nextLabel !== prevLabel || nextImg !== prevImg || audioChanged;

    return labelOk && changed;
  }

  
  private audioContext: AudioContext | null = null;
  private resolvedAudioUrl: string | null = null;
  private buildPlayerSeq = 0;
  private playbackUnwire: (() => void) | null = null;

  private modeListener = (e: any) => {
    this.isPatientMode = !!e?.detail;
  };

  private flashcardsUnsub?: Unsubscribe;
  
  
  private refreshTimeout: any = null;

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
    this.peopleCards = this.getCards();
    if (this.peopleCards.length > 0) this.setCard(0);

    
    this.attachFlashcardsSubscription();

    
    window.addEventListener('patientMode-changed', this.modeListener);
    
    
    window.addEventListener('user-logged-in', (e: any) => {
      
      this.peopleCards = this.getCards();
      if (this.peopleCards.length > 0) this.setCard(0);
      this.attachFlashcardsSubscription();
    });

    
    window.addEventListener('flashcard-added', (e: any) => {
      if (e.detail?.category === 'people') {
        this.applyFlashcardEventDetail(e.detail);
      }
    });

    window.addEventListener('flashcard-updated', (e: any) => {
      if (e.detail?.category === 'people') {
        this.applyFlashcardEventDetail(e.detail);
      }
    });

    window.addEventListener('flashcard-deleted', (e: any) => {
      if ((e.detail?.category || '').toLowerCase() !== 'people') return;
      this.applyFlashcardDeleted(e.detail?.cardId);
    });
  }

  ionViewWillLeave(): void {
    this.stopAudio();
    this.closeCardMenu();
  }

  async ionViewWillEnter() {
    this.loadPatientMode();
    const cached = this.getCards();
    if (cached.length) {
      this.peopleCards = cached;
    }

    const needsRemoteLoad = this.peopleCards.length === 0;
    if (needsRemoteLoad) {
      this.isPageLoading = true;
    }

    const focusId = this.route.snapshot.queryParamMap.get('focusCard');

    if (this.peopleCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      await this.loadFlashcardsDirectly();
      if (this.peopleCards.length > 0 || !this.firebaseService.getCurrentUser()) {
        this.isPageLoading = false;
      }
    } else if (focusId) {
      const idx = this.peopleCards.findIndex((c) => c.id === focusId);
      this.setCard(idx >= 0 ? idx : 0);
    } else if (!this.currentCard) {
      this.setCard(0);
    } else {
      const idx = Math.min(this.currentIndex, this.peopleCards.length - 1);
      this.setCard(idx);
    }

    if (!this.flashcardsUnsub) {
      this.attachFlashcardsSubscription();
    }

    this.applyFocusCardFromQuery();
    this.refreshAudioForCurrentCard();
  }

  /** Re-bind audio after scroll/navigation so play still works. */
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
    
    
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
    }
  }

  
  private loadPatientMode() {
    this.isPatientMode = this.patientModeService.isPatientModeEnabled();
  }

  
  private storageKey(): string {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    // Include patient ID in cache key to ensure data isolation
    const patientId = localStorage.getItem('selectedPatientId') || uid;
    return `peopleCards_${uid}_${patientId}`;
  }
  private getCards(): PeopleCard[] {
    try { return JSON.parse(localStorage.getItem(this.storageKey()) || '[]'); }
    catch { return []; }
  }
  private saveCards(cards: PeopleCard[]) {
    trySaveFlashcardListToLocalStorage(this.storageKey(), cards);
  }

  /** Keep current card in sync after Firestore/local list updates (fixes stale audio refs). */
  private syncCurrentCardFromList(cards: PeopleCard[]): void {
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

  private applyFocusCardFromQuery(): void {
    const id = this.route.snapshot.queryParamMap.get('focusCard');
    if (!id || !this.peopleCards.length) return;
    const idx = this.peopleCards.findIndex(c => c.id === id);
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

  private attachFlashcardsSubscription() {
    try {
      this.flashcardsUnsub?.();

      const user = this.firebaseService.getCurrentUser();

      if (!user) {
        console.warn(' People page: No authenticated user, cannot load flashcards');
        this.isPageLoading = false;
        return;
      }

      this.flashcardsUnsub = this.firebaseService.subscribeToGameFlashcards((all: any[]) => {
        this.ngZone.run(() => {
          this.isPageLoading = false;
          const people = (all || []).filter((c: any) => (c?.category || '').toLowerCase() === 'people');

          const seen = new Set<string>();
          const mapped = people
            .map((c: any) => mapFirestoreFlashcardRow(c as Record<string, unknown>))
            .filter((c: any) => {
              const key = c.id ? String(c.id) : `${(c.label || '').toLowerCase()}::${c.image || ''}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });

          const merged = mergeFlashcardLists(this.peopleCards, mapped);
          this.saveCards(merged);
          this.peopleCards = merged;
          this.syncCurrentCardFromList(merged);
          this.applyFocusCardFromQuery();
          this.cdr.markForCheck();
        });
      });
    } catch (e) {
      console.error('Failed to attach flashcards subscription:', e);
    }
  }

  

  
  setCard(index: number) {
    if (this.peopleCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      return;
    }
    this.currentIndex = (index + this.peopleCards.length) % this.peopleCards.length;
    this.currentCard = this.peopleCards[this.currentIndex];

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
      console.warn('Could not resolve audio for playback:', { src: src?.substring(0, 50), audioPath, cardId });
      this.duration = 0;
      this.cdr.markForCheck();
      return;
    }

    this.resolvedAudioUrl = playable;
    this.currentAudio = new Audio();
    applyFlashcardAudioElementSrc(this.currentAudio, playable);
    this.currentAudio.preload = 'auto';
    this.currentAudio.volume = 1.0;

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
        console.error('Audio load error');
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
    } catch {
      /* noop */
    }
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
      try {
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
        this.currentAudio.removeAttribute('src');
        this.currentAudio.load();
      } catch {}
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
      title: 'Delete person?',
      message: `Remove “${this.currentCard.label || 'this person'}”? This can’t be undone.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      await withDeletingSpinner(this.loadingCtrl, async () => {
        if (this.currentCard?.id) {
          await this.firebaseService.deleteFlashcard(this.currentCard.id, 'people');
        }

        const idx = this.currentIndex;
        const list = this.getCards();
        list.splice(idx, 1);
        this.saveCards(list);
        this.peopleCards = list;

        if (this.peopleCards.length > 0) {
          this.setCard(Math.min(idx, this.peopleCards.length - 1));
        } else {
          this.currentCard = null;
          this.stopAudio();
        }
      });

      await this.confirmService.notify('Person was deleted.', 'Deleted');
    } catch (err) {
      console.error('Failed to delete card:', err);
      await this.confirmService.notify('Could not delete this person. Please try again.', 'Couldn’t delete');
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
      this.peopleCards,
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
      ? {
          source: this.editCardAudio,
          duration: this.editCardAudioDuration,
        }
      : undefined;

    try {
      await withSavingSpinner(this.loadingCtrl, async () => {
        const saved = await saveBuiltinFlashcardEdit(
          this.firebaseService,
          'people',
          cardId,
          label,
          image,
          audioEdit
        );

        const list = patchFlashcardInList(
          this.peopleCards,
          cardId,
          label,
          saved.src,
          audioEdit ? saved.audio : undefined,
          audioEdit ? saved.audioPath : undefined,
          audioEdit ? saved.duration : undefined
        );
        this.peopleCards = list;
        this.saveCards(list);

        if (audioEdit) {
          await syncFlashcardAudioCacheAfterEdit(cardId, audioSourceForCache);
        }

        this.syncCurrentCardFromList(list);
        this.refreshAudioForCurrentCard();
        dispatchFlashcardUpdated(
          cardId,
          'people',
          label,
          saved.src,
          audioEdit ? saved.audio : undefined,
          audioEdit ? saved.audioPath : undefined,
          audioEdit ? saved.duration : undefined
        );

        this.cdr.detectChanges();
        this.closeEditModal();
      });
      await this.confirmService.notify('Person was updated.', 'Saved');
    } catch (err) {
      console.error('Failed to update card:', err);
      await this.confirmService.notify('Could not save changes. Please try again.', "Couldn't save");
    }
  }

  private async toast(message: string, _color: string = 'primary') {
    await this.confirmService.notify(message);
  }

  
  private persistSessionHistory() {
    try {
      const key = 'peopleViewHistory';
      const history: any[] = JSON.parse(localStorage.getItem(key) || '[]');
      history.push({
        endedAt: new Date().toISOString(),
        totalCards: this.peopleCards.length,
        skipCount: this.skipCount,
        skippedCardIds: this.skippedCardIds
      });
      localStorage.setItem(key, JSON.stringify(history));
    } catch {}
  }

  goBack() {
    this.location.back();
  }

  
  openImageModal() {
    if (this.currentCard && (this.cardImgSrc(this.currentCard) || this.currentCard.label)) {
      this.isImageModalOpen = true;
    }
  }

  closeImageModal() {
    this.isImageModalOpen = false;
  }

  
  async debugFirebase() {
    
    
    const user = this.firebaseService.getCurrentUser();
    
    
    if (!user) {
      
      return;
    }
    
    try {
      
      const localCards = this.getCards();
      
      
      
      const allCards = await this.firebaseService.getGameFlashcardsOnce();
      
      
      const peopleCards = allCards.filter(card => card.category.toLowerCase() === 'people');
      
      
      
      
      
      
      await this.refreshData();
      
    } catch (error) {
      console.error(' DEBUG: Error during debug:', error);
    }
  }

  
  async refreshData() {
    
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
    }
    
    
    this.refreshTimeout = setTimeout(async () => {
      
      
      
      await this.loadFlashcardsDirectly();
      
      
      if (this.peopleCards.length === 0) {
        
        this.peopleCards = this.getCards();
        if (this.peopleCards.length > 0) {
          this.setCard(0);
          
        } else {
          this.currentCard = null;
          this.stopAudio();
          
        }
      }
      
      
      this.attachFlashcardsSubscription();
      
      
      this.cdr.detectChanges();
      
      
    }, 300); 
  }

  
  trackByCardId(_index: number, card: PeopleCard): string {
    return card.id || `${card.label || ''}::${card.image || ''}`;
  }

  cardImgSrc(card: PeopleCard | null | undefined): string {
    return flashcardDisplayImage(card);
  }

  openGridCard(card: PeopleCard): void {
    const idx = card.id ? this.peopleCards.findIndex((c) => c.id === card.id) : -1;
    if (idx >= 0) {
      this.setCard(idx);
    } else {
      this.currentCard = card;
    }
    this.openImageModal();
  }

  private applyFlashcardDeleted(cardId: string | undefined): void {
    if (!cardId) return;
    this.ngZone.run(() => {
      const list = this.peopleCards.filter((c) => c.id !== cardId);
      if (list.length === this.peopleCards.length) return;
      this.peopleCards = list;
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
        this.peopleCards,
        detail as FlashcardWindowEventDetail,
        this.currentCard?.id
      );
      this.peopleCards = list;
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
    this.peopleCards = this.getCards();
    if (this.peopleCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
    } else {
      this.syncCurrentCardFromList(this.peopleCards);
    }
    this.cdr.detectChanges();
  }

  
  async loadFlashcardsDirectly() {
    try {
      const user = this.firebaseService.getCurrentUser();
      if (!user) {
        console.warn(' People page: No user for direct loading');
        return;
      }

      
      
      
      const allCards = await this.firebaseService.getGameFlashcardsOnce();
      
      
      
      const peopleCards = allCards.filter(card => card.category.toLowerCase() === 'people');
      
      
      if (peopleCards.length > 0) {
        const mappedCards = peopleCards.map(card => ({
          id: card.id,
          label: card.label,
          image: card.image,
          audio: card.audio,
          audioPath: (card as any).audioPath,
          duration: card.duration || 0
        }));
        
        
        this.peopleCards = mappedCards;
        this.saveCards(mappedCards);
        if (!this.currentCard) this.setCard(0);
      } else {
        
      }
    } catch (error) {
      console.error(' People page: Direct loading failed:', error);
    }
  }
}


function cryptoRandomId() {
  if ('randomUUID' in crypto) return (crypto as any).randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
