import type { WhatsappStatusDto } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasSeenWhatsappStep, markWhatsappStepSeen, shouldOfferWhatsappStep } from './step.js'

const status = (overrides: Partial<WhatsappStatusDto> = {}): WhatsappStatusDto => ({
  available: true,
  unavailableReason: null,
  state: 'none',
  maskedPhone: null,
  verifiedAt: null,
  consentedAt: null,
  optedOutAt: null,
  pending: null,
  consent: { version: '1', text: 'I agree' },
  settings: { assignment: true, upcoming: true, overdue: true, completion: false } as WhatsappStatusDto['settings'],
  projectPaused: false,
  ...overrides,
})

describe('when the WhatsApp step is offered', () => {
  it('is offered to someone with no number, when a code can really be sent, the first time', () => {
    expect(shouldOfferWhatsappStep(status(), false)).toBe(true)
  })

  it('is offered again to someone part-way through (a code is waiting to be entered)', () => {
    const pending = { purpose: 'enroll' as const, maskedTo: '+232•••111', expiresAt: '2027-01-01T00:00:00Z', resendsLeft: 3, canResendAt: '2027-01-01T00:00:00Z' }
    expect(shouldOfferWhatsappStep(status({ pending }), false)).toBe(true)
  })

  it.each(['off', 'dry_run', 'misconfigured', 'paused'] as const)('is never offered when a number cannot be checked (%s)', (reason) => {
    expect(shouldOfferWhatsappStep(status({ available: false, unavailableReason: reason }), false)).toBe(false)
  })

  it('is not offered to someone who already decided (a saved number, or messages turned off)', () => {
    expect(shouldOfferWhatsappStep(status({ state: 'active', maskedPhone: '+232•••111' }), false)).toBe(false)
    expect(shouldOfferWhatsappStep(status({ state: 'opted_out', maskedPhone: '+232•••111' }), false)).toBe(false)
  })

  it('is not offered again once it has been shown on this device', () => {
    expect(shouldOfferWhatsappStep(status(), true)).toBe(false)
  })
})

describe('remembering that it was shown', () => {
  const fakeStorage = () => {
    const data = new Map<string, string>()
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) }
  }
  afterEach(() => vi.unstubAllGlobals())

  it('is per Collabo and per person, so a shared device asks each of them once', () => {
    vi.stubGlobal('localStorage', fakeStorage())
    expect(hasSeenWhatsappStep('p1', 'm1')).toBe(false)
    markWhatsappStepSeen('p1', 'm1')
    expect(hasSeenWhatsappStep('p1', 'm1')).toBe(true)
    expect(hasSeenWhatsappStep('p1', 'm2')).toBe(false)
    expect(hasSeenWhatsappStep('p2', 'm1')).toBe(false)
  })

  it('never breaks when storage is unavailable or holds rubbish', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    })
    expect(hasSeenWhatsappStep('p1', 'm1')).toBe(false)
    expect(() => markWhatsappStepSeen('p1', 'm1')).not.toThrow()
    vi.stubGlobal('localStorage', { getItem: () => '{not json', setItem: () => undefined })
    expect(hasSeenWhatsappStep('p1', 'm1')).toBe(false)
  })
})
