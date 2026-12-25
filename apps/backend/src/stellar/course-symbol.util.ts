/**
 * Soroban symbols allow only [a-zA-Z0-9_] and at most 32 characters, so a
 * hyphenated course UUID is not a valid symbol. Its 32 hex digits are.
 */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function courseIdToSymbol(courseId: string): string {
  return UUID.test(courseId) ? courseId.replace(/-/g, '').toLowerCase() : courseId;
}

export function symbolToCourseId(symbol: string): string {
  return symbol.replace(
    /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/,
    '$1-$2-$3-$4-$5'
  );
}
