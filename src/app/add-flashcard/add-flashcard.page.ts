import { trySaveFlashcardListToLocalStorage } from '../utils/flashcard-local-cache.util';
import { extractFlashcardAudioFilename } from '../utils/flashcard-audio.util';
import { cacheFlashcardAudioForCard } from '../utils/flashcard-audio-cache';
import { withTimeout } from '../utils/async-timeout.util';
import { Component, ViewChild, ElementRef, ChangeDetectorRef, OnInit, OnDestroy } from '@angular/core';
import { Platform, ModalController, NavController, AlertController, PopoverController, ViewWillEnter } from '@ionic/angular';
import { PatientDashboardMenuPopoverComponent } from '../pages/patients-dashboard/patient-dashboard-menu-popover.component';
import { runAfterOverlayDismiss } from '../utils/native-media-acquire.util';
import { ConfirmService } from '../services/confirm.service';
import { ActivatedRoute, Router } from '@angular/router';
import { MediaService } from '../services/media.service';
import { FirebaseService } from '../services/firebase.service';
import { ConfirmModalComponent } from '../shared/confirm-modal/confirm-modal.component';
import { readPatientCategoriesFromStorage } from '../utils/patient-categories.util';
import {
  getDuplicateFlashcardLabelToast,
  loadAllMemoryRecallPictures,
} from '../utils/flashcard-label-validation.util';


import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';

type UUID = string;

interface UserCategory {
  id: UUID;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
}

type BuiltinCat = 'people' | 'objects' | 'places';

interface BuiltinCard {
  id: string; 
  label: string;
  image: string | null; 
  audio: string | null;
  audioPath?: string | null;
  duration: number;
}

const CATEGORIES_KEY = 'alala_custom_categories_v1';
const CARDS_PREFIX   = 'alala_cards_';
const MAX_RECORDING_TIME = 60; 
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB
// Firestore/RTDB document field practical limit (observed in error): 1048487 bytes.
// Keep a small buffer to avoid edge cases.
const MAX_FIREBASE_SRC_BYTES = 1_030_000;


const FS_BASE64: any = ((): any => {
  try {
    
    
    if (Encoding && (Encoding as any).BASE64) return (Encoding as any).BASE64;
  } catch {}
  
  return 'base64';
})();

@Component({
  selector: 'app-add-flashcard',
  templateUrl: './add-flashcard.page.html',
  styleUrls: ['./add-flashcard.page.scss'],
  standalone: false,
})
export class AddFlashcardPage implements OnInit, ViewWillEnter {
  name = '';
  image: string | null = null;
  audio: string | null = null;

  pendingImage: string | null = null;
  isImageConfirmOpen = false;
  
  category: BuiltinCat = 'people';

  
  activeTarget: 'builtin' | 'custom' = 'builtin';
  customCategories: UserCategory[] = [];
  selectedCustomCategoryId: string | null = null;

  
  defaultCategoryId: string | null = null;
  defaultCategoryName: string | null = null;

  fromCategoryMatch = false;
  /** When opened from a specific category page, lock category selection. */
  categoryLocked = false;
  lockedCategoryLabel = '';
  categorySelectOptions: { key: string; label: string }[] = [];
  selectedCategoryKey: string | null = null;

  /** Reuse this page for Memory Recall: picture only, stored separately from flashcards (query: purpose=memory-recall). */
  isMemoryRecallPictureMode = false;
  memoryRecallEditPictureId: string | null = null;
  
  isEditMode = false;
  editCardId: string | null = null;

  isRecording = false;
  recordingTime = '00:00';
  /** Subtle UI hint only (55–60s); never opens a modal by itself. */
  recordingApproachingLimit = false;
  private recordingInterval: any;
  private recordingStartTime = 0;
  private isStopRecordingPromptOpen = false;
  private isMaxDurationModalOpen = false;

  isPlaying = false;
  currentTime = 0;
  audioDuration: number = 0;

  isSaving = false;
  isSavingAudio = false;
  audioUploading = false;

  @ViewChild('audioPlayer', { static: false }) audioPlayer!: ElementRef<HTMLAudioElement>;

  constructor(
    private platform: Platform,
    private modalCtrl: ModalController,
    private nav: NavController,
    public  mediaService: MediaService,
    private cdr: ChangeDetectorRef,
    private router: Router,
    private route: ActivatedRoute,
    private firebaseService: FirebaseService,
    private alertCtrl: AlertController,
    private confirmService: ConfirmService,
    private popoverCtrl: PopoverController
  ) {}

  ngOnInit() {
    const st = (this.router.getCurrentNavigation()?.extras?.state || {}) as any;
    const stateId: string | undefined = st.defaultCategoryId;
    const stateName: string | undefined = st.defaultCategoryName;
    const qpId = this.route.snapshot.queryParamMap.get('defaultCategoryId') || undefined;
    const qpBuiltin = this.route.snapshot.queryParamMap.get('defaultCategory') || undefined;
    const qpEditCardId = this.route.snapshot.queryParamMap.get('editCardId') || undefined;
    const qpEditLabel = this.route.snapshot.queryParamMap.get('editLabel') || undefined;
    const qpEditImage = this.route.snapshot.queryParamMap.get('editImage') || undefined;
    const qpEditAudio = this.route.snapshot.queryParamMap.get('editAudio') || undefined;
    const qpEditDuration = this.route.snapshot.queryParamMap.get('editDuration') || undefined;

    this.isMemoryRecallPictureMode = this.route.snapshot.queryParamMap.get('purpose') === 'memory-recall';
    this.memoryRecallEditPictureId = this.route.snapshot.queryParamMap.get('editPictureId') || null;

    if (this.isMemoryRecallPictureMode && this.readPatientMode()) {
      void this.router.navigate(['/memory-recall-personal'], { replaceUrl: true });
      return;
    }

    void this.bootstrapCategoriesAndDefaults(stateId, stateName, qpId, qpBuiltin);

    if (!this.isMemoryRecallPictureMode) {
      this.fromCategoryMatch = this.route.snapshot.queryParamMap.get('from') === 'category-match';

      if (qpEditCardId || qpEditLabel) {
        this.isEditMode = true;
        this.editCardId = qpEditCardId || null;
        this.name = qpEditLabel || '';

        if (qpEditImage || qpEditAudio) {
          this.image = qpEditImage || null;
          this.audio = qpEditAudio || null;
          this.audioDuration = qpEditDuration ? Number(qpEditDuration) : 0;
          console.log('️ Edit mode: Loaded data from query params', {
            name: this.name,
            hasImage: !!this.image,
            hasAudio: !!this.audio,
            duration: this.audioDuration
          });
        } else {
          this.loadExistingCardData();
        }
      } else {
        this.isEditMode = false;
        this.editCardId = null;
      }
    } else if (this.memoryRecallEditPictureId) {
      this.isEditMode = true;
      void this.loadMemoryRecallPictureForEdit();
    }
  }

  ionViewWillEnter(): void {
    if (this.isMemoryRecallPictureMode) {
      const picId = this.route.snapshot.queryParamMap.get('editPictureId');
      this.isEditMode = !!picId;
      this.memoryRecallEditPictureId = picId;
      return;
    }
    this.syncFlashcardModeFromRoute();

    const qpId = this.route.snapshot.queryParamMap.get('defaultCategoryId') || undefined;
    const qpBuiltin = this.route.snapshot.queryParamMap.get('defaultCategory') || undefined;
    if (!qpId && !qpBuiltin) {
      void this.refreshCategoriesFromSource().then(() => {
        this.setupCategorySelectOptions();
        this.cdr.markForCheck();
      });
      return;
    }
    const navState = (history.state || {}) as { defaultCategoryId?: string; defaultCategoryName?: string };
    void this.bootstrapCategoriesAndDefaults(
      navState.defaultCategoryId,
      navState.defaultCategoryName,
      qpId,
      qpBuiltin
    );
  }

  /**
   * Ionic often reuses this page. Re-sync create vs edit from the URL every time we enter,
   * so a prior edit session does not keep isEditMode true on "Add flashcard".
   */
  private syncFlashcardModeFromRoute(): void {
    const qp = this.route.snapshot.queryParamMap;
    const qpEditCardId = qp.get('editCardId');
    const qpEditLabel = qp.get('editLabel') || '';
    const qpEditImage = qp.get('editImage');
    const qpEditAudio = qp.get('editAudio');
    const qpEditDuration = qp.get('editDuration');

    const editing = !!(qpEditCardId || qpEditLabel);
    this.isEditMode = editing;
    this.editCardId = qpEditCardId || null;

    if (editing) {
      if (qpEditLabel) {
        this.name = qpEditLabel;
      }
      if (qpEditImage || qpEditAudio) {
        this.image = qpEditImage || null;
        this.audio = qpEditAudio || null;
        this.audioDuration = qpEditDuration ? Number(qpEditDuration) : 0;
      } else if (this.editCardId) {
        void this.loadExistingCardData();
      }
      return;
    }

    this.resetCreateFormFields();
  }

  private resetCreateFormFields(): void {
    this.name = '';
    this.image = null;
    this.pendingImage = null;
    this.isImageConfirmOpen = false;
    this.audio = null;
    this.audioDuration = 0;
    this.currentTime = 0;
    this.isPlaying = false;
    this.isSaving = false;
  }

  private async bootstrapCategoriesAndDefaults(
    stateId?: string,
    stateName?: string,
    qpId?: string,
    qpBuiltin?: string
  ): Promise<void> {
    await this.refreshCategoriesFromSource();

    if (this.isMemoryRecallPictureMode) return;

    this.defaultCategoryId = stateId || qpId || this.defaultCategoryId || null;
    this.defaultCategoryName = stateName || this.defaultCategoryName || null;

    if (this.defaultCategoryId && this.customCategories.some(c => c.id === this.defaultCategoryId)) {
      this.activeTarget = 'custom';
      this.selectedCustomCategoryId = this.defaultCategoryId;
    } else if (qpBuiltin && ['people', 'objects', 'places'].includes(qpBuiltin)) {
      this.activeTarget = 'builtin';
      this.category = qpBuiltin as BuiltinCat;
      this.selectedCustomCategoryId = null;
    }

    this.applyCategoryLockFromContext(stateId, qpId, qpBuiltin, stateName);

    this.setupCategorySelectOptions();
    this.cdr.markForCheck();
  }

  private applyCategoryLockFromContext(
    stateId?: string,
    qpId?: string,
    qpBuiltin?: string,
    stateName?: string
  ): void {
    if (this.fromCategoryMatch || this.isMemoryRecallPictureMode) {
      this.categoryLocked = false;
      return;
    }
    const hasBuiltin = !!(qpBuiltin && ['people', 'objects', 'places'].includes(qpBuiltin));
    const hasCustom = !!(stateId || qpId);
    if (!hasBuiltin && !hasCustom) {
      this.categoryLocked = false;
      return;
    }
    this.categoryLocked = true;
    if (this.activeTarget === 'custom' && this.selectedCustomCategoryId) {
      const cat = this.customCategories.find(c => c.id === this.selectedCustomCategoryId);
      this.lockedCategoryLabel = cat?.name || stateName || this.defaultCategoryName || 'Custom category';
    } else {
      this.lockedCategoryLabel = (this.category || qpBuiltin || 'Category').replace(/^./, (c) => c.toUpperCase());
    }
  }

  private async refreshCategoriesFromSource(): Promise<void> {
    try {
      const fromFirebase = await this.firebaseService.refreshCustomCategoriesCache();
      if (fromFirebase.length > 0) {
        this.customCategories = fromFirebase as UserCategory[];
        return;
      }
    } catch {
      /* fall through to local cache */
    }
    this.customCategories = this.getAllCategories();
  }

  ngOnDestroy() {
    try { clearInterval(this.recordingInterval); } catch {}
    this.isSaving = false;
    this.stopPreviewAudio();
  }

  ionViewWillLeave() {
    this.stopPreviewAudio();
    if (this.isRecording) {
      void this.cancelActiveRecording();
    }
  }

  private stopPreviewAudio(): void {
    try {
      if (this.audioPlayer?.nativeElement) {
        this.audioPlayer.nativeElement.pause();
        this.audioPlayer.nativeElement.removeAttribute('src');
      }
    } catch {
      /* noop */
    }
    this.isPlaying = false;
  }

  private readPatientMode(): boolean {
    try {
      return localStorage.getItem('patientMode') === 'true';
    } catch {
      return false;
    }
  }

  private setupCategorySelectOptions() {
    if (!this.fromCategoryMatch) return;

    const opts: { key: string; label: string }[] = [];

    const builtinOrder: BuiltinCat[] = ['people', 'places', 'objects'];
    builtinOrder.forEach(cat => {
      opts.push({
        key: `builtin:${cat}`,
        label: cat.charAt(0).toUpperCase() + cat.slice(1)
      });
    });

    this.customCategories.forEach(c => {
      opts.push({
        key: `custom:${c.id}`,
        label: c.name
      });
    });

    this.categorySelectOptions = opts;

    let currentKey: string | null = null;
    if (this.activeTarget === 'custom' && this.selectedCustomCategoryId) {
      currentKey = `custom:${this.selectedCustomCategoryId}`;
    } else {
      currentKey = `builtin:${this.category}`;
    }

    if (!opts.some(o => o.key === currentKey) && opts.length) {
      currentKey = opts[0].key;
    }

    this.selectedCategoryKey = currentKey;
  }

  onCategorySelectChange(key: string) {
    this.selectedCategoryKey = key;
    if (!key) return;

    if (key.startsWith('builtin:')) {
      const cat = key.split(':')[1] as BuiltinCat;
      if (['people', 'objects', 'places'].includes(cat)) {
        this.activeTarget = 'builtin';
        this.category = cat;
        this.selectedCustomCategoryId = null;
      }
      return;
    }

    if (key.startsWith('custom:')) {
      const id = key.split(':')[1];
      this.activeTarget = 'custom';
      this.selectedCustomCategoryId = id || null;
    }
  }

  
  private async safeDismiss(result?: any): Promise<void> {
    try {
      const top = await this.modalCtrl.getTop();
      if (top) {
        await top.dismiss(result);
      } else {
        this.nav.back();
      }
    } catch {
      this.nav.back();
    }
  }
  public closeModal(result?: any): Promise<void> {
    return this.safeDismiss(result);
  }

  private hasUnsavedChanges(): boolean {
    if (this.isMemoryRecallPictureMode) {
      const nameChanged = (this.name || '').trim().length > 0;
      const hasImage = !!this.image || !!this.pendingImage;
      return nameChanged || hasImage;
    }
    const nameChanged = (this.name || '').trim().length > 0;
    const hasImage = !!this.image || !!this.pendingImage;
    const hasAudio = !!this.audio || this.isRecording;
    const categoryChosen = this.activeTarget === 'custom'
      ? !!this.selectedCustomCategoryId
      : !!this.category;
    return nameChanged || hasImage || hasAudio || categoryChosen;
  }

  async onBack() {
    if (!this.isRecording) {
      if (!this.hasUnsavedChanges()) {
        await this.closeModal();
        return;
      }

      const confirm = await this.alertCtrl.create({
        header: 'Go back?',
        message: 'Your changes will be lost.',
        buttons: [
          { text: 'Cancel', role: 'cancel' },
          { text: 'Back', role: 'confirm', handler: async () => this.closeModal() }
        ]
      });
      await confirm.present();
      return;
    }

    await this.promptStopAndSaveRecording();
    if (!this.isRecording) {
      await this.closeModal();
    }
  }

  
  private loadExistingCardData() {
    if (!this.editCardId) return;

    
    if (this.defaultCategoryId) {
      const key = this.cardsKeyFor(this.defaultCategoryId);
      const existingCustom = this.safeGetArray<any>(key);
      const existingCard = existingCustom.find((card: any) => card.id === this.editCardId);
      
      if (existingCard) {
        this.image = existingCard.src || null;
        this.audio = existingCard.audio || null;
        this.audioDuration = existingCard.duration || 0;
        
        this.activeTarget = 'custom';
        this.selectedCustomCategoryId = this.defaultCategoryId;
        return;
      }
    }

    
    if (this.activeTarget !== 'custom') {
      const builtinCategories = ['people', 'objects', 'places'];
      for (const cat of builtinCategories) {
        const storageKey = `${cat}Cards` as const;
        const user = this.firebaseService.getCurrentUser();
        const uid = user ? user.uid : 'anon';
        const scopedKey = `${storageKey}_${uid}`;
        const existing = this.safeGetArray<any>(scopedKey);
        const existingCard = existing.find((card: any) => card.id === this.editCardId);
        
        if (existingCard) {
          this.image = existingCard.image || null;
          this.audio = existingCard.audio || null;
          this.audioDuration = existingCard.duration || 0;
          this.category = cat as BuiltinCat;
          this.activeTarget = 'builtin';
          return;
        }
      }
    }
  }

  
  private getAllCategories(): UserCategory[] {
    return readPatientCategoriesFromStorage() as UserCategory[];
  }

  private cardsKeyFor(id: string): string {
    return `${CARDS_PREFIX}${id}`;
  }

  
  selectTarget(t: 'builtin' | 'custom') {
    if (this.categoryLocked) return;
    this.activeTarget = t;
    if (t === 'builtin') {
      this.selectedCustomCategoryId = null;
    } else {
      if (!this.selectedCustomCategoryId && this.customCategories.length > 0) {
        this.selectedCustomCategoryId = this.customCategories[0].id;
      }
    }
  }

  selectCustomCategory(id: string) {
    if (this.categoryLocked) return;
    this.activeTarget = 'custom';
    this.selectedCustomCategoryId = id;
  }

  clearCustomSelection() {
    if (this.activeTarget !== 'builtin') this.activeTarget = 'builtin';
    this.selectedCustomCategoryId = null;
  }

  
  async openPhotoSourceMenu(ev: Event): Promise<void> {
    if (await this.maybePromptToStopRecording('change the photo')) return;

    const pop = await this.popoverCtrl.create({
      component: PatientDashboardMenuPopoverComponent,
      componentProps: { variant: 'photoPick' },
      event: ev,
      showBackdrop: true,
      translucent: true,
      dismissOnSelect: true,
      arrow: true,
      cssClass: 'patient-dashboard-menu-popover',
    });
    await pop.present();
    const { data } = await pop.onDidDismiss<string>();
    if (data === 'camera') {
      runAfterOverlayDismiss(() => void this.takePhoto());
    } else if (data === 'gallery') {
      runAfterOverlayDismiss(() => void this.selectImage());
    }
  }

  async takePhoto() {
    if (await this.maybePromptToStopRecording('take a photo')) return;
    try {
      const dataUrl = await this.mediaService.takePhoto();
      await this.handleNewImageCandidate(dataUrl);
    } catch (e) {
      if (this.mediaService.isUserCancelledMediaError(e)) {
        this.cancelPendingImage();
        return;
      }
      console.error('Photo capture failed:', e);
      this.cancelPendingImage();
      await this.showAlert('Camera', 'Failed to take a photo. Please try again.');
    }
  }
  async selectImage() {
    if (await this.maybePromptToStopRecording('select an image')) return;
    try {
      const dataUrl = await this.mediaService.chooseFromGallery();
      await this.handleNewImageCandidate(dataUrl);
    } catch (e) {
      if (this.mediaService.isUserCancelledMediaError(e)) {
        this.cancelPendingImage();
        return;
      }
      console.error('Image selection failed:', e);
      this.cancelPendingImage();
      await this.showAlert('Gallery', 'Failed to select image. Please try again.');
    }
  }

  private async handleNewImageCandidate(dataUrl: string) {
    const validation = this.validateSelectedImageDataUrl(dataUrl);
    if (!validation.ok) {
      await this.showAlert('Invalid Image', validation.message);
      this.pendingImage = null;
      this.isImageConfirmOpen = false;
      return;
    }

    // Update the preview if the user selects another image.
    this.pendingImage = dataUrl;
    this.isImageConfirmOpen = true;
    this.cdr.detectChanges();
  }

  private validateSelectedImageDataUrl(dataUrl: string): { ok: true } | { ok: false; message: string } {
    if (!dataUrl || typeof dataUrl !== 'string') {
      return { ok: false, message: 'Please select an image again.' };
    }

    // Catch videos explicitly (defense-in-depth).
    if (dataUrl.startsWith('data:video/')) {
      return { ok: false, message: 'Please upload an image only. Videos are not supported here.' };
    }

    const m = /^data:([^;]+);base64,/.exec(dataUrl);
    const mime = (m?.[1] || '').toLowerCase();
    const allowed = mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg';
    if (!allowed) {
      return { ok: false, message: 'Only PNG and JPEG images are allowed.' };
    }

    const bytes = this.estimateBase64DataUrlBytes(dataUrl);
    if (bytes > MAX_IMAGE_BYTES) {
      return { ok: false, message: 'Image is too large. Please choose an image under 5MB.' };
    }

    return { ok: true };
  }

  private estimateBase64DataUrlBytes(dataUrl: string): number {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return Number.MAX_SAFE_INTEGER;
    const b64 = dataUrl.slice(comma + 1).trim();
    // Base64 size estimate: 3/4 of length minus padding.
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - padding;
  }

  cancelPendingImage() {
    this.pendingImage = null;
    this.isImageConfirmOpen = false;
  }

  confirmPendingImage() {
    if (!this.pendingImage) return;
    this.image = this.pendingImage;
    this.pendingImage = null;
    this.isImageConfirmOpen = false;
  }

  
  async selectAudio() {
    if (await this.maybePromptToStopRecording('upload audio')) return;
    if (this.audioUploading) return;
    try {
      const asset = await this.mediaService.pickAudioFile();
      if (!asset?.url && !(asset as { base64?: string })?.base64) return;

      this.audioUploading = true;
      this.cdr.markForCheck();

      let candidateUrl: string;
      if (asset && (asset as any).base64) {
        candidateUrl = (asset as any).base64;
      } else if (asset?.url?.startsWith('blob:')) {
        candidateUrl = await this.blobUrlToDataUrl(asset.url);
      } else {
        candidateUrl = asset.url;
      }

      const duration = await this.measureAudioDuration(candidateUrl);
      if (duration == null) {
        await this.confirmService.notify('Could not read this audio file.', "Couldn't open");
        return;
      }
      if (duration > MAX_RECORDING_TIME) {
        await this.showAudioUploadDurationError();
        return;
      }

      this.audio = candidateUrl;
      this.audioDuration = duration;
      this.cdr.detectChanges();
      await this.primeAudioPlayerDisplay();
    } catch (err) {
      console.error('Audio selection failed:', err);
      alert(`Audio selection failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    } finally {
      this.audioUploading = false;
      this.cdr.markForCheck();
    }
  }

  private async measureAudioDuration(url: string): Promise<number | null> {
    const decoded = await this.tryDecodeDuration(url);
    if (decoded && isFinite(decoded) && decoded > 0) {
      return decoded;
    }
    const meta = await this.computeDetachedDuration(url);
    return meta != null && isFinite(meta) && meta > 0 ? meta : null;
  }

  private async blobUrlToDataUrl(blobUrl: string): Promise<string> {
    const res = await fetch(blobUrl);
    const blob = await res.blob();
    return new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as string);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }

  
  async recordAudio() {
    console.log(' recordAudio called, isRecording:', this.isRecording);
    
    if (this.isRecording) {
      await this.promptStopAndSaveRecording();
      return;
    }
    
    // If user already has an audio saved and tries to start again, ask confirmation.
    if (this.audio) {
      const overwrite = await this.alertCtrl.create({
        header: 'Record again?',
        message: 'This will replace your current recording. Do you want to record again?',
        buttons: [
          { text: 'Cancel', role: 'cancel' },
          {
            text: 'Record Again',
            role: 'confirm',
            handler: () => {
              this.audio = null;
              this.isPlaying = false;
              this.currentTime = 0;
              this.audioDuration = 0;
            }
          }
        ]
      });
      await overwrite.present();
      const res = await overwrite.onDidDismiss();
      if (res.role !== 'confirm') return;
    }

    try {
      console.log(' Starting recording...');
      
      
      if (this.audioPlayer && this.isPlaying) {
        this.audioPlayer.nativeElement.pause();
        this.isPlaying = false;
        console.log(' Stopped playing audio before recording');
      }
      
      await this.startRecordingSession();
    } catch (e) {
      console.error(' Error starting recording:', e);
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';
      
      
      const alert = await this.alertCtrl.create({
        header: 'Recording Error',
        message: 'Unable to start recording. Please check microphone permissions and try again.',
        buttons: ['OK']
      });
      await alert.present();
    }
  }

  private async startRecordingSession(): Promise<void> {
      await this.mediaService.recordAudio();
      this.isRecording = true;
      this.recordingApproachingLimit = false;
      this.recordingStartTime = Date.now();
      console.log(' Recording started successfully');
      
      this.recordingInterval = setInterval(() => {
        const elapsed = Math.floor((Date.now() - this.recordingStartTime) / 1000);

        const approaching = elapsed >= 55 && elapsed < MAX_RECORDING_TIME;
        if (approaching !== this.recordingApproachingLimit) {
          this.recordingApproachingLimit = approaching;
          this.cdr.markForCheck();
        }

        if (elapsed >= MAX_RECORDING_TIME) {
          clearInterval(this.recordingInterval);
          void this.handleRecordingMaxDurationReached();
          return;
        }

        const mm = Math.floor(elapsed / 60).toString().padStart(2, '0');
        const ss = (elapsed % 60).toString().padStart(2, '0');
        this.recordingTime = `${mm}:${ss}`;
      }, 250);
  }

  /** User tapped Stop while recording — save the current take. */
  private async promptStopAndSaveRecording(): Promise<void> {
    if (this.isStopRecordingPromptOpen) return;
    this.isStopRecordingPromptOpen = true;
    try {
      const save = await this.confirmService.confirm({
        title: 'Stop recording?',
        message: 'Save this recording?',
        confirmText: 'Stop and Save',
        cancelText: 'Continue Recording',
      });
      if (save) {
        await this.stopRecordingAndSave();
      }
    } finally {
      this.isStopRecordingPromptOpen = false;
    }
  }

  /** Stop mic capture, validate, and attach audio to the flashcard. */
  private async stopRecordingAndSave(): Promise<void> {
    if (!this.isRecording) return;

    this.isSavingAudio = true;
    this.cdr.markForCheck();

    try {
      try {
        clearInterval(this.recordingInterval);
      } catch {
        /* ignore */
      }

      const stopAt = Date.now();
      const url = await this.mediaService.stopRecording();
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';

      const normalized = await this.normalizeRecordingToWavIfPossible(url);
      const measured = (stopAt - this.recordingStartTime) / 1000;
      let duration = measured;
      const decoded = await this.tryDecodeDuration(normalized);
      if (decoded && isFinite(decoded) && decoded > 0) {
        duration = Math.max(decoded, measured);
      }

      if (!this.isValidNonEmptyRecording(normalized, duration)) {
        await this.confirmService.notify(
          'No audio was captured. Please try recording again.',
          'Recording empty'
        );
        return;
      }

      if (duration > MAX_RECORDING_TIME + 0.05) {
        await this.confirmService.confirm({
          title: 'Audio too long',
          message: 'Keep uploads at 60 seconds or less.',
          confirmText: 'Choose another',
          cancelText: 'Cancel',
          showDismiss: true,
          afterDismiss: (ok) => {
            if (ok) {
              runAfterOverlayDismiss(() => void this.selectAudio());
            }
          },
        });
        return;
      }

      this.audio = normalized;
      this.audioDuration = Math.min(duration, MAX_RECORDING_TIME);
      this.isPlaying = false;
      this.currentTime = 0;
      this.cdr.markForCheck();
      await this.primeAudioPlayerDisplay();

      await this.confirmService.notify('Audio saved successfully', 'Saved');
    } catch (e) {
      console.error('stopRecordingAndSave', e);
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';
      this.cdr.markForCheck();
      await this.confirmService.notify(
        'Could not save this recording. Please try again.',
        "Couldn't save"
      );
    } finally {
      this.isSavingAudio = false;
      this.cdr.markForCheck();
    }
  }

  /** Discard the current take and start a fresh recording. */
  private async restartRecordingFromScratch(): Promise<void> {
    try {
      try {
        clearInterval(this.recordingInterval);
      } catch {
        /* ignore */
      }
      if (this.mediaService.isCurrentlyRecording()) {
        await this.mediaService.stopRecording();
      }
    } catch (e) {
      console.warn('restartRecordingFromScratch', e);
    }
    this.isRecording = false;
    this.recordingApproachingLimit = false;
    this.recordingTime = '00:00';
    this.cdr.markForCheck();
    try {
      await this.startRecordingSession();
    } catch (e) {
      console.error('restartRecordingFromScratch start', e);
      this.isRecording = false;
      this.cdr.markForCheck();
    }
  }

  private async cancelActiveRecording(): Promise<void> {
    try {
      try {
        clearInterval(this.recordingInterval);
      } catch {
        /* ignore */
      }
      if (this.mediaService.isCurrentlyRecording()) {
        await this.mediaService.stopRecording();
      }
    } catch (e) {
      console.warn('cancelActiveRecording', e);
    } finally {
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';
      this.audio = null;
      this.audioDuration = 0;
      this.isPlaying = false;
      this.currentTime = 0;
      this.cdr.markForCheck();
    }
  }

  startNewRecording() {
    // Use the same confirmation logic as recordAudio()
    this.recordAudio();
  }

  /** Auto-stop at 60s, then ask to save or re-record. */
  private async handleRecordingMaxDurationReached(): Promise<void> {
    if (!this.isRecording || this.isMaxDurationModalOpen) return;
    this.isMaxDurationModalOpen = true;
    try {
      try {
        clearInterval(this.recordingInterval);
      } catch {
        /* ignore */
      }
      const stopAt = Date.now();
      const url = await this.mediaService.stopRecording();
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';

      const normalized = await this.normalizeRecordingToWavIfPossible(url);
      const measured = (stopAt - this.recordingStartTime) / 1000;
      let duration = measured;
      const decoded = await this.tryDecodeDuration(normalized);
      if (decoded && isFinite(decoded) && decoded > 0) {
        duration = Math.max(decoded, measured);
      }

      if (!this.isValidNonEmptyRecording(normalized, duration) || duration > MAX_RECORDING_TIME + 0.05) {
        await this.confirmService.notify(
          'No audio was captured. Please try recording again.',
          'Recording empty'
        );
        return;
      }

      const save = await this.confirmService.confirm({
        title: '60-second limit reached',
        message: 'Save this recording?',
        confirmText: 'Save',
        cancelText: 'Cancel',
      });

      if (save) {
        this.audio = normalized;
        this.audioDuration = Math.min(duration, MAX_RECORDING_TIME);
        this.isPlaying = false;
        this.currentTime = 0;
        this.cdr.markForCheck();
        await this.primeAudioPlayerDisplay();
      } else {
        this.audio = null;
        this.audioDuration = 0;
        this.isPlaying = false;
        this.currentTime = 0;
        this.cdr.markForCheck();
      }
    } catch (e) {
      console.error('handleRecordingMaxDurationReached', e);
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';
    } finally {
      this.isMaxDurationModalOpen = false;
      this.cdr.markForCheck();
    }
  }

  private isValidNonEmptyRecording(dataUrl: string | null, durationSeconds: number): boolean {
    if (!dataUrl) return false;
    if (!isFinite(durationSeconds) || durationSeconds <= 0.25) return false;
    const bytes = dataUrl.startsWith('data:') ? this.estimateBase64DataUrlBytes(dataUrl) : 1;
    return bytes > 2048; // heuristic: reject near-empty blobs
  }

  private async normalizeRecordingToWavIfPossible(dataUrl: string): Promise<string> {
    // System choice: try to normalize to WAV for consistent playback/storage.
    if (!dataUrl.startsWith('data:')) return dataUrl;
    if (dataUrl.startsWith('data:audio/wav')) return dataUrl;
    try {
      const dur = await this.tryDecodeDuration(dataUrl);
      // If decoding fails, keep original format.
      if (!dur || !isFinite(dur) || dur <= 0) return dataUrl;
      const res = await fetch(dataUrl);
      const buf = await res.arrayBuffer();
      const AC: any = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!AC) return dataUrl;
      const ctx = new AC();
      const audioBuffer: AudioBuffer = await new Promise((resolve, reject) => {
        const ret = (ctx as any).decodeAudioData(
          buf,
          (b: AudioBuffer) => resolve(b),
          (e: any) => reject(e)
        );
        if (ret && typeof (ret as Promise<AudioBuffer>).then === 'function') {
          (ret as Promise<AudioBuffer>).then(resolve).catch(reject);
        }
      });
      try { ctx.close(); } catch {}
      return this.audioBufferToWavDataUrl(audioBuffer);
    } catch {
      // If WAV re-encoding fails, keep the original recording URL.
      return dataUrl;
    }
  }

  private audioBufferToWavDataUrl(buffer: AudioBuffer): string {
    const numChannels = buffer.numberOfChannels || 1;
    const sampleRate = buffer.sampleRate || 44100;
    const format = 1; // PCM
    const bitsPerSample = 16;
    const samples = buffer.length;
    const blockAlign = numChannels * (bitsPerSample / 8);
    const byteRate = sampleRate * blockAlign;
    const dataSize = samples * blockAlign;
    const headerSize = 44;
    const out = new ArrayBuffer(headerSize + dataSize);
    const view = new DataView(out);

    const writeStr = (offset: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, format, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    // Interleave channels
    let offset = 44;
    for (let i = 0; i < samples; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const sample = buffer.getChannelData(ch)[i] ?? 0;
        const s = Math.max(-1, Math.min(1, sample));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
      }
    }

    const bytes = new Uint8Array(out);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const b64 = btoa(bin);
    return `data:audio/wav;base64,${b64}`;
  }

  private async maybePromptToStopRecording(actionLabel: string): Promise<boolean> {
    if (!this.isRecording) return false;

    if (this.isStopRecordingPromptOpen) {
      return true;
    }

    this.isStopRecordingPromptOpen = true;
    try {
      const stop = await this.confirmService.confirm({
        title: 'Stop recording?',
        message: `Stop recording to ${actionLabel}?`,
        confirmText: 'Stop and Save',
        cancelText: 'Continue Recording',
      });
      if (stop) {
        await this.stopRecordingAndSave();
      }
    } finally {
      this.isStopRecordingPromptOpen = false;
    }
    return true;
  }

  
  togglePlayback() {
    // No prompt needed; recording UI already blocks playback.
    if (!this.audioPlayer) return;
    const el = this.audioPlayer.nativeElement;
    if (this.isPlaying) {
      el.pause();
      this.isPlaying = false;
    } else {
      el.play().then(() => this.isPlaying = true).catch(err => {
        console.error('Audio play failed:', err);
        this.isPlaying = false;
      });
    }
  }
  seekAudio(ev: any) {
    if (!this.audioPlayer) return;
    const t = Number(ev.detail.value ?? 0);
    if (isFinite(t)) this.audioPlayer.nativeElement.currentTime = t;
  }
  onAudioLoaded() {
    const d = this.audioPlayer?.nativeElement?.duration ?? 0;
    if (isFinite(d) && d > 0) { this.audioDuration = d; this.cdr.markForCheck(); }
  }
  onTimeUpdate() {
    if (this.audioPlayer) {
      const t = this.audioPlayer.nativeElement.currentTime;
      this.currentTime = isFinite(t) ? t : 0;
    }
  }
  onAudioEnded() {
    this.isPlaying = false;
    this.currentTime = 0;
    if (this.audioPlayer) this.audioPlayer.nativeElement.currentTime = 0;
  }
  onAudioPause() { this.isPlaying = false; }
  onAudioPlay()  { this.isPlaying = true;  }
  async removeAudio() {
    if (!this.audio) return;
    if (await this.maybePromptToStopRecording('delete this audio')) return;

    const confirm = await this.alertCtrl.create({
      header: 'Delete audio?',
      message: 'Are you sure you want to delete this recording?',
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        {
          text: 'Delete',
          role: 'destructive',
          handler: () => {
            this.audio = null;
            this.isPlaying = false;
            this.currentTime = 0;
            this.audioDuration = 0;
          }
        }
      ]
    });
    await confirm.present();
  }
  formatTime(n: number) {
    if (!isFinite(n) || isNaN(n) || n < 0) return '00:00';
    const m = Math.floor(n / 60);
    const s = Math.floor(n % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  /** Show preview at 0:00 with duration — no need to tap Play first. */
  private async primeAudioPlayerDisplay(): Promise<void> {
    if (!this.audio) return;
    this.currentTime = 0;
    this.isPlaying = false;
    this.cdr.detectChanges();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const el = this.audioPlayer?.nativeElement;
    if (!el) {
      this.cdr.markForCheck();
      return;
    }

    try {
      el.pause();
      el.currentTime = 0;
      el.load();
      await new Promise<void>((resolve) => {
        const finish = () => {
          el.removeEventListener('loadedmetadata', finish);
          resolve();
        };
        if (el.readyState >= 1 && isFinite(el.duration) && el.duration > 0) {
          resolve();
          return;
        }
        el.addEventListener('loadedmetadata', finish, { once: true });
        window.setTimeout(finish, 2500);
      });
      const d = el.duration;
      if (isFinite(d) && d > 0) {
        this.audioDuration = Math.min(d, MAX_RECORDING_TIME);
      }
      el.currentTime = 0;
      this.currentTime = 0;
    } catch (e) {
      console.warn('primeAudioPlayerDisplay', e);
    }
    this.cdr.markForCheck();
  }

  private loadCardsForDuplicateCheck(): Array<{ id: string; label: string }> {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    const patientId = (localStorage.getItem('selectedPatientId') || uid).trim() || uid;

    if (this.activeTarget === 'custom' && this.selectedCustomCategoryId) {
      const key = this.cardsKeyFor(this.selectedCustomCategoryId);
      return this.safeGetArray<{ id: string; label?: string }>(key).map((c) => ({
        id: c.id,
        label: c.label || '',
      }));
    }

    const scopedKey = `${this.category}Cards_${uid}_${patientId}`;
    const legacyKey = `${this.category}Cards_${uid}`;
    const byId = new Map<string, { id: string; label: string }>();
    for (const c of [
      ...this.safeGetArray<BuiltinCard>(legacyKey),
      ...this.safeGetArray<BuiltinCard>(scopedKey),
    ]) {
      if (c?.id) byId.set(c.id, { id: c.id, label: c.label || '' });
    }
    return [...byId.values()];
  }

  private async assertMemoryRecallNameAvailable(): Promise<boolean> {
    const name = this.name.trim();
    if (!name) return false;
    const existing = await loadAllMemoryRecallPictures(this.firebaseService);
    const toast = getDuplicateFlashcardLabelToast(
      existing,
      name,
      this.memoryRecallEditPictureId,
      'memory-recall'
    );
    if (!toast) return true;
    await this.confirmService.notify(toast.message, toast.title);
    return false;
  }

  private async assertFlashcardNameAvailable(): Promise<boolean> {
    const name = this.name.trim();
    if (!name) return false;
    const cards = this.loadCardsForDuplicateCheck();
    const toast = getDuplicateFlashcardLabelToast(cards, name, this.editCardId, 'memory-card');
    if (!toast) return true;
    await this.confirmService.notify(toast.message, toast.title);
    return false;
  }

  
  private async showAudioUploadDurationError(): Promise<void> {
    const pickAnother = await this.confirmService.confirm({
      title: 'Audio too long',
      message: 'Keep uploads at 60 seconds or less.',
      confirmText: 'Choose another',
      cancelText: 'Cancel',
    });
    if (pickAnother) {
      runAfterOverlayDismiss(() => void this.selectAudio());
    }
  }

  private async showAudioDurationError(): Promise<void> {
    const pickAnother = await this.confirmService.confirm({
      title: 'Audio too long',
      message: 'Keep uploads at 60 seconds or less.',
      confirmText: 'Choose another',
      cancelText: 'Cancel',
    });
    if (pickAnother) {
      this.audio = null;
      this.isPlaying = false;
      this.currentTime = 0;
      this.audioDuration = 0;
      this.cdr.markForCheck();
      runAfterOverlayDismiss(() => void this.selectAudio());
    }
  }

  
  private async updateAccurateDuration(url: string, measuredSeconds?: number) {
    const decoded = await this.tryDecodeDuration(url);
    if (decoded && isFinite(decoded) && decoded > 0) {
      this.audioDuration = decoded;
    } else {
      const meta = await this.computeDetachedDuration(url);
      this.audioDuration = meta ?? 0;
    }
    if (measuredSeconds && isFinite(this.audioDuration)) {
      if (measuredSeconds - this.audioDuration > 0.25) {
        this.audioDuration = Math.max(this.audioDuration, measuredSeconds);
      }
    }

    
    if (this.audioDuration > MAX_RECORDING_TIME) {
      this.audio = null;
      this.audioDuration = 0;
      await this.showAudioDurationError();
      return;
    }
  }

  private async tryDecodeDuration(url: string): Promise<number | null> {
    try {
      const res = await fetch(url);
      const buf = await res.arrayBuffer();
      const AC: any = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!AC) return null;
      const ctx = new AC();
      const decode = (data: ArrayBuffer) =>
        new Promise<AudioBuffer>((resolve, reject) => {
          const ret = (ctx as any).decodeAudioData(
            data,
            (b: AudioBuffer) => resolve(b),
            (e: any) => reject(e)
          );
          if (ret && typeof (ret as Promise<AudioBuffer>).then === 'function') {
            (ret as Promise<AudioBuffer>).then(resolve).catch(reject);
          }
        });
      const audioBuffer = await decode(buf);
      const dur = audioBuffer?.duration ?? 0;
      try { ctx.close(); } catch {}
      return dur && isFinite(dur) ? dur : null;
    } catch {
      return null;
    }
  }

  private async computeDetachedDuration(url: string): Promise<number | null> {
    return new Promise<number | null>((resolve) => {
      const el = new Audio();
      el.preload = 'metadata';
      el.src = url;
      const cleanup = () => { el.src = ''; };
      el.onloadedmetadata = () => {
        if (isFinite(el.duration) && el.duration > 0) {
          const d = el.duration; cleanup(); resolve(d);
        } else {
          el.onseeked = () => {
            const d = isFinite(el.duration) ? el.duration : 0;
            cleanup(); resolve(d || null);
          };
          try { el.currentTime = 1e6; }
          catch { cleanup(); resolve(null); }
        }
      };
      el.onerror = () => { cleanup(); resolve(null); };
    });
  }

  
  private async shrinkDataUrl(dataUrl: string, maxDim = 1280, quality = 0.8): Promise<string> {
    if (!dataUrl.startsWith('data:image/')) return dataUrl;

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = dataUrl;
    });

    let { width, height } = img;
    if (width <= maxDim && height <= maxDim) return dataUrl;

    const ratio = width / height;
    if (width > height) {
      width = maxDim; height = Math.round(width / ratio);
    } else {
      height = maxDim; width = Math.round(height * ratio);
    }

    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', quality) || dataUrl;
  }

  private async reencodeImageDataUrl(dataUrl: string, maxDim = 1280, quality = 0.8): Promise<string> {
    if (!dataUrl.startsWith('data:image/')) return dataUrl;

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = dataUrl;
    });

    let { width, height } = img;
    const ratio = width / height;
    if (width > maxDim || height > maxDim) {
      if (width > height) {
        width = maxDim; height = Math.round(width / ratio);
      } else {
        height = maxDim; width = Math.round(height * ratio);
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality) || dataUrl;
  }

  private async compressImageForFirebase(dataUrl: string): Promise<string> {
    if (!dataUrl.startsWith('data:image/')) return dataUrl;

    // Fast-path: already small enough
    if (this.estimateBase64DataUrlBytes(dataUrl) <= MAX_FIREBASE_SRC_BYTES) return dataUrl;

    // Try a few decreasing presets until it fits.
    const presets: Array<{ dim: number; q: number }> = [
      { dim: 1280, q: 0.75 },
      { dim: 1024, q: 0.7 },
      { dim: 900, q: 0.65 },
      { dim: 800, q: 0.6 },
      { dim: 720, q: 0.55 },
      { dim: 640, q: 0.5 },
      { dim: 560, q: 0.45 },
      { dim: 480, q: 0.4 },
    ];

    let cur = dataUrl;
    for (const p of presets) {
      cur = await this.reencodeImageDataUrl(cur, p.dim, p.q);
      if (this.estimateBase64DataUrlBytes(cur) <= MAX_FIREBASE_SRC_BYTES) return cur;
    }

    return cur;
  }

  private dataUrlToBase64(dataUrl: string): string {
    const i = dataUrl.indexOf(',');
    return i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
  }

  private async persistDataUrlToFilesystem(dataUrl: string, prefix: 'img' | 'aud', fallbackExt: string): Promise<string> {
    try {
      const match = /^data:([^;]+)/.exec(dataUrl);
      const mime = match?.[1] || '';
      const extFromMime =
        mime.includes('jpeg') ? 'jpg' :
        mime.includes('jpg')  ? 'jpg' :
        mime.includes('png')  ? 'png' :
        mime.includes('webp') ? 'webp' :
        mime.includes('ogg')  ? 'ogg' :
        mime.includes('webm') ? 'webm' :
        mime.includes('mp3')  ? 'mp3' :
        mime.includes('m4a')  ? 'm4a' :
        mime.includes('aac')  ? 'aac' : fallbackExt;

      const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}.${extFromMime}`;
      
      
      const dataToWrite = prefix === 'img' ? await this.shrinkDataUrl(dataUrl) : dataUrl;
      const base64 = this.dataUrlToBase64(dataToWrite);

      
      const write = await Filesystem.writeFile({
        path: filename,
        data: base64,
        directory: Directory.Data,
        encoding: FS_BASE64 as any,
        recursive: true
      } as any);

      return Capacitor.convertFileSrc((write as any).uri || (write as any).path || '');
    } catch (e) {
      console.warn('persistDataUrlToFilesystem failed; trying tiny fallback', e);
      if (prefix === 'img') {
        try {
          const tiny = await this.shrinkDataUrl(dataUrl, 640, 0.7);
          const base64 = this.dataUrlToBase64(tiny);
          const fallbackName = `${prefix}_tiny_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`;
          const writeTiny = await Filesystem.writeFile({
            path: fallbackName,
            data: base64,
            directory: Directory.Data,
            encoding: FS_BASE64 as any,
            recursive: true
          } as any);
          return Capacitor.convertFileSrc((writeTiny as any).uri || (writeTiny as any).path || '');
        } catch (e2) {
          console.error('Tiny image fallback failed; using original data URL', e2);
          return dataUrl; 
        }
      }

      // Never return base64/data: for audio — Firestore doc limit is 1MB.
      return prefix === 'aud' ? '' : dataUrl;
    }
  }

  private async blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as string);
      fr.onerror = () => reject(new Error('read blob'));
      fr.readAsDataURL(blob);
    });
  }

  private async ensurePersistentSrc(src: string | null, prefix: 'img' | 'aud', fallbackExt: string): Promise<string | null> {
    if (!src) return null;

    // Images must be Firebase-safe data URLs — never store ephemeral capacitor/file URLs on Android.
    if (prefix === 'img' && !src.startsWith('data:image/')) {
      if (src.startsWith('blob:') || /^(https?:|capacitor:|file:)/i.test(src)) {
        try {
          const blob = await fetch(src).then((r) => r.blob());
          const dataUrl = await this.blobToDataUrl(blob);
          const shrunk = await this.shrinkDataUrl(dataUrl, 1280, 0.8);
          return await this.compressImageForFirebase(shrunk);
        } catch (e) {
          console.warn('Could not convert remote/capacitor image to data URL', e);
          return null;
        }
      }
    }

    if (prefix === 'img' && src.startsWith('data:image/')) {
      const shrunk = await this.shrinkDataUrl(src, 1280, 0.8);
      return await this.compressImageForFirebase(shrunk);
    }

    if (prefix === 'aud' && src.startsWith('blob:')) {
      try {
        const blob = await fetch(src).then((r) => r.blob());
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result as string);
          fr.onerror = () => reject(new Error('read blob'));
          fr.readAsDataURL(blob);
        });
        return await this.persistDataUrlToFilesystem(dataUrl, prefix, fallbackExt);
      } catch (e) {
        console.warn('Could not persist audio blob to filesystem', e);
        return null;
      }
    }

    // For audio, NEVER keep base64/data: in Firestore or localStorage.
    // Convert it to a filesystem-backed URL so we stay below Firestore 1MB doc size limit.
    if (prefix === 'aud' && src.startsWith('data:')) {
      return await this.persistDataUrlToFilesystem(src, prefix, fallbackExt);
    }

    if (prefix === 'aud' && /^(capacitor:|file:)/i.test(src)) {
      try {
        const blob = await fetch(src).then((r) => r.blob());
        const dataUrl = await this.blobToDataUrl(blob);
        return await this.persistDataUrlToFilesystem(dataUrl, prefix, fallbackExt);
      } catch (e) {
        console.warn('Could not persist capacitor/file audio', e);
        return null;
      }
    }

    if (prefix === 'img') return null;

    if (/^(https?:|capacitor:|file:)/i.test(src)) return src;

    return src;
  }

  
  private safeGetArray<T = any>(key: string): T[] {
    try {
      return JSON.parse(localStorage.getItem(key) || '[]') as T[];
    } catch {
      return [];
    }
  }

  private async normalizeMedia(list: BuiltinCard[]): Promise<BuiltinCard[]> {
    const out: BuiltinCard[] = [];
    for (const item of list) {
      const normImage = item.image ? await this.ensurePersistentSrc(item.image, 'img', 'jpg') : null;
      const normAudio = item.audio ? await this.ensurePersistentSrc(item.audio, 'aud', 'm4a') : null;
      out.push({
        id: item.id || `migrated-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`, 
        label: item.label,
        image: normImage || null,
        audio: normAudio || null,
        duration: Number(item.duration || 0)
      });
    }
    return out;
  }

  private trySaveWithTrim(key: string, arr: any[], minKeep = 1): void {
    trySaveFlashcardListToLocalStorage(key, arr, minKeep);
  }

  
  private async persistAudioLocally(audioDataUrl: string): Promise<string> {
    
    

    
    if (!audioDataUrl.startsWith('data:')) {
      return audioDataUrl;
    }

    
    
    return audioDataUrl;
  }

  private async loadMemoryRecallPictureForEdit(): Promise<void> {
    if (!this.memoryRecallEditPictureId) return;
    try {
      const list = await this.firebaseService.getMemoryRecallPicturesOnce();
      const pic = list.find(p => p.id === this.memoryRecallEditPictureId);
      if (pic) {
        this.name = pic.label;
        this.image = pic.src;
        this.cdr.detectChanges();
      }
    } catch (e) {
      console.warn('loadMemoryRecallPictureForEdit', e);
    }
  }

  private persistMemoryRecallPictureLocal(entry: { id: string; label: string; src: string; createdAt: number }): void {
    try {
      const key = this.firebaseService.memoryRecallPicturesLocalStorageKey();
      const raw = localStorage.getItem(key);
      let list: Array<{ id: string; label: string; src: string; createdAt: number }> = [];
      try {
        list = raw ? (JSON.parse(raw) as typeof list) : [];
      } catch {
        list = [];
      }
      const idx = list.findIndex(x => x.id === entry.id);
      if (idx >= 0) list[idx] = entry;
      else list.unshift(entry);
      localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {
      console.warn('persistMemoryRecallPictureLocal failed', e);
    }
  }

  async saveMemoryRecallPicture(): Promise<void> {
    if (this.isSaving) return;

    if (!this.name || this.name.trim().length === 0) {
      await this.showAlert('Missing name', 'Please enter a short name for this picture.');
      return;
    }

    if (!this.isEditMode && !this.image) {
      await this.showAlert('Missing photo', 'Please add a photo for Memory Recall.');
      return;
    }

    if (!(await this.assertMemoryRecallNameAvailable())) {
      return;
    }

    this.isSaving = true;
    try {

      let imageSrc: string | null = null;
      if (this.image) {
        imageSrc = await this.ensurePersistentSrc(this.image, 'img', 'jpg');
      } else if (!this.isEditMode) {
        await this.presentErrorToast('Please add a photo.');
        return;
      }

      const label = this.name.trim();
      let cardId: string;

      if (this.isEditMode && this.memoryRecallEditPictureId) {
        await this.firebaseService.updateMemoryRecallPicture(this.memoryRecallEditPictureId, {
          label,
          ...(imageSrc ? { src: imageSrc } : {}),
        });
        cardId = this.memoryRecallEditPictureId;
        const finalSrc = imageSrc || this.image || '';
        if (!finalSrc) {
          await this.presentErrorToast('Could not read the picture. Please try again.');
          return;
        }
        this.persistMemoryRecallPictureLocal({
          id: cardId,
          label,
          src: finalSrc,
          createdAt: Date.now(),
        });
      } else {
        if (!imageSrc) {
          await this.presentErrorToast(
            'Could not process the photo. Please try another image or take a new photo.'
          );
          return;
        }
        cardId = await this.firebaseService.createMemoryRecallPicture({ label, src: imageSrc });
        this.persistMemoryRecallPictureLocal({
          id: cardId,
          label,
          src: imageSrc,
          createdAt: Date.now(),
        });
      }

      const ok = await this.presentFlashcardSavedModal();
      if (ok) {
        await this.navigateToFlashcardDisplay();
      }
    } catch (error) {
      console.error('Save memory recall picture error:', error);
      const rawMessage = error instanceof Error ? error.message : 'Unknown error occurred';
      await this.presentErrorToast(`Failed to save: ${rawMessage}`);
    } finally {
      this.isSaving = false;
      this.cdr.markForCheck();
    }
  }

  
  async saveFlashcard() {
    if (this.isSaving) return;
    if (this.isMemoryRecallPictureMode) {
      await this.saveMemoryRecallPicture();
      return;
    }
    if (await this.maybePromptToStopRecording('save this flashcard')) return;

    if (this.audio) {
      await this.primeAudioPlayerDisplay();
    }
    
    console.log(' Starting save process...');
    console.log(' Name:', this.name);
    console.log(' Image exists:', !!this.image);
    console.log(' Audio exists:', !!this.audio);
    console.log(' Category:', this.category);
    console.log(' Active target:', this.activeTarget);
    console.log(' Is edit mode:', this.isEditMode);
    
    
    if (!this.name || this.name.trim().length === 0) {
      await this.showAlert('Missing Information', 'Please enter a name for the flashcard.');
      return;
    }
    
    if (!this.isEditMode && !this.image) {
      await this.showAlert('Missing Photo', 'Please select a photo for the flashcard.');
      return;
    }
    
    if (this.activeTarget === 'custom' && !this.selectedCustomCategoryId) {
      await this.showAlert('Missing Category', 'Please choose one of your categories.');
      return;
    }

    if (!(await this.assertFlashcardNameAvailable())) {
      return;
    }

    this.isSaving = true;
    const IMAGE_PROCESS_MS = 90_000;
    const AUDIO_PROCESS_MS = 120_000;

    try {
      let imageSrc: string | null = null;
      if (this.image) {
        console.log(' Processing image...');
        imageSrc = await withTimeout(
          this.ensurePersistentSrc(this.image, 'img', 'jpg'),
          IMAGE_PROCESS_MS,
          'Photo processing'
        );
        console.log(' Image processed successfully');
      }

      const audioSourceForCache = this.audio;
      let audioSrc: string | null = null;
      let audioPath: string | null = null;
      if (this.audio) {
        console.log(' Processing audio...');
        audioSrc = await withTimeout(
          this.ensurePersistentSrc(this.audio, 'aud', 'm4a'),
          AUDIO_PROCESS_MS,
          'Audio processing'
        );
        if (!audioSrc) {
          await this.presentErrorToast(
            'Could not process the audio. Please record again or select a different audio file.'
          );
          return;
        }
        audioPath = extractFlashcardAudioFilename(audioSrc);
        console.log(' Audio processed successfully');
      }

      
      const structuredCategory =
        this.activeTarget === 'custom' ? 'custom-category' : this.category;

      const flashcardData: any = {
        type: 'photo' as const,
        label: this.name.trim(),
        audio: audioSrc || null,
        audioPath: audioPath || null,
        duration: this.audio ? this.audioDuration : 0,
        category: structuredCategory
      };

      if (imageSrc !== null) {
        flashcardData.src = imageSrc;
      } else if (this.image) {
        await this.presentErrorToast(
          'Could not process the photo. Please try another image or take a new photo.'
        );
        return;
      }

      
      if (this.activeTarget === 'custom' && this.selectedCustomCategoryId) {
        flashcardData.categoryId = this.selectedCustomCategoryId;
      }

      console.log(' Saving to Firebase:', flashcardData);
      
      let cardId: string;
      
      if (this.isEditMode && this.editCardId) {
        
        console.log('️ Updating existing flashcard with ID:', this.editCardId);
        await this.firebaseService.updateStructuredFlashcard(
          this.editCardId,
          structuredCategory,
          flashcardData
        );
        cardId = this.editCardId;
        console.log(' Flashcard updated in Firebase');
      } else {
        
        cardId = await this.firebaseService.createFlashcard(flashcardData);
        console.log(' Flashcard saved to Firebase with ID:', cardId);
      }

      try {
        await this.saveToLocalStorage(imageSrc, audioSrc, cardId);
      } catch (err) {
        console.warn('Local storage save failed (non-fatal):', err);
      }

      if (cardId && audioSourceForCache) {
        void cacheFlashcardAudioForCard(cardId, audioSourceForCache).catch((e) =>
          console.warn('Audio cache failed (non-fatal):', e)
        );
      }

      this.dispatchFlashcardEvent(cardId, imageSrc, audioSrc, audioPath);

      const ok = await this.presentFlashcardSavedModal();
      if (!ok) {
        return;
      }
      await this.navigateToFlashcardDisplay(cardId);

    } catch (error) {
      console.error(' Save flashcard error:', error);
      
      const rawMessage = error instanceof Error ? error.message : 'Unknown error occurred';
      const isSrcTooLarge =
        typeof rawMessage === 'string' &&
        rawMessage.includes('property "src"') &&
        rawMessage.includes('longer than');
      const isDocTooLarge =
        typeof rawMessage === 'string' &&
        (rawMessage.includes('exceeds the maximum allowed size') ||
          rawMessage.includes('INVALID_ARGUMENT') && rawMessage.includes('1,048,576'));

      if (isSrcTooLarge) {
        await this.presentErrorToast(
          'Photo is still too large to upload. Please choose a smaller image (or take a new photo).'
        );
      } else if (isDocTooLarge) {
        await this.presentErrorToast(
          'Audio is too large to save in the cloud. Use a recording up to 60 seconds, or re-record a shorter clip.'
        );
      } else {
        await this.presentErrorToast(
          `Failed to save flashcard: ${rawMessage}. Please check your internet connection and try again.`
        );
      }
    } finally {
      this.isSaving = false;
      this.cdr.markForCheck();
    }
  }

  private async showAlert(header: string, message: string): Promise<void> {
    const alert = await this.alertCtrl.create({
      header,
      message,
      buttons: ['OK']
    });
    await alert.present();
  }

  private async presentToast(message: string, color: 'success' | 'danger' | 'warning' | 'medium' = 'success'): Promise<void> {
    const title =
      color === 'danger'
        ? "Couldn't save"
        : color === 'warning'
          ? 'Please check'
          : 'Saved';
    await this.confirmService.notify(message, title);
  }

  private async presentErrorToast(message: string): Promise<void> {
    await this.presentToast(message, 'danger');
  }

  private async presentFlashcardSavedModal(): Promise<boolean> {
    try {
      const modal = await this.modalCtrl.create({
        component: ConfirmModalComponent,
        cssClass: 'app-confirm-modal confirm-modal--success',
        backdropDismiss: false,
        componentProps: {
          title: 'Saved!',
          message: this.isMemoryRecallPictureMode
            ? (this.isEditMode ? 'Picture updated for Memory Recall.' : 'Picture saved for Memory Recall.')
            : 'Flashcard saved successfully.',
          confirmText: 'OK',
          showDismiss: false,
          showClose: true,
          tone: 'default',
        },
      });
      await modal.present();
      const res = await modal.onDidDismiss();
      return res.role === 'confirm';
    } catch {
      return false;
    }
  }

  private async saveToLocalStorage(imageSrc: string | null, audioSrc: string | null, cardId: string): Promise<void> {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user ? user.uid : 'anon';
      
      if (this.activeTarget === 'builtin') {
        // Keep in sync with People/Places/Objects pages which scope by selectedPatientId.
        const patientId = (localStorage.getItem('selectedPatientId') || uid).trim() || uid;
        const scopedKey = `${this.category}Cards_${uid}_${patientId}`;
        const legacyKey = `${this.category}Cards_${uid}`;

        const existing = this.safeGetArray<BuiltinCard>(scopedKey);
        
        const cardData: BuiltinCard = {
          id: cardId,
          label: this.name,
          image: imageSrc,
          audio: audioSrc || null,
          audioPath: audioSrc ? extractFlashcardAudioFilename(audioSrc) : null,
          duration: this.audio ? this.audioDuration : 0
        };
        
        if (this.isEditMode && this.editCardId) {
          
          const index = existing.findIndex(card => card.id === this.editCardId);
          if (index !== -1) {
            existing[index] = cardData;
            console.log('️ Updated existing card in local storage');
          } else {
            
            existing.unshift(cardData);
            console.log(' Added card as new (not found in existing)');
          }
        } else {
          
          existing.unshift(cardData);
          console.log(' Added new card to local storage');
        }
        
        this.trySaveWithTrim(scopedKey, existing, 1);
        console.log(' Saved to local storage:', scopedKey);

        // Also write legacy key for older pages/flows that still read `${cat}Cards_${uid}`
        try {
          const legacyExisting = this.safeGetArray<BuiltinCard>(legacyKey);
          const li = legacyExisting.findIndex(c => c.id === cardId);
          if (li >= 0) legacyExisting[li] = cardData;
          else legacyExisting.unshift(cardData);
          this.trySaveWithTrim(legacyKey, legacyExisting, 1);
        } catch {}
      } else if (this.selectedCustomCategoryId) {
        const key = this.cardsKeyFor(this.selectedCustomCategoryId);
        const existing = this.safeGetArray<any>(key);
        
        const customCard = {
          id: cardId,
          categoryId: this.selectedCustomCategoryId,
          type: 'photo' as const,
          src: imageSrc,
          label: this.name,
          audio: audioSrc || null,
          duration: this.audio ? this.audioDuration : 0,
          createdAt: this.isEditMode ? existing.find(c => c.id === cardId)?.createdAt || Date.now() : Date.now()
        };
        
        if (this.isEditMode && this.editCardId) {
          
          const index = existing.findIndex(card => card.id === this.editCardId);
          if (index !== -1) {
            existing[index] = customCard;
            console.log('️ Updated existing custom card in local storage');
          } else {
            
            existing.unshift(customCard);
            console.log(' Added custom card as new (not found in existing)');
          }
        } else {
          
          existing.unshift(customCard);
          console.log(' Added new custom card to local storage');
        }
        
        this.trySaveWithTrim(key, existing, 1);
        console.log(' Saved to custom category local storage:', key);
      }
    } catch (error) {
      console.warn('Failed to save to local storage:', error);
    }
  }

  /** After save, open the category display with the new/updated card in view. */
  private async navigateToFlashcardDisplay(focusCardId?: string | null): Promise<void> {
    try {
      // Avoid double-navigation: only dismiss if this page is truly presented as a modal.
      // Otherwise, navigate via the router only.
      const top = await this.modalCtrl.getTop();
      if (top) {
        await top.dismiss({ saved: true, focusCardId: focusCardId || undefined });
        return;
      }

      if (this.isMemoryRecallPictureMode) {
        await this.router.navigate(['/memory-recall-personal'], { replaceUrl: true });
        return;
      }

      const focusQ = focusCardId ? { focusCard: focusCardId } : {};

      if (this.activeTarget === 'builtin') {
        const dest = this.category === 'people' ? '/people' : 
                    this.category === 'objects' ? '/objects' : '/places';
        await this.router.navigate([dest], { replaceUrl: true, queryParams: focusQ });
      } else if (this.selectedCustomCategoryId) {
        await this.router.navigate(['/category', this.selectedCustomCategoryId], {
          replaceUrl: true,
          queryParams: focusQ,
        });
      } else {
        await this.router.navigate(['/'], { replaceUrl: true });
      }
    } catch (error) {
      console.warn('Navigation error:', error);
      await this.closeModal();
    }
  }

  private dispatchFlashcardEvent(
    cardId: string,
    imageSrc: string | null,
    audioSrc: string | null,
    audioPath: string | null
  ): void {
    try {
      const eventData = {
        kind: this.activeTarget === 'custom' ? 'custom' : 'builtin',
        category: this.activeTarget === 'custom' ? 'custom-category' : this.category,
        customCategoryId: this.activeTarget === 'custom' ? this.selectedCustomCategoryId : undefined,
        card: {
          id: cardId,
          label: this.name.trim(),
          image: imageSrc,
          src: imageSrc,
          audio: audioSrc,
          audioPath: audioPath || (audioSrc ? extractFlashcardAudioFilename(audioSrc) : null),
          duration: this.audio ? this.audioDuration : 0,
          createdAt: Date.now()
        }
      };

      const eventName = this.isEditMode ? 'flashcard-updated' : 'flashcard-added';
      console.log(` Dispatching ${eventName} event:`, eventData);
      window.dispatchEvent(new CustomEvent(eventName, { detail: eventData }));
      console.log(' Event dispatched successfully');
    } catch (error) {
      console.warn('Failed to dispatch flashcard event:', error);
    }
  }
}
