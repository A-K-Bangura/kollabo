import { describe, expect, it } from 'vitest'
import { isIosDevice, isSnoozed, isStandaloneDisplay, SNOOZE_MS } from './install'

describe('knowing when there is nothing to offer', () => {
  it('treats the installed app (any platform) as already installed', () => {
    expect(isStandaloneDisplay({ matchesStandalone: true })).toBe(true)
    expect(isStandaloneDisplay({ matchesStandalone: false, navigatorStandalone: true })).toBe(true)
    expect(isStandaloneDisplay({ matchesStandalone: false, navigatorStandalone: false })).toBe(false)
    expect(isStandaloneDisplay({ matchesStandalone: false })).toBe(false)
  })
})

describe('recognising iPhone and iPad, where the person has to install by hand', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1'
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15'

  it('recognises iPhone, iPad and iPod by their user agent', () => {
    expect(isIosDevice({ userAgent: iphone, platform: 'iPhone', maxTouchPoints: 5 })).toBe(true)
    expect(isIosDevice({ userAgent: 'x (iPad; CPU OS 17)', platform: 'iPad', maxTouchPoints: 5 })).toBe(true)
  })

  it('recognises iPadOS Safari, which reports itself as a Mac but has a touch screen', () => {
    expect(isIosDevice({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true)
  })

  it('does not mistake a real Mac or an Android phone for one', () => {
    expect(isIosDevice({ userAgent: mac, platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false)
    expect(isIosDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/124 Mobile', platform: 'Linux armv81', maxTouchPoints: 5 })).toBe(false)
  })
})

describe('"Not now"', () => {
  const now = Date.UTC(2026, 11, 1)

  it('stays quiet for two weeks, then asks again', () => {
    expect(isSnoozed(String(now - 13 * 24 * 60 * 60 * 1000), now)).toBe(true)
    expect(isSnoozed(String(now - SNOOZE_MS - 1), now)).toBe(false)
  })

  it('never silences anything on bad or missing data', () => {
    for (const junk of [null, '', 'abc', '0', '-5', 'NaN']) expect(isSnoozed(junk, now)).toBe(false)
  })
})
