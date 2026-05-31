import { ChangeDetectorRef, Component, HostListener } from '@angular/core';
import { Router, ActivatedRoute } from '@angular/router';
import { ViewWillEnter, ViewWillLeave } from '@ionic/angular';
import { ConfirmService } from '../../services/confirm.service';
import { FirebaseService } from '../../services/firebase.service';
import { MemoryRecallPersonalSessionService } from '../../services/memory-recall-personal-session.service';
import { getDuplicateFlashcardLabelToast } from '../../utils/flashcard-label-validation.util';

export type MrPicture = { id: string; label: string; src: string; createdAt: number };

const MAX_UPLOADS = 6;
const MIN_SELECTED_FOR_GAME = 6;

@Component({
  selector: 'app-memory-recall-personal',
  templateUrl: './memory-recall-personal.page.html',
  styleUrls: ['./memory-recall-personal.page.scss'],
  standalone: false,
})
export class MemoryRecallPersonalPage implements ViewWillEnter, ViewWillLeave {
  pictures: MrPicture[] = [];
  /** Photos included in the next game (subset of library). */
  gamePickIds = new Set<string>();
  /** In-app modal to pick photos to remove (no system gallery). */
  photoRemoveModalOpen = false;
  isSelectionMode = false;
  bulkDeleteIds = new Set<string>();
  showGalleryMenu = false;

  /** While patient mode is loading photos then intro → game (hides add/manage UI). */
  patientLaunchBusy = false;

  private patientPersonalFlowBusy = false;

  /** Patient: avoid flashing the library after we hand off to Memory Recall Challenge. */
  private navigatingToChallenge = false;

  readonly maxUploads = MAX_UPLOADS;
  readonly minForGame = MIN_SELECTED_FOR_GAME;
  isDeletingPictures = false;

  /** Full-screen saved photo viewer */
  showPhotoViewer = false;
  viewerIndex = -1;
  viewerPhoto: MrPicture | null = null;
  viewerIsEditingName = false;
  viewerEditLabel = '';
  viewerSaving = false;

  /** 'memory-recall' or 'memory-flip' — which game starts after Start */
  targetGame: 'memory-recall' | 'memory-flip' = 'memory-recall';

  constructor(
    private router: Router,
    private route: ActivatedRoute,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private sessionService: MemoryRecallPersonalSessionService,
    private cdr: ChangeDetectorRef
  ) {}

  async ionViewWillEnter(): Promise<void> {
    const game = this.route.snapshot.queryParamMap.get('game');
    this.targetGame = game === 'memory-flip' ? 'memory-flip' : 'memory-recall';

    if (this.isPatientMode) {
      this.patientLaunchBusy = true;
    }

    const savedId = this.route.snapshot.queryParamMap.get('saved');
    await this.loadPictures();
    if (savedId) {
      this.gamePickIds.add(savedId);
      this.gamePickIds = new Set(this.gamePickIds);
      void this.router.navigate(['/memory-recall-personal'], {
        replaceUrl: true,
        queryParams: this.targetGame === 'memory-flip' ? { game: 'memory-flip' } : {},
      });
    }

    if (this.isPatientMode && !this.patientPersonalFlowBusy) {
      this.patientPersonalFlowBusy = true;
      try {
        await this.runPatientPersonalEntryFlow();
      } finally {
        this.patientPersonalFlowBusy = false;
        if (!(this.isPatientMode && this.navigatingToChallenge)) {
          this.patientLaunchBusy = false;
        }
      }
    } else {
      this.patientLaunchBusy = false;
    }
  }

  ionViewWillLeave(): void {
    this.closePhotoViewer();
    this.navigatingToChallenge = false;
    this.patientLaunchBusy = false;
  }

  get canViewerGoPrev(): boolean {
    return this.showPhotoViewer && this.viewerIndex > 0;
  }

  get canViewerGoNext(): boolean {
    return this.showPhotoViewer && this.viewerIndex >= 0 && this.viewerIndex < this.pictures.length - 1;
  }

  get selectedGameCount(): number {
    return this.gamePickIds.size;
  }

  get canStartGame(): boolean {
    return this.pictures.length >= MIN_SELECTED_FOR_GAME;
  }

  get mrpSelectAllLabel(): string {
    const total = this.pictures.length;
    return total > 0 && this.bulkDeleteIds.size >= total ? 'Unselect' : 'Select all';
  }

  get bulkDeleteSelectAllLabel(): string {
    const total = this.pictures.length;
    return total > 0 && this.bulkDeleteIds.size >= total ? 'Unselect' : 'Select all';
  }

  get atUploadCap(): boolean {
    return this.pictures.length >= MAX_UPLOADS;
  }

  get isPatientMode(): boolean {
    try {
      return localStorage.getItem('patientMode') === 'true';
    } catch {
      return false;
    }
  }

  goBack(): void {
    const backRoute = this.targetGame === 'memory-flip' ? '/memory-flip' : '/memory-recall';
    void this.router.navigate([backRoute]);
  }

  async openAddPhotoMenu(_ev?: Event): Promise<void> {
    if (this.isPatientMode) return;
    if (this.atUploadCap) {
      await this.confirmService.notify(
        'You can save up to 9 photos. Please remove one before adding another.',
        'Photo limit'
      );
      return;
    }
    void this.router.navigate(['/memory-recall-add-photo']);
  }

  private readLocalPictures(): MrPicture[] {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const list = JSON.parse(raw) as MrPicture[];
      return Array.isArray(list) ? list.filter(p => p?.id && p?.src) : [];
    } catch {
      return [];
    }
  }

  private removeLocalPicture(id: string): void {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const next = this.readLocalPictures().filter(p => p.id !== id);
      localStorage.setItem(key, JSON.stringify(next));
    } catch (e) {
      console.warn('removeLocalPicture', e);
    }
  }

  private updateLocalPictureLabel(id: string, label: string): void {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const list = this.readLocalPictures();
      const idx = list.findIndex(p => p.id === id);
      if (idx < 0) return;
      list[idx] = { ...list[idx], label };
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {
      console.warn('updateLocalPictureLabel', e);
    }
  }

  private mergeLists(remote: MrPicture[], local: MrPicture[]): MrPicture[] {
    const byId = new Map<string, MrPicture>();
    for (const p of local) byId.set(p.id, p);
    for (const p of remote) byId.set(p.id, p);
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async loadPictures(): Promise<void> {
    const local = this.readLocalPictures();
    let remote: MrPicture[] = [];
    try {
      remote = await this.firebaseService.getMemoryRecallPicturesOnce();
    } catch (e) {
      console.warn('loadPictures remote', e);
    }
    this.pictures = this.mergeLists(remote, local);
    this.syncGamePicksAfterLoad();
  }

  /** Default: include every photo in the game set when possible. */
  private syncGamePicksAfterLoad(): void {
    const ids = this.pictures.map(p => p.id);
    const next = new Set<string>();
    for (const id of ids) {
      if (this.gamePickIds.has(id)) next.add(id);
    }
    if (next.size === 0 && ids.length) {
      for (const id of ids) next.add(id);
    }
    this.gamePickIds = next;
  }

  openGalleryMenu(ev?: Event): void {
    try {
      ev?.stopPropagation();
    } catch {
      /* ignore */
    }
    this.showGalleryMenu = !this.showGalleryMenu;
    this.cdr.markForCheck();
  }

  closeGalleryMenu(): void {
    this.showGalleryMenu = false;
    this.cdr.markForCheck();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(ev: MouseEvent): void {
    const t = ev.target as HTMLElement | null;
    if (this.showGalleryMenu && !t?.closest?.('.mrp-gallery-head')) {
      this.showGalleryMenu = false;
      this.cdr.markForCheck();
    }
  }

  onGalleryMenuSelect(): void {
    this.closeGalleryMenu();
    if (!this.pictures.length || this.isPatientMode) return;
    this.isSelectionMode = true;
    this.bulkDeleteIds = new Set();
    this.cdr.markForCheck();
  }

  cancelSelectionMode(): void {
    this.isSelectionMode = false;
    this.bulkDeleteIds = new Set();
    this.cdr.markForCheck();
  }

  toggleSelectionMode(): void {
    this.isSelectionMode = !this.isSelectionMode;
    if (!this.isSelectionMode) this.bulkDeleteIds = new Set();
    this.cdr.markForCheck();
  }

  async onGalleryMenuDeleteAll(): Promise<void> {
    this.closeGalleryMenu();
    await this.deleteAllPhotos();
  }

  openPhotoRemoveModal(): void {
    if (this.isPatientMode || !this.pictures.length) return;
    this.bulkDeleteIds = new Set();
    this.photoRemoveModalOpen = true;
  }

  async deleteAllPhotos(): Promise<void> {
    if (this.isPatientMode || !this.pictures.length) return;
    const ok = await this.confirmService.confirm({
      title: 'Delete all photos?',
      message: 'Are you sure you want to remove every saved photo?',
      confirmText: 'Yes, delete all',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    const ids = this.pictures.map(p => p.id);
    await this.performDeleteIds(ids);
    await this.confirmService.notify(
      ids.length === 1 ? 'Your photo was removed successfully.' : `${ids.length} photos were removed successfully.`,
      'Deleted'
    );
    this.cdr.markForCheck();
  }

  closePhotoRemoveModal(): void {
    this.photoRemoveModalOpen = false;
    this.bulkDeleteIds = new Set();
  }

  onSavedPhotoClick(pic: MrPicture): void {
    if (!this.isPatientMode && this.isSelectionMode) {
      this.togglePhotoRemoveSelection(pic);
      return;
    }
    this.openPhotoViewer(pic);
  }

  openPhotoViewer(pic: MrPicture): void {
    const idx = this.pictures.findIndex(p => p.id === pic.id);
    if (idx < 0) return;
    this.viewerIndex = idx;
    this.viewerPhoto = this.pictures[idx];
    this.viewerIsEditingName = false;
    this.viewerEditLabel = (this.viewerPhoto.label || '').trim();
    this.viewerSaving = false;
    this.showPhotoViewer = true;
    document.body.classList.add('viewer-reels-open');
    this.cdr.markForCheck();
  }

  closePhotoViewer(): void {
    if (this.viewerSaving) return;
    this.showPhotoViewer = false;
    this.viewerPhoto = null;
    this.viewerIndex = -1;
    this.viewerIsEditingName = false;
    this.viewerEditLabel = '';
    document.body.classList.remove('viewer-reels-open');
    this.cdr.markForCheck();
  }

  startViewerEditName(): void {
    if (this.isPatientMode || !this.viewerPhoto) return;
    this.viewerIsEditingName = true;
    this.viewerEditLabel = (this.viewerPhoto.label || '').trim();
    this.cdr.markForCheck();
  }

  cancelViewerEditName(): void {
    if (this.viewerSaving) return;
    this.viewerIsEditingName = false;
    this.viewerEditLabel = (this.viewerPhoto?.label || '').trim();
    this.cdr.markForCheck();
  }

  get canSaveViewerName(): boolean {
    if (!this.viewerPhoto || !this.viewerIsEditingName || this.viewerSaving) return false;
    const next = (this.viewerEditLabel || '').trim();
    const prev = (this.viewerPhoto.label || '').trim();
    return !!next && next !== prev;
  }

  async saveViewerName(): Promise<void> {
    if (this.isPatientMode || !this.viewerPhoto || this.viewerSaving) return;
    const label = (this.viewerEditLabel || '').trim();
    if (!label) {
      await this.confirmService.notify('Please enter a name before saving.', 'Name required');
      return;
    }

    const dupToast = getDuplicateFlashcardLabelToast(
      this.pictures,
      label,
      this.viewerPhoto.id,
      'memory-recall'
    );
    if (dupToast) {
      await this.confirmService.notify(dupToast.message, dupToast.title);
      return;
    }

    const id = this.viewerPhoto.id;
    this.viewerSaving = true;
    this.cdr.markForCheck();
    try {
      await this.firebaseService.updateMemoryRecallPicture(id, { label });
      this.updateLocalPictureLabel(id, label);
      const inList = this.pictures.find(p => p.id === id);
      if (inList) inList.label = label;
      this.viewerPhoto = { ...this.viewerPhoto, label };
      this.viewerIsEditingName = false;
    } catch (e) {
      console.warn('saveViewerName', e);
      await this.confirmService.notify(
        'Could not save the name. Please try again.',
        "Couldn't save"
      );
      return;
    } finally {
      this.viewerSaving = false;
      this.cdr.markForCheck();
    }

    await this.confirmService.notify('Photo name was saved.', 'Saved');
  }

  viewerPrevPhoto(): void {
    if (!this.canViewerGoPrev) return;
    this.viewerIndex--;
    this.syncViewerPhotoFromIndex();
  }

  viewerNextPhoto(): void {
    if (!this.canViewerGoNext) return;
    this.viewerIndex++;
    this.syncViewerPhotoFromIndex();
  }

  private syncViewerPhotoFromIndex(): void {
    this.viewerPhoto = this.pictures[this.viewerIndex] ?? null;
    this.viewerIsEditingName = false;
    this.viewerEditLabel = (this.viewerPhoto?.label || '').trim();
    this.cdr.markForCheck();
  }

  togglePhotoRemoveSelection(pic: MrPicture): void {
    if (this.bulkDeleteIds.has(pic.id)) this.bulkDeleteIds.delete(pic.id);
    else this.bulkDeleteIds.add(pic.id);
    this.bulkDeleteIds = new Set(this.bulkDeleteIds);
    this.cdr.markForCheck();
  }

  toggleSelectAllForBulkDelete(): void {
    const allSelected =
      this.pictures.length > 0 && this.bulkDeleteIds.size >= this.pictures.length;
    this.bulkDeleteIds = allSelected
      ? new Set()
      : new Set(this.pictures.map(p => p.id));
    this.cdr.markForCheck();
  }

  selectAllForDelete(): void {
    this.toggleSelectAllForBulkDelete();
  }

  clearBulkDeleteSelection(): void {
    this.bulkDeleteIds = new Set();
    this.cdr.markForCheck();
  }

  async deleteBulkSelected(): Promise<void> {
    if (this.isPatientMode) return;
    if (this.bulkDeleteIds.size === 0) {
      void this.toast('Select one or more photos to remove.');
      return;
    }
    const n = this.bulkDeleteIds.size;
    const ok = await this.confirmService.confirm({
      title: n === 1 ? 'Remove this photo?' : 'Remove these photos?',
      message:
        n === 1
          ? 'Are you sure you want to delete this image?'
          : 'Are you sure you want to delete all selected images?',
      confirmText: 'Yes, remove',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    const deletedCount = this.bulkDeleteIds.size;
    await this.performDeleteIds([...this.bulkDeleteIds]);
    this.isSelectionMode = false;
    this.bulkDeleteIds = new Set();
    await this.confirmService.notify(
      deletedCount === 1
        ? 'Your photo was removed successfully.'
        : `${deletedCount} photos were removed successfully.`,
      'Deleted'
    );
    this.cdr.markForCheck();
  }

  private async performDeleteIds(ids: string[]): Promise<void> {
    if (this.isDeletingPictures) return;
    this.isDeletingPictures = true;
    this.cdr.markForCheck();
    try {
      for (const id of ids) {
        try {
          await this.firebaseService.deleteMemoryRecallPicture(id);
        } catch (e) {
          console.warn('deleteMemoryRecallPicture', id, e);
        }
        this.removeLocalPicture(id);
        this.gamePickIds.delete(id);
      }
      this.gamePickIds = new Set(this.gamePickIds);
      await this.loadPictures();
    } finally {
      this.isDeletingPictures = false;
      this.cdr.markForCheck();
    }
  }

  async startGame(): Promise<void> {
    if (this.isPatientMode) return;
    if (!this.canStartGame) {
      void this.toast(`Save at least ${MIN_SELECTED_FOR_GAME} photos to start the game.`);
      return;
    }
    const selected = this.pickRandomGamePictures();
    this.commitPersonalChallengeNavigation(selected);
  }

  private pickRandomGamePictures(): MrPicture[] {
    const pool = [...this.pictures];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, MAX_UPLOADS);
  }

  private commitPersonalChallengeNavigation(selected: MrPicture[]): void {
    this.sessionService.setPersonalGameSources(
      selected.map((p) => ({ src: p.src, label: (p.label || '').trim() || 'Photo' }))
    );

    if (this.targetGame === 'memory-flip') {
      void this.router.navigate(['/memory-flip-play'], { queryParams: { mode: 'personal' } });
      return;
    }

    if (this.isPatientMode) {
      this.navigatingToChallenge = true;
    }
    void this.router.navigate(['/memory-recall-challenge'], { queryParams: { mode: 'personal' } });
  }

  /**
   * Patient mode: no add/remove/CRUD — load saved photos, then hand off to Memory Recall Challenge.
   * Instructions + Start happen only on the challenge screen (`presentReadyIntroModal`), same as
   * when a caregiver starts a round after meeting photo requirements.
   */
  private async runPatientPersonalEntryFlow(): Promise<void> {
    if (this.pictures.length === 0) {
      await this.confirmService.notify(
        'No family photos yet. Your caregiver can add them from Memory Recall → Personal Recall when not in Patient Mode.',
        'Personal Recall'
      );
      this.goBack();
      return;
    }

    if (this.pictures.length < MIN_SELECTED_FOR_GAME) {
      await this.confirmService.notify(
        `This game needs at least ${MIN_SELECTED_FOR_GAME} photos. There ${this.pictures.length === 1 ? 'is' : 'are'} only ${this.pictures.length} saved right now. Your caregiver can add more when not in Patient Mode.`,
        'Not enough photos'
      );
      this.goBack();
      return;
    }

    const selected = this.pickRandomGamePictures();
    this.commitPersonalChallengeNavigation(selected);
  }

  private async toast(message: string): Promise<void> {
    await this.confirmService.notify(message);
  }
}
