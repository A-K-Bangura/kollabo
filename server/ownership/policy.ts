/** The numbers behind owner security, in one place so they are easy to review. */

/** How long a fresh owner proof is good for. It is also single-use and bound to one action. */
export const OWNER_PROOF_TTL_SECONDS = 5 * 60

/** An ownership transfer must be accepted within a day, or it expires. */
export const TRANSFER_TTL_HOURS = 24
/** Wrong acceptance secrets allowed before a transfer is cancelled and must be started again. */
export const TRANSFER_MAX_ATTEMPTS = 5

/** An administrator's setup secret is good for a week and survives a few typos. */
export const SETUP_GRANT_TTL_DAYS = 7
export const SETUP_GRANT_MAX_ATTEMPTS = 5

/** Wrong owner secrets allowed per round before a temporary lockout. */
export const SECRET_ATTEMPTS_PER_ROUND = 5

/**
 * How long each successive lockout lasts, in seconds: a minute, five, fifteen, an hour, six hours,
 * then a day. A correct secret, or a day of quiet, starts the ladder over.
 */
export const LOCKOUT_LADDER_SECONDS = [60, 5 * 60, 15 * 60, 60 * 60, 6 * 60 * 60, 24 * 60 * 60] as const
export const LOCKOUT_FORGET_AFTER_HOURS = 24
