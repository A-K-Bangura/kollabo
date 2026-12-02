/**
 * What a person agrees to when they turn WhatsApp messages on. The exact text and its version are
 * stored with the consent, so there is always a record of what was agreed and when it changed.
 * Bump the version whenever the wording materially changes: existing consents keep pointing at the
 * text they actually saw.
 */
export const CONSENT_VERSION = '2026-12-v1'

export const CONSENT_TEXT =
  'I agree that Collabo may send WhatsApp messages to this number about tasks I am assigned in this Collabo ' +
  '(new assignments, a reminder the day before a deadline, and a reminder the day after it passes). ' +
  'I can turn this off at any time. I confirm this number is mine.'
