import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

/** The admin area is online-only and members never load it: keep it out of the install download. */
const NOT_PRECACHED = [/^assets\/AdminApp-/]

/**
 * Fills in the service worker template: the list of files to keep for offline use, and a
 * version that changes whenever any of them does (so a deploy installs a new worker).
 */
export function renderServiceWorker(
  template: string,
  files: ReadonlyMap<string, string | Uint8Array>,
): string {
  const urls = [...files.keys()].sort()
  const hash = createHash('sha256')
  for (const url of urls) {
    hash.update(url)
    hash.update(files.get(url)!)
  }
  const version = hash.digest('hex').slice(0, 12)

  const versionToken = "'__VERSION__'"
  const precacheToken = "['__PRECACHE__']"
  if (!template.includes(versionToken) || !template.includes(precacheToken)) {
    throw new Error('The service worker template no longer contains its two placeholders')
  }
  return template.replace(versionToken, JSON.stringify(version)).replace(precacheToken, JSON.stringify(urls))
}

function listFiles(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? listFiles(full, base) : [path.relative(base, full)]
  })
}

/**
 * Emits /sw.js at build time. It lists the HTML, the built scripts and styles, and the
 * files in public/ (icons, manifest), and nothing from /api.
 */
export function serviceWorkerPlugin(): Plugin {
  let publicDir = ''
  return {
    name: 'collabo-service-worker',
    apply: 'build',
    // Run after Vite has emitted index.html: it is part of what the worker keeps.
    enforce: 'post',
    configResolved(config) {
      publicDir = config.publicDir
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const files = new Map<string, string | Uint8Array>()

        for (const [fileName, output] of Object.entries(bundle)) {
          if (NOT_PRECACHED.some((pattern) => pattern.test(fileName))) continue
          if (output.type === 'chunk') files.set(`/${fileName}`, output.code)
          else if (fileName === 'index.html') files.set('/index.html', output.source)
          else if (/\.(css|svg|png|woff2?)$/.test(fileName)) files.set(`/${fileName}`, output.source)
        }
        if (publicDir) {
          for (const relative of listFiles(publicDir)) {
            const url = `/${relative.split(path.sep).join('/')}`
            if (url !== '/sw.js') files.set(url, readFileSync(path.join(publicDir, relative)))
          }
        }
        if (!files.has('/index.html')) throw new Error('The app shell (index.html) is missing from the build')

        const template = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: renderServiceWorker(template, files),
        })
      },
    },
  }
}
