import type { SQL } from 'drizzle-orm'
import type { H3Event } from 'h3'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// 重設密碼必須把憑證版本號 +1（issue #234）：守的是兩支改密碼端點的接線。
// 中介層與 jwt 的測試都是手動給定版本號——端點漏了遞增，那兩支仍是綠的，舊憑證卻永遠不會失效。
const { state } = vi.hoisted(() => ({
  state: { body: {} as Record<string, unknown>, sets: [] as Record<string, unknown>[] },
}))

const TARGET = { userId: 'user-1', accountId: 'account-1', weddingId: 'wedding-1', username: 'someone', displayName: '某人', tokenVersion: 0 }

vi.mock('../../server/db', () => {
  // where() 同時支援「直接 await 拿列」與「接 .returning()」兩種用法
  function rows(result: unknown[]) {
    return Object.assign(Promise.resolve(result), { returning: async () => result })
  }
  return {
    useDb: () => ({
      // 第一次查詢回目標帳號；之後的查詢（接待帳號撞名檢查）回空
      select: (projection?: unknown) => ({ from: () => ({ where: () => rows(projection ? [] : [TARGET]) }) }),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          state.sets.push(values)
          return { where: () => rows([TARGET]) }
        },
      }),
    }),
  }
})

type Handler = (event: H3Event) => Promise<unknown>
let patchUser: Handler
let patchReceptionAccount: Handler

beforeAll(async () => {
  // Nitro 自動匯入在單元測試環境不存在：補成全域後再載入端點
  vi.stubGlobal('defineEventHandler', (handler: Handler) => handler)
  vi.stubGlobal('getRouterParam', (_event: H3Event, name: string) => `${name}-1`)
  vi.stubGlobal('readBody', async () => state.body)
  vi.stubGlobal('createError', (input: { statusCode: number, statusMessage: string }) => Object.assign(new Error(input.statusMessage), input))
  vi.stubGlobal('hashPassword', (plain: string) => `hashed:${plain}`)
  vi.stubGlobal('assertWeddingBindable', async () => {})
  patchUser = (await import('../../server/api/v1/users/[userId].patch')).default as Handler
  patchReceptionAccount = (await import('../../server/api/v1/weddings/[weddingId]/reception-accounts/[accountId].patch')).default as Handler
})

beforeEach(() => {
  state.sets = []
})

const event = {} as H3Event

// 把 drizzle 的 SQL 運算式轉成實際送出的字串（與 drizzle.config.ts 同樣用 snake_case）
const dialect = new PgDialect({ casing: 'snake_case' })
function render(expression: unknown): string {
  return dialect.sqlToQuery(expression as SQL).sql
}

describe.each([
  ['新人帳號', () => patchUser, { displayName: '新名字' }, '"users"."token_version" + 1'],
  ['接待帳號', () => patchReceptionAccount, { username: 'new-name' }, '"reception_accounts"."token_version" + 1'],
])('%s：重設密碼與憑證版本號', (_label, getHandler, otherField, increment) => {
  it('帶新密碼 → 寫入內容把版本號設成自己那張表的「原值 + 1」', async () => {
    state.body = { password: 'new-password' }

    await getHandler()(event)

    expect(state.sets).toHaveLength(1)
    expect(state.sets[0]).toMatchObject({ passwordHash: 'hashed:new-password' })
    expect(render(state.sets[0]!.tokenVersion)).toBe(increment)
  })

  it('只改名稱 → 寫入內容不碰版本號（既有憑證繼續可用）', async () => {
    state.body = otherField

    await getHandler()(event)

    expect(state.sets).toHaveLength(1)
    expect(state.sets[0]).not.toHaveProperty('tokenVersion')
    expect(state.sets[0]).not.toHaveProperty('passwordHash')
  })
})
