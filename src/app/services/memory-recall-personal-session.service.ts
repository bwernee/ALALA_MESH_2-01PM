import { Injectable } from '@angular/core';
import { buildMemoryRecallLabelBySrc, normalizeMemoryRecallSrc } from '../utils/memory-recall-picture-labels.util';

export interface PersonalRecallGameSource {
  src: string;
  label: string;
}

/**
 * Holds the caregiver’s chosen personal photos for the next Personal Recall game.
 * Cleared when leaving the game back to Brain Games.
 */
@Injectable({ providedIn: 'root' })
export class MemoryRecallPersonalSessionService {
  private sources: PersonalRecallGameSource[] | null = null;

  setPersonalGameSources(entries: PersonalRecallGameSource[]): void {
    this.sources =
      entries?.length ?
        entries
          .filter((e) => (e?.src || '').trim())
          .map((e) => ({
            src: e.src.trim(),
            label: (e.label || '').trim() || 'Photo',
          }))
      : null;
  }

  getPersonalGameSources(): string[] | null {
    if (!this.sources?.length) return null;
    return this.sources.map((s) => s.src);
  }

  getPersonalLabelsBySrc(): Map<string, string> {
    return buildMemoryRecallLabelBySrc(this.sources || []);
  }

  labelForSrc(src: string): string | null {
    const key = normalizeMemoryRecallSrc(src);
    for (const s of this.sources || []) {
      if (normalizeMemoryRecallSrc(s.src) === key || s.src === src) {
        return (s.label || '').trim() || null;
      }
    }
    return null;
  }

  clear(): void {
    this.sources = null;
  }
}
