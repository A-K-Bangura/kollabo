import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ApiError } from './errors.js'

/** A variable that may be absent. Vercel stores "set but empty" as an empty string; treat that as absent too. */
const blankAsUnset = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value)

export type SendMode = 'off' | 'dry_run' | 'live'

/** Forgives the commonest paste mistake in a dashboard: spaces, or quotes, around the value (`"abc"`). */
const unquote = (value: unknown) =>
  typeof value === 'string' ? value.trim().replace(/^(["'])(.*)\1$/, '$2').trim() : value

/**
 * The settings the whole app cannot run without. These stay strict: if one is missing, weak or
 * duplicated, every route answers 500 (and the log names the variable).
 */
const coreSchema = z.object({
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
})

export interface Env extends z.infer<typeof coreSchema> {
  /** Ziph API key (Authorization: Bearer). */
  ZIPH_API_KEY: string | undefined
  ZIPH_BASE_URL: string
  /** Which WhatsApp channel to send from. Unset uses the account's default channel. */
  ZIPH_WHATSAPP_CHANNEL_ID: string | undefined
  /** The only way a message can leave the server. See `ZIPH_SEND_ENABLED` in .env.example. */
  ZIPH_SEND_ENABLED: SendMode
  /**
   * The website's public address (scheme and host only), added to every WhatsApp message so people can come
   * straight back. Undefined when unset or unusable; sending is then held (see notifications/app-link.ts).
   */
  APP_BASE_URL: string | undefined
  /** Protects the cron endpoints (`Authorization: Bearer <value>`). */
  CRON_SECRET: string | undefined
  /** Base64, 32 bytes or more. Encrypts stored WhatsApp numbers and message bodies. */
  CONTACT_ENCRYPTION_KEY: string | undefined
  CONTACT_ENCRYPTION_KEY_PREVIOUS: string | undefined
  /**
   * Optional settings that were SET but are unusable, so they are being ignored (names only, never
   * values). A bad optional setting switches only its own feature off: it never takes the app down.
   */
  ignoredSettings: string[]
}

/** Thrown for missing/invalid configuration. The message names variables, never values. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

let cached: Env | undefined

/** A 32-byte-or-longer key, base64 (or base64url). Anything shorter is not accepted. */
function isUsableKey(value: string): boolean {
  return /^[A-Za-z0-9+/_-]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length >= 32
}

const httpsOrLocalhost = (value: string) => /^https:\/\//.test(value) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(value)

/**
 * The address that goes into messages: just the site (scheme, host and an optional port), never a path,
 * a query, a fragment or a password. That leaves no room to put a code, a token or a secret in it.
 * `https` only, except `http://localhost` for local development. Returns the clean form, or null.
 */
export function normalizeAppBaseUrl(value: string): string | null {
  // Whitespace, control characters, `?` and `#` have no place in a bare website address.
  // eslint-disable-next-line no-control-regex
  if (value.length > 200 || /[\s\u0000-\u001F\u007F-\u009F?#]/.test(value)) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  if (url.protocol !== 'https:' && !local) return null
  if (url.hostname === '' || url.username !== '' || url.password !== '' || url.pathname !== '/') return null
  return url.origin
}

/**
 * The messaging settings (V3). Each is judged on its own: a usable one is used, an unset one takes
 * its default, and an unusable one is treated as unset and recorded in `ignored`. Because sending
 * is the one thing a typo must never turn ON, a destination or channel that is unusable also forces
 * sending off.
 */
function readMessaging(core: z.infer<typeof coreSchema>): Omit<Env, keyof z.infer<typeof coreSchema>> {
  const ignored: string[] = []
  const read = <T>(name: string, schema: z.ZodType<T>): T | undefined => {
    const raw = unquote(blankAsUnset(process.env[name]))
    if (raw === undefined) return undefined
    const parsed = schema.safeParse(raw)
    if (parsed.success) return parsed.data
    ignored.push(name)
    return undefined
  }
  const coreSecrets = new Set<string>([core.SESSION_SECRET, core.ACCESS_CODE_PEPPER, ...(core.ADMIN_AUTH_SECRET ? [core.ADMIN_AUTH_SECRET] : [])])
  const secret = (name: string, schema: z.ZodType<string>) => {
    const value = read(name, schema)
    // A secret reused from a core setting would weaken both: treat it as unusable.
    if (value !== undefined && coreSecrets.has(value)) {
      ignored.push(name)
      return undefined
    }
    return value
  }

  const baseUrl = read(
    'ZIPH_BASE_URL',
    z
      .string()
      .url()
      .refine(httpsOrLocalhost)
      .refine((value) => !new URL(value).username && !new URL(value).password),
  )
  // Any 8-4-4-4-12 hex id: the provider is the judge of which channel exists, not a strict RFC 4122 check here.
  const channel = read('ZIPH_WHATSAPP_CHANNEL_ID', z.guid())
  const requested = read('ZIPH_SEND_ENABLED', z.enum(['true', 'false', 'dry-run']))
  const appUrl = read(
    'APP_BASE_URL',
    z
      .string()
      .refine((value) => normalizeAppBaseUrl(value) !== null)
      .transform((value) => normalizeAppBaseUrl(value)!),
  )
  const sendIsBroken =
    ignored.includes('ZIPH_BASE_URL') || ignored.includes('ZIPH_WHATSAPP_CHANNEL_ID') || ignored.includes('ZIPH_SEND_ENABLED')

  return {
    ZIPH_API_KEY: read('ZIPH_API_KEY', z.string().min(8)),
    ZIPH_BASE_URL: baseUrl ?? 'https://api.ziph.dev',
    ZIPH_WHATSAPP_CHANNEL_ID: channel,
    ZIPH_SEND_ENABLED: sendIsBroken ? 'off' : requested === 'true' ? 'live' : requested === 'dry-run' ? 'dry_run' : 'off',
    // Vercel's own cron documentation asks for a secret of at least 16 characters.
    APP_BASE_URL: appUrl,
    CRON_SECRET: secret('CRON_SECRET', z.string().min(16)),
    CONTACT_ENCRYPTION_KEY: secret('CONTACT_ENCRYPTION_KEY', z.string().refine(isUsableKey)),
    CONTACT_ENCRYPTION_KEY_PREVIOUS: read('CONTACT_ENCRYPTION_KEY_PREVIOUS', z.string().refine(isUsableKey)),
    ignoredSettings: ignored,
  }
}

/** Validates server-only configuration once per function instance. */
export function getEnv(): Env {
  if (cached) return cached

  const parsed = coreSchema.safeParse(process.env)
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.')} ${issue.message}`)
      .join('; ')
    throw new ConfigError(`Invalid server environment: ${problems}`)
  }
  const secrets = [parsed.data.SESSION_SECRET, parsed.data.ACCESS_CODE_PEPPER, ...(parsed.data.ADMIN_AUTH_SECRET ? [parsed.data.ADMIN_AUTH_SECRET] : [])]
  if (new Set(secrets).size !== secrets.length) {
    throw new ConfigError('Invalid server environment: SESSION_SECRET, ACCESS_CODE_PEPPER and ADMIN_AUTH_SECRET must all differ')
  }

  const env: Env = { ...parsed.data, ...readMessaging(parsed.data) }
  if (env.ignoredSettings.length > 0) {
    // Once per function instance, naming the settings and never their values.
    console.warn('[config] ignoring optional settings that are set but unusable', { settings: env.ignoredSettings })
  }
  cached = env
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

/** The contact key, or a clear "not configured" refusal (503) where a feature needs it. */
export function requireContactKey(): string {
  const key = getEnv().CONTACT_ENCRYPTION_KEY
  if (!key) throw new ApiError('NOTIFICATIONS_UNAVAILABLE')
  return key
}

/** A fixed-length (32 byte) key from whatever length of base64 secret was configured. Exactly 32 bytes is used as is. */
export function keyBytes(base64: string): Buffer {
  const bytes = Buffer.from(base64, 'base64')
  return bytes.length === 32 ? bytes : createHash('sha256').update(bytes).digest()
}
