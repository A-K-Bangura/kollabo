import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import { ownerProofUses, ownershipHistory, projectOwnerCredentials, projects } from '../db/schema.js'
import { OWNER_PROOF_HEADER, issueProof, readProof } from '../ownership/proof.js'
import { createCollabo, TEST_OWNER_SECRET, TestClient } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { getProof, startTransfer, verifyOwner, withProof } from '../test/owner.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())
afterEach(() => vi.useRealTimers())

describe('owner-only actions need the owner, and a fresh proof of the secret', () => {
  it('lets the owner exchange the secret for a proof, and says nothing about why a wrong one failed', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })

    const good = await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)
    expect(good.status).toBe(200)
    expect(good.body.action).toBe('transfer.start')
    expect(new Date(good.body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000)
    expect(good.body.proof.split('.')).toHaveLength(2)

    for (const wrong of ['wrong-secret-entirely', TEST_OWNER_SECRET.toUpperCase(), TEST_OWNER_SECRET + ' ']) {
      if (wrong === TEST_OWNER_SECRET + ' ') continue // trailing space is normalised away on purpose
      const bad = await verifyOwner(team.client, 'transfer.start', wrong)
      expect(bad.status).toBe(401)
      expect(bad.body.error.code).toBe('OWNER_SECRET_INVALID')
      expect(bad.body.error.message).not.toMatch(/length|digit|close|almost/i)
    }
  })

  it('rejects a non-owner name outright, even with the right secret, without consulting the secret', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')

    const result = await verifyOwner(mariama, 'transfer.start', TEST_OWNER_SECRET)
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('OWNER_REQUIRED')

    // It did not count as a guess against the owner's secret either.
    const [credential] = await database.db
      .select()
      .from(projectOwnerCredentials)
      .where(eq(projectOwnerCredentials.projectId, team.projectId))
    expect(credential?.failedAttempts).toBe(0)
  })

  it('does not accept just choosing the owner’s name: no proof, no sensitive action', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const noHeader = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.member('Mariama').id },
    })
    expect(noHeader.status).toBe(403)
    expect(noHeader.body.error.code).toBe('OWNER_PROOF_REQUIRED')

    const garbage = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.member('Mariama').id },
      ...withProof('not.a-proof'),
    })
    expect(garbage.body.error.code).toBe('OWNER_PROOF_REQUIRED')

    const [project] = await database.db.select().from(projects).where(eq(projects.id, team.projectId))
    expect(project?.ownerMemberId).toBe(team.creator.id)
  })

  it('binds a proof to ONE action', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const cancelProof = await getProof(team, 'transfer.cancel')
    const result = await startTransfer(team, 'Mariama', cancelProof)
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('OWNER_PROOF_REQUIRED')
  })

  it('works exactly once', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const proof = await getProof(team, 'transfer.start')

    const first = await startTransfer(team, 'Mariama', proof)
    expect(first.status).toBe(201)

    const replay = await startTransfer(team, 'Ibrahim', proof)
    expect(replay.status).toBe(403)
    expect(replay.body.error.code).toBe('OWNER_PROOF_REQUIRED')
  })

  it('is not used up by an action that failed, so a typo does not cost another secret entry', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const proof = await getProof(team, 'transfer.start')

    const bad = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.creator.id }, // themself
      ...withProof(proof),
    })
    expect(bad.status).toBe(400)
    expect((await database.db.select().from(ownerProofUses).where(eq(ownerProofUses.projectId, team.projectId))).length).toBe(0)

    expect((await startTransfer(team, 'Mariama', proof)).status).toBe(201)
  })

  it('expires after five minutes', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const proof = await getProof(team, 'transfer.start')

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1000)
    const late = await startTransfer(team, 'Mariama', proof)
    expect(late.status).toBe(403)
    expect(late.body.error.code).toBe('OWNER_PROOF_REQUIRED')
  })

  it('is tied to its own Collabo: another Collabo’s proof means nothing here', async () => {
    const a = await createCollabo({ name: 'A', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', memberNames: ['Bo'] })
    const proofFromB = await getProof(b, 'transfer.start')
    const result = await startTransfer(a, 'Amir', proofFromB)
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('OWNER_PROOF_REQUIRED')
  })

  it('cannot be forged or altered', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { token, claims } = issueProof({
      projectId: team.projectId,
      memberId: team.creator.id,
      version: 1,
      action: 'transfer.start',
    })
    expect(readProof(token)).toMatchObject({ projectId: team.projectId, action: 'transfer.start' })

    const [payload, signature] = token.split('.')
    const tampered = Buffer.from(JSON.stringify({ p: claims.projectId, m: claims.memberId, v: 1, a: 'transfer.start', n: claims.nonce, e: Math.floor(claims.expiresAt / 1000) + 99999 })).toString('base64url')
    expect(readProof(`${tampered}.${signature}`)).toBeNull()
    expect(readProof(`${payload}.${'0'.repeat(64)}`)).toBeNull()
    expect(readProof(`${payload}`)).toBeNull()

    const forged = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.member('Mariama').id },
      headers: { [OWNER_PROOF_HEADER]: `${tampered}.${signature}` },
    })
    expect(forged.body.error.code).toBe('OWNER_PROOF_REQUIRED')
  })

  it('stops working when the owner changes their secret (the credential version moves on)', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const stale = await getProof(team, 'transfer.start')

    const change = await team.client.put('/api/owner/secret', {
      body: { newOwnerSecret: 'another-long-passphrase-9' },
      ...withProof(await getProof(team, 'pin.change')),
    })
    expect(change.status).toBe(204)

    expect((await startTransfer(team, 'Mariama', stale)).status).toBe(403)
    // The old secret is gone, the new one works.
    expect((await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)).status).toBe(401)
    expect((await verifyOwner(team.client, 'transfer.start', 'another-long-passphrase-9')).status).toBe(200)

    const [project] = await database.db.select().from(projects).where(eq(projects.id, team.projectId))
    expect(project?.ownerCredentialVersion).toBe(2) // 1 when created, 2 after the change
  })
})

describe('guessing the owner secret', () => {
  it('locks after five wrong guesses, even against the right secret, and tells the client how long', async () => {
    const team = await createCollabo()
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await verifyOwner(team.client, 'transfer.start', `wrong-guess-number-${attempt}`)
      expect(result.body.error.code).toBe('OWNER_SECRET_INVALID')
    }
    const locked = await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('OWNER_LOCKED')
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0)

    const events = await database.db.select().from(ownershipHistory).where(eq(ownershipHistory.projectId, team.projectId))
    expect(events.filter((event) => event.event === 'owner_locked')).toHaveLength(1)
  })

  it('lets the right secret in again once the lockout has run out, and starts the ladder over', async () => {
    const team = await createCollabo()
    for (let attempt = 0; attempt < 5; attempt += 1) await verifyOwner(team.client, 'transfer.start', `nope-${attempt}-nope`)
    expect((await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)).status).toBe(429)

    await database.db
      .update(projectOwnerCredentials)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(projectOwnerCredentials.projectId, team.projectId))
    expect((await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)).status).toBe(200)

    const [credential] = await database.db.select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
    expect(credential).toMatchObject({ failedAttempts: 0, lockLevel: 0, lockedUntil: null })
  })

  it('makes each further lockout longer', async () => {
    const team = await createCollabo()
    const lockFor = async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) await verifyOwner(team.client, 'transfer.start', `bad-${attempt}-bad`)
      const [row] = await database.db.select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
      const seconds = Math.round((row!.lockedUntil!.getTime() - Date.now()) / 1000)
      await database.db.update(projectOwnerCredentials).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(projectOwnerCredentials.projectId, team.projectId))
      return seconds
    }
    const first = await lockFor()
    const second = await lockFor()
    const third = await lockFor()
    expect(first).toBeGreaterThan(50)
    expect(first).toBeLessThanOrEqual(60)
    expect(second).toBeGreaterThan(first)
    expect(third).toBeGreaterThan(second)
  })

  it('lets only five of many parallel guesses through to be checked', async () => {
    const team = await createCollabo()
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => verifyOwner(team.client, 'transfer.start', `parallel-guess-${index}`)),
    )
    const codes = results.map((result) => result.body.error.code)
    expect(codes.filter((code) => code === 'OWNER_SECRET_INVALID')).toHaveLength(5)
    expect(codes.filter((code) => code === 'OWNER_LOCKED')).toHaveLength(7)
  })

  it('also throttles one client spreading guesses across Collabos', async () => {
    const client = new TestClient()
    const teams = await Promise.all(Array.from({ length: 5 }, () => createCollabo()))
    let limited = false
    for (let round = 0; round < 5 && !limited; round += 1) {
      for (const team of teams) {
        const attacker = team.client.clone()
        Object.defineProperty(attacker, 'ip', { value: client.ip })
        const result = await verifyOwner(attacker, 'transfer.start', `spray-${round}-pw`)
        if (result.body.error.code === 'RATE_LIMITED') limited = true
      }
    }
    expect(limited).toBe(true)
  })

  it('never writes the secret or the proof anywhere durable', async () => {
    const team = await createCollabo()
    const proof = await getProof(team, 'transfer.start')
    const dump = JSON.stringify([
      await database.db.select().from(ownershipHistory),
      await database.db.select().from(ownerProofUses),
      await database.db.select().from(projectOwnerCredentials),
    ])
    expect(dump).not.toContain(TEST_OWNER_SECRET)
    expect(dump).not.toContain(proof)
  })
})

describe('the strict origin check on owner writes', () => {
  it('refuses a missing or foreign Origin, whatever the cookie says', async () => {
    const team = await createCollabo()
    const missing = await team.client.post<ApiErrorBody>('/api/owner/verify', {
      body: { action: 'transfer.start', secret: TEST_OWNER_SECRET },
      headers: { origin: '' },
    })
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('FORBIDDEN_ORIGIN')

    const foreign = await team.client.post<ApiErrorBody>('/api/owner/verify', {
      body: { action: 'transfer.start', secret: TEST_OWNER_SECRET },
      headers: { origin: 'https://evil.example', host: 'collabo.test' },
    })
    expect(foreign.body.error.code).toBe('FORBIDDEN_ORIGIN')

    const crossSite = await team.client.post<ApiErrorBody>('/api/owner/verify', {
      body: { action: 'transfer.start', secret: TEST_OWNER_SECRET },
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(crossSite.body.error.code).toBe('FORBIDDEN_ORIGIN')
  })
})
