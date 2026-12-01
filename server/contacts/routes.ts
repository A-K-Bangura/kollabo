import type { Route } from '../router-types.js'
import {
  getWhatsappHandler,
  optOutHandler,
  resendHandler,
  startRemovalHandler,
  startVerificationHandler,
  verifyHandler,
} from './handlers.js'

/** A member's own WhatsApp number. Every write uses the strict origin check (see assertStrictOrigin). */
export const contactRoutes: Route[] = [
  { method: 'GET', path: '/api/me/whatsapp', handler: getWhatsappHandler },
  { method: 'POST', path: '/api/me/whatsapp/start-verification', handler: startVerificationHandler },
  { method: 'POST', path: '/api/me/whatsapp/verify', handler: verifyHandler },
  { method: 'POST', path: '/api/me/whatsapp/resend', handler: resendHandler },
  { method: 'POST', path: '/api/me/whatsapp/start-removal', handler: startRemovalHandler },
  { method: 'POST', path: '/api/me/whatsapp/opt-out', handler: optOutHandler },
]
