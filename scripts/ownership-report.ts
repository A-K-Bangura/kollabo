/**
 * The legacy owner reconciliation report (read-only, safe against production):
 *   npm run db:v3:report            readable
 *   npm run db:v3:report -- --json  machine-readable
 *
 * Lists every live Collabo that is not fully set up. V2 recorded no creator, so only a Collabo with a
 * single member ever is assigned an owner automatically ("setup_required": the owner exists but has
 * no secret yet). Every other legacy Collabo is "unresolved" and needs an administrator to name its
 * owner. The "earliest member" column is a HINT for that decision, never an assignment.
 */
import { openDatabase } from '../server/db/client.js'
import { ownershipReport } from '../server/db/verify-v3.js'
import { describeError, loadEnvFiles, parseArgs } from './lib.js'

loadEnvFiles()

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const { db, close } = await openDatabase()
  try {
    const report = await ownershipReport(db)
    if (args.has('json')) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    console.log('Collabos by ownership state (deleted ones excluded):')
    for (const [state, n] of Object.entries(report.byState)) console.log(`  ${state.padEnd(15)} ${n}`)
    if (report.waiting.length === 0) {
      console.log('\nEvery live Collabo has an established owner. Nothing to resolve.')
      return
    }
    console.log(`\nWaiting for an administrator (${report.waiting.length}):\n`)
    for (const row of report.waiting) {
      const owner = row.currentOwner ? `owner: ${row.currentOwner}` : `no owner (earliest member, a hint only: ${row.earliestMember ?? '-'})`
      console.log(`- ${row.name}  [${row.ownershipState}${row.pendingSetup ? ', setup code issued' : ''}]`)
      console.log(`    ${row.projectId}  ${row.status}  ${row.activeMembers}/${row.totalMembers} members  created ${row.createdAt.slice(0, 10)}`)
      console.log(`    ${owner}`)
    }
    console.log('\nResolve each in the admin area: Admin > Ownership. Naming an owner issues a single-use setup code.')
  } finally {
    await close()
  }
}

main().catch((error: unknown) => {
  console.error(`Failed: ${describeError(error)}`)
  process.exitCode = 1
})
