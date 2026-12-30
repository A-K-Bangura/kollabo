import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import { projectRoutes } from '../project-routes.js'
import { MEMBER_ROUTES } from '../router.js'
import { createCollabo, TestClient, type Collabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'

/**
 * The authorization map of the whole member API, reviewed line by line. If a route is added, removed or changes what
 * it is allowed to do, this test fails until the table below is edited on purpose. (Every project route must name its
 * policy, which TypeScript already insists on; this makes the CHOICE visible and reviewed.)
 */
const REVIEWED = [
  'GET /members read',
  'POST /members manage proof:members.add',
  'PATCH /members/:id manage',
  'DELETE /members/:id manage',
  'POST /members/:id/deactivate manage',
  'POST /members/:id/reactivate manage proof:members.add',
  'POST /members/:id/credential/reset manage proof:credential.reset',
  'GET /tasks read',
  'POST /tasks manage',
  'GET /tasks/:id read',
  'PATCH /tasks/:id manage',
  'DELETE /tasks/:id manage',
  'GET /tasks/:id/activity read',
  'PUT /tasks/:id/assignees/:memberId/status self',
  'POST /tasks/:id/reopen manage',
  'PUT /tasks/:id/note self',
  'DELETE /tasks/:id/note self',
  'GET /tasks/:id/note/revisions read',
  'GET /resources read',
  'POST /resources manage',
  'PATCH /resources/:id manage',
  'DELETE /resources/:id manage',
]

let database: TestDatabase
let team: Collabo
beforeAll(async () => {
  database = await createTestDatabase()
  team = await createCollabo({ name: 'Walk', mode: 'managed', memberNames: ['Mariama'] })
})
afterAll(() => database.close())

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody | null)?.error?.code
const fill = (path: string) => path.replace(/:[A-Za-z]+/g, () => randomUUID())

describe('the project routes, as reviewed', () => {
  it('are exactly the table above, each with its policy and proof', () => {
    const actual = projectRoutes.map((route) => `${route.method} ${route.path} ${route.policy}${route.proof ? ` proof:${route.proof}` : ''}`)
    expect(actual).toEqual(REVIEWED)
  })

  it('every management route turns a participant away, whatever they send, before doing anything', async () => {
    const mariama = team.as('Mariama')
    for (const route of projectRoutes.filter((candidate) => candidate.policy === 'manage')) {
      const result = await mariama.send(route.method, `/api${fill(route.path)}`, route.method === 'GET' ? {} : { body: {} })
      expect(result.status, `${route.method} ${route.path}`).toBe(403)
      expect(codeOf(result), `${route.method} ${route.path}`).toBe('MANAGER_REQUIRED')
    }
  })

  it('every other route lets a participant in (what they then get is the route’s own business)', async () => {
    const mariama = team.as('Mariama')
    for (const route of projectRoutes.filter((candidate) => candidate.policy !== 'manage')) {
      const result = await mariama.send(route.method, `/api${fill(route.path)}`, route.method === 'GET' ? {} : { body: {} })
      expect(codeOf(result), `${route.method} ${route.path}`).not.toBe('MANAGER_REQUIRED')
    }
  })

  it('the organiser is never turned away by the policy (a PIN or validation may still apply)', async () => {
    for (const route of projectRoutes) {
      const result = await team.client.send(route.method, `/api${fill(route.path)}`, route.method === 'GET' ? {} : { body: {} })
      expect(codeOf(result), `${route.method} ${route.path}`).not.toBe('MANAGER_REQUIRED')
    }
  })

  it('every action that needs the owner’s PIN asks for it, even of the organiser', async () => {
    for (const route of projectRoutes.filter((candidate) => candidate.proof)) {
      const result = await team.client.send(route.method, `/api${fill(route.path)}`, { body: {} })
      expect(codeOf(result), `${route.method} ${route.path}`).toBe('OWNER_PROOF_REQUIRED')
    }
  })
})

describe('every route a visitor with no session can reach', () => {
  /** The only member-API routes that answer someone with no session at all, and why. */
  const PUBLIC = new Set([
    'POST /api/projects', // making a new Collabo
    'POST /api/session', // entering a code
    'GET /api/session', // an empty list, not an error, before anyone has entered anything
    'DELETE /api/session', // leaving is always allowed
    'DELETE /api/session/:projectId',
    'POST /api/session/switch', // checks the browser's own cookie
    'GET /api/enroll/:token', // the public sign-up page
    'POST /api/enroll/:token',
    'POST /api/enroll/:token/confirm',
  ])

  it('is exactly the reviewed list, and everything else needs a session', async () => {
    const stranger = new TestClient()
    for (const route of MEMBER_ROUTES) {
      const key = `${route.method} ${route.path}`
      if (PUBLIC.has(key)) continue
      const result = await stranger.send(route.method, fill(route.path), route.method === 'GET' ? {} : { body: {} })
      expect([401, 403], `${key} answered ${result.status} ${codeOf(result)}`).toContain(result.status)
      expect(['UNAUTHENTICATED', 'INTERNAL_AUTH_REQUIRED'], key).toContain(codeOf(result))
    }
  })

  it('and none of the public ones returns anything private to a stranger', async () => {
    const stranger = new TestClient()
    for (const route of MEMBER_ROUTES.filter((candidate) => candidate.method === 'GET' && PUBLIC.has(`GET ${candidate.path}`))) {
      const result = await stranger.send('GET', fill(route.path).replace(/\/[0-9a-f-]{36}$/, '/nothing.here'))
      const text = JSON.stringify(result.body)
      expect(text).not.toContain(team.projectId)
      expect(text).not.toContain('Mariama')
    }
  })
})
