import { Component, OnDestroy, OnInit, ChangeDetectorRef, NgZone } from '@angular/core';
import { AlertController, LoadingController } from '@ionic/angular';
import { withDeletingSpinner, withSavingSpinner } from '../../utils/delete-loading.util';
import { Router } from '@angular/router';
import { FirebaseService } from '../../services/firebase.service';
import { Location } from '@angular/common';
import type { Unsubscribe } from '@firebase/firestore';
import { ConfirmService } from '../../services/confirm.service';
import {
  builtinFlashcardLegacyStorageKey,
  builtinFlashcardStorageKey,
  removeBuiltinFlashcardFromLocalStorage,
  type BuiltinCardsPrefix,
} from '../../utils/flashcard-local-cache.util';


type BuiltinCategory = 'people' | 'places' | 'objects';

type Category = BuiltinCategory | 'custom' | string;

interface RawCard {
  id?: string;
  label?: string;
  name?: string;
  image?: string;
  photo?: string;
  photoUrl?: string;
  imagePath?: string;
  audio?: string;
  audioUrl?: string;
  audioPath?: string;
  category?: string;
  createdAt?: number | string;
}


interface RawCustomCard {
  id: string;
  categoryId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;         
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt: number;
}

interface UnifiedCard {
  id: string;
  label: string;
  image: string;
  category: Category;
  /** Present when `category === 'custom-category'` (Firebase). */
  categoryId?: string;
  categoryName?: string;
  createdAt?: number;
  
  origin: { kind: 'builtin'; key: 'peopleCards' | 'placesCards' | 'objectsCards' }
        | { kind: 'custom'; customId: string }
        | { kind: 'firebase'; id: string };
}

/** Horizontal “album” chip (All + People / Places / … + custom flashcard albums). */
interface PhotoAlbumChip {
  id: string;
  title: string;
  count: number;
}

const CARDS_PREFIX   = 'alala_cards_';

@Component({
  selector: 'app-photo-memories',
  templateUrl: './photo-memories.page.html',
  styleUrls: ['./photo-memories.page.scss'],
  standalone: false
})
export class PhotoMemoriesPage implements OnInit, OnDestroy {
  isPatientMode = false;
  isLoading = false;

  cards: UnifiedCard[] = [];
  idx = -1;

  /** Album / category filter (phone-gallery style). */
  selectedAlbumId = 'all';
  photoAlbums: PhotoAlbumChip[] = [{ id: 'all', title: 'All', count: 0 }];
  /** Snapshot for detail swipe navigation within the current album grid. */
  detailContextCards: UnifiedCard[] = [];

  
  showDetailModal = false;
  selectedCard: UnifiedCard | null = null;
  selectedIndex = -1;

  
  isSelectionMode = false;
  selectedCards = new Set<string>();

  // Edit modal
  showEditModal = false;
  editCardLabel = '';
  editCardImage = '';
  editCardCategory = '';
  cardBeingEdited: UnifiedCard | null = null;
  customCategories: { id: string; name: string }[] = [];

  get canSaveCardEdit(): boolean {
    const card = this.cardBeingEdited;
    if (!card) return false;
    const nextLabel = (this.editCardLabel || '').trim();
    const prevLabel = (card.label || '').trim();
    const nextImg = (this.editCardImage || '').trim();
    const prevImg = (card.image || '').trim();
    const nextCat = (this.editCardCategory || '').trim();
    const prevCat = (this.getCardCategoryValue(card) || '').trim();
    return !!nextLabel && (nextLabel !== prevLabel || nextImg !== prevImg || nextCat !== prevCat);
  }

  
  private isDeleting = false;
  private deletedCardIds = new Set<string>(); 

   constructor(
    private alertCtrl: AlertController,
    private loadingCtrl: LoadingController,
    private router: Router,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private location: Location
  ) {}

  private onPatientModeChange = (e?: any) => {
    const v = e?.detail ?? localStorage.getItem('patientMode');
    this.isPatientMode = (v === true || v === 'true');
  };

  private onCategoriesUpdated = () => {
    void this.onCategoriesChanged();
  };

  private onCategoryDeleted = (e: Event) => {
    const categoryId = (e as CustomEvent<{ categoryId?: string }>).detail?.categoryId;
    if (!categoryId) return;
    this.cards = this.cards.filter(
      (c) => !(c.category === 'custom-category' && c.categoryId === categoryId)
    );
    void this.onCategoriesChanged();
  };

  private onPatientScopeChanged = () => {
    void this.loadAll();
  };

  async ngOnInit(): Promise<void> {
    this.isPatientMode = localStorage.getItem('patientMode') === 'true';
    await this.loadAll();
    
    if (this.cards.length > 0) this.idx = 0;

    
    window.addEventListener('patientMode-changed', this.onPatientModeChange as any);
    
    window.addEventListener('flashcard-added', this.onFlashcardAdded as any);
    
    window.addEventListener('flashcard-deleted', this.onFlashcardDeleted as any);
    window.addEventListener('categories-updated', this.onCategoriesUpdated as any);
    window.addEventListener('category-deleted', this.onCategoryDeleted as any);
    window.addEventListener('patient-scope-changed', this.onPatientScopeChanged as any);
    
    
    
    
    
  }

  async ionViewWillEnter(): Promise<void> {
    
    this.isPatientMode = localStorage.getItem('patientMode') === 'true';
    const prev = this.currentCard?.id;
    await this.loadAll();
    if (this.cards.length === 0) { this.idx = -1; return; }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  ngOnDestroy(): void {
    window.removeEventListener('patientMode-changed', this.onPatientModeChange as any);
    window.removeEventListener('flashcard-added', this.onFlashcardAdded as any);
    window.removeEventListener('flashcard-deleted', this.onFlashcardDeleted as any);
    window.removeEventListener('categories-updated', this.onCategoriesUpdated as any);
    window.removeEventListener('category-deleted', this.onCategoryDeleted as any);
    window.removeEventListener('patient-scope-changed', this.onPatientScopeChanged as any);
    document.body.classList.remove('photo-memories-viewer-open');
  }

  
  get hasCard(): boolean { return this.idx >= 0 && this.idx < this.cards.length; }
  get currentCard(): UnifiedCard | null { return this.hasCard ? this.cards[this.idx] : null; }

  /** Cards shown in the grid for the selected album (All = every photo). */
  get galleryCards(): UnifiedCard[] {
    if (this.selectedAlbumId === 'all') return this.cards;
    if (this.selectedAlbumId.startsWith('custom:')) {
      const cid = this.selectedAlbumId.slice('custom:'.length);
      return this.cards.filter(c => c.category === 'custom-category' && c.categoryId === cid);
    }
    return this.cards.filter(c => c.category === this.selectedAlbumId);
  }

  selectPhotoAlbum(id: string): void {
    if (this.selectedAlbumId === id) return;
    this.selectedAlbumId = id;
    if (this.showDetailModal) this.closeDetailView();
    this.selectedCards.clear();
    this.cdr.detectChanges();
  }

  private rebuildPhotoAlbums(): void {
    const out: PhotoAlbumChip[] = [{ id: 'all', title: 'All', count: this.cards.length }];
    const builtin: Array<{ id: string; title: string }> = [
      { id: 'people', title: 'People' },
      { id: 'places', title: 'Places' },
      { id: 'objects', title: 'Objects' },
      { id: 'photo-memories', title: 'Photo memories' },
    ];
    for (const b of builtin) {
      const count = this.cards.filter(c => c.category === b.id).length;
      if (count > 0) out.push({ id: b.id, title: b.title, count });
    }
    const customMap = new Map<string, string>();
    for (const cat of this.customCategories) {
      if (cat.id && cat.name) customMap.set(cat.id, cat.name);
    }
    for (const c of this.cards) {
      if (c.category === 'custom-category' && c.categoryId) {
        const fromStore = customMap.get(c.categoryId);
        const fromCard = (c.categoryName || '').trim();
        const label =
          fromStore ||
          (fromCard && fromCard !== 'custom-category' ? fromCard : '');
        if (label) customMap.set(c.categoryId, label);
      }
    }
    const sortedCustom = [...customMap.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    for (const [cid, title] of sortedCustom) {
      const count = this.cards.filter(x => x.category === 'custom-category' && x.categoryId === cid).length;
      if (count > 0) out.push({ id: `custom:${cid}`, title, count });
    }
    this.photoAlbums = out;
    if (!out.some(a => a.id === this.selectedAlbumId)) {
      this.selectedAlbumId = 'all';
    }
  }

  imgSrc(card: UnifiedCard | null): string {
    return card?.image || '';
  }

  
  private async loadAll() {
    this.isLoading = true;
    try {
      const firebaseCards = await this.firebaseService.getGameFlashcardsOnce();

      const filtered = firebaseCards.filter((card) => !!card.image && !!card.label);
      filtered.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      await this.loadCustomCategories();
      const validCustomIds = new Set(this.customCategories.map((cat) => cat.id));
      const customCategoriesMap = new Map<string, string>();
      this.customCategories.forEach((cat) => customCategoriesMap.set(cat.id, cat.name));

      const visible = filtered.filter((c) => {
        if (c.category === 'custom-category' && (c as { categoryId?: string }).categoryId) {
          return validCustomIds.has((c as { categoryId?: string }).categoryId!);
        }
        return true;
      });

      this.cards = visible.map((c) => {
        let categoryName = c.category;
        
        // If it's a custom category, look up the actual name
        if (c.category === 'custom-category' && (c as any).categoryId) {
          const customName = customCategoriesMap.get((c as any).categoryId);
          if (customName) {
            categoryName = customName;
          } else if (categoryName === 'custom-category') {
            categoryName = '';
          }
        }

        return {
          id: c.id,
          label: c.label,
          image: c.image,
          category: c.category as Category,
          categoryId: (c as any).categoryId,
          categoryName: categoryName,
          createdAt: c.createdAt,
          origin: { kind: 'firebase', id: c.id }
        };
      });
      this.rebuildPhotoAlbums();
    } catch (error) {
      console.error('Failed to load photo memories from Firebase:', error);
      this.cards = [];
      this.rebuildPhotoAlbums();
    } finally {
      this.isLoading = false;
    }
  }

  private builtinStorageKeysFor(key: BuiltinCardsPrefix): string[] {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    const patientId = localStorage.getItem('selectedPatientId') || uid;
    return [
      builtinFlashcardStorageKey(key, uid, patientId),
      builtinFlashcardLegacyStorageKey(key, uid),
      `${key}_${uid}`,
    ];
  }

  private readBuiltin(key: BuiltinCardsPrefix, cat: BuiltinCategory): UnifiedCard[] {
    for (const scopedKey of this.builtinStorageKeysFor(key)) {
      const raw = localStorage.getItem(scopedKey);
      if (!raw) continue;
      try {
        const arr = JSON.parse(raw) as RawCard[];
        const migratedArr = this.migrateCardsWithIds(arr, key);
        if (migratedArr !== arr) {
          localStorage.setItem(scopedKey, JSON.stringify(migratedArr));
        }
        const seen = new Set<string>();
        const unique = migratedArr.filter((c) => {
          const label = (c.label || c.name || '').toString().trim().toLowerCase();
          const image = (c.image || c.photo || c.photoUrl || c.imagePath || '').toString();
          const dedupeKey = `${label}::${image}`;
          if (seen.has(dedupeKey)) return false;
          seen.add(dedupeKey);
          return true;
        });
        const result = unique
          .map((c, i) => this.normalizeBuiltin(c, cat, key, i))
          .filter((x): x is UnifiedCard => !!x && !!x.label && !!x.image);
        if (result.length) return result;
      } catch (e) {
        console.error(`readBuiltin(${key}) error:`, e);
      }
    }
    return [];
  }

  private normalizeBuiltin(
    c: RawCard,
    category: BuiltinCategory,
    originKey: 'peopleCards' | 'placesCards' | 'objectsCards',
    i: number
  ): UnifiedCard | null {
    
    const label = (c.label || c.name || '').toString().trim();
    const image = (c.image || c.photo || c.photoUrl || c.imagePath || '').toString().trim();
    
    
    const contentHash = this.createContentHash(label, image);
    const id = c.id || `${originKey}-${contentHash}`;
    
    if (!label || !image) return null;

    let createdAt: number | undefined;
    if (c.createdAt) {
      const n = typeof c.createdAt === 'string' ? Date.parse(c.createdAt) : c.createdAt;
      if (!Number.isNaN(n)) createdAt = typeof n === 'number' ? n : undefined;
    }

    return {
      id,
      label,
      image,
      category,
      createdAt,
      origin: { kind: 'builtin', key: originKey }
    };
    }

  

  
  private onFlashcardAdded = async (e: CustomEvent) => {
    const category = e.detail?.category;
    if (!category || !['people', 'places', 'objects', 'custom-category'].includes(category)) {
      return;
    }
    
    const prev = this.currentCard?.id;
    await this.loadAll();
    if (this.cards.length === 0) { this.idx = -1; return; }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  
  private onFlashcardDeleted = async (e: CustomEvent) => {
    
    
    
    if (this.isDeleting) {
      
      return;
    }
    
    
    const deletedCardId = e.detail?.cardId;
    if (deletedCardId) {
      this.deletedCardIds.add(deletedCardId);
      
    }
    
    
    
    if (e.detail?.fromCurrentPage) {
      
      return;
    }
    
    
    const prev = this.currentCard?.id;
    await this.loadAll();
    if (this.cards.length === 0) { 
      this.idx = -1; 
      this.closeDetailView();
      return; 
    }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  

  
  prev() {
    if (!this.hasCard) return;
    this.idx = (this.idx - 1 + this.cards.length) % this.cards.length;
  }

  next() {
    if (!this.hasCard) return;
    this.idx = (this.idx + 1) % this.cards.length;
  }

  
  async deleteCurrent() {
    if (this.isPatientMode || !this.currentCard) return;

    const alert = await this.alertCtrl.create({
      header: 'Delete Memory',
      message: `Remove "${this.currentCard.label}" from its category?`,
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        { text: 'Delete', role: 'destructive', handler: () => this.performDelete([this.currentCard!]) }
      ]
    });
    await alert.present();
  }




  
  private async notifyUser(
    message: string,
    title: 'Saved' | 'Deleted' | "Couldn't save" | "Couldn't delete" | 'Please check' = 'Saved'
  ): Promise<void> {
    await this.confirmService.notify(message, title);
  }

  
  async refreshData() {
    await this.loadAll();
    
    
    
    
    
    this.cdr.detectChanges();
    
    
  }

  
  private forceUIUpdate() {
    this.ngZone.run(() => {
      this.cdr.detectChanges();
    });
  }

  
  private forceCompleteUIUpdate() {
    this.ngZone.run(() => {
      
      this.cdr.markForCheck();
      this.cdr.detectChanges();
      
      
      setTimeout(() => {
        this.cdr.detectChanges();
      }, 0);
    });
  }

  
  private debugUIState() {
    
    
    
    
    
    
  }

  
  trackByCardId(index: number, card: UnifiedCard): string {
    return card.id;
  }

  
  private createContentHash(label: string, image: string): string {
    
    const content = `${label}|${image}`;
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; 
    }
    return Math.abs(hash).toString(36);
  }

  
  private migrateCardsWithIds(cards: RawCard[], originKey: string): RawCard[] {
    let needsMigration = false;
    const migratedCards = cards.map((card, index) => {
      if (!card.id) {
        needsMigration = true;
        const label = (card.label || card.name || '').toString().trim();
        const image = (card.image || card.photo || card.photoUrl || card.imagePath || '').toString().trim();
        const contentHash = this.createContentHash(label, image);
        return { ...card, id: `${originKey}-${contentHash}` };
      }
      return card;
    });
    
    if (needsMigration) {
      
    }
    
    return migratedCards;
  }

  

  
  get canViewerGoPrev(): boolean {
    return this.showDetailModal && this.selectedIndex > 0;
  }

  get canViewerGoNext(): boolean {
    return (
      this.showDetailModal &&
      this.selectedIndex >= 0 &&
      this.selectedIndex < this.detailContextCards.length - 1
    );
  }

  openDetailView(card: UnifiedCard, index: number) {
    this.detailContextCards = [...this.galleryCards];
    const i = this.detailContextCards.findIndex(c => c.id === card.id);
    this.selectedIndex = i >= 0 ? i : index;
    this.selectedCard = this.detailContextCards[this.selectedIndex] ?? card;
    this.showDetailModal = true;
    document.body.classList.add('photo-memories-viewer-open');
  }

  closeDetailView() {
    this.showDetailModal = false;
    this.selectedCard = null;
    this.selectedIndex = -1;
    this.detailContextCards = [];
    document.body.classList.remove('photo-memories-viewer-open');
  }

  async deleteFromViewer(): Promise<void> {
    if (!this.selectedCard || this.isPatientMode) return;
    const ok = await this.confirmService.confirm({
      title: 'Delete this photo?',
      message:
        'This photo will be removed from Photo Memories and Memory Cards. You can upload it again later if needed.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    const card = this.selectedCard;
    this.closeDetailView();
    await this.performDelete([card]);
  }

  nextImage(): void {
    if (!this.canViewerGoNext) return;
    this.selectedIndex++;
    this.selectedCard = this.detailContextCards[this.selectedIndex];
    this.cdr.detectChanges();
  }

  prevImage(): void {
    if (!this.canViewerGoPrev) return;
    this.selectedIndex--;
    this.selectedCard = this.detailContextCards[this.selectedIndex];
    this.cdr.detectChanges();
  }

  
  toggleSelectionMode() {
    this.isSelectionMode = !this.isSelectionMode;
    if (!this.isSelectionMode) {
      this.selectedCards.clear();
    }
  }

  toggleCardSelection(cardId: string) {
    if (this.selectedCards.has(cardId)) {
      this.selectedCards.delete(cardId);
    } else {
      this.selectedCards.add(cardId);
    }
  }

  selectAllCards() {
    const allSelected =
      this.galleryCards.length > 0 &&
      this.selectedCards.size >= this.galleryCards.length;
    if (allSelected) {
      this.selectedCards.clear();
    } else {
      this.galleryCards.forEach(card => this.selectedCards.add(card.id));
    }
  }

  get photoSelectAllLabel(): string {
    return this.galleryCards.length > 0 &&
      this.selectedCards.size >= this.galleryCards.length
      ? 'Unselect All'
      : 'Select All';
  }

  editCard(card: UnifiedCard) {
    this.closeDetailView();
    this.cardBeingEdited = card;
    this.editCardLabel = card.label || '';
    this.editCardImage = card.image || '';
    this.editCardCategory = this.getCardCategoryValue(card);
    void this.loadCustomCategories().then(() => {
      this.ngZone.run(() => {
        setTimeout(() => {
          this.showEditModal = true;
          this.cdr.detectChanges();
        }, 80);
      });
    });
  }

  private getCardCategoryValue(card: UnifiedCard): string {
    if (card.origin.kind === 'custom') {
      return card.origin.customId;
    }
    if (card.category === 'custom-category' && card.categoryId) {
      return card.categoryId;
    }
    return card.category as string;
  }

  private async loadCustomCategories(): Promise<void> {
    try {
      const fromFirebase = await this.firebaseService.refreshCustomCategoriesCache();
      this.customCategories = fromFirebase.map((c) => ({ id: c.id, name: c.name }));
    } catch {
      this.customCategories = [];
    }
  }

  private async onCategoriesChanged(): Promise<void> {
    await this.loadCustomCategories();
    const validCustomIds = new Set(this.customCategories.map((c) => c.id));
    const map = new Map(this.customCategories.map((c) => [c.id, c.name]));

    this.cards = this.cards.filter((card) => {
      if (card.category === 'custom-category' && card.categoryId) {
        return validCustomIds.has(card.categoryId);
      }
      return true;
    });

    for (const card of this.cards) {
      if (card.category === 'custom-category' && card.categoryId) {
        const name = map.get(card.categoryId);
        if (name) card.categoryName = name;
      }
    }

    if (
      this.selectedAlbumId.startsWith('custom:') &&
      !validCustomIds.has(this.selectedAlbumId.slice('custom:'.length))
    ) {
      this.selectedAlbumId = 'all';
    }

    this.rebuildPhotoAlbums();
    this.cdr.detectChanges();
  }

  closeEditModal() {
    this.showEditModal = false;
    this.cardBeingEdited = null;
    this.editCardLabel = '';
    this.editCardImage = '';
    this.editCardCategory = '';
  }

  private resolveStorageBucket(categoryValue: string): { bucket: string; categoryId?: string } {
    if (['people', 'places', 'objects'].includes(categoryValue)) {
      return { bucket: categoryValue };
    }
    return { bucket: 'custom-category', categoryId: categoryValue };
  }

  private resolveCardStorageBucket(card: UnifiedCard): { bucket: string; categoryId?: string } {
    if (card.category === 'custom-category' && card.categoryId) {
      return { bucket: 'custom-category', categoryId: card.categoryId };
    }
    if (['people', 'places', 'objects'].includes(card.category as string)) {
      return { bucket: card.category as string };
    }
    return this.resolveStorageBucket(this.getCardCategoryValue(card));
  }

  async saveCardEdit() {
    if (!this.cardBeingEdited) return;

    const label = (this.editCardLabel || '').trim();
    if (!label) {
      await this.notifyUser('Please enter a name before saving.', 'Please check');
      return;
    }

    const ok = await this.confirmService.confirm({
      title: 'Save changes?',
      message: 'Save your changes to this photo memory?',
      confirmText: 'Save',
      cancelText: 'Cancel',
    });
    if (!ok) return;

    const card = this.cardBeingEdited;
    let src = (this.editCardImage || card.image || '').trim();
    if (src.startsWith('data:image/')) {
      const { prepareImageDataUrlForFirebase } = await import('../../utils/firebase-image-prep');
      src = await prepareImageDataUrlForFirebase(src);
    }
    const oldLoc = this.resolveCardStorageBucket(card);
    const newLoc = this.resolveStorageBucket(this.editCardCategory);
    const cardId = card.origin.kind === 'firebase' ? card.origin.id : card.id;

    try {
      await withSavingSpinner(this.loadingCtrl, async () => {
        const payload: Record<string, unknown> = { label, src };
        if (newLoc.bucket === 'custom-category' && newLoc.categoryId) {
          payload['categoryId'] = newLoc.categoryId;
        }

        const sameBucket =
          oldLoc.bucket === newLoc.bucket && oldLoc.categoryId === newLoc.categoryId;

        if (card.origin.kind === 'firebase') {
          if (sameBucket) {
            await this.firebaseService.updateStructuredFlashcard(cardId, oldLoc.bucket, payload);
          } else {
            await this.firebaseService.deleteFlashcard(cardId, oldLoc.bucket);
            await this.firebaseService.setStructuredFlashcard(cardId, newLoc.bucket, {
              label,
              src,
              createdAt: card.createdAt ?? Date.now(),
              ...(newLoc.categoryId ? { categoryId: newLoc.categoryId } : {}),
            });
          }
        } else if (card.origin.kind === 'builtin') {
          const storageKey = `${card.origin.key}_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
          const existing = JSON.parse(localStorage.getItem(storageKey) || '[]');
          const cardIndex = existing.findIndex((item: any) => item.id === card.id);
          if (cardIndex !== -1) {
            existing[cardIndex].label = label;
            existing[cardIndex].image = src;
            if (['people', 'places', 'objects'].includes(this.editCardCategory)) {
              existing[cardIndex].category = this.editCardCategory;
            }
            localStorage.setItem(storageKey, JSON.stringify(existing));
          }
        }

        card.label = label;
        card.image = src;
        if (newLoc.bucket === 'custom-category') {
          card.category = 'custom-category';
          card.categoryId = newLoc.categoryId;
          const customName = this.customCategories.find(c => c.id === newLoc.categoryId)?.name;
          if (customName) card.categoryName = customName;
        } else {
          card.category = newLoc.bucket as Category;
          card.categoryId = undefined;
          card.categoryName = newLoc.bucket;
        }

        if (this.selectedCard && this.selectedCard.id === card.id) {
          this.selectedCard.label = label;
          this.selectedCard.image = src;
          this.selectedCard.category = card.category;
          this.selectedCard.categoryId = card.categoryId;
          this.selectedCard.categoryName = card.categoryName;
        }

        this.cdr.detectChanges();
        this.rebuildPhotoAlbums();
        this.closeEditModal();

        try {
          window.dispatchEvent(
            new CustomEvent('flashcard-updated', {
              detail: { cardId, category: newLoc.bucket, updates: payload },
            })
          );
        } catch {
          /* ignore */
        }
      });

      await this.notifyUser('Your photo memory was saved.', 'Saved');
    } catch (err) {
      console.error('Failed to update card:', err);
      await this.notifyUser('Could not save this photo memory. Please try again.', "Couldn't save");
    }
  }
  
  async deleteCard(card: UnifiedCard, event?: Event) {
    try {
      event?.stopPropagation();
    } catch {
      /* ignore */
    }

    const ok = await this.confirmService.confirm({
      title: 'Delete this photo?',
      message:
        'This photo will be removed from Photo Memories and Memory Cards. You can upload it again later if needed.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    await this.performDelete([card]);
  }

  async deleteSelected() {
    if (this.selectedCards.size === 0) return;
    
    const selectedCardsList = this.cards.filter(card => this.selectedCards.has(card.id));
    const ok = await this.confirmService.confirm({
      title: 'Delete memories?',
      message: `Delete ${this.selectedCards.size} selected photo${this.selectedCards.size === 1 ? '' : 's'}? They will also be removed from Memory Cards and deleted from the cloud.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger'
    });
    if (!ok) return;
    await this.performDelete(selectedCardsList);
  }

  private async performDelete(cardsToDelete: UnifiedCard[]) {
    const cardsToDeleteIds = cardsToDelete.map(card => card.id);
    cardsToDeleteIds.forEach(id => this.deletedCardIds.add(id));
    this.isDeleting = true;

    try {
      await withDeletingSpinner(this.loadingCtrl, async () => {
        this.cards = this.cards.filter(card => !cardsToDeleteIds.includes(card.id));
        this.rebuildPhotoAlbums();
        this.selectedCards.clear();
        this.isSelectionMode = false;
        this.closeDetailView();
        this.forceCompleteUIUpdate();

        for (const card of cardsToDelete) {
          await this.deleteCardFromStorage(card);
        }

        await new Promise(resolve => setTimeout(resolve, 100));

        const remainingDeletedCards = this.cards.filter(card => cardsToDeleteIds.includes(card.id));
        if (remainingDeletedCards.length > 0) {
          this.cards = this.cards.filter(card => !cardsToDeleteIds.includes(card.id));
          this.forceCompleteUIUpdate();
        }

        await this.verifyDeletion(cardsToDelete);
        this.clearCache();
      });

      const count = cardsToDelete.length;
      const deleteMessage =
        count === 1
          ? 'This photo memory was removed.'
          : `${count} photo memories were removed.`;
      await this.notifyUser(deleteMessage, 'Deleted');

      setTimeout(() => {
        cardsToDeleteIds.forEach(id => this.deletedCardIds.delete(id));
      }, 60000);
    } catch (error) {
      console.error(' Error deleting memories:', error);
      await this.notifyUser('Could not delete these photo memories. Please try again.', "Couldn't delete");
      cardsToDeleteIds.forEach(id => this.deletedCardIds.delete(id));
    } finally {
      this.isDeleting = false;
    }
  }

  private async verifyDeletion(deletedCards: UnifiedCard[]) {
    
    
    for (const card of deletedCards) {
      if (card.origin.kind === 'builtin') {
        const storageKey = `${card.origin.key}_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
        const existing = JSON.parse(localStorage.getItem(storageKey) || '[]');
        const found = existing.find((item: any) => item.id === card.id);
        if (found) {
          console.error(' VERIFICATION FAILED: Card still exists in storage:', card.id, found);
        } else {
          
        }
      } else if (card.origin.kind === 'custom') {
        const key = `${CARDS_PREFIX}${card.origin.customId}`;
        const existing = JSON.parse(localStorage.getItem(key) || '[]');
        const found = existing.find((item: any) => item.id === card.id);
        if (found) {
          console.error(' VERIFICATION FAILED: Card still exists in custom storage:', card.id, found);
        } else {
          
        }
      }
    }
    
    
    const stillInArray = this.cards.filter(card => deletedCards.some(deleted => deleted.id === card.id));
    if (stillInArray.length > 0) {
      console.error(' VERIFICATION FAILED: Cards still in local array:', stillInArray.map(c => c.id));
    } else {
      
    }
  }

  private clearCache() {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user ? user.uid : 'anon';
      const cacheKey = `photoMemoriesCache_${uid}`;
      localStorage.removeItem(cacheKey);
      
    } catch (e) {
      console.warn('Failed to clear cache:', e);
    }
  }

  private async deleteCardFromStorage(card: UnifiedCard) {
    console.log('️ deleteCardFromStorage called for:', {
      id: card.id,
      label: card.label,
      origin: card.origin,
      category: card.category
    });
    
    try {
      
      try {
        const firebaseId = card.origin.kind === 'firebase' ? card.origin.id : card.id;
        
        await this.firebaseService.deleteFlashcard(firebaseId, card.category);
        
      } catch (firebaseError) {
        
        
      }
      
      
      if (card.origin.kind === 'builtin') {
        const uid = this.firebaseService.getCurrentUser()?.uid || 'anon';
        const patientId = localStorage.getItem('selectedPatientId') || uid;
        removeBuiltinFlashcardFromLocalStorage(card.origin.key, uid, card.id, patientId);
      } else {
        console.warn('️ Photo Memories only handles builtin categories (People, Places, Objects). Ignoring:', card.origin);
      }
      
      
      window.dispatchEvent(new CustomEvent('flashcard-deleted', {
        detail: { cardId: card.id, category: card.category, fromCurrentPage: true }
      }));
      
    } catch (error) {
      console.error(' Error deleting card from storage:', error);
      throw error;
    }
  }

  
  private cleanupDuplicateStorage(allCards: UnifiedCard[], deduplicatedCards: UnifiedCard[]) {
    
    const validImages = new Set(deduplicatedCards.map(card => card.image));
    
    
    const builtinCategories = ['people', 'places', 'objects'] as const;
    builtinCategories.forEach(cat => {
      const key = `${cat}Cards_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.image || item.photo || item.photoUrl || item.imagePath || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    
    const customKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('Cards_')) {
        customKeys.push(key);
      }
    }
    
    customKeys.forEach(key => {
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.src || item.image || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    
    this.cleanupLocalStorageDuplicates(allCards, deduplicatedCards);
  }
  
  private cleanupLocalStorageDuplicates(allCards: UnifiedCard[], deduplicatedCards: UnifiedCard[]) {
    
    const validImages = new Set(deduplicatedCards.map(card => card.image));
    
    
    const builtinCategories = ['people', 'places', 'objects'] as const;
    builtinCategories.forEach(cat => {
      const key = `${cat}Cards_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.image || item.photo || item.photoUrl || item.imagePath || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    
    const customKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('Cards_')) {
        customKeys.push(key);
      }
    }
    
    customKeys.forEach(key => {
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.src || item.image || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
  }

  
  getCategoryName(category: string): string {
    const categoryNames: { [key: string]: string } = {
      'people': 'People',
      'places': 'Places', 
      'objects': 'Objects',
      'custom': 'Custom Category'
    };
    return categoryNames[category] || category;
  }

  formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  goToAddFlashcard() {
    const album = this.selectedAlbumId;
    if (album.startsWith('custom:')) {
      const id = album.slice('custom:'.length);
      const cat = this.customCategories.find((c) => c.id === id);
      this.router.navigate(['/add-flashcard'], {
        queryParams: { defaultCategoryId: id },
        state: { defaultCategoryName: cat?.name ?? null },
      });
      return;
    }
    if (['people', 'places', 'objects'].includes(album)) {
      this.router.navigate(['/add-flashcard'], {
        queryParams: { defaultCategory: album },
      });
      return;
    }
    this.router.navigate(['/add-flashcard']);
  }

  goBack() {
    this.location.back();
  }
}
