/** Parse calendar-only values locally so displaying a day never shifts it through UTC. */
export function localDate(value) {
  return value instanceof Date ? value : new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value);
}

/** Use the same day/month/year presentation regardless of the system language. */
export function formatDate(value) {
  if (!value) return "";
  const date = localDate(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getFullYear()).padStart(4, "0")}`;
}

/** Preserve local time alongside the shared numeric date format. */
export function formatDateTime(value) {
  const date = formatDate(value);
  if (!date) return "";
  const time = localDate(value);
  return `${date} ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}
