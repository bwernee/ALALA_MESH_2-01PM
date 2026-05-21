import { ModalController } from '@ionic/angular';

/** True when an Ionic overlay is open — do not tear down backdrops/modals in that state. */
export function hasActiveIonicOverlay(): boolean {
  return !!(
    document.querySelector('ion-modal.show-modal') ||
    document.querySelector('ion-loading') ||
    document.querySelector('ion-alert') ||
    document.querySelector('ion-action-sheet')
  );
}

/**
 * Clears stuck Ionic overlays/backdrops that can block touches after inline overlay close (Android WebView).
 * Never runs while a modal, alert, loading, or action sheet is presenting (avoids crashes).
 */
export async function releaseStuckModalLayers(
  modalCtrl?: ModalController,
  opts?: { dismissOrphanBackdrops?: boolean; force?: boolean }
): Promise<void> {
  const stripOrphans = opts?.dismissOrphanBackdrops !== false;
  if (!stripOrphans) return;

  if (!opts?.force && hasActiveIonicOverlay()) {
    return;
  }

  try {
    const top = await modalCtrl?.getTop();
    if (top) return;
  } catch {
    /* ignore */
  }

  if (!opts?.force && hasActiveIonicOverlay()) {
    return;
  }

  document.body.classList.remove('alala-modal-open', 'modal-open', 'overlay-hidden');
  document.body.style.removeProperty('overflow');
  document.body.style.removeProperty('touch-action');
  document.body.style.removeProperty('pointer-events');

  document.querySelectorAll('ion-backdrop').forEach((el) => {
    try {
      el.classList.add('backdrop-hide');
      el.remove();
    } catch {
      /* ignore */
    }
  });

  // Do not remove ion-modal nodes: page templates (e.g. Patients notifications) stay in the DOM
  // with [isOpen] bindings. Removing them breaks open-on-tap permanently on Android WebView.
}
