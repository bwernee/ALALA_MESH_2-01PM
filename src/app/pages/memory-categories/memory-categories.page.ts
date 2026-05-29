import { Component, OnInit, OnDestroy } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController, LoadingController } from '@ionic/angular';
import { withDeletingSpinner, withSavingSpinner } from '../../utils/delete-loading.util';
import { FirebaseService } from '../../services/firebase.service';
import { Location } from '@angular/common';
import type { Unsubscribe } from '@firebase/firestore';
import { ConfirmService } from '../../services/confirm.service';
import { PatientModeService } from '../../services/patient-mode.service';
import {
  getPatientCategoriesStorageKey,
  removeCategoryCardsFromStorage,
  writePatientCategoriesToStorage,
} from '../../utils/patient-categories.util';
import {
  categoryNameValidationToast,
  validateCustomCategoryName,
} from '../../utils/category-name-validation.util';

type UUID = string;

interface UserCategory {
  id: UUID;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
}

@Component({
  selector: 'app-memory-categories',
  templateUrl: './memory-categories.page.html',
  styleUrls: ['./memory-categories.page.scss'],
  standalone: false
})
export class MemoryCategoriesPage implements OnInit, OnDestroy {
  isLoadingCategories = true;
  isPatientMode = false;
  private patientModeChangedListener?: (e: Event) => void;
  private patientScopeListener?: (e: Event) => void;
  private categoriesUpdatedListener?: (e: Event) => void;
  userCategories: UserCategory[] = [];
  
  // Add category modal
  showAddCategoryModal = false;
  saveCategoryBusy = false;
  newCategoryName = '';
  newCategoryDescription = '';

  openCategoryMenuId: string | null = null;
  showEditCategoryModal = false;
  editingCategory: UserCategory | null = null;
  editCategoryName = '';
  editCategoryDescription = '';

  constructor(
    private router: Router,
    private alertCtrl: AlertController,
    private firebaseService: FirebaseService,
    private confirmService: ConfirmService,
    private loadingCtrl: LoadingController,
    private location: Location,
    private patientMode: PatientModeService
  ) {}

  async ngOnInit() {
    this.syncPatientMode();
    this.patientModeChangedListener = (e: Event) => {
      this.isPatientMode = !!(e as CustomEvent<boolean>).detail;
    };
    window.addEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);

    this.patientScopeListener = () => {
      void this.loadCategories();
    };
    window.addEventListener('patient-scope-changed', this.patientScopeListener as EventListener);

    this.categoriesUpdatedListener = () => {
      void this.loadCategories();
    };
    window.addEventListener('categories-updated', this.categoriesUpdatedListener as EventListener);

    await this.loadCategories();
  }

  async ionViewWillEnter() {
    await this.loadCategories();
  }

  ngOnDestroy(): void {
    if (this.patientModeChangedListener) {
      window.removeEventListener('patientMode-changed', this.patientModeChangedListener as EventListener);
    }
    if (this.patientScopeListener) {
      window.removeEventListener('patient-scope-changed', this.patientScopeListener as EventListener);
    }
    if (this.categoriesUpdatedListener) {
      window.removeEventListener('categories-updated', this.categoriesUpdatedListener as EventListener);
    }
  }

  
  onAddCategory() {
    this.newCategoryName = '';
    this.newCategoryDescription = '';
    this.showAddCategoryModal = true;
  }

  closeAddCategoryModal() {
    this.showAddCategoryModal = false;
    this.newCategoryName = '';
    this.newCategoryDescription = '';
  }

  async saveNewCategory() {
    if (this.saveCategoryBusy) return;

    const name = this.newCategoryName.trim();
    const description = this.newCategoryDescription.trim();

    const nameCheck = validateCustomCategoryName(name, this.userCategories);
    if (!nameCheck.ok) {
      const { title, message } = categoryNameValidationToast(nameCheck);
      await this.confirmService.notify(message, title);
      return;
    }

    const category: UserCategory = {
      id: this.uuid(),
      name,
      description: description || undefined,
      createdAt: Date.now(),
    };

    this.saveCategoryBusy = true;
    try {
      await this.firebaseService.saveCustomCategory(category);
      this.userCategories = [...this.userCategories.filter((c) => c.id !== category.id), category];
      this.persistCategories();
      window.dispatchEvent(new CustomEvent('categories-updated', { detail: this.userCategories }));
      this.closeAddCategoryModal();

      await this.confirmService.notify('Your category was added.', 'Saved');

      this.router.navigate(['/category', category.id], {
        state: { categoryName: category.name },
      });
    } catch (e) {
      console.warn('Failed to add category:', e);
      await this.confirmService.notify('Could not save this category. Please try again.', "Couldn't save");
    } finally {
      this.saveCategoryBusy = false;
    }
  }

  toggleCategoryMenu(cat: UserCategory, ev: Event): void {
    ev.stopPropagation();
    ev.preventDefault();
    this.openCategoryMenuId = this.openCategoryMenuId === cat.id ? null : cat.id;
  }

  closeCategoryMenu(): void {
    this.openCategoryMenuId = null;
  }

  async onEditCategory(cat: UserCategory, ev?: Event) {
    ev?.stopPropagation();
    ev?.preventDefault();
    this.closeCategoryMenu();

    this.editingCategory = cat;
    this.editCategoryName = cat.name;
    this.editCategoryDescription = cat.description || '';
    this.showEditCategoryModal = true;
  }

  get editCategoryHasChanges(): boolean {
    const c = this.editingCategory;
    if (!c) return false;
    const name = (this.editCategoryName || '').trim();
    const desc = (this.editCategoryDescription || '').trim();
    return name !== (c.name || '').trim() || desc !== (c.description || '').trim();
  }

  closeEditCategoryModal(): void {
    this.showEditCategoryModal = false;
    this.editingCategory = null;
    this.editCategoryName = '';
    this.editCategoryDescription = '';
  }

  async saveEditedCategory(): Promise<void> {
    if (!this.editingCategory) return;
    const name = (this.editCategoryName || '').trim();
    const description = (this.editCategoryDescription || '').trim();
    const nameCheck = validateCustomCategoryName(
      name,
      this.userCategories,
      this.editingCategory.id
    );
    if (!nameCheck.ok) {
      const { title, message } = categoryNameValidationToast(nameCheck);
      await this.confirmService.notify(message, title);
      return;
    }

    const ok = await this.confirmService.confirm({
      title: 'Save changes?',
      message: 'Update this category name and description?',
      confirmText: 'Save',
      cancelText: 'Cancel',
    });
    if (!ok) return;

    const categoryIndex = this.userCategories.findIndex(c => c.id === this.editingCategory!.id);
    if (categoryIndex < 0) return;

    const updatedCategory: UserCategory = {
      ...this.userCategories[categoryIndex],
      name,
      description: description || undefined,
    };

    try {
      await withSavingSpinner(this.loadingCtrl, async () => {
        await this.firebaseService.saveCustomCategory(updatedCategory);
        this.userCategories[categoryIndex] = updatedCategory;
        this.persistCategories();
        window.dispatchEvent(new CustomEvent('categories-updated', { detail: this.userCategories }));
        this.closeEditCategoryModal();
      });
      await this.confirmService.notify('Your category was updated.', 'Saved');
    } catch (e) {
      console.warn('Failed to update category:', e);
      await this.confirmService.notify('Could not save this category. Please try again.', "Couldn't save");
    }
  }

  async onRemoveCategory(cat: UserCategory, ev?: Event) {
    ev?.stopPropagation();
    ev?.preventDefault();
    this.closeCategoryMenu();

    const ok = await this.confirmService.confirm({
      title: 'Delete category?',
      message: 'Are you sure you want to delete this category? All cards in it will be removed.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;

    try {
      await withDeletingSpinner(this.loadingCtrl, async () => {
        await this.firebaseService.deleteCustomCategory(cat.id);
        await this.firebaseService.deleteCustomCategoryFlashcards(cat.id);

        this.userCategories = this.userCategories.filter(c => c.id !== cat.id);
        this.persistCategories();

        removeCategoryCardsFromStorage(cat.id);
        window.dispatchEvent(new CustomEvent('categories-updated', { detail: this.userCategories }));
      });

      await this.confirmService.notify('Category was deleted.', 'Deleted');
    } catch (err) {
      console.error('Failed to delete category:', err);
      await this.confirmService.notify('Could not delete category. Please try again.', 'Couldn’t delete');
    }
  }

  openCustomCategory(c: UserCategory, ev?: Event) {
    ev?.stopPropagation();
    ev?.preventDefault();
    if (this.openCategoryMenuId) return;
    void this.router.navigate(['/category', c.id], { state: { categoryName: c.name } });
  }

  private async loadCategories(): Promise<void> {
    this.isLoadingCategories = true;
    try {
      const fromFirebase = await this.firebaseService.refreshCustomCategoriesCache();
      if (fromFirebase.length > 0) {
        this.userCategories = fromFirebase;
        return;
      }
      const pid = localStorage.getItem('selectedPatientId');
      const key = getPatientCategoriesStorageKey(pid);
      const raw = localStorage.getItem(key);
      this.userCategories = raw ? (JSON.parse(raw) as UserCategory[]) : [];
      this.userCategories.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    } catch {
      this.userCategories = [];
    } finally {
      this.isLoadingCategories = false;
    }
  }

  private persistCategories(): void {
    const pid = localStorage.getItem('selectedPatientId');
    writePatientCategoriesToStorage(this.userCategories, pid);
  }

  private uuid(): UUID {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  getCategoryIcon(category: UserCategory): string {
    const iconMap: Record<string, string> = {
      people: 'people-outline',
      places: 'location-outline',
      objects: 'cube-outline',
      default: 'grid-outline',
    };
    if (category.emoji) {
      const emojiToIcon: Record<string, string> = {
        '👥': 'people-outline',
        '🏠': 'home-outline',
        '📍': 'location-outline',
        '📦': 'cube-outline',
        '⭐': 'star-outline',
        '❤️': 'heart-outline',
      };
      return emojiToIcon[category.emoji] || iconMap[category.name?.toLowerCase()] || iconMap['default'];
    }
    return iconMap[category.name?.toLowerCase()] || iconMap['default'];
  }

  goBack(): void {
    this.location.back();
  }

  private syncPatientMode(): void {
    this.isPatientMode = localStorage.getItem('patientMode') === 'true';
  }
}
