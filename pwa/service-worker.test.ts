import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderServiceWorker } from './build-sw.ts'

const template = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')
const ORIGIN = 'https://collabo.test'

describe('building the service worker', () => {
  const files = new Map<string, string>([
    ['/index.html', '<html>v1</html>'],
    ['/assets/app-abc.js', 'console.log(1)'],
  ])

  it('fills in the file list and a version, and is still valid JavaScript', () => {
    const rendered = renderServiceWorker(template, files)
    expect(rendered).toMatch(/const VERSION = "[0-9a-f]{12}"/)
    expect(rendered).toContain('"/assets/app-abc.js"')
    expect(rendered).toContain('"/index.html"')
    expect(() => new vm.Script(rendered)).not.toThrow()
    expect(rendered).not.toContain('__VERSION__')
  })

  it('is deterministic, and changes version when any kept file changes', () => {
    const same = renderServiceWorker(template, new Map([...files].reverse()))
    expect(same).toBe(renderServiceWorker(template, files))

    const edited = renderServiceWorker(template, new Map(files).set('/index.html', '<html>v2</html>'))
    expect(edited).not.toBe(same)
    const added = renderServiceWorker(template, new Map(files).set('/icons/new.png', 'x'))
    expect(added).not.toBe(same)
  })

  it('refuses a template that has lost its placeholders rather than shipping a worker with no files', () => {
    expect(() => renderServiceWorker('self.addEventListener("fetch", () => {})', files)).toThrow(
      /placeholders/,
    )
  })
})

describe('the web app manifest', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'),
  ) as {
    name: string
    short_name: string
    start_url: string
    scope: string
    display: string
    background_color: string
    theme_color: string
    icons: { src: string; sizes: string; type: string; purpose: string }[]
  }

  /** Width and height from a PNG's header, so the declared sizes can be checked against the real files. */
  function pngSize(file: string): [number, number] {
    const bytes = readFileSync(new URL(`../public${file}`, import.meta.url))
    expect(bytes.subarray(1, 4).toString()).toBe('PNG')
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  }

  it('is installable: a name, a standalone display, a start page inside its scope', () => {
    expect(manifest.name).toBe('Collabo')
    expect(manifest.display).toBe('standalone')
    expect(manifest.start_url.startsWith(manifest.scope)).toBe(true)
  })

  it('has 192 and 512 icons plus a maskable one, and they are really that size', () => {
    const sizes = manifest.icons.map((icon) => icon.sizes)
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']))
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true)
    for (const icon of manifest.icons) {
      const [width, height] = pngSize(icon.src)
      expect(`${width}x${height}`, icon.src).toBe(icon.sizes)
    }
    expect(pngSize('/icons/apple-touch-icon.png')).toEqual([180, 180])
  })

  it("uses the app's own colours, and the page links to it", () => {
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
    expect(css).toContain(`--canvas: ${manifest.background_color}`)
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"')
    expect(html).toContain('rel="apple-touch-icon"')
  })
})

/* -------------------------------------------------------------------------- */
/* The worker's behaviour, run in a sandbox with a fake cache and network.     */
/* -------------------------------------------------------------------------- */

const keyOf = (input: string | Request) => new URL(typeof input === 'string' ? input : input.url, ORIGIN).href

class FakeCache {
  store = new Map<string, Response>()
  async match(input: string | Request) {
    return this.store.get(keyOf(input))?.clone()
  }
  async put(input: string | Request, response: Response) {
    this.store.set(keyOf(input), response)
  }
  async addAll(requests: Request[]) {
    for (const request of requests) {
      const response = await sandbox.fetch(request)
      if (!response.ok) throw new TypeError(`bad response for ${request.url}`)
      await this.put(request, response)
    }
  }
}

class FakeCacheStorage {
  caches = new Map<string, FakeCache>()
  async open(name: string) {
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache())
    return this.caches.get(name)!
  }
  async keys() {
    return [...this.caches.keys()]
  }
  async delete(name: string) {
    return this.caches.delete(name)
  }
}

interface FetchEventResult {
  handled: boolean
  response?: Promise<Response>
}

let sandbox: ReturnType<typeof loadWorker>

function loadWorker(version = 'v1', precache = ['/index.html', '/assets/app-1.js']) {
  const listeners: Record<string, (event: unknown) => void> = {}
  const storage = new FakeCacheStorage()
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners[type] = listener
    },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => undefined) },
  }
  const network = vi.fn<(request: Request, init?: RequestInit) => Promise<Response>>()
  const fetch = (input: Request | string, init?: RequestInit) =>
    network(typeof input === 'string' ? new Request(new URL(input, ORIGIN)) : input, init)

  const source = renderServiceWorker(
    template,
    new Map(precache.map((url) => [url, `${version}:${url}`])),
  ).replace(/const VERSION = "[0-9a-f]+"/, `const VERSION = "${version}"`)
  // In a browser a relative URL resolves against the worker's own location; Node needs telling.
  class RelativeRequest extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === 'string' ? new URL(input, ORIGIN) : input, init)
    }
  }
  vm.runInNewContext(source, {
    self,
    caches: storage,
    fetch,
    Request: RelativeRequest,
    Response,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
  })

  const pending: Promise<unknown>[] = []
  return {
    self,
    storage,
    network,
    fetch,
    async lifecycle(type: 'install' | 'activate') {
      listeners[type]!({ waitUntil: (promise: Promise<unknown>) => pending.push(promise) })
      await Promise.all(pending.splice(0))
    },
    message(data: unknown) {
      listeners.message!({ data })
    },
    request(input: string | Request): FetchEventResult {
      const request = typeof input === 'string' ? new Request(new URL(input, ORIGIN)) : input
      const result: FetchEventResult = { handled: false }
      listeners.fetch!({
        request,
        respondWith: (response: Promise<Response>) => {
          result.handled = true
          result.response = response
        },
      })
      return result
    },
  }
}

/** Same-origin responses in a browser have type "basic"; Node's Response does not set it. */
const basic = (body: string, status = 200) => {
  const response = new Response(body, { status })
  Object.defineProperty(response, 'type', { value: 'basic' })
  return response
}
const page = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html' } })
const navigation = (path: string) => {
  const request = new Request(new URL(path, ORIGIN))
  Object.defineProperty(request, 'mode', { value: 'navigate' })
  return request
}

describe('the service worker', () => {
  beforeEach(() => {
    sandbox = loadWorker()
    // What the server says at install time; tests switch to `fresh:` to prove what comes from where.
    sandbox.network.mockImplementation(async (request) => basic(`installed:${new URL(request.url).pathname}`))
  })
  afterEach(() => vi.useRealTimers())

  it('keeps the app shell and built files when it installs, and never skips the waiting line', async () => {
    await sandbox.lifecycle('install')
    const cache = await sandbox.storage.open('collabo-shell-v1')
    expect([...cache.store.keys()].sort()).toEqual([`${ORIGIN}/assets/app-1.js`, `${ORIGIN}/index.html`])
    expect(sandbox.self.skipWaiting).not.toHaveBeenCalled()
  })

  it('fails to install, and so leaves the old version running, if a file cannot be fetched', async () => {
    sandbox.network
      .mockResolvedValueOnce(new Response('ok'))
      .mockResolvedValueOnce(new Response('nope', { status: 500 }))
    await expect(sandbox.lifecycle('install')).rejects.toThrow()
  })

  it('never touches the API, other origins, or anything but GET', () => {
    expect(sandbox.request('/api/tasks').handled).toBe(false)
    expect(sandbox.request('/api/admin/me').handled).toBe(false)
    expect(sandbox.request('/api').handled).toBe(false)
    expect(sandbox.request('https://elsewhere.example/app.js').handled).toBe(false)
    expect(
      sandbox.request(new Request(new URL('/index.html', ORIGIN), { method: 'POST', body: '{}' })).handled,
    ).toBe(false)
    expect(sandbox.network).not.toHaveBeenCalled()
  })

  it('asks the server first for a page, and returns exactly what it says', async () => {
    await sandbox.lifecycle('install')
    sandbox.network.mockResolvedValue(page('fresh from the server'))
    const result = sandbox.request(navigation('/team'))
    expect(await (await result.response!).text()).toBe('fresh from the server')
  })

  it('opens the saved app shell for any page when there is no network', async () => {
    await sandbox.lifecycle('install')
    sandbox.network.mockRejectedValue(new TypeError('offline'))
    for (const path of ['/', '/today', '/admin/projects']) {
      const result = sandbox.request(navigation(path))
      expect(await (await result.response!).text()).toBe('installed:/index.html')
    }
  })

  it('falls back to the shell when the network is too slow, instead of leaving a blank screen', async () => {
    await sandbox.lifecycle('install')
    vi.useFakeTimers()
    sandbox = loadWorker()
    await sandbox.lifecycle('install').catch(() => undefined)
    sandbox.network.mockImplementation(
      (_request, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new TypeError('aborted'))),
        ),
    )
    const shell = await sandbox.storage.open('collabo-shell-v1')
    await shell.put('/index.html', new Response('cached shell'))
    const result = sandbox.request(navigation('/tasks'))
    await vi.advanceTimersByTimeAsync(4100)
    expect(await (await result.response!).text()).toBe('cached shell')
  })

  it('gives the browser its normal offline error when there is no saved shell either', async () => {
    sandbox.network.mockRejectedValue(new TypeError('offline'))
    const result = sandbox.request(navigation('/'))
    expect((await result.response!).type).toBe('error')
  })

  it('serves built files from the saved copy without going to the network', async () => {
    await sandbox.lifecycle('install')
    sandbox.network.mockClear()
    sandbox.network.mockImplementation(async (request) => basic(`fresh:${new URL(request.url).pathname}`))
    const result = sandbox.request('/assets/app-1.js')
    expect(await (await result.response!).text()).toBe('installed:/assets/app-1.js')
    expect(sandbox.network).not.toHaveBeenCalled()
  })

  it('keeps later-loaded built files (the admin area) for next time, but not other things', async () => {
    await sandbox.lifecycle('install')
    await (await sandbox.request('/assets/AdminApp-xyz.js').response!).text()
    const cache = await sandbox.storage.open('collabo-shell-v1')
    expect(cache.store.has(`${ORIGIN}/assets/AdminApp-xyz.js`)).toBe(true)

    await (await sandbox.request('/something-else.json').response!).text()
    expect(cache.store.has(`${ORIGIN}/something-else.json`)).toBe(false)

    sandbox.network.mockResolvedValueOnce(basic('gone', 404))
    await (await sandbox.request('/assets/missing.js').response!).text()
    expect(cache.store.has(`${ORIGIN}/assets/missing.js`)).toBe(false)
  })

  it('on activation removes its own old versions only, and takes over the open page', async () => {
    const storage = sandbox.storage
    await storage.open('collabo-shell-old')
    await storage.open('collabo-shell-v1')
    await storage.open('someone-elses-cache')
    await sandbox.lifecycle('activate')
    expect(await storage.keys()).toEqual(['collabo-shell-v1', 'someone-elses-cache'])
    expect(sandbox.self.clients.claim).toHaveBeenCalled()
  })

  it('switches version only when the page asks it to', () => {
    sandbox.message({ type: 'SOMETHING_ELSE' })
    sandbox.message(undefined)
    expect(sandbox.self.skipWaiting).not.toHaveBeenCalled()
    sandbox.message({ type: 'SKIP_WAITING' })
    expect(sandbox.self.skipWaiting).toHaveBeenCalledOnce()
  })
})
