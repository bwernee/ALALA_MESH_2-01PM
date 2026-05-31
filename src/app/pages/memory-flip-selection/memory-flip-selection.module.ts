import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule } from '@ionic/angular';
import { RouterModule } from '@angular/router';

import { MemoryFlipSelectionPageRoutingModule } from './memory-flip-selection-routing.module';
import { SharedModule } from '../../shared/shared.module';
import { MemoryFlipSelectionPage } from './memory-flip-selection.page';

@NgModule({
  imports: [
    CommonModule,
    FormsModule,
    IonicModule,
    RouterModule,
    SharedModule,
    MemoryFlipSelectionPageRoutingModule,
  ],
  declarations: [MemoryFlipSelectionPage],
})
export class MemoryFlipSelectionPageModule {}