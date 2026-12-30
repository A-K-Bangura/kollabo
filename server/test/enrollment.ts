import { randomBytes, randomUUID } from 'node:crypto'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { EnrollmentDto, EnrollResponse, PublicEnrollmentDto } from '../../shared/types.js'
import { TestClient, type ApiResult, type Collabo } from './client.js'
import { getProof, withProof } from './owner.js'

/** The owner changes enrollment, exactly as their screen does: a fresh proof, then the version they last read. */
export async function configure(
  team: Collabo,
  update: Record<string, unknown>,
): Promise<ApiResult<{ enrollment: EnrollmentDto } & ApiErrorBody>> {
  const current = await team.client.get<{ enrollment: EnrollmentDto }>('/api/project/enrollment')
  if (current.status !== 200) throw new Error(`could not read enrollment: ${JSON.stringify(current.body)}`)
  return team.client.put<{ enrollment: EnrollmentDto } & ApiErrorBody>('/api/project/enrollment', {
    body: { expectedVersion: current.body.enrollment.version, ...update },
    ...withProof(await getProof(team, 'enrollment.configure')),
  })
}

/** Opens sign-up with the given limit and returns the public token. Fails loudly if it does not work. */
export async function openEnrollment(team: Collabo, extra: Record<string, unknown> = {}): Promise<{ token: string; enrollment: EnrollmentDto }> {
  const result = await configure(team, { action: 'open', ...extra })
  if (result.status !== 200 || !result.body.enrollment.token) throw new Error(`open failed: ${JSON.stringify(result.body)}`)
  return { token: result.body.enrollment.token, enrollment: result.body.enrollment }
}

export const publicInfo = (client: TestClient, token: string) =>
  client.get<PublicEnrollmentDto>(`/api/enroll/${token}`)

export function newAttempt(): { attemptId: string; attemptSecret: string } {
  return { attemptId: randomUUID(), attemptSecret: randomBytes(24).toString('base64url') }
}

/** A stranger joins through the public link. */
export function join(
  client: TestClient,
  token: string,
  displayName: string,
  attempt = newAttempt(),
  extra: Record<string, unknown> = {},
) {
  return client.post<EnrollResponse & ApiErrorBody>(`/api/enroll/${token}`, {
    body: { ...attempt, displayName, ...extra },
  })
}
