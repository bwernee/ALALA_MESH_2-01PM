import { Capacitor, registerPlugin } from '@capacitor/core';

export interface LocalAudioPickerResult {
  dataUrl: string;
  mimeType: string;
  fileName?: string;
}

export interface LocalAudioPickerPlugin {
  pickLocalAudio(): Promise<LocalAudioPickerResult>;
}

const LocalAudioPicker = registerPlugin<LocalAudioPickerPlugin>('LocalAudioPicker');

/** Android-only: device storage / music picker without Google Drive sheet. */
export async function pickLocalDeviceAudio(): Promise<LocalAudioPickerResult | null> {
  if (Capacitor.getPlatform() !== 'android') {
    return null;
  }
  try {
    return await LocalAudioPicker.pickLocalAudio();
  } catch (e) {
    const msg =
      typeof e === 'object' && e && 'message' in e
        ? String((e as { message?: string }).message || '')
        : '';
    if (/cancel/i.test(msg)) {
      throw new Error('CANCELLED');
    }
    console.warn('pickLocalDeviceAudio failed', e);
    return null;
  }
}
