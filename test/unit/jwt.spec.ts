import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'

import { signAuthToken, verifyAuthToken } from '../../server/utils/jwt'

// 登入憑證的版本號（issue #234）：簽發寫進 ver、驗證讀回來。
// 相容規則只有一條：完全沒有 ver 的憑證是上線前簽發的，讀成 0；有 ver 就必須是非負安全整數。
const SECRET = 'unit-test-jwt-secret'

interface RuntimeConfigShape { public: Record<string, unknown>, [key: string]: unknown }
mockNuxtImport<() => RuntimeConfigShape>('useRuntimeConfig', original => () => ({ ...original(), jwtSecret: SECRET, jwtExpiresIn: '7d' }))

// 直接用 jose 簽一張 claims 任意的憑證（同一把密鑰），模擬舊版程式或被竄改格式的 ver
async function signRaw(claims: Record<string, unknown>): Promise<string> {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('user-1')
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(new TextEncoder().encode(SECRET))
}

describe('登入憑證版本號', () => {
  it('簽發後驗證能拿回同一個版本號', async () => {
    const token = await signAuthToken({ userId: 'user-1', role: '新人', weddingId: 'wedding-1', tokenVersion: 3 })

    expect(await verifyAuthToken(token)).toEqual({ userId: 'user-1', role: '新人', weddingId: 'wedding-1', tokenVersion: 3 })
  })

  it('沒有 ver 的憑證（上線前簽發）讀成版本號 0', async () => {
    const token = await signRaw({ role: '新人', weddingId: null })

    expect(await verifyAuthToken(token)).toMatchObject({ userId: 'user-1', tokenVersion: 0 })
  })

  it.each([
    ['字串', '0'],
    ['null', null],
    ['負數', -1],
    ['小數', 1.5],
    ['超出安全整數', Number.MAX_SAFE_INTEGER + 1],
    ['布林', true],
  ])('ver 是%s → 整張憑證無效', async (_label, ver) => {
    const token = await signRaw({ role: '新人', weddingId: null, ver })

    expect(await verifyAuthToken(token)).toBeNull()
  })
})
