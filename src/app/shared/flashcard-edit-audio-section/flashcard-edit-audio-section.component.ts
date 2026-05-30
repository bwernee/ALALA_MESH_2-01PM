import {
  ChangeDetectorRef,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
} from '@angular/core';
import { AlertController, IonicModule } from '@ionic/angular';
import { CommonModule } from '@angular/common';
import { MediaService } from '../../services/media.service';
import { ConfirmService } from '../../services/confirm.service';
import {
  applyFlashcardAudioElementSrc,
  normalizeFilesystemAudioKey,
  normalizeFlashcardAudioDataUrl,
  resolveFlashcardAudioUrl,
  revokeFlashcardAudioBlobUrl,
} from '../../utils/flashcard-audio.util';
import { measureFlashcardAudioDuration } from '../../utils/flashcard-audio-upload.util';

@Component({
  selector: 'app-flashcard-edit-audio-section',
  standalone: true,
  imports: [CommonModule, IonicModule],
  templateUrl: './flashcard-edit-audio-section.component.html',
  styleUrls: ['./flashcard-edit-audio-section.component.scss'],
})
export class FlashcardEditAudioSectionComponent implements OnChanges {
  @Input() audio: string | null = null;
  @Output() audioChange = new EventEmitter<string | null>();

  @Input() duration = 0;
  @Output() durationChange = new EventEmitter<number>();

  @Input() cardId: string | null = null;
  @Input() storedAudioPath: string | null = null;
  /** When false (modal closed), stops recording/playback. */
  @Input() active = true;
  /** Called before preview play (e.g. parent stops main card audio). */
  @Input() beforePlay: (() => void) | null = null;

  audioUploading = false;
  isRecording = false;
  recordingTime = '00:00';
  recordingApproachingLimit = false;
  isPlayingPreview = false;
  previewCurrentTime = 0;

  private readonly maxSeconds = 60;
  private recordingInterval: ReturnType<typeof setInterval> | null = null;
  private recordingMaxTimeout: ReturnType<typeof setTimeout> | null = null;
  private recordingStartTime = 0;
  private isStopRecordingPromptOpen = false;
  private isMaxDurationStopInProgress = false;
  private previewAudio: HTMLAudioElement | null = null;
  private resolvedPreviewUrl: string | null = null;
  private previewSeq = 0;

  constructor(
    private readonly mediaService: MediaService,
    private readonly confirmService: ConfirmService,
    private readonly alertCtrl: AlertController,
    private readonly cdr: ChangeDetectorRef
  ) {}

  get hasAudio(): boolean {
    return !!(this.audio || '').trim();
  }

  formatTime(time: number): string {
    if (!isFinite(time) || isNaN(time) || time < 0) return '0:00';
    const total = Math.floor(time + 0.5);
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return `${min}:${sec < 10 ? '0' : ''}${sec}`;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['active'] && !this.active) {
      this.cleanup();
    }
    if (changes['active']?.currentValue === true && this.hasAudio) {
      void this.primeExistingAudioForPreview();
    }
  }

  /** Load legacy on-device audio into cache when edit modal opens. */
  private async primeExistingAudioForPreview(): Promise<void> {
    const src = (this.audio || '').trim();
    const pathHint =
      normalizeFilesystemAudioKey(this.storedAudioPath) ||
      normalizeFilesystemAudioKey(src);
    await resolveFlashcardAudioUrl(src || null, pathHint, this.cardId);
  }

  private setAudio(value: string | null): void {
    this.audio = value;
    this.audioChange.emit(value);
  }

  private setDuration(value: number): void {
    this.duration = value;
    this.durationChange.emit(value);
  }

  cleanup(): void {
    void this.cancelRecording();
    this.stopPreview();
  }

  async removeAudio(): Promise<void> {
    if (!this.hasAudio) return;
    if (this.isRecording) {
      await this.confirmService.notify('Stop recording first.', 'Recording');
      return;
    }

    const ok = await this.confirmService.confirm({
      title: 'Remove audio?',
      message: 'This will remove the audio from this card. You can add new audio before saving.',
      confirmText: 'Remove',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    this.stopPreview();
    this.setAudio(null);
    this.setDuration(0);
    this.cdr.markForCheck();
  }

  async recordAudio(): Promise<void> {
    if (this.isRecording) {
      await this.promptStopAndSaveRecording();
      return;
    }

    this.stopPreview();

    if (this.hasAudio) {
      const overwrite = await this.alertCtrl.create({
        header: 'Record again?',
        message: 'This will replace your current audio. Continue?',
        buttons: [
          { text: 'Cancel', role: 'cancel' },
          { text: 'Record Again', role: 'confirm' },
        ],
      });
      await overwrite.present();
      const res = await overwrite.onDidDismiss();
      if (res.role !== 'confirm') return;
      this.setAudio(null);
      this.setDuration(0);
      this.cdr.markForCheck();
    }

    try {
      await this.mediaService.recordAudio();
      this.isRecording = true;
      this.recordingApproachingLimit = false;
      this.recordingStartTime = Date.now();
      this.recordingTime = '00:00';

      this.clearRecordingTimers();
      this.recordingMaxTimeout = setTimeout(() => {
        void this.handleRecordingMaxDurationReached();
      }, this.maxSeconds * 1000);

      this.recordingInterval = setInterval(() => {
        const elapsed = Math.min(
          Math.floor((Date.now() - this.recordingStartTime) / 1000),
          this.maxSeconds
        );
        const approaching = elapsed >= 55 && elapsed < this.maxSeconds;
        if (approaching !== this.recordingApproachingLimit) {
          this.recordingApproachingLimit = approaching;
          this.cdr.markForCheck();
        }
        if (elapsed >= this.maxSeconds) {
          this.clearRecordingTimers();
          void this.handleRecordingMaxDurationReached();
          return;
        }
        const mm = Math.floor(elapsed / 60).toString().padStart(2, '0');
        const ss = (elapsed % 60).toString().padStart(2, '0');
        this.recordingTime = `${mm}:${ss}`;
        this.cdr.markForCheck();
      }, 250);
    } catch (e) {
      console.error('recordAudio start failed', e);
      this.isRecording = false;
      this.recordingTime = '00:00';
      await this.confirmService.notify(
        'Could not start recording. Check microphone permission.',
        'Recording error'
      );
      this.cdr.markForCheck();
    }
  }

  /** Same upload flow as Add Flashcard `selectAudio()`. */
  async uploadAudio(): Promise<void> {
    if (this.isRecording) {
      await this.confirmService.notify('Stop recording first.', 'Recording');
      return;
    }
    if (this.audioUploading) return;

    try {
      const asset = await this.mediaService.pickAudioFile();
      if (!asset?.url && !(asset as { base64?: string })?.base64) return;

      this.audioUploading = true;
      this.cdr.markForCheck();

      let candidateUrl: string;
      if (asset && (asset as { base64?: string }).base64) {
        candidateUrl = (asset as { base64: string }).base64;
      } else if (asset?.url?.startsWith('blob:')) {
        candidateUrl = await this.blobUrlToDataUrl(asset.url);
      } else {
        candidateUrl = asset.url;
      }

      candidateUrl = await this.ensurePlayableDataUrl(
        candidateUrl,
        (asset as { fileName?: string }).fileName
      );

      const duration = await this.measureAudioDuration(candidateUrl);
      if (duration == null) {
        await this.confirmService.notify('Could not read this audio file.', "Couldn't open");
        return;
      }
      if (duration > this.maxSeconds) {
        await this.confirmService.notify('Keep audio at 60 seconds or less.', 'Audio too long');
        return;
      }

      this.stopPreview();
      this.setAudio(candidateUrl);
      this.setDuration(duration);
      this.cdr.markForCheck();
    } catch (err) {
      console.error('Audio selection failed:', err);
      await this.confirmService.notify(
        `Audio selection failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
        'Upload failed'
      );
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

  /** Store as data URL so edit preview + save cache always play in WebView. */
  private async ensurePlayableDataUrl(url: string, fileName?: string): Promise<string> {
    const trimmed = (url || '').trim();
    if (!trimmed) return trimmed;
    if (trimmed.startsWith('data:')) {
      return normalizeFlashcardAudioDataUrl(trimmed, fileName);
    }
    if (trimmed.startsWith('blob:')) {
      return this.blobUrlToDataUrl(trimmed);
    }
    try {
      const res = await fetch(trimmed);
      const blob = await res.blob();
      const dataUrl = await this.blobUrlToDataUrlFromBlob(blob);
      return normalizeFlashcardAudioDataUrl(dataUrl, fileName);
    } catch (e) {
      console.warn('ensurePlayableDataUrl failed', e);
      return trimmed;
    }
  }

  private blobUrlToDataUrlFromBlob(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as string);
      fr.onerror = () => reject(new Error('read blob'));
      fr.readAsDataURL(blob);
    });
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

  private async tryDecodeDuration(url: string): Promise<number | null> {
    try {
      const res = await fetch(url);
      const buf = await res.arrayBuffer();
      const AC: typeof AudioContext | undefined =
        (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      const ctx = new AC();
      const decode = (data: ArrayBuffer) =>
        new Promise<AudioBuffer>((resolve, reject) => {
          const ret = ctx.decodeAudioData(
            data.slice(0),
            (b) => resolve(b),
            (e) => reject(e)
          );
          if (ret && typeof (ret as Promise<AudioBuffer>).then === 'function') {
            (ret as Promise<AudioBuffer>).then(resolve).catch(reject);
          }
        });
      const audioBuffer = await decode(buf);
      const dur = audioBuffer?.duration ?? 0;
      try {
        await ctx.close();
      } catch {
        /* noop */
      }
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
      const cleanup = () => {
        el.removeAttribute('src');
        el.load();
      };
      el.onloadedmetadata = () => {
        if (isFinite(el.duration) && el.duration > 0) {
          const d = el.duration;
          cleanup();
          resolve(d);
        } else {
          el.onseeked = () => {
            const d = isFinite(el.duration) ? el.duration : 0;
            cleanup();
            resolve(d > 0 ? d : null);
          };
          try {
            el.currentTime = 1e6;
          } catch {
            cleanup();
            resolve(null);
          }
        }
      };
      el.onerror = () => {
        cleanup();
        resolve(null);
      };
    });
  }

  async playAudio(): Promise<void> {
    if (!this.hasAudio || !this.audio) {
      await this.confirmService.notify('No audio to play.', 'Audio');
      return;
    }
    if (this.isRecording) {
      await this.confirmService.notify('Stop recording first.', 'Recording');
      return;
    }

    try {
      this.beforePlay?.();
    } catch {
      /* noop */
    }

    if (this.previewAudio && this.isPlayingPreview) {
      this.previewAudio.pause();
      this.isPlayingPreview = false;
      this.previewCurrentTime = this.previewAudio.currentTime;
      this.cdr.markForCheck();
      return;
    }

    this.stopPreview();

    const seq = ++this.previewSeq;
    const src = (this.audio || '').trim();
    const pathHint =
      normalizeFilesystemAudioKey(this.storedAudioPath) ||
      normalizeFilesystemAudioKey(src);

    const playable = await resolveFlashcardAudioUrl(src || null, pathHint, this.cardId);

    if (seq !== this.previewSeq) {
      revokeFlashcardAudioBlobUrl(playable);
      return;
    }
    if (!playable) {
      await this.confirmService.notify('Could not play this audio.', "Couldn't play");
      return;
    }

    this.resolvedPreviewUrl = playable.startsWith('blob:') ? playable : null;
    this.previewAudio = new Audio();
    applyFlashcardAudioElementSrc(this.previewAudio, playable);
    this.previewAudio.preload = 'auto';

    const ready = await this.waitPreviewReady(this.previewAudio);
    if (seq !== this.previewSeq || !this.previewAudio) {
      return;
    }
    if (!ready) {
      this.stopPreview();
      await this.confirmService.notify('Could not play this audio.', "Couldn't play");
      return;
    }

    this.previewAudio.addEventListener('ended', () => {
      this.isPlayingPreview = false;
      this.previewCurrentTime = 0;
      this.cdr.markForCheck();
    });
    this.previewAudio.addEventListener('error', () => {
      this.isPlayingPreview = false;
      this.cdr.markForCheck();
    });
    this.previewAudio.addEventListener('timeupdate', () => {
      if (!this.previewAudio) return;
      if (this.previewAudio.currentTime >= this.maxSeconds) {
        this.previewAudio.pause();
        this.previewAudio.currentTime = this.maxSeconds;
        this.isPlayingPreview = false;
        this.previewCurrentTime = this.maxSeconds;
        this.cdr.markForCheck();
        return;
      }
      const t = Math.round(this.previewAudio.currentTime * 10) / 10;
      if (Math.abs(t - this.previewCurrentTime) >= 0.1) {
        this.previewCurrentTime = t;
        this.cdr.markForCheck();
      }
    });

    try {
      await this.previewAudio.play();
      this.isPlayingPreview = true;
      this.cdr.markForCheck();
    } catch (e) {
      console.error('playAudio failed', e);
      this.stopPreview();
      await this.confirmService.notify('Could not play audio.', "Couldn't play");
    }
  }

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

  /** Auto-stop at 60s — only the first 60 seconds are kept. */
  private async handleRecordingMaxDurationReached(): Promise<void> {
    if (!this.isRecording || this.isMaxDurationStopInProgress) return;
    this.isMaxDurationStopInProgress = true;
    try {
      this.clearRecordingTimers();
      this.recordingTime = '01:00';
      this.cdr.markForCheck();
      await this.stopRecordingAndSave({
        cappedAtLimit: true,
        notifyOnSave: true,
        saveMessage: 'Recording stopped at 60 seconds.',
      });
    } finally {
      this.isMaxDurationStopInProgress = false;
    }
  }

  private async stopRecordingAndSave(options?: {
    cappedAtLimit?: boolean;
    notifyOnSave?: boolean;
    saveMessage?: string;
  }): Promise<void> {
    if (!this.isRecording) return;

    try {
      this.clearRecordingTimers();

      const url = await this.mediaService.stopRecording();
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';

      const measured = await measureFlashcardAudioDuration(url);
      const elapsed = (Date.now() - this.recordingStartTime) / 1000;
      let finalDuration = measured ?? elapsed;

      if (!url?.trim() || finalDuration < 0.3) {
        await this.confirmService.notify('No audio was captured. Try again.', 'Recording empty');
        return;
      }

      if (options?.cappedAtLimit) {
        finalDuration = this.maxSeconds;
      } else if (finalDuration > this.maxSeconds + 0.05) {
        await this.confirmService.notify('Keep audio at 60 seconds or less.', 'Audio too long');
        return;
      } else {
        finalDuration = Math.min(finalDuration, this.maxSeconds);
      }

      this.setAudio(url);
      this.setDuration(finalDuration);
      this.cdr.markForCheck();
      if (options?.notifyOnSave !== false) {
        await this.confirmService.notify(
          options?.saveMessage ?? 'Recording saved.',
          options?.cappedAtLimit ? '60-second limit' : 'Saved'
        );
      }
    } catch (e) {
      console.error('stopRecordingAndSave', e);
      this.isRecording = false;
      this.recordingTime = '00:00';
      await this.confirmService.notify('Could not save recording. Try again.', "Couldn't save");
      this.cdr.markForCheck();
    }
  }

  private clearRecordingTimers(): void {
    if (this.recordingInterval) {
      clearInterval(this.recordingInterval);
      this.recordingInterval = null;
    }
    if (this.recordingMaxTimeout) {
      clearTimeout(this.recordingMaxTimeout);
      this.recordingMaxTimeout = null;
    }
  }

  private async cancelRecording(): Promise<void> {
    try {
      this.clearRecordingTimers();
      if (this.mediaService.isCurrentlyRecording()) {
        await this.mediaService.stopRecording();
      }
    } catch (e) {
      console.warn('cancelRecording', e);
    } finally {
      this.isRecording = false;
      this.recordingApproachingLimit = false;
      this.recordingTime = '00:00';
      this.cdr.markForCheck();
    }
  }

  /** Wait until existing saved audio is decoded (fixes preview on open edit). */
  private waitPreviewReady(el: HTMLAudioElement, timeoutMs = 4500): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        el.removeEventListener('canplay', onReady);
        el.removeEventListener('loadeddata', onReady);
        el.removeEventListener('error', onError);
        window.clearTimeout(timer);
        resolve(ok);
      };
      const onReady = () => finish(!el.error);
      const onError = () => finish(false);
      if (el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && !el.error) {
        resolve(true);
        return;
      }
      el.addEventListener('canplay', onReady, { once: true });
      el.addEventListener('loadeddata', onReady, { once: true });
      el.addEventListener('error', onError, { once: true });
      const timer = window.setTimeout(() => {
        const dur = Number(this.duration || el.duration || 0);
        finish(!!el.src && dur > 0 && !el.error);
      }, timeoutMs);
      try {
        el.load();
      } catch {
        finish(false);
      }
    });
  }

  private stopPreview(): void {
    this.previewSeq++;
    if (this.previewAudio) {
      try {
        this.previewAudio.pause();
        this.previewAudio.currentTime = 0;
        this.previewAudio.removeAttribute('src');
        this.previewAudio.load();
      } catch {
        /* noop */
      }
      this.previewAudio = null;
    }
    revokeFlashcardAudioBlobUrl(this.resolvedPreviewUrl);
    this.resolvedPreviewUrl = null;
    this.isPlayingPreview = false;
    this.previewCurrentTime = 0;
    this.cdr.markForCheck();
  }

}
