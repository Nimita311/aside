import { isCalendarDate } from '../../cli/src/core/scheduling';

// Entries use wall timestamps, not named-entity slugs. Canonical IDs have
// minute precision; existing second-precision routes remain recognizable.
const ENTRY_ID = String.raw`\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?`;
const ENTRY_EXACT = new RegExp(`^${ENTRY_ID}$`);
export function isEntryTimestamp(id: string): boolean {
  return ENTRY_EXACT.test(id) && isCalendarDate(id.slice(0, 10));
}
