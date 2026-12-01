import { z } from 'zod'
import { ApiError } from './errors.js'

/** A variable that may be absent. Vercel stores "set but empty" as an empty string; treat that as absent too. */
const blankAsUnset = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value)

export type SendMode = 'off' | 'dry_run' | 'live'

const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string'),
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
  ACCESS_CODE_PEPPER: z.string().min(32, 'must be at least 32 characters'),
  /**
   * Signs and encrypts the platform-admin sign-in system (sessions, two-factor secrets).
   * Optional on purpose: a deployment without it keeps working for ordinary users and
   * simply has no admin area (503) until it is set.
   */
  ADMIN_AUTH_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),

  /**
   * V3 messaging. All optional: with none of them set the app works exactly as before and
   * WhatsApp features report that they are not configured. Never use a VITE_ prefix for any of
   * these: that would put them in the browser bundle.
   */
  /** Ziph API key (Authorization: Bearer). */
  ZIPH_API_KEY: z.preprocess(blankAsUnset, z.string().min(8, 'looks too short to be an API key').optional()),
  ZIPH_BASE_URL: z.preprocess(
    blankAsUnset,
    z
    .string()
    .url()
    .refine((value) => /^https:\/\//.test(value) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(value), {
      message: 'must be an https:// URL',
    })
    .refine((value) => !new URL(value).username && !new URL(value).password, {
      message: 'must not contain credentials',
    })
    .default('https://api.ziph.dev'),
  ),
  /** Which WhatsApp channel to send from. Leave unset to use the account's default channel. */
  ZIPH_WHATSAPP_CHANNEL_ID: z.preprocess(blankAsUnset, z.uuid().optional()),
  /**
   * The live-send switch, and the only way a message can leave the server.
   *   false    (default) nothing is sent and nothing is dispatched: messages stay queued and expire.
   *   dry-run  the whole pipeline runs against a mock that sends nothing (for development and staging).
   *   true     messages go to Ziph.
   * Anything else is refused at start-up. Keep it `false` until the operator checklist is done.
   */
  ZIPH_SEND_ENABLED: z.preprocess(
    blankAsUnset,
    z
      .enum(['true', 'false', 'dry-run'])
      .default('false')
      .transform((value) => (value === 'true' ? 'live' : value === 'dry-run' ? 'dry_run' : 'off') as SendMode),
  ),
  /** Protects the cron endpoints. Vercel Cron sends it as `Authorization: Bearer <value>`. */
  CRON_SECRET: z.preprocess(blankAsUnset, z.string().min(32, 'must be at least 32 characters').optional()),
  /**
   * Encrypts stored WhatsApp numbers (AES-256-GCM): 32 random bytes, base64.
   *   openssl rand -base64 32
   * Treat it as permanent: losing it makes stored numbers unreadable. To rotate, set the new key here
   * and move the old one to CONTACT_ENCRYPTION_KEY_PREVIOUS until every number has been re-saved.
   */
  CONTACT_ENCRYPTION_KEY: z.preprocess(blankAsUnset, z.string().optional()),
  CONTACT_ENCRYPTION_KEY_PREVIOUS: z.preprocess(blankAsUnset, z.string().optional()),
})

export type Env = z.infer<typeof envSchema>

/** Thrown for missing/invalid configuration. The message names variables, never values. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

let cached: Env | undefined

/** Validates server-only configuration once per function instance. */
export function getEnv(): Env {
  if (cached) return cached

  const parsed = envSchema.safeParse(process.env)
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.')} ${issue.message}`)
      .join('; ')
    throw new ConfigError(`Invalid server environment: ${problems}`)
  }
  const secrets = [
    parsed.data.SESSION_SECRET,
    parsed.data.ACCESS_CODE_PEPPER,
    ...(parsed.data.ADMIN_AUTH_SECRET ? [parsed.data.ADMIN_AUTH_SECRET] : []),
    ...(parsed.data.CRON_SECRET ? [parsed.data.CRON_SECRET] : []),
    ...(parsed.data.CONTACT_ENCRYPTION_KEY ? [parsed.data.CONTACT_ENCRYPTION_KEY] : []),
  ]
  if (new Set(secrets).size !== secrets.length) {
    throw new ConfigError(
      'Invalid server environment: SESSION_SECRET, ACCESS_CODE_PEPPER, ADMIN_AUTH_SECRET, CRON_SECRET and CONTACT_ENCRYPTION_KEY must all differ',
    )
  }
  for (const name of ['CONTACT_ENCRYPTION_KEY', 'CONTACT_ENCRYPTION_KEY_PREVIOUS'] as const) {
    const value = parsed.data[name]
    if (value !== undefined && Buffer.from(value, 'base64').length !== 32) {
      throw new ConfigError(`Invalid server environment: ${name} must be 32 random bytes, base64 encoded`)
    }
  }

  cached = parsed.data
  return cached
}

/** Test seam: forget the validated environment so a test can change process.env. */
export function resetEnvCache(): void {
  cached = undefined
}

/** The admin sign-in secret, or a clear "not configured" refusal (503) for admin routes. */
export function getAdminSecret(): string {
  const secret = getEnv().ADMIN_AUTH_SECRET
  if (!secret) throw new ApiError('ADMIN_NOT_CONFIGURED')
  return secret
}

/** Secrets for messaging, or a clear "not configured" refusal (503) where a feature needs them. */
export function requireContactKey(): string {
  const key = getEnv().CONTACT_ENCRYPTION_KEY
  if (!key) throw new ApiError('NOTIFICATIONS_UNAVAILABLE')
  return key
}
