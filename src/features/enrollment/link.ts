/** The public sign-up address for a token, on whatever address this app is being used from. */
export function joinUrl(token: string): string {
  return `${window.location.origin}/join/${token}`
}
