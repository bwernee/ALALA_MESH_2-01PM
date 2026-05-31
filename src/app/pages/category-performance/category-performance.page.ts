import { Component, OnInit } from '@angular/core';
import { FirebaseService } from '../../services/firebase.service';
import {
  buildGameCategoryStatsRows,
  emptyCategoryStatsRows,
} from '../../utils/game-category-stats';
import { Location } from '@angular/common';

@Component({
  selector: 'app-category-performance',
  templateUrl: './category-performance.page.html',
  styleUrls: ['./category-performance.page.scss'],
  standalone: false
})
export class CategoryPerformancePage implements OnInit {
  isLoading = true;
  categoryStats: any[] = emptyCategoryStatsRows();

  isMemoryRecallCategory(category: { name: string }): boolean {
    return category.name === 'Quick recall' || category.name === 'Personal recall';
  }

  isMemoryFlipCategory(category: { name: string }): boolean {
    return category.name === 'Classic' || category.name === 'My photos';
  }

  isSilhouettesCategory(category: { name: string }): boolean {
    return category.name === 'Guess the Silhouettes';
  }

  isFlashcardCategory(category: { name: string }): boolean {
    return (
      category.name === 'People' ||
      category.name === 'Places' ||
      category.name === 'Objects' ||
      category.name === 'Category Match'
    );
  }

  constructor(
    private firebaseService: FirebaseService,
    private location: Location
  ) {}

  async ngOnInit() {
    // Render immediately; load data in background.
    void this.loadCategoryStats();
  }

  async loadCategoryStats() {
    this.isLoading = true;
    try {
      const sessions = await this.firebaseService.getUserGameSessions();
      this.calculateCategoryStats(sessions);
    } catch (error) {
      console.error('Error loading category stats:', error);
      
      const uid = localStorage.getItem('userId');
      const key = uid ? `gameSessions:${uid}` : 'gameSessions';
      const sessionsData = localStorage.getItem(key);
      if (sessionsData) {
        const sessions = JSON.parse(sessionsData);
        this.calculateCategoryStats(sessions);
      }
    } finally {
      this.isLoading = false;
    }
  }

  calculateCategoryStats(sessions: any[]) {
    this.categoryStats = buildGameCategoryStatsRows(sessions);
  }

  formatSeconds(seconds: number, decimals: number = 1): string {
    const s = Number(seconds);
    const safe = Number.isFinite(s) ? Math.max(0, s) : 0;
    return `${safe.toFixed(decimals)}s`;
  }

  goBack() {
    this.location.back();
  }
}

