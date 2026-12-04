import type { H3Event } from 'h3'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { createError, createEvent, defineEventHandler, getHeader, getQuery, getRequestURL } from 'h3'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { receptionAccounts, users } from '../../server/db/schema'
import { classifyRoute, isLandingOpen } from '../../server/utils/route-auth'

// 中介層的「新人那場免簽章」例外（issue #163）：守的是接線，不是判斷式本身。
// 把 landingOpen 接錯位置（例如漏比婚禮 ID、空字串也放行、對沒標 open 的路由也放行），
// route-auth.spec.ts 仍會是綠的，但每一場婚禮的公開資料都不用簽章了——這支測試會轉紅。
const LANDING = 'wedding-landing'
const OTHER = 'wedding-other'

const { config, dbRows } = vi.hoisted(() => ({
  config: { authMode: 'enforced', public: { landingWeddingId: '' } },
  dbRows: new Map<unknown, unknown[]>(),
}))

// 測試環境的自動匯入會把中介層裡的 useRuntimeConfig 換成 Nuxt app 那一份：
// 其餘設定照舊（Nuxt 啟動要用），只蓋掉中介層會讀的 authMode 與 landingWeddingId
interface RuntimeConfigShape { public: Record<string, unknown>, [key: string]: unknown }
mockNuxtImport<() => RuntimeConfigShape>('useRuntimeConfig', original => () => {
  const base = original()
  return { ...base, authMode: config.authMode, public: { ...base.public, landingWeddingId: config.public.landingWeddingId } }
})

vi.mock('../../server/db', () => ({
  ensureDbReady: vi.fn(async () => {}),
  // 只支援中介層用到的 select().from(table).where()：依資料表回預先放好的列
  useDb: () => ({
    select: () => ({ from: (table: unknown) => ({ where: async () => dbRows.get(table) ?? [] }) }),
  }),
}))

type Handler = (event: H3Event) => Promise<unknown>
let handler: Handler

beforeAll(async () => {
  // Nitro 自動匯入在單元測試環境不存在：補成全域後再載入中介層
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('getRequestURL', getRequestURL)
  vi.stubGlobal('getHeader', getHeader)
  vi.stubGlobal('getQuery', getQuery)
  vi.stubGlobal('createError', createError)
  vi.stubGlobal('classifyRoute', classifyRoute)
  vi.stubGlobal('isLandingOpen', isLandingOpen)
  // 'w.ok' 當成驗得過的婚禮分享簽名；角色簽名只認 r.<同一個角色>.ok；總覽簽名認 's.ok'
  vi.stubGlobal('verifyLinkSig', (sig: string) => sig === 'w.ok')
  vi.stubGlobal('verifyRoleLinkSig', (sig: string, _weddingId: string, roleId: string) => sig === `r.${roleId}.ok`)
  vi.stubGlobal('verifyStaffLinkSig', (sig: string) => sig === 's.ok')
  // 'valid' 當成驗得過、版本號 0 的 token（issue #234 上線前簽發的憑證也讀成 0）；
  // 'valid-v1' 是重設過一次密碼之後簽發的；其餘一律視為無效／過期
  const tokenVersions: Record<string, number> = { 'valid': 0, 'valid-v1': 1 }
  vi.stubGlobal('verifyAuthToken', async (token: string) => token in tokenVersions ? { userId: 'acc-1', tokenVersion: tokenVersions[token] } : null)
  handler = (await import('../../server/middleware/auth')).default as Handler
})

beforeEach(() => {
  config.authMode = 'enforced'
  config.public.landingWeddingId = LANDING
  dbRows.clear()
})

function makeEvent(method: string, path: string, token?: string, sig?: string): H3Event {
  const req = new IncomingMessage(new Socket())
  req.method = method
  req.url = path
  req.headers = { host: 'localhost', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(sig ? { 'x-guest-sig': sig } : {}) }
  return createEvent(req, new ServerResponse(req))
}

// 回傳被擋下的狀態碼；放行回 0
async function run(event: H3Event): Promise<number> {
  try {
    await handler(event)
    return 0
  }
  catch (error) {
    return (error as { statusCode: number }).statusCode
  }
}

// 接待員帳號：綁在哪一場、資料列的憑證版本號由參數決定
function loginAsReceptionist(weddingId: string, tokenVersion = 0) {
  dbRows.set(users, [])
  dbRows.set(receptionAccounts, [{ accountId: 'acc-1', username: 'desk', weddingId, tokenVersion }])
}

// users 表的帳號（管理者：跨場放行，不必另外準備婚禮資料）
function loginAsAdmin(tokenVersion = 0) {
  dbRows.set(users, [{ userId: 'acc-1', username: 'admin', role: '管理者', weddingId: null, deletedAt: null, tokenVersion }])
  dbRows.set(receptionAccounts, [])
}

const api = (weddingId: string, sub = '') => `/api/v1/weddings/${weddingId}${sub}`

describe('auth 中介層：新人那場的 open 路由（enforced）', () => {
  it.each([
    ['婚禮詳情', 'GET', ''],
    ['RSVP 表單設定', 'GET', '/rsvp-config'],
    ['LINE 加好友', 'GET', '/line-oa'],
    ['花田', 'GET', '/flowers'],
    ['出席回覆提交', 'POST', '/guests/rsvp-public'],
  ])('沒登入、沒簽章打新人那場的%s → 放行', async (_label, method, sub) => {
    expect(await run(makeEvent(method, api(LANDING, sub)))).toBe(0)
  })

  it('別的婚禮的同一支路由 → 403', async () => {
    expect(await run(makeEvent('GET', api(OTHER, '/rsvp-config')))).toBe(403)
    expect(await run(makeEvent('POST', api(OTHER, '/guests/rsvp-public')))).toBe(403)
  })

  it('新人那場但沒標 open 的 share 路由 → 403', async () => {
    expect(await run(makeEvent('GET', api(LANDING, '/guests/display-names')))).toBe(403)
    expect(await run(makeEvent('GET', api(LANDING, '/blessings')))).toBe(403)
    expect(await run(makeEvent('POST', api(LANDING, '/blessings')))).toBe(403)
  })

  it('landingWeddingId 是空字串 → 沒有例外，一樣要簽章', async () => {
    config.public.landingWeddingId = ''
    expect(await run(makeEvent('GET', api(LANDING, '/rsvp-config')))).toBe(403)
  })

  it('新人那場的管理端路由不受影響 → 401', async () => {
    expect(await run(makeEvent('GET', api(LANDING, '/guests')))).toBe(401)
  })
})

describe('auth 中介層：訪客身上帶的登入（enforced）', () => {
  it('無效的 token 打新人那場的 open 路由 → 當成沒登入放行', async () => {
    const event = makeEvent('GET', api(LANDING, '/rsvp-config'), 'expired')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toBeUndefined()
  })

  it('無效的 token 打其他路由 → 401', async () => {
    expect(await run(makeEvent('GET', api(LANDING, '/guests/display-names'), 'expired'))).toBe(401)
    expect(await run(makeEvent('GET', api(OTHER, '/rsvp-config'), 'expired'))).toBe(401)
  })

  it('綁在別場的接待員打新人那場的 open 路由 → 當成沒登入放行、不掛 authUser', async () => {
    loginAsReceptionist(OTHER)
    const event = makeEvent('GET', api(LANDING), 'valid')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toBeUndefined()
  })

  it('綁在別場的接待員打新人那場沒標 open 的路由 → 403', async () => {
    loginAsReceptionist(OTHER)
    expect(await run(makeEvent('GET', api(LANDING, '/guests/display-names'), 'valid'))).toBe(403)
    expect(await run(makeEvent('GET', api(LANDING, '/guests'), 'valid'))).toBe(403)
  })

  it('綁在新人那場的接待員 → 照舊走登入身分', async () => {
    loginAsReceptionist(LANDING)
    const event = makeEvent('GET', api(LANDING), 'valid')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toMatchObject({ userId: 'acc-1', role: '接待員', weddingId: LANDING })
  })
})

// 重設密碼會把資料列的版本號 +1：重設前簽發的憑證要從下一次請求起失效（issue #234）。
// 守的是接線：resolveAuthUser 少比一張表、或比對寫反，jwt.spec.ts 仍是綠的，這裡會轉紅
describe('auth 中介層：登入憑證版本號（enforced，issue #234）', () => {
  it('接待員：憑證與資料列版本號相同 → 走登入身分', async () => {
    loginAsReceptionist(LANDING, 1)
    const event = makeEvent('GET', api(LANDING, '/guests'), 'valid-v1')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toMatchObject({ userId: 'acc-1', role: '接待員' })
  })

  it('接待員：重設密碼前簽發的憑證 → 401', async () => {
    loginAsReceptionist(LANDING, 1)
    expect(await run(makeEvent('GET', api(LANDING, '/guests'), 'valid'))).toBe(401)
  })

  it('users 表的帳號：憑證與資料列版本號相同 → 走登入身分', async () => {
    loginAsAdmin(1)
    const event = makeEvent('GET', api(OTHER, '/guests'), 'valid-v1')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toMatchObject({ userId: 'acc-1', role: '管理者' })
  })

  it('users 表的帳號：重設密碼前簽發的憑證 → 401', async () => {
    loginAsAdmin(1)
    expect(await run(makeEvent('GET', api(OTHER, '/guests'), 'valid'))).toBe(401)
  })

  it('上線前簽發、沒有版本號的憑證（讀成 0）：沒重設過密碼可用，重設一次後 401', async () => {
    loginAsAdmin(0)
    expect(await run(makeEvent('GET', api(OTHER, '/guests'), 'valid'))).toBe(0)
    loginAsAdmin(1)
    expect(await run(makeEvent('GET', api(OTHER, '/guests'), 'valid'))).toBe(401)
  })

  it('版本號對不上的憑證打新人那場的 open 路由 → 當成沒登入放行、不掛 authUser', async () => {
    loginAsReceptionist(LANDING, 1)
    const event = makeEvent('GET', api(LANDING, '/rsvp-config'), 'valid')
    expect(await run(event)).toBe(0)
    expect(event.context.authUser).toBeUndefined()
  })
})

describe('auth 中介層：流程表角色連結（enforced，issue #188）', () => {
  const view = (roleId: string) => api(OTHER, `/rundown-roles/${roleId}/view`)

  it('同一個角色的角色簽名 → 放行', async () => {
    expect(await run(makeEvent('GET', view('role-001'), undefined, 'r.role-001.ok'))).toBe(0)
  })

  it('把網址的角色換掉（簽名不變）→ 403', async () => {
    expect(await run(makeEvent('GET', view('role-002'), undefined, 'r.role-001.ok'))).toBe(403)
  })

  it('拿角色簽名讀全表或角色清單 → 403', async () => {
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-items'), undefined, 'r.role-001.ok'))).toBe(403)
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-roles'), undefined, 'r.role-001.ok'))).toBe(403)
  })

  it('沒有簽名 → 403', async () => {
    expect(await run(makeEvent('GET', view('role-001')))).toBe(403)
  })

  it('賓客手上的婚禮分享簽名讀角色版 → 403（issue #190）', async () => {
    expect(await run(makeEvent('GET', view('role-001'), undefined, 'w.ok'))).toBe(403)
  })

  it('總覽簽名讀角色版 → 放行', async () => {
    expect(await run(makeEvent('GET', view('role-001'), undefined, 's.ok'))).toBe(0)
  })
})

describe('auth 中介層：流程表不對賓客簽名開放（enforced，issue #190）', () => {
  it('賓客的婚禮分享簽名讀全表或角色清單 → 403', async () => {
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-items'), undefined, 'w.ok'))).toBe(403)
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-roles'), undefined, 'w.ok'))).toBe(403)
  })

  it('總覽簽名讀全表、角色清單與婚禮詳情 → 放行', async () => {
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-items'), undefined, 's.ok'))).toBe(0)
    expect(await run(makeEvent('GET', api(OTHER, '/rundown-roles'), undefined, 's.ok'))).toBe(0)
    expect(await run(makeEvent('GET', api(OTHER), undefined, 's.ok'))).toBe(0)
  })

  it('總覽簽名不能當賓客專屬簽名用', async () => {
    expect(await run(makeEvent('POST', api(OTHER, '/guests/g1/rsvp'), undefined, 's.ok'))).toBe(403)
  })

  it('總覽簽名不能打分享類寫入（公開 RSVP、祝福、上傳簽名）', async () => {
    expect(await run(makeEvent('POST', api(OTHER, '/guests/rsvp-public'), undefined, 's.ok'))).toBe(403)
    expect(await run(makeEvent('POST', api(OTHER, '/blessings'), undefined, 's.ok'))).toBe(403)
    expect(await run(makeEvent('POST', api(OTHER, '/uploads/presign'), undefined, 's.ok'))).toBe(403)
  })

  it('賓客版流程：婚禮分享簽名可讀；新人那場免簽章', async () => {
    expect(await run(makeEvent('GET', api(OTHER, '/guest-schedule'), undefined, 'w.ok'))).toBe(0)
    expect(await run(makeEvent('GET', api(LANDING, '/guest-schedule')))).toBe(0)
    expect(await run(makeEvent('GET', api(OTHER, '/guest-schedule')))).toBe(403)
  })
})
