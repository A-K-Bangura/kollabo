import { randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { open, seal } from './security/contact-crypto.js'
import { ConfigError, getEnv, normalizeAppBaseUrl, resetEnvCache } from './env.js'
import { createTestDatabase, type TestDatabase } from './test/database.js'
import { TestClient } from './test/client.js'
import { selectTransport, sendMode } from './ziph/transport.js'

/**
 * The WhatsApp settings are OPTIONAL. Setting one badly must switch that feature off and say which
 * setting was wrong: it must never make the rest of the app (every project route, the whole admin
 * area) answer 500. The core settings stay strict, exactly as before.
 */
const saved = { ...process.env }
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  resetEnvCache()
  vi.restoreAllMocks()
})

const withEnv = (values: Record<string, string>) => {
  Object.assign(process.env, values)
  resetEnvCache()
}

const BAD: Array<[string, Record<string, string>, string]> = [
  ['a cron secret that is too short', { CRON_SECRET: 'too-short' }, 'CRON_SECRET'],
  ['a cron secret equal to a core secret', { CRON_SECRET: process.env.SESSION_SECRET! }, 'CRON_SECRET'],
  ['a contact key that is too short', { CONTACT_ENCRYPTION_KEY: Buffer.from('only-sixteen-byte').toString('base64') }, 'CONTACT_ENCRYPTION_KEY'],
  ['a contact key that is not base64', { CONTACT_ENCRYPTION_KEY: '***not base64***' }, 'CONTACT_ENCRYPTION_KEY'],
  ['a previous contact key that is too short', { CONTACT_ENCRYPTION_KEY_PREVIOUS: 'abc' }, 'CONTACT_ENCRYPTION_KEY_PREVIOUS'],
  ['a send switch with an unknown value', { ZIPH_SEND_ENABLED: 'yes' }, 'ZIPH_SEND_ENABLED'],
  ['an API key that is too short', { ZIPH_API_KEY: 'abc' }, 'ZIPH_API_KEY'],
  ['a base URL that is not https', { ZIPH_BASE_URL: 'http://api.example.com' }, 'ZIPH_BASE_URL'],
  ['a channel id that is not a UUID', { ZIPH_WHATSAPP_CHANNEL_ID: 'not-a-uuid' }, 'ZIPH_WHATSAPP_CHANNEL_ID'],
  ['a website address that is not a web address', { APP_BASE_URL: 'collabo' }, 'APP_BASE_URL'],
  ['a website address with a path', { APP_BASE_URL: 'https://collabo.example.com/app' }, 'APP_BASE_URL'],
  ['a website address carrying a query', { APP_BASE_URL: 'https://collabo.example.com/?code=K7QM-2XPA-9WTH' }, 'APP_BASE_URL'],
]

describe('an unusable optional setting', () => {
  it.each(BAD)('%s is ignored and named, never fatal', (_name, values, setting) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    withEnv(values)
    const env = getEnv()
    expect(env.ignoredSettings).toContain(setting)
    expect(env.DATABASE_URL).toBeTruthy() // the core settings are all still there
    // The warning names the setting and never a value.
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).toContain(setting)
    for (const value of Object.values(values)) expect(logged).not.toContain(value)
  })

  it('does not take any route down: project routes and the admin area still answer normally', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const database: TestDatabase = await createTestDatabase()
    try {
      withEnv({
        CRON_SECRET: 'short',
        CONTACT_ENCRYPTION_KEY: 'bad',
        ZIPH_SEND_ENABLED: 'maybe',
        ZIPH_BASE_URL: 'ftp://nope',
        ZIPH_WHATSAPP_CHANNEL_ID: 'nope',
        ZIPH_API_KEY: 'x',
      })
      const client = new TestClient()
      expect((await client.get('/api/session')).status).toBe(200) // was a 500 for every route
      expect((await client.get('/api/admin/me')).status).toBe(401) // "sign in", not a 500
      expect((await client.get('/api/project')).status).toBe(401)
    } finally {
      await database.close()
    }
  })

  it('switches only the broken feature off', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    withEnv({ CRON_SECRET: 'short', ZIPH_SEND_ENABLED: 'true', ZIPH_API_KEY: 'a-perfectly-good-key' })
    expect(getEnv().CRON_SECRET).toBeUndefined() // cron endpoints answer 401 until fixed
    expect(sendMode()).toBe('live') // the unrelated, valid settings still apply
  })

  it('never sends when the destination or channel is unusable, even with sending switched on', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const broken: Array<Record<string, string>> = [{ ZIPH_BASE_URL: 'http://staging.example.com' }, { ZIPH_WHATSAPP_CHANNEL_ID: 'typo' }, { ZIPH_SEND_ENABLED: 'on' }]
    for (const change of broken) {
      withEnv({ ZIPH_SEND_ENABLED: 'true', ZIPH_API_KEY: 'a-perfectly-good-key', ...change })
      expect(sendMode()).toBe('off')
      expect(selectTransport()).toEqual({ ok: false, reason: 'off' })
    }
  })
})

describe('a channel id and other pasted values', () => {
  it.each([
    ['a normal UUID', 'b5778c6d-f126-471c-9ef2-c735630fa4a1'],
    ['an upper-case UUID', 'B5778C6D-F126-471C-9EF2-C735630FA4A1'],
    ['a UUID-shaped id that is not RFC 4122 (any version or variant)', '0190a1b2-c3d4-0e5f-0a1b-2c3d4e5f6a7b'],
    ['a UUID in double quotes', '"b5778c6d-f126-471c-9ef2-c735630fa4a1"'],
    ['a UUID in single quotes with spaces', "  'b5778c6d-f126-471c-9ef2-c735630fa4a1'  "],
  ])('accepts %s as a channel id', (_name, value) => {
    withEnv({ ZIPH_WHATSAPP_CHANNEL_ID: value })
    const env = getEnv()
    expect(env.ignoredSettings).toEqual([])
    expect(env.ZIPH_WHATSAPP_CHANNEL_ID?.toLowerCase().replace(/["'\s]/g, '')).toBe(value.toLowerCase().replace(/["'\s]/g, ''))
    expect(env.ZIPH_WHATSAPP_CHANNEL_ID).not.toMatch(/["'\s]/)
  })

  it.each(['my-channel', '12345', 'b5778c6d-f126-471c-9ef2', 'whatsapp'])('still ignores %s (not an id), without taking anything down', (value) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    withEnv({ ZIPH_WHATSAPP_CHANNEL_ID: value })
    expect(getEnv().ignoredSettings).toEqual(['ZIPH_WHATSAPP_CHANNEL_ID'])
  })

  it('forgives quotes and spaces on the other optional settings too', () => {
    withEnv({ ZIPH_SEND_ENABLED: ' "dry-run" ', ZIPH_API_KEY: "'a-perfectly-good-key'", CRON_SECRET: ' "sixteen-chars-ok!" ' })
    const env = getEnv()
    expect(env.ignoredSettings).toEqual([])
    expect(env).toMatchObject({ ZIPH_SEND_ENABLED: 'dry_run', ZIPH_API_KEY: 'a-perfectly-good-key', CRON_SECRET: 'sixteen-chars-ok!' })
  })
})

describe('settings that are now accepted', () => {
  it('takes a cron secret of 16 characters, as Vercel documents', () => {
    withEnv({ CRON_SECRET: 'sixteen-chars-ok!' })
    expect(getEnv().CRON_SECRET).toBe('sixteen-chars-ok!')
    expect(getEnv().ignoredSettings).not.toContain('CRON_SECRET')
  })

  it.each([32, 48, 64])('takes a %i-byte contact key (any length from 32 bytes) and uses it to encrypt', (bytes) => {
    withEnv({ CONTACT_ENCRYPTION_KEY: randomBytes(bytes).toString('base64') })
    expect(getEnv().ignoredSettings).not.toContain('CONTACT_ENCRYPTION_KEY')
    expect(open(seal('+23276123456', 'aad'), 'aad')).toBe('+23276123456')
  })

  it('opens what an earlier key sealed while a rotation is in progress, for keys of any accepted length', () => {
    const oldKey = randomBytes(48).toString('base64')
    withEnv({ CONTACT_ENCRYPTION_KEY: oldKey })
    const sealed = seal('secret text', 'aad')
    withEnv({ CONTACT_ENCRYPTION_KEY: randomBytes(32).toString('base64'), CONTACT_ENCRYPTION_KEY_PREVIOUS: oldKey })
    expect(open(sealed, 'aad')).toBe('secret text')
  })
})

describe('the core settings are as strict as ever', () => {
  it.each([
    ['a missing database URL', { DATABASE_URL: '' }],
    ['a weak session secret', { SESSION_SECRET: 'short' }],
    ['a weak access-code pepper', { ACCESS_CODE_PEPPER: 'short' }],
    ['a pepper equal to the session secret', { ACCESS_CODE_PEPPER: process.env.SESSION_SECRET! }],
  ])('refuses %s', (_name, values) => {
    withEnv(values)
    expect(() => getEnv()).toThrow(ConfigError)
  })
})


describe('a database that has not been migrated', () => {
  it('is named plainly in the log, and the client still gets only the generic 500', async () => {
    const database = await createTestDatabase()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await database.db.execute(sql`alter table projects drop constraint projects_ownership_consistent`)
      await database.db.execute(sql`alter table projects drop constraint projects_owner_member_fk`)
      await database.db.execute(sql`drop trigger projects_owner_must_be_active_member on projects`)
      await database.db.execute(sql`alter table projects drop column owner_member_id`)
      const result = await new TestClient().post<{ error: { code: string; message: string } }>('/api/session', { body: { code: 'K7QM-2XPA-9WTH' } })
      expect(result.status).toBe(500)
      expect(result.body.error.code).toBe('SERVER_ERROR')
      expect(JSON.stringify(result.body)).not.toMatch(/column|owner_member_id|migrate/i)
      const logged = error.mock.calls.map((call) => String(call[0])).join('\n')
      expect(logged).toContain('SCHEMA IS BEHIND THIS DEPLOYMENT')
      expect(logged).toContain('db:migrate')
    } finally {
      await database.close()
    }
  })
})

describe('APP_BASE_URL (the address every message links back to)', () => {
  it.each([
    ['https://collabo.example.com', 'https://collabo.example.com'],
    ['https://collabo.example.com/', 'https://collabo.example.com'],
    ['  "https://Collabo.Example.com/"  ', 'https://collabo.example.com'],
    ['https://collabo.example.com:8443', 'https://collabo.example.com:8443'],
    ['https://collabo.example.com:443', 'https://collabo.example.com'],
    ['http://localhost:5173', 'http://localhost:5173'],
    ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000'],
  ])('accepts %j as %s', (raw, clean) => {
    withEnv({ APP_BASE_URL: raw })
    expect(getEnv().APP_BASE_URL).toBe(clean)
    expect(getEnv().ignoredSettings).not.toContain('APP_BASE_URL')
  })

  it.each([
    'collabo.example.com',
    'http://collabo.example.com',
    'ftp://collabo.example.com',
    'javascript:alert(1)',
    'https://collabo.example.com/app',
    'https://collabo.example.com/?x=1',
    'https://collabo.example.com?x=1',
    'https://collabo.example.com/#top',
    'https://collabo.example.com#',
    'https://collabo.example.com?',
    'https://user:pass@collabo.example.com',
    'https://user@collabo.example.com',
    'https://collabo .example.com',
    'https://',
    `https://${'a'.repeat(250)}.com`,
  ])('refuses %j', (raw) => {
    expect(normalizeAppBaseUrl(raw)).toBeNull()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    withEnv({ APP_BASE_URL: raw })
    expect(getEnv().APP_BASE_URL).toBeUndefined()
    expect(getEnv().ignoredSettings).toContain('APP_BASE_URL')
    warn.mockRestore()
  })

  it('unset means unset (not "ignored"), and is never a reason to fail', () => {
    delete process.env.APP_BASE_URL
    resetEnvCache()
    expect(getEnv().APP_BASE_URL).toBeUndefined()
    expect(getEnv().ignoredSettings).not.toContain('APP_BASE_URL')
  })

  it('a bad address does not switch the API key or the send switch off: it only holds messages (see app-link)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    withEnv({ APP_BASE_URL: 'nonsense', ZIPH_API_KEY: 'a-valid-looking-key-123', ZIPH_SEND_ENABLED: 'true' })
    const env = getEnv()
    expect(env.ZIPH_SEND_ENABLED).toBe('live')
    expect(env.ZIPH_API_KEY).toBeTruthy()
  })
})
