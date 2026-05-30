import { Injectable } from '@angular/core';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { FilePicker } from '@capawesome/capacitor-file-picker';
import { VoiceRecorder } from '@jlnkern/capacitor-voice-recorder';
import { pickLocalDeviceAudio } from '../plugins/local-audio-picker';
import { normalizeFlashcardAudioDataUrl } from '../utils/flashcard-audio.util';

@Injectable({ providedIn: 'root' })
export class MediaService {
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: BlobPart[] = [];
  private isRecording = false;
  private stream: MediaStream | null = null;
  private webMime = 'audio/webm;codecs=opus';

  constructor() {}

  /** User picked “Upload” / file — any image from disk (web file dialog or native picker). */
  async pickAnyImageFile(): Promise<string | null> {
    if (!Capacitor.isNativePlatform()) {
      return this.pickImageViaHiddenInput();
    }
    try {
      return await this.pickImageWithNativeFilePicker();
    } catch (error) {
      console.error('Image file picker failed:', error);
      return null;
    }
  }

  /** Opens camera, returns a data URL for Firebase upload. */
  async takePhoto(): Promise<string> {
    try {
      const image = await Camera.getPhoto({
        quality: 85,
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Camera,
        allowEditing: false,
        correctOrientation: true,
        ...(Capacitor.isNativePlatform() ? { saveToGallery: true } : {})
      });
      const url = (image.dataUrl || '').trim();
      if (!url) throw new Error('No photo captured');
      return url;
    } catch (error) {
      if (this.isPickerCancelled(error)) {
        throw new Error('CANCELLED');
      }
      console.error('Camera photo failed:', error);
      const base =
        Capacitor.isNativePlatform()
          ? 'Could not use the camera. Allow camera access in Settings, or use Choose photo.'
          : 'Could not use the camera in this browser. Try Choose photo to upload an image.';
      throw new Error(base);
    }
  }

  /**
   * “Choose photo” — gallery / photo library on native; on web, standard file picker (any image file).
   */
  async chooseFromGallery(): Promise<string> {
    if (!Capacitor.isNativePlatform()) {
      const web = await this.pickImageViaHiddenInput();
      if (!web) throw new Error('CANCELLED');
      return web;
    }
    try {
      const image = await Camera.getPhoto({
        quality: 85,
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Photos,
        allowEditing: false,
        correctOrientation: true
      });
      const url = (image.dataUrl || '').trim();
      if (!url) throw new Error('CANCELLED');
      return url;
    } catch (error) {
      if (this.isPickerCancelled(error)) {
        throw new Error('CANCELLED');
      }
      console.warn('Photo library picker failed, trying files…', error);
      try {
        return await this.pickImageWithNativeFilePicker();
      } catch (fallbackErr) {
        if (this.isPickerCancelled(fallbackErr)) {
          throw new Error('CANCELLED');
        }
        console.error('Gallery selection failed:', fallbackErr);
        throw new Error('Could not select an image. Try Upload photo.');
      }
    }
  }

  private async pickImageWithNativeFilePicker(): Promise<string> {
    const result = await FilePicker.pickFiles({
      types: ['image/*']
    });
    if (!result.files?.length) throw new Error('CANCELLED');
    const f = result.files[0];

    if ((f as { blob?: Blob }).blob) {
      return await this.blobToDataUrl((f as { blob: Blob }).blob);
    }
    if ((f as { data?: string }).data) {
      const raw = (f as { data: string }).data;
      const mime = f.mimeType || 'image/jpeg';
      return raw.startsWith('data:') ? raw : `data:${mime};base64,${raw}`;
    }
    if (f.path) {
      const src = Capacitor.convertFileSrc(f.path);
      const res = await fetch(src);
      const blob = await res.blob();
      return this.blobToDataUrl(blob);
    }
    throw new Error('Unsupported image from picker');
  }

  /** Web / PWA: `<input type="file" accept="image/*">` so users can choose any image file. */
  private pickImageViaHiddenInput(): Promise<string | null> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';

      let settled = false;
      const finish = (v: string | null) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('focus', onRefocus, true);
        input.remove();
        resolve(v);
      };

      const onRefocus = () => {
        setTimeout(() => {
          if (!settled && (!input.files || input.files.length === 0)) {
            finish(null);
          }
        }, 500);
      };
      window.addEventListener('focus', onRefocus, true);

      input.onchange = () => {
        window.removeEventListener('focus', onRefocus, true);
        const file = input.files?.[0];
        if (!file) {
          finish(null);
          return;
        }
        const reader = new FileReader();
        reader.onload = () => finish(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => finish(null);
        reader.readAsDataURL(file);
      };

      input.click();
    });
  }

  
  async recordAudio(): Promise<void> {
  if (this.isRecording) throw new Error('Already recording');

  if (Capacitor.isNativePlatform()) {
    const perm = await VoiceRecorder.requestAudioRecordingPermission();
    if (!perm.value) throw new Error('Microphone permission denied');
    await VoiceRecorder.startRecording();       
    this.isRecording = true;
    return;                                     
  }

  
  const constraints: any = {
    audio: { 
      echoCancellation: { exact: true }, 
      noiseSuppression: { exact: true }, 
      autoGainControl: { exact: true }, 
      sampleRate: { ideal: 44100 }, 
      channelCount: { exact: 1 }, 
      
      googEchoCancellation: true, 
      googAutoGainControl: true, 
      googNoiseSuppression: true, 
      googHighpassFilter: true, 
      googTypingNoiseDetection: true, 
      googAudioMirroring: false 
    },
  };
  
  this.stream = await navigator.mediaDevices.getUserMedia(constraints);
  
  
  const audioTrack = this.stream.getAudioTracks()[0];
  const settings = audioTrack.getSettings();

  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  const supported = candidates.find((c) => (window as any).MediaRecorder?.isTypeSupported?.(c));
  this.webMime = supported ?? 'audio/webm';

  this.mediaRecorder = new MediaRecorder(this.stream, { 
    mimeType: this.webMime,
    audioBitsPerSecond: 128000 
  });
  this.audioChunks = [];

  
  await new Promise<void>((resolve, reject) => {
    const onStart = () => {
      this.mediaRecorder!.removeEventListener('start', onStart);
      this.isRecording = true;
      resolve();
    };
    const onError = (e: any) => {
      this.mediaRecorder?.removeEventListener('start', onStart);
      console.error('MediaRecorder error', e);
      this.cleanup();
      reject(e);
    };

    this.mediaRecorder!.addEventListener('start', onStart);
    this.mediaRecorder!.addEventListener('error', onError);

    this.mediaRecorder!.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.audioChunks.push(e.data);
    };

    try {
      this.mediaRecorder!.start(); 
    } catch (err) {
      onError(err);
    }
  });
}


  async stopRecording(): Promise<string> {
    if (!this.isRecording) throw new Error('Not currently recording');

    if (Capacitor.isNativePlatform()) {
      const result = await VoiceRecorder.stopRecording();
      this.isRecording = false;

      const b64 = result?.value?.recordDataBase64;
      const mime = result?.value?.mimeType || 'audio/aac';
      if (!b64) throw new Error('No audio captured');

      
      const dataUrl = `data:${mime};base64,${b64}`;

      
      try {
        const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : 'aac';
        await Filesystem.writeFile({
          path: `voice_recording_${Date.now()}.${ext}`,
          data: b64,
          directory: Directory.Data,
        });
      } catch {  }

      return dataUrl;
    }

    
    const dataUrl = await new Promise<string>((resolve, reject) => {
      if (!this.mediaRecorder) {
        this.cleanup();
        return reject(new Error('No active recorder'));
      }

      this.mediaRecorder.onstop = async () => {
        try {
          if (!this.audioChunks.length) throw new Error('No audio data recorded');
          const mime = this.webMime.includes('ogg') ? 'audio/ogg' : 'audio/webm';
          const blob = new Blob(this.audioChunks, { type: mime });

          
          const reader = new FileReader();
          reader.onload = () => {
            const result = reader.result as string;
            this.cleanup();
            resolve(result);
          };
          reader.onerror = (err) => {
            this.cleanup();
            reject(err);
          };
          reader.readAsDataURL(blob);
        } catch (err) {
          this.cleanup();
          reject(err);
        }
      };

      this.mediaRecorder!.stop();
    });

    return dataUrl;
  }

  isCurrentlyRecording(): boolean {
    return this.isRecording;
  }

  
  async pickAudioFile(): Promise<{ url: string; base64?: string; mimeType: string; fileName?: string }> {
    if (!Capacitor.isNativePlatform()) {
      const dataUrl = await this.pickAudioViaHiddenInput();
      if (!dataUrl) {
        throw new Error('CANCELLED');
      }
      const url = normalizeFlashcardAudioDataUrl(dataUrl);
      return {
        url,
        base64: url,
        mimeType: this.mimeFromDataUrl(url) || 'audio/mpeg',
      };
    }

    // Android: native Files picker first (Downloads/Music), then WebView file input.
    if (Capacitor.getPlatform() === 'android') {
      try {
        const local = await pickLocalDeviceAudio();
        if (local?.dataUrl) {
          const url = normalizeFlashcardAudioDataUrl(local.dataUrl, local.fileName);
          return {
            url,
            base64: url,
            mimeType: this.mimeFromDataUrl(url) || local.mimeType || 'audio/mpeg',
            fileName: local.fileName,
          };
        }
      } catch (e) {
        if (this.isPickerCancelled(e)) {
          throw new Error('CANCELLED');
        }
        console.warn('pickLocalDeviceAudio failed', e);
      }

      const fromInput = await this.pickAudioViaHiddenInput();
      if (fromInput) {
        const url = normalizeFlashcardAudioDataUrl(fromInput);
        return {
          url,
          base64: url,
          mimeType: this.mimeFromDataUrl(url) || 'audio/mpeg',
        };
      }

      throw new Error('CANCELLED');
    }

    // iOS: WebView file picker (On My iPhone / Files).
    const fromInput = await this.pickAudioViaHiddenInput();
    if (!fromInput) {
      throw new Error('CANCELLED');
    }
    const url = normalizeFlashcardAudioDataUrl(fromInput);
    return {
      url,
      base64: url,
      mimeType: this.mimeFromDataUrl(url) || 'audio/mpeg',
    };
  }

  /** Web / PWA: file input for audio upload (matches image pick pattern). */
  private pickAudioViaHiddenInput(): Promise<string | null> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept =
        'audio/*,video/*,.mp3,.m4a,.mp4,.aac,.wav,.ogg,.webm,application/octet-stream';

      let settled = false;
      const finish = (v: string | null) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('focus', onRefocus, true);
        input.remove();
        resolve(v);
      };

      const onRefocus = () => {
        window.setTimeout(() => {
          if (!settled && (!input.files || input.files.length === 0)) {
            finish(null);
          }
        }, 500);
      };
      window.addEventListener('focus', onRefocus, true);

      input.onchange = () => {
        window.removeEventListener('focus', onRefocus, true);
        const file = input.files?.[0];
        if (!file) {
          finish(null);
          return;
        }
        const reader = new FileReader();
        reader.onload = () => finish(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => finish(null);
        reader.readAsDataURL(file);
      };

      input.click();
    });
  }

  private mimeFromDataUrl(dataUrl: string): string | null {
    const m = /^data:([^;]+)/.exec(dataUrl);
    return m?.[1] || null;
  }

  
  /** Native upload picker — system file chooser for videos (ACTION_GET_CONTENT video/*). */
  async pickVideoForUpload(maxSeconds = 60): Promise<File> {
    if (!Capacitor.isNativePlatform()) {
      throw new Error('WEB_UPLOAD_INPUT');
    }
    try {
      try {
        await FilePicker.requestPermissions();
      } catch {
        /* optional on some API levels */
      }
      const result = await FilePicker.pickFiles({
        types: ['video/*'],
        limit: 1
      });
      if (!result.files?.length) {
        throw new Error('CANCELLED');
      }
      const picked = result.files[0];
      this.assertValidNativePickedVideo(picked, maxSeconds);
      return await this.pickedVideoToFile(picked);
    } catch (error) {
      if (this.isPickerCancelled(error)) {
        throw new Error('CANCELLED');
      }
      console.error('Native video upload pick failed:', error);
      if (error instanceof Error && /fetch/i.test(error.message)) {
        throw new Error('Could not read the selected video. Please try another file.');
      }
      throw error;
    }
  }

  /** Validate picked video metadata before reading the full file (duration limit, type, size). */
  private assertValidNativePickedVideo(
    picked: { mimeType?: string; name?: string; size?: number; duration?: number },
    maxSeconds: number
  ): void {
    if (picked.size != null && picked.size <= 0) {
      throw new Error('Selected video file is empty');
    }
    const mime = String(picked.mimeType ?? '').trim();
    const name = String(picked.name ?? 'video.mp4').trim();
    if (!this.isVideoMimeOrName(mime, name)) {
      throw new Error('Please choose a valid video file.');
    }
    const dur = picked.duration;
    if (dur != null && Number.isFinite(dur) && dur > maxSeconds + 0.05) {
      throw new Error('VIDEO_TOO_LONG');
    }
  }

  private isVideoMimeOrName(mime: string, name: string): boolean {
    const type = mime.toLowerCase();
    const n = name.toLowerCase();
    if (type.startsWith('video/')) return true;
    if (/\.(mp4|mov|3gp|3gpp|mkv|webm|m4v)$/i.test(n)) return true;
    if (type === 'application/octet-stream' && n.length > 0) return true;
    return !type && /\.(mp4|mov|3gp|3gpp|mkv|webm|m4v)$/i.test(n);
  }

  /** Opens the system camera app for video recording (Android / iOS WebView). */
  async recordVideoWithDeviceCamera(_maxSeconds = 60): Promise<File> {
    if (!Capacitor.isNativePlatform()) {
      throw new Error('WEB_CAMERA_INPUT');
    }
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'video/mp4,video/*';
      input.setAttribute('capture', 'camcorder');
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      input.style.opacity = '0';
      document.body.appendChild(input);

      let settled = false;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        try {
          document.body.removeChild(input);
        } catch {
          /* ignore */
        }
        cb();
      };

      input.addEventListener(
        'change',
        () => {
          const file = input.files?.[0];
          if (!file) {
            finish(() => reject(new Error('CANCELLED')));
            return;
          }
          finish(() => resolve(file));
        },
        { once: true }
      );

      try {
        input.click();
      } catch (err) {
        finish(() => reject(err));
      }
    });
  }

  private async pickedVideoToFile(f: unknown): Promise<File> {
    if (!f || typeof f !== 'object') {
      throw new Error('Invalid video file selected');
    }
    const pick = f as {
      blob?: Blob;
      data?: string;
      mimeType?: unknown;
      mime?: unknown;
      name?: unknown;
      fileName?: unknown;
      path?: unknown;
    };
    const mime = String(pick.mimeType ?? pick.mime ?? 'video/mp4');
    const name = String(pick.name ?? pick.fileName ?? 'video.mp4');
    const path = pick.path != null ? String(pick.path).trim() : '';

    if (!this.isVideoMimeOrName(mime, name)) {
      throw new Error('Please choose a valid video file.');
    }
    if (!path && !(pick.blob instanceof Blob) && !pick.data) {
      throw new Error('Invalid video file path');
    }

    if (pick.blob instanceof Blob) {
      return new File([pick.blob], name, { type: mime || pick.blob.type || 'video/mp4' });
    }
    if (pick.data) {
      const raw = String(pick.data);
      const dataUrl = raw.startsWith('data:') ? raw : `data:${mime};base64,${raw}`;
      const blob = await this.dataUrlToBlob(dataUrl);
      return new File([blob], name, { type: mime || blob.type || 'video/mp4' });
    }
    if (path) {
      const size =
        typeof (pick as { size?: number }).size === 'number'
          ? (pick as { size?: number }).size
          : undefined;
      const blob = await this.readNativeVideoBlob(path, name, mime, size);
      if (!blob || blob.size <= 0) {
        throw new Error('Selected video file is empty');
      }
      const outMime =
        mime && mime !== 'application/octet-stream'
          ? mime
          : blob.type && blob.type !== 'application/octet-stream'
            ? blob.type
            : 'video/mp4';
      return new File([blob], name, { type: outMime });
    }
    throw new Error('Unsupported video from picker');
  }

  /**
   * Read an uploaded/picked video on native. Android often returns content:// — WebView fetch fails;
   * copy into app cache via native ContentResolver, then read from cache.
   */
  private async readNativeVideoBlob(
    path: string,
    fileName: string,
    mime: string,
    fileSize?: number
  ): Promise<Blob> {
    const raw = String(path).trim();
    if (!raw) {
      throw new Error('Invalid video file path');
    }

    const needsCacheCopy =
      raw.startsWith('content://') || Capacitor.getPlatform() === 'android';

    if (needsCacheCopy) {
      try {
        const blob = await this.readNativeVideoViaCacheCopy(raw, fileName, mime);
        if (blob.size > 0) return blob;
      } catch (err) {
        console.warn('Gallery video cache copy read failed:', err);
      }
    }

    try {
      const blob = await this.fetchPathAsBlob(raw);
      if (blob.size > 0) return blob;
    } catch (err) {
      console.warn('Uploaded video direct fetch failed:', err);
    }

    if (!needsCacheCopy) {
      try {
        const blob = await this.readNativeVideoViaCacheCopy(raw, fileName, mime);
        if (blob.size > 0) return blob;
      } catch (err) {
        console.warn('Uploaded video cache copy fallback failed:', err);
      }
    }

    const maxFilesystemBytes = 25 * 1024 * 1024;
    if (fileSize != null && fileSize > 0 && fileSize <= maxFilesystemBytes) {
      try {
        const blob = await this.readNativeVideoViaCacheCopy(raw, fileName, mime, true);
        if (blob.size > 0) return blob;
      } catch (err) {
        console.warn('Uploaded video Filesystem read failed:', err);
      }
    }

    throw new Error('Could not read the selected video. Please try another file.');
  }

  /** Copy content:// (or file) into cache, then load as Blob for upload/preview. */
  private async readNativeVideoViaCacheCopy(
    sourcePath: string,
    fileName: string,
    mime: string,
    forceFilesystemRead = false
  ): Promise<Blob> {
    const safe = (fileName || 'video.mp4').replace(/[^\w.\-]+/g, '_').slice(0, 80);
    const cacheRel = `video_picks/pick_${Date.now()}_${safe}`;

    try {
      await Filesystem.mkdir({
        path: 'video_picks',
        directory: Directory.Cache,
        recursive: true
      });
    } catch {
      /* directory may already exist */
    }

    const { uri: destUri } = await Filesystem.getUri({
      path: cacheRel,
      directory: Directory.Cache
    });

    const copyTargets = [destUri];
    if (destUri.startsWith('file://')) {
      copyTargets.push(destUri.replace(/^file:\/\//, ''));
    }

    let copied = false;
    let lastCopyErr: unknown;
    for (const to of copyTargets) {
      try {
        await FilePicker.copyFile({ from: sourcePath, to, overwrite: true });
        copied = true;
        break;
      } catch (err) {
        lastCopyErr = err;
      }
    }
    if (!copied) {
      throw lastCopyErr instanceof Error
        ? lastCopyErr
        : new Error('Could not copy the selected video');
    }

    if (forceFilesystemRead) {
      const read = await Filesystem.readFile({ path: cacheRel, directory: Directory.Cache });
      return this.base64StringToBlob(String(read.data), mime);
    }

    try {
      const { uri } = await Filesystem.getUri({ path: cacheRel, directory: Directory.Cache });
      const webSrc = Capacitor.convertFileSrc(uri);
      const res = await fetch(webSrc);
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) return blob;
      }
    } catch (err) {
      console.warn('fetch cache video failed:', err);
    }

    const read = await Filesystem.readFile({ path: cacheRel, directory: Directory.Cache });
    const blob = this.base64StringToBlob(String(read.data), mime);
    if (blob.size <= 0) {
      throw new Error('Selected video file is empty');
    }
    return blob;
  }

  private async fetchPathAsBlob(path: string): Promise<Blob> {
    const raw = String(path).trim();
    const candidates: string[] = [];
    if (raw.startsWith('content://') || raw.startsWith('http://') || raw.startsWith('https://')) {
      candidates.push(raw);
    } else if (raw.startsWith('file://')) {
      candidates.push(raw, Capacitor.convertFileSrc(raw));
    } else {
      candidates.push(Capacitor.convertFileSrc(raw), `file://${raw.replace(/^\/+/, '')}`);
    }

    let lastError: unknown;
    for (const url of candidates) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const blob = await res.blob();
        if (blob.size > 0) return blob;
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Could not read the selected video file');
  }

  private base64StringToBlob(b64: string, mime: string): Blob {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime || 'video/mp4' });
  }

  private pickerErrorMessage(error: unknown): string {
    if (error == null) return '';
    if (typeof error === 'string') return error.toLowerCase();
    const msg = (error as { message?: unknown })?.message;
    if (typeof msg === 'string') return msg.toLowerCase();
    return String(error).toLowerCase();
  }

  private isPickerCancelled(error: unknown): boolean {
    const msg = this.pickerErrorMessage(error);
    return msg.includes('cancel') || msg.includes('canceled');
  }

  async pickVideoFile(): Promise<{ url: string; base64?: string; mimeType: string; fileName?: string }> {
    try {
      const result = await FilePicker.pickFiles({ 
        types: ['video/*']
      });
      
      if (!result.files?.length) {
        throw new Error('No video selected');
      }
      
      const f = result.files[0];

      
      if ((f as any).blob) {
        const blob: Blob = (f as any).blob;
        const base64 = await this.blobToDataUrl(blob);
        
        return { 
          url: base64, 
          base64, 
          mimeType: f.mimeType || blob.type || 'video/mp4', 
          fileName: f.name 
        };
      }

      
      if ((f as any).data) {
        const dataUrl = (f as any).data.startsWith('data:')
          ? (f as any).data
          : `data:${f.mimeType || 'video/mp4'};base64,${(f as any).data}`;
        return { 
          url: dataUrl, 
          base64: dataUrl, 
          mimeType: f.mimeType || 'video/mp4', 
          fileName: f.name 
        };
      }

      
      if (f.path) {
        const webviewUrl = Capacitor.convertFileSrc(f.path);
        return { 
          url: webviewUrl, 
          mimeType: f.mimeType || 'video/mp4', 
          fileName: f.name 
        };
      }

      console.error('Unsupported video file payload:', f);
      throw new Error('Unsupported video file payload from picker');
    } catch (error) {
      console.error('Video file picker error:', error);
      throw error;
    }
  }

  
  private cleanup() {
    this.isRecording = false;
    this.audioChunks = [];
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.mediaRecorder = null;
  }

  private blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  private async dataUrlToBlob(dataUrl: string): Promise<Blob> {
    const res = await fetch(dataUrl);
    return await res.blob();
  }

  isUserCancelledMediaError(error: unknown): boolean {
    if (error == null) return true;
    const msg =
      typeof error === 'string'
        ? error.toLowerCase()
        : typeof (error as Error)?.message === 'string'
          ? (error as Error).message.toLowerCase()
          : '';
    return (
      msg === 'cancelled' ||
      msg.includes('cancel') ||
      msg.includes('dismiss') ||
      msg.includes('no audio selected')
    );
  }
}
