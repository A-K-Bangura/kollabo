import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_TEXT_BYTES, PayloadError } from '../ziph/payload.js'
import { composeWhatsappBody, FOOTER_LABEL, withAppLink } from './footer.js'
import { messageText, otpText } from './messages.js'

const SITE = 'https://collabo.example.com'

describe('withAppLink', () => {
  it('puts the address on a line of its own, under a label, after a blank line', () => {
    expect(withAppLink('Hello there.', SITE)).toBe(`Hello there.\n\nVisit Collabo:\n${SITE}`)
    expect(FOOTER_LABEL).toBe('Visit Collabo:')
  })

  it('is safe to apply twice (or to anything already carrying a footer): it never repeats', () => {
    const once = withAppLink('Hello there.', SITE)
    expect(withAppLink(once, SITE)).toBe(once)
    expect(withAppLink(withAppLink(once, SITE), SITE)).toBe(once)
    // Composed with itself through any number of layers, still one footer.
    const layered = [1, 2, 3, 4].reduce((text) => withAppLink(text, SITE), 'Body')
    expect(layered.split('Visit Collabo:')).toHaveLength(2)
    expect(layered.split(SITE)).toHaveLength(2)
  })

  it('replaces a footer that carries a different address rather than adding a second', () => {
    const old = withAppLink('Body', 'https://old.example.com')
    expect(withAppLink(old, SITE)).toBe(`Body\n\nVisit Collabo:\n${SITE}`)
  })

  it('tolerates trailing blank lines and spaces, and Windows line endings, before the footer', () => {
    expect(withAppLink(`Body \n\n\n`, SITE)).toBe(`Body\n\nVisit Collabo:\n${SITE}`)
    expect(withAppLink(`Body\r\n\r\nVisit Collabo:\r\nhttps://old.example.com  \r\n`, SITE)).toBe(`Body\n\nVisit Collabo:\n${SITE}`)
  })

  it('only treats a footer at the very END as a footer', () => {
    const text = 'Mentions Visit Collabo:\nhttps://elsewhere.example.com in the middle.'
    const result = withAppLink(text, SITE)
    expect(result.startsWith(text)).toBe(true)
    expect(result.endsWith(`\n\nVisit Collabo:\n${SITE}`)).toBe(true)
  })

  it('keeps accents, emoji and non-latin text exactly', () => {
    const text = 'Collabo · Équipe 🚀\nHòla “Réunion” — 会议'
    expect(withAppLink(text, SITE).startsWith(text)).toBe(true)
  })

  it('leaves each real message intact and ends every one with the address', () => {
    const texts = [
      messageText('assignment', { projectName: 'Launch Crew', taskTitle: 'Review the dashboard', dueDate: '2027-01-05' }),
      messageText('upcoming', { projectName: 'Launch Crew', taskTitle: 'Review the dashboard', dueDate: '2027-01-05' }),
      messageText('overdue', { projectName: 'Launch Crew', taskTitle: 'Review the dashboard', dueDate: '2027-01-05' }),
      messageText('completion', { projectName: 'Launch Crew', taskTitle: 'Review the dashboard' }),
      otpText('123456', 10),
    ]
    for (const text of texts) {
      const result = withAppLink(text, SITE)
      expect(result.startsWith(text)).toBe(true)
      expect(result.endsWith(`\n\nVisit Collabo:\n${SITE}`)).toBe(true)
      expect(result.split(SITE)).toHaveLength(2)
    }
  })
})

describe('composeWhatsappBody', () => {
  const to = '+23276123456'

  it('freezes the text with its footer, in the same shape as before', () => {
    const { payload, body } = composeWhatsappBody({ to, text: 'Hi', channelId: '11111111-1111-4111-8111-111111111111', appUrl: SITE })
    expect(payload).toEqual({
      channel_type: 'whatsapp',
      to,
      text: `Hi\n\nVisit Collabo:\n${SITE}`,
      channel_id: '11111111-1111-4111-8111-111111111111',
    })
    expect(JSON.parse(body)).toEqual(payload)
  })

  it('is deterministic: the same inputs always make the same bytes', () => {
    const first = composeWhatsappBody({ to, text: 'Hi', appUrl: SITE }).body
    const second = composeWhatsappBody({ to, text: withAppLink('Hi', SITE), appUrl: SITE }).body
    expect(second).toBe(first)
  })

  it('counts the footer against the provider’s 4096-byte limit', () => {
    const footer = Buffer.byteLength(`\n\n${FOOTER_LABEL}\n${SITE}`)
    expect(() => composeWhatsappBody({ to, text: 'a'.repeat(MAX_TEXT_BYTES - footer), appUrl: SITE })).not.toThrow()
    expect(() => composeWhatsappBody({ to, text: 'a'.repeat(MAX_TEXT_BYTES - footer + 1), appUrl: SITE })).toThrow(PayloadError)
    // Multi-byte characters count by bytes, not letters. This text fits on its own and is too long only because of the footer.
    const euros = Math.floor((MAX_TEXT_BYTES - footer) / 3) + 1
    expect(Buffer.byteLength('€'.repeat(euros))).toBeLessThanOrEqual(MAX_TEXT_BYTES)
    expect(() => composeWhatsappBody({ to, text: '€'.repeat(euros), appUrl: SITE })).toThrow(/limit/)
    expect(() => composeWhatsappBody({ to, text: '€'.repeat(euros - 1), appUrl: SITE })).not.toThrow()
  })

  it('every real message is far inside the limit, even at its longest', () => {
    const longest = messageText('assignment', { projectName: 'P'.repeat(500), taskTitle: 'T'.repeat(500), dueDate: '2027-01-05' })
    const { payload } = composeWhatsappBody({ to, text: longest, appUrl: `https://${'a'.repeat(63)}.${'b'.repeat(63)}.example.com` })
    expect(Buffer.byteLength(payload.text)).toBeLessThan(600)
  })
})

/**
 * "Every message carries the link" only holds if every message is built the same way. The raw payload
 * builder has no footer, so nothing outside the composer may call it.
 */
describe('there is one way to build a message body', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const sources = (directory: string): string[] =>
    readdirSync(directory).flatMap((name) => {
      const full = path.join(directory, name)
      if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sources(full)
      return full.endsWith('.ts') && !full.endsWith('.test.ts') ? [full] : []
    })

  it('only the footer composer calls buildWhatsappText', () => {
    const callers = sources(root)
      .filter((file) => /\bbuildWhatsappText\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file))
      .sort()
    // The definition itself (payload.ts) and its one caller.
    expect(callers).toEqual(['notifications/footer.ts', 'ziph/payload.ts'])
  })

  it('dispatch and the verification code both go through it', () => {
    for (const file of ['notifications/dispatch.ts', 'contacts/service.ts']) {
      expect(readFileSync(path.join(root, file), 'utf8')).toMatch(/\bcomposeWhatsappBody\s*\(/)
    }
  })
})
