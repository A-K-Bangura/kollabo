import { buildWhatsappText } from '../ziph/payload.js'

/**
 * Every message Collabo sends ends with a way back to the website. This is the ONE place that adds it,
 * and the one place a message body is built from text (dispatch and the verification code both come
 * through `composeWhatsappBody`), so a new kind of message cannot forget it.
 *
 * The footer is a blank line, a label, and the address on a line of its own, which is what WhatsApp
 * turns into a tappable link:
 *
 *     Collabo · Launch Crew
 *     Reminder: “Review the dashboard” is due tomorrow (Tue 6 Oct).
 *
 *     Visit Collabo:
 *     https://collabo.example.com
 */
export const FOOTER_LABEL = 'Visit Collabo:'

// An existing footer at the very end, whatever address it carries.
const FOOTER_AT_END = /(?:\r?\n){1,2}Visit Collabo:\r?\n\S+[ \t]*(?:\r?\n)*$/

/**
 * Puts the website address at the end of a message, exactly once. Safe to apply twice, or to text that
 * already has a footer: any footer already at the end is replaced, never repeated.
 */
export function withAppLink(text: string, appUrl: string): string {
  const body = text.replace(FOOTER_AT_END, '').trimEnd()
  return `${body}\n\n${FOOTER_LABEL}\n${appUrl}`
}

/**
 * The exact request body for one message: the text, with the website address added, checked against the
 * provider's limits (the 4096-byte limit counts the footer). The result is what gets frozen on the job and
 * what every retry of that job sends again, byte for byte.
 */
export function composeWhatsappBody(input: { to: string; text: string; channelId?: string | null; appUrl: string }): {
  payload: ReturnType<typeof buildWhatsappText>['payload']
  body: string
} {
  return buildWhatsappText({
    to: input.to,
    text: withAppLink(input.text, input.appUrl),
    ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
  })
}
