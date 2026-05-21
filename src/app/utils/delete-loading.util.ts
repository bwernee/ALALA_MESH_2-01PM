/**
 * Runs async save/delete work without a blocking ion-loading modal.
 * Callers should show inline or button spinners (isSaving, isDeleting, etc.).
 */
export async function withDeletingSpinner<T>(
  _loadingCtrl: unknown,
  work: () => Promise<T>,
  _message = 'Deleting…'
): Promise<T> {
  return work();
}

export async function withSavingSpinner<T>(
  _loadingCtrl: unknown,
  work: () => Promise<T>,
  _message = 'Saving…'
): Promise<T> {
  return work();
}
