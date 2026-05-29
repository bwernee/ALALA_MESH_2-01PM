import { LoadingController } from '@ionic/angular';

/**
 * Modal-style busy overlay (ion-loading with `alala-app-loading`).
 * Use instead of inline button spinners for save/delete flows.
 */
export async function withDeletingSpinner<T>(
  loadingCtrl: LoadingController,
  work: () => Promise<T>,
  message = 'Deleting…'
): Promise<T> {
  return withBusyOverlay(loadingCtrl, work, message);
}

export async function withSavingSpinner<T>(
  loadingCtrl: LoadingController,
  work: () => Promise<T>,
  message = 'Saving…'
): Promise<T> {
  return withBusyOverlay(loadingCtrl, work, message);
}

async function withBusyOverlay<T>(
  loadingCtrl: LoadingController,
  work: () => Promise<T>,
  message: string
): Promise<T> {
  const loading = await loadingCtrl.create({
    message,
    spinner: 'crescent',
    cssClass: 'alala-app-loading',
    backdropDismiss: false,
  });
  await loading.present();
  try {
    return await work();
  } finally {
    try {
      await loading.dismiss();
    } catch {
      /* ignore */
    }
  }
}
