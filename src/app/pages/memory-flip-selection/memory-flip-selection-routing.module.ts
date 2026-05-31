import { NgModule } from '@angular/core';
import { Routes, RouterModule } from '@angular/router';
import { MemoryFlipSelectionPage } from './memory-flip-selection.page';

const routes: Routes = [
  {
    path: '',
    component: MemoryFlipSelectionPage,
  },
];

@NgModule({
  imports: [RouterModule.forChild(routes)],
  exports: [RouterModule],
})
export class MemoryFlipSelectionPageRoutingModule {}
