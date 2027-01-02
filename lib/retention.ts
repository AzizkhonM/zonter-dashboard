/** The same moment twelve months ago. */
export function twelveMonthsBefore(now: Date) {
  const date = new Date(now);
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  // 29 February becomes 1 March, which would delete a day too early.
  if (date.getUTCMonth() !== now.getUTCMonth()) date.setUTCDate(0);
  return date;
}
