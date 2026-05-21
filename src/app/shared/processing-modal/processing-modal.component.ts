import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IonicModule } from '@ionic/angular';

@Component({
  selector: 'app-processing-modal',
  standalone: true,
  imports: [CommonModule, IonicModule],
  templateUrl: './processing-modal.component.html',
  styleUrls: ['./processing-modal.component.scss']
})
export class ProcessingModalComponent {
  @Input() title = 'Please wait';
  @Input() message = 'Processing…';
}
