import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { describeNetworkFailure, ZiphClient } from './client.js'

/**
 * The other client tests answer with a scripted `fetch`. These use the REAL `fetch` against a real
 * local HTTP server, because a failure with no HTTP answer at all (a wrong address, a key that cannot be
 * sent as a header, a timeout) is exactly what a scripted answer cannot show. Each of those used to be one
 * unexplained NETWORK_ERROR.
 */
let server: http.Server
let base: string
beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url?.startsWith('/redirect')) {
      response.statusCode = 302
      response.setHeader('location', 'https://example.com/')
      return void response.end()
    }
    if (request.url?.startsWith('/silent')) return // accepts the request and never answers
    response.setHeader('content-type', 'application/json')
    if (request.url?.startsWith('/v1/messages?limit=1')) {
      return void response.end(JSON.stringify({ data: { messages: [], next_cursor: null }, meta: { request_id: 'req-list' } }))
    }
    if (request.headers.authorization !== 'Bearer a-good-api-key') {
      response.statusCode = 401
      return void response.end(JSON.stringify({ data: null, error: { code: 'AUTH_REQUIRED', message: 'x' }, meta: { request_id: 'req-401' } }))
    }
    response.statusCode = 201
    response.end(JSON.stringify({ data: { id: 'm1', channel_type: 'whatsapp', status: 'accepted', recipient_masked: '+232•••', provider_message_id: 'p', failure_code: null }, meta: { request_id: 'req-1' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const BODY = JSON.stringify({ channel_type: 'whatsapp', to: '+23276123456', text: 'hi' })
const send = (baseUrl: string, apiKey = 'a-good-api-key', timeoutMs = 1500) =>
  new ZiphClient({ apiKey, baseUrl, timeoutMs }).send({ idempotencyKey: 'collabo-notification-1', body: BODY })

/** A port nothing is listening on (found by briefly listening, then closing). */
async function closedPort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

describe('with the real fetch', () => {
  it('a normal request works, with the options Collabo really uses', async () => {
    expect(await send(base)).toMatchObject({ kind: 'accepted', http: 201, providerId: 'm1' })
  })

  it('tells a wrong API key apart (an answer from the provider, not a network failure)', async () => {
    expect(await send(base, 'a-wrong-api-key')).toMatchObject({ kind: 'paused', health: 'auth_failed', code: 'AUTH_REQUIRED' })
  })

  it('an address that redirects is a setup problem, not a message that "may have been sent"', async () => {
    const outcome = await send(`${base}/redirect`)
    expect(outcome).toMatchObject({ kind: 'paused', health: 'misconfigured', code: 'NETWORK_REDIRECT' })
  })

  it('an API key with a character that cannot be sent is named as such, and nothing is sent', async () => {
    for (const key of ['a-good-api-key’', 'a-good-api-key​', 'a good key–']) {
      expect(await send(base, key)).toMatchObject({ kind: 'paused', health: 'misconfigured', code: 'REQUEST_HEADER_INVALID' })
    }
  })

  it('a name that cannot be found never reached the provider (so it is not "uncertain")', async () => {
    expect(await send('https://no-such-host.invalid')).toMatchObject({ kind: 'retry', code: 'NETWORK_DNS', uncertain: false })
  })

  it('a refused connection never reached the provider either', async () => {
    expect(await send(`http://127.0.0.1:${await closedPort()}`)).toMatchObject({ kind: 'retry', code: 'NETWORK_REFUSED', uncertain: false })
  })

  it('a request that is never answered may have been accepted, so it IS uncertain', async () => {
    expect(await send(`${base}/silent`, 'a-good-api-key', 400)).toMatchObject({ kind: 'retry', code: 'NETWORK_TIMEOUT', uncertain: true })
  })
})

describe('testing the connection without sending anything', () => {
  const check = (baseUrl: string, apiKey = 'a-good-api-key') => new ZiphClient({ apiKey, baseUrl, timeoutMs: 1500 }).checkConnection()

  it('is ok for a working address and key, and says so', async () => {
    expect(await check(base)).toEqual({ ok: true, requestId: 'req-list' })
  })

  it('names each problem the way an operator can act on it', async () => {
    expect(await check(`${base}/redirect`)).toMatchObject({ ok: false, code: 'NETWORK_REDIRECT', health: 'misconfigured' })
    expect(await check('https://no-such-host.invalid')).toMatchObject({ ok: false, code: 'NETWORK_DNS' })
    expect(await check(base, 'bad’key')).toMatchObject({ ok: false, code: 'REQUEST_HEADER_INVALID', health: 'misconfigured' })
  })

  it('does not put the message list, the key or the address into its answer', async () => {
    const result = JSON.stringify(await check('https://no-such-host.invalid', 'a-secret-key-value'))
    expect(result).not.toContain('a-secret-key-value')
    expect(result).not.toContain('no-such-host')
  })
})

describe('describeNetworkFailure', () => {
  it('uses only error names and codes, never message text', () => {
    const tricky = Object.assign(new TypeError('fetch failed https://secret.example/?key=abc'), { cause: { code: 'ECONNRESET', message: 'Bearer abc' } })
    expect(describeNetworkFailure(tricky)).toEqual({ code: 'NETWORK_RESET', uncertain: true, misconfigured: false })
    expect(describeNetworkFailure(new Error('anything'))).toEqual({ code: 'NETWORK_ERROR', uncertain: true, misconfigured: false })
    expect(describeNetworkFailure(null)).toEqual({ code: 'NETWORK_ERROR', uncertain: true, misconfigured: false })
  })
})
