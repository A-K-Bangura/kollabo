import type { Route } from '../router-types.js'
import {
  acceptTransferHandler,
  cancelTransferHandler,
  changeSecretHandler,
  completeSetupHandler,
  getOwnershipHandler,
  startTransferHandler,
  verifyOwnerHandler,
} from './handlers.js'

/**
 * Ownership, for project members. Every write here uses the strict origin check; the sensitive
 * ones also need a fresh, single-action owner proof (see guard.ts), which POST /api/owner/verify
 * issues in exchange for the owner's PIN or passphrase.
 */
export const ownerRoutes: Route[] = [
  { method: 'GET', path: '/api/owner', handler: getOwnershipHandler },
  { method: 'POST', path: '/api/owner/verify', handler: verifyOwnerHandler },
  { method: 'POST', path: '/api/owner/setup', handler: completeSetupHandler },
  { method: 'PUT', path: '/api/owner/secret', handler: changeSecretHandler },
  { method: 'POST', path: '/api/owner/transfers', handler: startTransferHandler },
  { method: 'DELETE', path: '/api/owner/transfers/:id', handler: cancelTransferHandler },
  { method: 'POST', path: '/api/owner/transfers/:id/accept', handler: acceptTransferHandler },
]
