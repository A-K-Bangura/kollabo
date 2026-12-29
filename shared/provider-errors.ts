/**
 * Plain-language explanations for the codes an administrator can see against a message or a connection
 * test: Ziph's own error codes and the few Collabo adds for failures that never got an answer.
 * Returns null for a code with nothing useful to add.
 */
const EXPLANATIONS: Record<string, string> = {
  NO_API_KEY: 'No Ziph API key is set. Add ZIPH_API_KEY in Vercel and redeploy.',
  AUTH_REQUIRED: 'Ziph rejected the API key. Check ZIPH_API_KEY (and that it has not been revoked).',
  FORBIDDEN: 'Ziph says this key may not do that. Check the key in the Ziph dashboard.',
  PLAN_EXPIRED: 'The WhatsApp plan has expired. Renew it in Ziph, then resume sending.',
  MESSAGE_QUOTA_EXCEEDED: 'The WhatsApp message allowance is used up. Add allowance in Ziph, then resume sending.',
  CHANNEL_DISCONNECTED: 'The WhatsApp channel is disconnected. Reconnect a device in the Ziph dashboard, then resume sending.',
  NOT_FOUND: 'Ziph could not find what we asked for, usually a wrong ZIPH_WHATSAPP_CHANNEL_ID.',
  VALIDATION_ERROR: 'Ziph refused the request as invalid.',
  NETWORK_DNS: 'The provider’s address could not be found. Check ZIPH_BASE_URL (it should be https://api.ziph.dev unless Ziph told you otherwise).',
  NETWORK_REDIRECT: 'The address redirected somewhere else, so it is not the API address. Set ZIPH_BASE_URL to exactly https://api.ziph.dev (no path).',
  NETWORK_REFUSED: 'The provider refused the connection. Check ZIPH_BASE_URL.',
  NETWORK_TLS: 'The secure connection to the provider failed. Check ZIPH_BASE_URL.',
  NETWORK_TIMEOUT: 'The provider did not answer in time. If it keeps happening, check ZIPH_BASE_URL and Ziph’s status.',
  NETWORK_RESET: 'The connection was cut off mid-request.',
  NETWORK_ERROR: 'The request failed before any answer came back (no more detail is available).',
  REQUEST_HEADER_INVALID:
    'The API key contains a character that cannot be sent (often a curly quote or a hidden space picked up when pasting). Re-enter ZIPH_API_KEY by typing or pasting it as plain text, then redeploy.',
  APP_URL_MISSING: 'APP_BASE_URL is not set, so messages have no website address to link back to. Set it in Vercel (for example https://your-site.com) and redeploy.',
  APP_URL_INVALID: 'APP_BASE_URL is set but unusable (it must be just the website, like https://your-site.com, with no path or query). Fix it in Vercel and redeploy.',
  APP_URL_INSECURE: 'Live sending needs APP_BASE_URL to be an https address, not http://localhost. Fix it in Vercel and redeploy.',
  MALFORMED_RESPONSE: 'Ziph answered in a way Collabo could not read.',
  SERVICE_UNAVAILABLE: 'Ziph says it is temporarily unavailable.',
  PROVIDER_UNAVAILABLE: 'The messaging provider behind Ziph is temporarily unavailable.',
  SEND_OUTCOME_UNKNOWN: 'Ziph could not confirm whether the message went out. It is retried with the same key, so it cannot be sent twice.',
  IDEMPOTENCY_CONFLICT: 'A bug: the same key was used for different content. Report it; do not retry.',
}

export function explainProviderCode(code: string | null | undefined): string | null {
  if (!code) return null
  return EXPLANATIONS[code] ?? (code.startsWith('HTTP_') ? `Ziph answered with an unexpected HTTP status (${code.slice(5)}).` : null)
}
