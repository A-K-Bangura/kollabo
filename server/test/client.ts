import { randomInt } from 'node:crypto'
import * as entry from '../../api/index.js'
import { MEMBER_HEADER } from '../../shared/constants.js'
import type { CreateProjectResponse, MemberDto, TaskDto } from '../../shared/types.js'

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface ApiResult<T = unknown> {
  status: number
  body: T
  headers: Headers
  setCookies: string[]
}

export interface SendOptions {
  body?: unknown
  /** Raw body text, to send malformed JSON. */
  rawBody?: string
  headers?: Record<string, string>
  /** Acting member header: defaults to the client's current member; null omits it. */
  actor?: string | null
}

/**
 * A stand-in for one browser: keeps its own cookie jar and client IP, and calls
 * the real exported route handlers exactly as Vercel would (Request in, Response out).
 */
export class TestClient {
  readonly ip = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`
  memberId: string | null = null
  private readonly jar = new Map<string, string>()

  get sessionCookie(): string | undefined {
    return this.jar.get('collabo_session')
  }

  setSessionCookie(value: string): void {
    this.jar.set('collabo_session', value)
  }

  setCookie(name: string, value: string): void {
    this.jar.set(name, value)
  }

  /** A second browser carrying a copy of this browser's cookie. */
  clone(): TestClient {
    const copy = new TestClient()
    for (const [name, value] of this.jar) copy.jar.set(name, value)
    copy.memberId = this.memberId
    return copy
  }

  async send<T = unknown>(
    method: Method,
    path: string,
    options: SendOptions = {},
  ): Promise<ApiResult<T>> {
    const headers = new Headers({
      'x-real-ip': this.ip,
      ...(options.body !== undefined || options.rawBody !== undefined
        ? { 'content-type': 'application/json' }
        : {}),
      ...options.headers,
    })
    // A browser always names its origin on a write. (Tests that need it absent or foreign pass `origin` themselves.)
    if (method !== 'GET' && !headers.has('origin')) headers.set('origin', 'https://collabo.test')
    const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ')
    if (cookie) headers.set('cookie', cookie)
    const actor = options.actor === undefined ? this.memberId : options.actor
    if (actor) headers.set(MEMBER_HEADER, actor)

    const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
    // The real Vercel entry point: one function serving every /api route.
    const response = await entry[method](
      new Request(`https://collabo.test${path}`, { method, headers, body }),
    )

    const setCookies = response.headers.getSetCookie()
    for (const raw of setCookies) {
      const [pair = '', ...attributes] = raw.split(';').map((part) => part.trim())
      const separator = pair.indexOf('=')
      const name = pair.slice(0, separator)
      const value = pair.slice(separator + 1)
      const expired = attributes.some((attribute) => attribute.toLowerCase() === 'max-age=0')
      if (expired || value === '') this.jar.delete(name)
      else this.jar.set(name, value)
    }

    const text = await response.text()
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : null) as T,
      headers: response.headers,
      setCookies,
    }
  }

  get = <T>(path: string, options?: SendOptions) => this.send<T>('GET', path, options)
  post = <T>(path: string, options?: SendOptions) => this.send<T>('POST', path, options)
  put = <T>(path: string, options?: SendOptions) => this.send<T>('PUT', path, options)
  patch = <T>(path: string, options?: SendOptions) => this.send<T>('PATCH', path, options)
  delete = <T>(path: string, options?: SendOptions) => this.send<T>('DELETE', path, options)
}

/** The owner PIN/passphrase every test Collabo is created with. */
export const TEST_OWNER_SECRET = 'correct horse battery staple'

export interface Collabo {
  /** Signed in, acting as the creator. */
  client: TestClient
  /** The creator's owner PIN/passphrase. */
  ownerSecret: string
  projectId: string
  code: string
  creator: MemberDto
  members: MemberDto[]
  /** A member by name. */
  member: (name: string) => MemberDto
  /**
   * A second browser in the same Collabo, acting as the named member. In a Managed Collabo it is genuinely signed in
   * as that person with their personal access code (there is no other way in).
   */
  as: (name: string) => TestClient
  mode: 'collaborative' | 'managed'
  /** Managed: everyone's personal access code, by name, as issued at creation. */
  codes: Record<string, string>
}

/** Creates a Collabo through the public API; the returned client is signed in as its creator. */
export async function createCollabo(
  options: {
    name?: string
    creatorName?: string
    memberNames?: string[]
    ownerSecret?: string
    mode?: 'collaborative' | 'managed'
  } = {},
): Promise<Collabo> {
  const ownerSecret = options.ownerSecret ?? TEST_OWNER_SECRET
  const client = new TestClient()
  const result = await client.post<CreateProjectResponse>('/api/projects', {
    body: {
      name: options.name ?? 'Test Collabo',
      creatorName: options.creatorName ?? 'Alhaji',
      memberNames: options.memberNames ?? ['Mariama', 'Ibrahim'],
      ownerSecret,
      ...(options.mode ? { mode: options.mode } : {}),
    },
  })
  if (result.status !== 201) throw new Error(`createCollabo failed: ${JSON.stringify(result.body)}`)

  const { project, members, creatorMemberId, accessCode, credentials } = result.body
  const creator = members.find((member) => member.id === creatorMemberId)
  if (!creator) throw new Error('creator missing from members')
  client.memberId = creator.id

  const member = (name: string): MemberDto => {
    const found = members.find((candidate) => candidate.name === name)
    if (!found) throw new Error(`No member named ${name}`)
    return found
  }
  const codes: Record<string, string> = Object.fromEntries((credentials ?? []).map((issued) => [issued.name, issued.code]))
  const signedIn = new Map<string, TestClient>()
  const as = (name: string): TestClient => {
    if (project.mode === 'managed') {
      const existing = signedIn.get(name)
      if (existing) return existing
      throw new Error(`${name} is not signed in: call signInAll() first, or use signInAs(name)`)
    }
    const copy = client.clone()
    copy.memberId = member(name).id
    return copy
  }
  const collabo: Collabo = {
    client,
    ownerSecret,
    projectId: project.id,
    code: accessCode ?? '',
    creator,
    members,
    member,
    as,
    mode: project.mode,
    codes,
  }
  // A Managed Collabo's people each sign in with their own code, exactly as they would on their own phone.
  if (project.mode === 'managed') {
    for (const person of members) {
      if (person.id === creatorMemberId) {
        signedIn.set(person.name, client)
        continue
      }
      const browser = await signInWithPersonalCode(codes[person.name]!)
      browser.memberId = person.id
      signedIn.set(person.name, browser)
    }
  }
  return collabo
}

/** Signs a fresh browser in with a Managed member's personal access code. */
export async function signInWithPersonalCode(code: string): Promise<TestClient> {
  const client = new TestClient()
  const result = await client.post('/api/session', { body: { code } })
  if (result.status !== 200) throw new Error(`personal sign-in failed: ${JSON.stringify(result.body)}`)
  return client
}

/** Signs a fresh browser in with a code, as a teammate would. */
export async function joinWithCode(code: string): Promise<TestClient> {
  const client = new TestClient()
  const result = await client.post('/api/session', { body: { code } })
  if (result.status !== 200) throw new Error(`joinWithCode failed: ${JSON.stringify(result.body)}`)
  return client
}

export async function createTask(
  client: TestClient,
  input: Record<string, unknown> = {},
): Promise<TaskDto> {
  // Every task needs at least one assignee: default to the creator.
  const assignees =
    'assigneeIds' in input || 'assignedToMemberId' in input
      ? {}
      : { assigneeIds: client.memberId ? [client.memberId] : [] }
  const result = await client.post<{ task: TaskDto }>('/api/tasks', {
    body: { title: 'Finish landing page', ...assignees, ...input },
  })
  if (result.status !== 201) throw new Error(`createTask failed: ${JSON.stringify(result.body)}`)
  return result.body.task
}
