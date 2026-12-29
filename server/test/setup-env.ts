// Fixture values for the test run only (they protect nothing).
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test'
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789'
process.env.ACCESS_CODE_PEPPER = 'test-pepper-secret-fedcba9876543210fedcba9876543210'
process.env.ADMIN_AUTH_SECRET = 'test-admin-auth-secret-aaaaaaaabbbbbbbbccccccccdddddddd'
// 32 bytes, base64: encrypts stored WhatsApp numbers and message bodies in tests.
process.env.CONTACT_ENCRYPTION_KEY = Buffer.from('test-contact-key-0123456789abcde').toString('base64')
// The website address every message links back to.
process.env.APP_BASE_URL = 'https://collabo.test'
process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789abcdef'

// Owner secrets are hashed with Argon2id. The suite creates many, so use the cheapest valid
// parameters; the hash format carries its parameters, and one test checks the production ones.
import { enableCheapSecretHashingForTests } from '../security/secret-hash.js'

enableCheapSecretHashingForTests()

// "Send right after the change commits" is background work that fires on a timer. In tests that would
// land in whatever test happens to be running by then, so by default it is dropped; the few tests
// about that behaviour install their own runner and run the work themselves.
import { discardBackgroundWork, setBackgroundRunner } from '../notifications/outbox.js'

setBackgroundRunner(discardBackgroundWork)
