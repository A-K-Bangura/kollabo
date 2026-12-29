import { describe, expect, it } from 'vitest'
import { parseResourceUrl, resourceHost, resourceKind, safeHref } from './resource-url.js'

describe('parseResourceUrl', () => {
  it.each([
    ['https://docs.google.com/document/d/abc/edit', 'https://docs.google.com/document/d/abc/edit', 'docs.google.com'],
    ['http://example.com', 'http://example.com/', 'example.com'],
    ['  https://www.Example.com/Path?q=1#top  ', 'https://www.example.com/Path?q=1#top', 'example.com'],
    ['HTTPS://EXAMPLE.COM', 'https://example.com/', 'example.com'],
    ['https://chat.whatsapp.com/AbCdEf123', 'https://chat.whatsapp.com/AbCdEf123', 'chat.whatsapp.com'],
    ['https://example.com:8443/a', 'https://example.com:8443/a', 'example.com'],
    ['https://münchen.example/', 'https://xn--mnchen-3ya.example/', 'xn--mnchen-3ya.example'],
  ])('accepts %s', (input, href, host) => {
    expect(parseResourceUrl(input)).toEqual({ ok: true, href, host })
  })

  it.each([
    '',
    '   ',
    'example.com',
    'www.example.com/page',
    '//example.com',
    'http:/example.com',
    'https:example.com',
    'https://',
    'https:///nothing',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'mailto:someone@example.com',
    'tel:+23270000000',
    'blob:https://example.com/abc',
    'vbscript:msgbox(1)',
    'https://example.com/a b',
    'https://exa\nmple.com',
    'https://example.com/\u0000',
    'https://example.com/\u200Bx'.replace('\u200B', '\u0085'),
    'https://user:pass@example.com/',
    'https://trusted.com@evil.com/',
    'https://:secret@example.com/',
    'https://exa mple.com',
    'https://example..com',
    'https://.example.com',
    'https:////example.com',
    'https://\\example.com',
    'https://[::1',
  ])('rejects %j', (input) => {
    expect(parseResourceUrl(input).ok).toBe(false)
  })

  it('rejects an address longer than the limit, and says so', () => {
    const result = parseResourceUrl(`https://example.com/${'a'.repeat(2100)}`)
    expect(result).toMatchObject({ ok: false })
    expect((result as { message: string }).message).toMatch(/2048/)
  })

  it('never throws, whatever it is given', () => {
    for (const input of ['\\\\server\\share', '😀', 'http://', 'https://%', 'https://a%zz.com', '\u0000']) {
      expect(() => parseResourceUrl(input)).not.toThrow()
    }
  })
})

describe('safeHref / resourceHost', () => {
  it('turns anything that is not a safe web address into no link at all', () => {
    expect(safeHref('https://example.com/a')).toBe('https://example.com/a')
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('data:text/html,hi')).toBeNull()
    expect(safeHref('')).toBeNull()
    expect(resourceHost('javascript:alert(1)')).toBe('')
  })

  it('shows only the website name, never the path or query', () => {
    expect(resourceHost('https://www.example.com/private/path?token=secret')).toBe('example.com')
  })
})

describe('resourceKind', () => {
  it.each([
    ['https://chat.whatsapp.com/Invite123', 'community'],
    ['https://discord.gg/abc', 'community'],
    ['https://t.me/somegroup', 'community'],
    ['https://docs.google.com/document/d/1/edit', 'document'],
    ['https://docs.google.com/spreadsheets/d/1/edit', 'document'],
    ['https://www.notion.so/page', 'document'],
    ['https://example.com/handbook.pdf', 'document'],
    ['https://drive.google.com/drive/folders/1AbC', 'folder'],
    ['https://docs.google.com/forms/d/e/1/viewform', 'form'],
    ['https://forms.gle/abc', 'form'],
    ['https://www.youtube.com/watch?v=x', 'video'],
    ['https://youtu.be/x', 'video'],
    ['https://github.com/a/b', 'code'],
    ['https://example.com', 'website'],
    ['https://evil-github.com/a', 'website'],
    ['https://notgithub.com/a', 'website'],
  ])('%s is a %s', (url, kind) => {
    expect(resourceKind(url)).toBe(kind)
  })
})
