import type { H3Event } from 'h3'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { users } from '../../server/db/schema'

// POST /api/v1/admins 在 route-auth 是 public，中介層不解析 token，端點自己驗憑證（issue #234）：
// 守的是「重設密碼作廢的舊憑證，不能再用來建立新管理員」。
const { config, state } = vi.hoisted(() => ({
  config: { authMode: 'enforced' },
  state: {
    header: undefined as string | undefined,
    requester: undefined as Record<string, unknown> | undefined,
    inserts: [] as unknown[],
  },
}))

interface RuntimeConfigShape { [key: string]: unknown }
mockNuxtImport<() => RuntimeConfigShape>('useRuntimeConfig', original => () => ({ ...original(), authMode: config.authMode }))

vi.mock('../../server/db', () => ({
  useDb: () => ({
    select: (projection?: unknown) => ({
      from: () => ({
        // 有 projection 的是「系統是否已有管理者／email 是否重複」查詢，由 where 之後的呼叫區分
        where: () => {
          const rows = projection ? [] : state.requester ? [state.requester] : []
          return Object.assign(Promise.resolve(rows), { limit: async () => [{ userId: 'user-admin' }] })
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: unknown) => {
        if (table === users)
          state.inserts.push(values)
      },
    }),
  }),
}))

type Handler = (event: H3Event) => Promise<unknown>
let handler: Handler

beforeAll(async () => {
  // Nitro 自動匯入在單元測試環境不存在：補成全域後再載入端點
  vi.stubGlobal('defineEventHandler', (fn: Handler) => fn)
  vi.stubGlobal('readBody', async () => ({ email: 'new@example.com', displayName: '新管理員' }))
  vi.stubGlobal('getHeader', () => state.header)
  vi.stubGlobal('setResponseStatus', () => {})
  vi.stubGlobal('createError', (input: { statusCode: number, statusMessage: string }) => Object.assign(new Error(input.statusMessage), input))
  vi.stubGlobal('hashPassword', (plain: string) => `hashed:${plain}`)
  // 'token-v1' 是重設密碼後簽發（版本 1）、'token-v0' 是重設前簽發（版本 0）；其餘視為無效
  const versions: Record<string, number> = { 'token-v0': 0, 'token-v1': 1 }
  vi.stubGlobal('verifyAuthToken', async (token: string) => token in versions ? { userId: 'user-admin', role: '管理者', weddingId: null, tokenVersion: versions[token] } : null)
  handler = (await import('../../server/api/v1/admins/index.post')).default as Handler
})

beforeEach(() => {
  config.authMode = 'enforced'
  state.header = undefined
  state.requester = { userId: 'user-admin', role: '管理者', tokenVersion: 1 }
  state.inserts = []
})

const event = {} as H3Event

describe('enforced 模式建立管理員：憑證版本號', () => {
  it('版本號相符的管理者憑證 → 通過並建立帳號', async () => {
    state.header = 'Bearer token-v1'

    const result = await handler(event)

    expect(result).toMatchObject({ email: 'new@example.com' })
    expect(state.inserts).toHaveLength(1)
  })

  it('版本號落後的管理者憑證（重設密碼前簽發）→ 401 且不建立帳號', async () => {
    state.header = 'Bearer token-v0'

    await expect(handler(event)).rejects.toMatchObject({ statusCode: 401, statusMessage: '登入已過期，請重新登入' })
    expect(state.inserts).toHaveLength(0)
  })

  it('沒帶憑證 → 401 請先登入', async () => {
    await expect(handler(event)).rejects.toMatchObject({ statusCode: 401, statusMessage: '請先登入' })
    expect(state.inserts).toHaveLength(0)
  })
})
