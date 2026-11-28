export function formatMinor(amountMinor: string | null, currency = 'EUR'): string {
  if (amountMinor === null) {
    return 'not recorded';
  }
  const value = Number(amountMinor);
  if (!Number.isFinite(value)) {
    return amountMinor;
  }
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value / 100);
}

export function formatUtcTimestamp(value: string | null): string {
  if (value === null) {
    return 'not recorded';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return `${new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(date)} UTC`;
}

export function formatUtcDate(value: string | null): string {
  if (value === null) {
    return 'not recorded';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(date);
}
