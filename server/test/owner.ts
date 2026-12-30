import type { ApiErrorBody } from '../../shared/errors.js'
import type {
  OwnerProofResponse,
  OwnershipDto,
  StartTransferResponse,
} from '../../shared/types.js'
import { OWNER_PROOF_HEADER } from '../ownership/proof.js'
import type { ApiResult, Collabo, TestClient } from './client.js'

export type { OwnerAction } from '../../shared/constants.js'
import type { OwnerAction } from '../../shared/constants.js'

/** Presents the owner secret and returns the whole response (so tests can look at failures too). */
export function verifyOwner(client: TestClient, action: OwnerAction, secret: string) {
  return client.post<OwnerProofResponse & ApiErrorBody>('/api/owner/verify', { body: { action, secret } })
}

/** A fresh proof for one action, as the owner's screen would obtain it. */
export async function getProof(team: Pick<Collabo, 'client' | 'ownerSecret'>, action: OwnerAction): Promise<string> {
  const result = await verifyOwner(team.client, action, team.ownerSecret)
  if (result.status !== 200) throw new Error(`verify failed: ${JSON.stringify(result.body)}`)
  return result.body.proof
}

export const withProof = (proof: string) => ({ headers: { [OWNER_PROOF_HEADER]: proof } })

/** Starts a transfer to the named member, as the owner. Returns the raw response. */
export async function startTransfer(team: Collabo, recipientName: string, proof?: string) {
  return team.client.post<StartTransferResponse & ApiErrorBody>('/api/owner/transfers', {
    body: { recipientMemberId: team.member(recipientName).id },
    ...withProof(proof ?? (await getProof(team, 'transfer.start'))),
  })
}

export async function ownershipOf(client: TestClient): Promise<OwnershipDto> {
  const result: ApiResult<{ ownership: OwnershipDto }> = await client.get('/api/owner')
  return result.body.ownership
}

export function acceptTransfer(
  client: TestClient,
  transferId: string,
  transferSecret: string,
  newOwnerSecret = 'a-brand-new-owner-secret',
) {
  return client.post<{ ownership: OwnershipDto } & ApiErrorBody>(`/api/owner/transfers/${transferId}/accept`, {
    body: { transferSecret, newOwnerSecret },
  })
}
