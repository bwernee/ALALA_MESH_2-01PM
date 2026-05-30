/** Canonical stored/login format: 09XXXXXXXXX (11 digits, Philippines mobile). */
export function normalizePhilippineMobile11(input: string): string | null {
  const digits = (input || '').replace(/\D/g, '');
  if (!digits) return null;

  let normalized = digits;
  if (digits.length === 10 && digits.startsWith('9')) {
    normalized = `0${digits}`;
  } else if (digits.length === 12 && digits.startsWith('63')) {
    normalized = `0${digits.slice(2)}`;
  } else if (digits.length === 11 && digits.startsWith('63')) {
    normalized = `0${digits.slice(2, 11)}`;
  }

  if (normalized.length !== 11 || !normalized.startsWith('09')) {
    return null;
  }
  return normalized;
}

export function isPhilippineMobile11(input: string): boolean {
  return normalizePhilippineMobile11(input) !== null;
}
