import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MemoryFlipSelectionPage } from './memory-flip-selection.page';

describe('MemoryFlipSelectionPage', () => {
  let component: MemoryFlipSelectionPage;
  let fixture: ComponentFixture<MemoryFlipSelectionPage>;

  beforeEach(() => {
    fixture = TestBed.createComponent(MemoryFlipSelectionPage);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
