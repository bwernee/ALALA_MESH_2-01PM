import { AlertController, ModalController } from '@ionic/angular';
import { releaseStuckModalLayers } from './modal-overlay.util';

/** Ionic alert dialogs — reliable when ion-modal / overlay stacks block ConfirmService. */
export async function appAlertNotice(
  alertCtrl: AlertController,
  message: string,
  header: string,
  modalCtrl?: ModalController
): Promise<void> {
  await releaseStuckModalLayers(modalCtrl);
  const alert = await alertCtrl.create({
    header,
    message,
    cssClass: 'alala-ion-alert',
    backdropDismiss: true,
    buttons: [{ text: 'OK', role: 'cancel' }],
  });
  await alert.present();
  await alert.onDidDismiss();
}

export async function appAlertConfirm(
  alertCtrl: AlertController,
  opts: {
    header: string;
    message: string;
    confirmText: string;
    cancelText?: string;
  },
  modalCtrl?: ModalController
): Promise<boolean> {
  await releaseStuckModalLayers(modalCtrl);
  let confirmed = false;
  const alert = await alertCtrl.create({
    header: opts.header,
    message: opts.message,
    cssClass: 'alala-ion-alert',
    backdropDismiss: true,
    buttons: [
      {
        text: opts.cancelText ?? 'Cancel',
        role: 'cancel',
        handler: () => {
          confirmed = false;
        },
      },
      {
        text: opts.confirmText,
        handler: () => {
          confirmed = true;
        },
      },
    ],
  });
  await alert.present();
  await alert.onDidDismiss();
  return confirmed;
}
