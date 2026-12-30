import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * A Managed member's personal access code is kept only as a hash, so it can never be read back. But a response can
 * be lost on a bad connection, and the person would then be in with no way to learn their code. To make a retry of
 * the SAME sign-up safe, the code is also kept for a few minutes encrypted under a key made from the sign-up's own
 * secret, which only the browser that made the sign-up holds (it is never stored here, only its hash). A database
 * copy of this value is useless without that secret, and it is erased when the person confirms they saved the code,
 * when it expires, and when the code is reset.
 */
function keyFor(attemptId: string, attemptSecret: string): Buffer {
  return createHash('sha256').update(`collabo:enroll-seal:v1:${attemptId}:${attemptSecret}`).digest()
}

/** `base64url(iv | tag | ciphertext)`. */
export function sealCode(code: string, attemptId: string, attemptSecret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyFor(attemptId, attemptSecret), iv)
  cipher.setAAD(Buffer.from(attemptId))
  const body = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

/** The code, or null if the secret is wrong or the value was tampered with. */
export function openCode(sealed: string, attemptId: string, attemptSecret: string): string | null {
  try {
    const raw = Buffer.from(sealed, 'base64url')
    if (raw.length < 12 + 16 + 1) return null
    const decipher = createDecipheriv('aes-256-gcm', keyFor(attemptId, attemptSecret), raw.subarray(0, 12))
    decipher.setAAD(Buffer.from(attemptId))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
