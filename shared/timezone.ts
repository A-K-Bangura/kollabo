/** Whether this is a time zone name the runtime knows (`Africa/Freetown`, `America/New_York`, `UTC`). */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}
