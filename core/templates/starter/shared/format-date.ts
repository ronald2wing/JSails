/**
 * Date labels for post metadata.
 *
 * Plain functions with no Node built-ins, under `shared/`, so `formatDate` is
 * a bare name in every page and view, on the server and in the browser.
 */

/**
 * Format a `YYYY-MM-DD` frontmatter date as a readable label.
 *
 * Parsed as UTC so the rendered day matches the authored date regardless of the
 * build machine's timezone. An unparseable value falls back to the raw string
 * rather than showing `Invalid Date`.
 */
export function formatDate(date: string | undefined): string | undefined {
  if (date === undefined || date.length === 0) return undefined;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
