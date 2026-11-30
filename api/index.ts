import { handleApi } from '../server/router.js'

/**
 * Every /api route is served by this single function (see server/router.ts). Vercel's
 * Hobby plan allows 12 functions per deployment, and one function keeps the API well
 * under that however many endpoints it grows to.
 *
 * It is reached through an explicit rewrite in vercel.json (`/api/:route*` -> `/api`),
 * not through a catch-all file name: `api/[...path].ts` is only dependable for one path
 * segment outside Next.js, which broke every nested route (/api/admin/me, /api/members/:id/...)
 * in production. The router restores the real path from the rewrite's `__route` parameter.
 */
export const GET = handleApi
export const POST = handleApi
export const PUT = handleApi
export const PATCH = handleApi
export const DELETE = handleApi
