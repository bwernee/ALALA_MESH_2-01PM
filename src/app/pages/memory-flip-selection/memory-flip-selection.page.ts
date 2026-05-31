import { Component } from '@angular/core';
import { Router } from '@angular/router';

@Component({
  selector: 'app-memory-flip-selection',
  templateUrl: './memory-flip-selection.page.html',
  styleUrls: ['./memory-flip-selection.page.scss'],
  standalone: false,
})
export class MemoryFlipSelectionPage  {
  constructor(private router: Router) { }

  goBack(): void {
    void this.router.navigate(['/brain-games']);
  }

  openQuick(): void {
    void this.router.navigate(['/memory-flip-play'], {
      queryParams: {mode: 'quick'},
    });
    
  }
  openPersonal(): void {
    void this.router.navigate(['/memory-recall-personal'], {
      queryParams: { game: 'memory-flip' },
    });
  }
}

