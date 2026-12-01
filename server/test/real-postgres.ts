import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { chownSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { overrideDatabaseOpener, type Database } from '../db/client.js'
import * as schema from '../db/schema.js'

/**
 * A REAL PostgreSQL server for the few tests that are about concurrency. PGlite (what every other
 * test uses) runs one query at a time, so it cannot show that row locks, `FOR UPDATE SKIP LOCKED`
 * and unique indexes really keep simultaneous requests apart. This starts a throwaway server from the
 * machine's own PostgreSQL install, in a temporary directory, on a spare port. It is only used when
 * such an install exists (the tests skip themselves otherwise).
 */
function findBin(): string | null {
  try {
    const versions = readdirSync('/usr/lib/postgresql').sort().reverse()
    for (const version of versions) {
      const bin = `/usr/lib/postgresql/${version}/bin`
      if (existsSync(path.join(bin, 'initdb')) && existsSync(path.join(bin, 'pg_ctl'))) return bin
    }
  } catch {
    // no install
  }
  return null
}

function postgresUserExists(): boolean {
  return spawnSync('id', ['postgres']).status === 0
}

export function realPostgresAvailable(): boolean {
  if (process.platform !== 'linux' || !findBin()) return false
  // PostgreSQL refuses to run as root; then it needs the `postgres` account to run as.
  return process.getuid?.() !== 0 || postgresUserExists()
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

export interface RealPostgres {
  /** Everything runs against this pool: simultaneous requests really are simultaneous. */
  pool: pg.Pool
  db: Database
  stop: () => Promise<void>
}

export async function startRealPostgres(): Promise<RealPostgres> {
  const bin = findBin()
  if (!bin) throw new Error('No PostgreSQL install found')
  const root = process.getuid?.() === 0
  const dir = mkdtempSync(path.join(os.tmpdir(), 'collabo-pg-'))
  if (root) chownSync(dir, Number(execFileSync('id', ['-u', 'postgres'])), Number(execFileSync('id', ['-g', 'postgres'])))
  const data = path.join(dir, 'data')
  const run = (command: string, args: string[]) =>
    root
      ? execFileSync('runuser', ['-u', 'postgres', '--', command, ...args], { stdio: 'pipe' })
      : execFileSync(command, args, { stdio: 'pipe' })

  const port = await freePort()
  run(path.join(bin, 'initdb'), ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-sync'])
  run(path.join(bin, 'pg_ctl'), [
    '-D', data,
    '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${dir} -c fsync=off -c synchronous_commit=off -c max_connections=100`,
    '-l', path.join(dir, 'log'),
    '-w', 'start',
  ])

  const admin = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' })
  await admin.connect()
  await admin.query('create database collabo')
  await admin.end()

  const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'collabo', max: 24 })
  const db = drizzle(pool, { schema })
  await migrate(db, { migrationsFolder: path.resolve(import.meta.dirname, '../db/migrations') })

  // Every request gets the shared pool, so concurrent requests use separate connections.
  overrideDatabaseOpener(async () => ({ db: db as unknown as Database, close: async () => undefined }))

  return {
    pool,
    db: db as unknown as Database,
    stop: async () => {
      overrideDatabaseOpener(null)
      await pool.end().catch(() => undefined)
      try {
        run(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}
