/** Built-in Memory Cards folders — custom categories cannot reuse these names. */
export const RESERVED_BUILTIN_CATEGORY_DISPLAY_NAMES = ['People', 'Places', 'Objects'] as const;

export function normalizeCategoryNameKey(name: string): string {
  return (name || '').trim().toLowerCase();
}

export function isReservedBuiltinCategoryName(name: string): boolean {
  const key = normalizeCategoryNameKey(name);
  return RESERVED_BUILTIN_CATEGORY_DISPLAY_NAMES.some(
    (reserved) => normalizeCategoryNameKey(reserved) === key
  );
}

export function canonicalBuiltinCategoryDisplayName(name: string): string {
  const key = normalizeCategoryNameKey(name);
  return (
    RESERVED_BUILTIN_CATEGORY_DISPLAY_NAMES.find(
      (reserved) => normalizeCategoryNameKey(reserved) === key
    ) ?? (name || '').trim()
  );
}

export type CategoryNameValidationResult =
  | { ok: true }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'reserved_builtin'; displayName: string }
  | { ok: false; reason: 'duplicate'; existingName: string };

export function validateCustomCategoryName(
  name: string,
  existingCategories: Array<{ id?: string; name: string }>,
  excludeCategoryId?: string | null
): CategoryNameValidationResult {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }

  if (isReservedBuiltinCategoryName(trimmed)) {
    return {
      ok: false,
      reason: 'reserved_builtin',
      displayName: canonicalBuiltinCategoryDisplayName(trimmed),
    };
  }

  const key = normalizeCategoryNameKey(trimmed);
  const duplicate = existingCategories.find(
    (c) =>
      normalizeCategoryNameKey(c.name) === key &&
      (!excludeCategoryId || c.id !== excludeCategoryId)
  );
  if (duplicate) {
    return { ok: false, reason: 'duplicate', existingName: (duplicate.name || '').trim() };
  }

  return { ok: true };
}

export function categoryNameValidationToast(
  result: Exclude<CategoryNameValidationResult, { ok: true }>
): { title: string; message: string } {
  switch (result.reason) {
    case 'empty':
      return { title: 'Name required', message: 'Please enter a category name.' };
    case 'reserved_builtin':
      return {
        title: 'Name not allowed',
        message: `"${result.displayName}" is already used for a built-in category (People, Places, or Objects). Please choose a different name.`,
      };
    case 'duplicate':
      return {
        title: 'Name already used',
        message: `"${result.existingName}" already exists. Delete that category first or choose a different name.`,
      };
  }
}
