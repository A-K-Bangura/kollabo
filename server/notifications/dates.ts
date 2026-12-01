/**
 * Calendar dates for reminders. A due date is a plain calendar day (no time, no zone); "today" is
 * whatever day it is in the Collabo's own time zone. Working in `YYYY-MM-DD` strings throughout
 * means there is no instant to be off by an hour when clocks change.
 */

/** Whether this is a time zone name the runtime knows (so a bad value never reaches a query). */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

/** The calendar date it is, at this instant, in that time zone. */
export function localDate(at: Date, timeZone: string): string {
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC'
  // 'en-CA' formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

/** `isoDate` plus a number of days (negative for before), staying a plain date. */
export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number)
  const shifted = new Date(Date.UTC(year!, month! - 1, day! + days))
  return shifted.toISOString().slice(0, 10)
}
