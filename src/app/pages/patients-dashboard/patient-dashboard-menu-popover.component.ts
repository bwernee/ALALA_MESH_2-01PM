import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonicModule, PopoverController } from '@ionic/angular';

export type PatientDashboardMenuAction =
  | 'edit'
  | 'deletePatientAccount'
  | 'invite'
  | 'removeAccess'
  | 'upload'
  | 'camera'
  | 'gallery'
  | 'removePhoto'
  | 'cancel';

@Component({
  selector: 'app-patient-dashboard-menu-popover',
  standalone: true,
  imports: [CommonModule, IonicModule],
  template: `
    <ion-list lines="none" class="patient-dash-menu-list">
      <ng-container *ngIf="variant === 'row'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('edit')">Edit</ion-item>
        <ion-item *ngIf="showInviteTrustedMember" button detail="false" class="patient-dash-menu-list__pill" (click)="pick('invite')">
          Invite trusted family
        </ion-item>
        <ion-item
          *ngIf="showRemoveTrustedAccess"
          button
          detail="false"
          class="patient-dash-menu-list__pill patient-dash-menu-list__danger"
          (click)="pick('removeAccess')">
          Remove access
        </ion-item>
        <ion-item
          *ngIf="showDeletePatientAccount"
          button
          detail="false"
          class="patient-dash-menu-list__pill patient-dash-menu-list__danger"
          (click)="pick('deletePatientAccount')">
          Delete patient account
        </ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill patient-dash-menu-list__muted" (click)="pick('cancel')">Cancel</ion-item>
      </ng-container>
      <ng-container *ngIf="variant === 'profile'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('edit')">Edit patient info</ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill patient-dash-menu-list__muted" (click)="pick('cancel')">Cancel</ion-item>
      </ng-container>
      <ng-container *ngIf="variant === 'account'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('edit')">Edit profile</ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill patient-dash-menu-list__muted" (click)="pick('cancel')">Cancel</ion-item>
      </ng-container>
      <ng-container *ngIf="variant === 'photo'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('camera')">Use camera</ion-item>
        <ion-item *ngIf="!hasPhoto" button detail="false" class="patient-dash-menu-list__pill" (click)="pick('upload')">Upload photo</ion-item>
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('gallery')">Choose from gallery</ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill patient-dash-menu-list__muted" (click)="pick('cancel')">Cancel</ion-item>
      </ng-container>
      <ng-container *ngIf="variant === 'photoSimple'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('camera')">Take Photo</ion-item>
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('gallery')">Choose Photo</ion-item>
        <ion-item
          *ngIf="hasPhoto"
          button
          detail="false"
          class="patient-dash-menu-list__pill patient-dash-menu-list__danger"
          (click)="pick('removePhoto')">
          Remove photo
        </ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill patient-dash-menu-list__muted" (click)="pick('cancel')">Cancel</ion-item>
      </ng-container>
      <ng-container *ngIf="variant === 'photoPick'">
        <ion-item button detail="false" class="patient-dash-menu-list__pill" (click)="pick('camera')">Take Photo</ion-item>
        <ion-item button detail="false" lines="none" class="patient-dash-menu-list__pill" (click)="pick('gallery')">Choose Photo</ion-item>
      </ng-container>
    </ion-list>
  `,
  styles: [
    `
      .patient-dash-menu-list {
        margin: 0;
        padding: 0;
        background: transparent;
      }
      .patient-dash-menu-list ion-item {
        --background: transparent;
        --color: var(--app-text, #111827);
        --min-height: 40px;
        --border-radius: 0;
        --padding-start: 14px;
        --padding-end: 14px;
        margin: 0;
        font-family: 'Poppins', sans-serif;
        font-size: 13px;
        font-weight: 700;
      }
      .patient-dash-menu-list__danger {
        --color: #b91c1c !important;
      }
      .patient-dash-menu-list__muted {
        --color: var(--app-text, #111827) !important;
      }
    `
  ]
})
export class PatientDashboardMenuPopoverComponent {
  @Input() variant: 'row' | 'photo' | 'photoSimple' | 'photoPick' | 'profile' | 'account' = 'row';
  @Input() hasPhoto = false;
  @Input() showInviteTrustedMember = false;
  @Input() showDeletePatientAccount = false;
  @Input() showRemoveTrustedAccess = false;

  constructor(private popoverCtrl: PopoverController) {}

  pick(action: PatientDashboardMenuAction): void {
    if (action === 'cancel') {
      void this.popoverCtrl.dismiss();
      return;
    }
    void this.popoverCtrl.dismiss(action);
  }
}
