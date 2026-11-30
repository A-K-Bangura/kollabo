import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { loadEnv, type Plugin } from 'vite'

/**
 * Serves the API during `vite dev`, mirroring production: every /api/... URL is rewritten
 * to the single function in api/index.ts as `/api?__route=<path>` (the same rewrite
 * vercel.json applies), so `npm run dev` is the only command a developer needs and
 * exercises the same path handling as the deployed site. It is never part of a
 * production build: production uses a real Vercel Function.
 */
export function apiDevServer(): Plugin {
  let apiDir = ''

  return {
    name: 'collabo-api-dev-server',
    apply: 'serve',

    config(config, { mode }) {
      const root = config.root ?? process.cwd()
      apiDir = path.resolve(root, 'api')
      // Vite only exposes VITE_* variables to the client. Server secrets from
      // .env files are loaded into process.env here, for the functions only.
      for (const [key, value] of Object.entries(loadEnv(mode, root, ''))) {
        if (process.env[key] === undefined) process.env[key] = value
      }
    },

    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return next()

        try {
          const file = path.join(apiDir, 'index.ts')
          if (!existsSync(file)) return sendJson(res, 404, 'NOT_FOUND', 'No such API route.')

          // The rewrite from vercel.json: /api/admin/me?x=1 -> /api?__route=admin/me&x=1
          const route = url.pathname.replace(/^\/api\/?/, '')
          const rewritten = new URLSearchParams([['__route', route], ...url.searchParams])
          req.url = `/api?${rewritten}`

          const module = (await server.ssrLoadModule(file)) as Record<string, unknown>
          const handler = module[req.method ?? 'GET']
          if (typeof handler !== 'function') {
            return sendJson(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.')
          }

          const response = (await handler(await toRequest(req))) as Response
          await writeResponse(res, response)
        } catch (error) {
          server.config.logger.error(`[api] ${error instanceof Error ? error.message : 'failed'}`)
          sendJson(res, 500, 'SERVER_ERROR', 'The API route failed to run.')
        }
      })
    },
  }
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(key, item))
    else if (value !== undefined) headers.set(key, value)
  }

  const method = req.method ?? 'GET'
  let body: Uint8Array<ArrayBuffer> | undefined
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Uint8Array[] = []
    for await (const chunk of req) chunks.push(chunk as Uint8Array)
    const joined = Buffer.concat(chunks)
    if (joined.length > 0) body = new Uint8Array(joined)
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  return new Request(url, { method, headers, body })
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status
  response.headers.forEach((value, key) => {
    if (key !== 'set-cookie') res.setHeader(key, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length > 0) res.setHeader('set-cookie', cookies)
  res.end(Buffer.from(await response.arrayBuffer()))
}

function sendJson(res: ServerResponse, status: number, code: string, message: string): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: { code, message } }))
}
