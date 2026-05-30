import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule } from '@ionic/angular';

import { GlobalHeaderComponent } from './global-header/global-header.component';
import { ConfirmModalComponent } from './confirm-modal/confirm-modal.component';
import { PasswordEntryModalComponent } from './password-entry-modal/password-entry-modal.component';
import { FlashcardEditPhotoSectionComponent } from './flashcard-edit-photo-section/flashcard-edit-photo-section.component';
import { FlashcardEditAudioSectionComponent } from './flashcard-edit-audio-section/flashcard-edit-audio-section.component';

@NgModule({
  imports: [
    CommonModule,
    FormsModule,
    IonicModule,
    GlobalHeaderComponent,
    ConfirmModalComponent,
    FlashcardEditPhotoSectionComponent,
    FlashcardEditAudioSectionComponent,
  ],
  declarations: [PasswordEntryModalComponent],
  exports: [
    GlobalHeaderComponent,
    ConfirmModalComponent,
    PasswordEntryModalComponent,
    FlashcardEditPhotoSectionComponent,
    FlashcardEditAudioSectionComponent,
  ],
})
export class SharedModule {}
