/** Minimum photos required in each built-in category. */
export const CATEGORY_MATCH_MIN_PER_CATEGORY = 4;

export const CATEGORY_MATCH_NOT_ENOUGH_MESSAGE =
  'Not enough images. Please ensure 4 People, 4 Places, and 4 Objects are added.';

export interface CategoryMatchReadiness {
  people: number;
  places: number;
  objects: number;
  ready: boolean;
}

interface BuiltinCardRow {
  label?: string;
  name?: string;
  image?: string;
  photo?: string;
  photoUrl?: string;
  imagePath?: string;
  src?: string;
  category?: string;
  id?: string;
}

function normalizeCategoryForStorage(cat: string): string {
  return (cat || '')
    .toString()
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ');
}

function collectBuiltinLocalStorageKeys(): string[] {
  const keysToScan = [
    'peopleCards', 'personCards', 'people', 'people_cards', 'person_cards', 'peopleList', 'personList',
    'placesCards', 'placeCards', 'places', 'places_cards', 'place_cards', 'placesList', 'placeList',
    'objectsCards', 'objectCards', 'objects', 'objects_cards', 'object_cards', 'objectsList', 'objectList',
  ];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      if (/^(people|places|objects)Cards_/i.test(k)) {
        keysToScan.push(k);
      }
    }
  } catch {
    /* ignore */
  }
  return [...new Set(keysToScan)];
}

function fallbackCategoryFromKey(key: string): string | null {
  if (/people|person/i.test(key)) return 'people';
  if (/place/i.test(key)) return 'places';
  if (/object/i.test(key)) return 'objects';
  return null;
}

/** Load built-in cards from Firebase rows + local storage (matches Category Match merge). */
export function loadBuiltinCategoryMatchCards(
  firebaseCards: { category: string; label?: string; image?: string; id?: string }[] = []
): Array<{ label: string; category: string; image: string; id?: string }> {
  const allowed = new Set(['people', 'places', 'objects']);
  const seen = new Set<string>();
  const out: Array<{ label: string; category: string; image: string; id?: string }> = [];

  const push = (row: BuiltinCardRow, fallback: string | null) => {
    const label = (row.label || row.name || '').toString().trim();
    if (!label) return;
    const rawCat = (row.category ?? fallback ?? '').toString().trim();
    const cat = normalizeCategoryForStorage(rawCat);
    if (!allowed.has(cat)) return;
    const image = (row.image ?? row.photoUrl ?? row.photo ?? row.imagePath ?? row.src ?? '').toString().trim();
    if (!image) return;
    const dedupeKey = `${label.toLowerCase()}::${image}::${cat}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push({ label, category: cat, image, id: row.id });
  };

  for (const c of firebaseCards) {
    push(c as BuiltinCardRow, null);
  }

  for (const key of collectBuiltinLocalStorageKeys()) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) continue;
      const fallback = fallbackCategoryFromKey(key);
      for (const row of arr) {
        push(row as BuiltinCardRow, fallback);
      }
    } catch {
      /* ignore */
    }
  }

  return out;
}

/** Count photos per built-in category. */
export function evaluateCategoryMatchReadiness(
  cards: Array<{ label?: string; category?: string; image?: string; id?: string }> = []
): CategoryMatchReadiness {
  let people = 0;
  let places = 0;
  let objects = 0;
  const seen = new Set<string>();

  for (const c of cards) {
    const label = (c.label || '').toString().trim();
    if (!label) continue;
    const cat = normalizeCategoryForStorage(c.category || '');
    if (cat !== 'people' && cat !== 'places' && cat !== 'objects') continue;
    const image = (c.image || '').toString().trim();
    if (!image) continue;
    const key = `${label.toLowerCase()}::${image}::${cat}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (cat === 'people') people++;
    else if (cat === 'places') places++;
    else objects++;
  }

  const ready =
    people >= CATEGORY_MATCH_MIN_PER_CATEGORY &&
    places >= CATEGORY_MATCH_MIN_PER_CATEGORY &&
    objects >= CATEGORY_MATCH_MIN_PER_CATEGORY;

  return { people, places, objects, ready };
}

export function evaluateCategoryMatchReadinessFromSources(
  firebaseCards: { category: string; label?: string; image?: string; id?: string }[] = []
): CategoryMatchReadiness {
  return evaluateCategoryMatchReadiness(loadBuiltinCategoryMatchCards(firebaseCards));
}

/** Instant gate from local storage (+ optional Firebase rows). */
export function isCategoryMatchReadySync(
  firebaseCards: { category: string; label?: string; image?: string; id?: string }[] = []
): boolean {
  return evaluateCategoryMatchReadinessFromSources(firebaseCards).ready;
}

export function filterBuiltinFirebaseCards(
  firebaseCards: { category: string; label?: string; image?: string; id?: string }[] = []
): { category: string; label?: string; image?: string; id?: string }[] {
  const allowed = new Set(['people', 'places', 'objects']);
  return firebaseCards.filter((c) => allowed.has(normalizeCategoryForStorage(c.category || '')));
}
