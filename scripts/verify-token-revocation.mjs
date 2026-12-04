// 登入憑證作廢的端到端驗收（issue #234）：對一台 enforced 模式的伺服器真的走一遍
// 「登入 → 重設密碼 → 舊憑證 401 → 新密碼登入」。
//
// 為什麼是腳本不是 gate 裡的 E2E：gate 的伺服器跑 open 模式，無效憑證會退回預設管理員，看不到 401。
//
// 用法（管理者帳密走環境變數，不留在指令參數與檔案裡）：
//   ADMIN_USERNAME=... ADMIN_PASSWORD=... node scripts/verify-token-revocation.mjs <baseUrl> [--reception-only] [--wedding <weddingId>]
//
//   --reception-only  只驗接待帳號。打正式站時必帶：新人帳號是軟刪除，暫時帳號會在資料庫留下一列；
//                     接待帳號是真刪除，不留痕跡
//   --wedding <id>    暫時接待帳號掛在哪一場。帶 --reception-only（正式站）時必填，不替你挑別人的婚禮；
//                     本機沒給就用婚禮清單裡第一場沒被刪除的
//
// 本機：先用 NUXT_AUTH_MODE=enforced 起 dev server（open 模式下本腳本第一步就會判失敗）
import { randomUUID } from 'node:crypto'
import process from 'node:process'

const HTTP_URL_RE = /^https?:\/\//
const TRAILING_SLASH_RE = /\/$/

const args = process.argv.slice(2)
const baseUrl = args.find(arg => HTTP_URL_RE.test(arg))?.replace(TRAILING_SLASH_RE, '')
const receptionOnly = args.includes('--reception-only')
const weddingArg = args.includes('--wedding') ? args[args.indexOf('--wedding') + 1] : undefined
const { ADMIN_USERNAME, ADMIN_PASSWORD } = process.env

// --wedding 後面漏給值（或接到另一個旗標）一律當成用法錯誤，不悄悄改挑別場
const weddingArgInvalid = args.includes('--wedding') && (!weddingArg || weddingArg.startsWith('--'))

if (!baseUrl || !ADMIN_USERNAME || !ADMIN_PASSWORD || weddingArgInvalid || (receptionOnly && !weddingArg)) {
  if (weddingArgInvalid)
    console.error('--wedding 後面要接婚禮 ID')
  else if (receptionOnly && !weddingArg)
    console.error('--reception-only 必須同時帶 --wedding <weddingId>：暫時接待帳號要掛在你指定的那一場')
  console.error('用法：ADMIN_USERNAME=... ADMIN_PASSWORD=... node scripts/verify-token-revocation.mjs <baseUrl> [--reception-only] [--wedding <weddingId>]')
  process.exit(1)
}

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  }
  catch {}
  return { status: res.status, json }
}

let failed = false
function check(label, actual, expected) {
  const ok = actual === expected
  failed ||= !ok
  console.log(`${ok ? '✓' : '✗'} ${label}（預期 ${expected}，實際 ${actual}）`)
}

async function login(username, password) {
  const res = await call('POST', '/auth/login', { body: { username, password } })
  return res.status === 201 ? res.json.accessToken : null
}

// 必須失敗就中止的前置步驟（建帳號、登入）：後面的檢查都靠它
function must(condition, message) {
  if (!condition)
    throw new Error(message)
}

const suffix = randomUUID().slice(0, 8)
const cleanups = []

try {
  // 0. 伺服器必須是 enforced：不帶憑證打受保護端點要 401，否則後面的 401 檢查沒有意義
  const anonymous = await call('GET', '/weddings')
  must(anonymous.status === 401, `伺服器不是 enforced 模式（不帶憑證打 /weddings 回 ${anonymous.status}）。本機請用 NUXT_AUTH_MODE=enforced 起 dev server`)

  const admin = await login(ADMIN_USERNAME, ADMIN_PASSWORD)
  must(admin, '管理者登入失敗，請確認 ADMIN_USERNAME／ADMIN_PASSWORD')

  let weddingId = weddingArg
  if (!weddingId) {
    const weddings = await call('GET', '/weddings', { token: admin })
    // 清單含已軟刪除的婚禮（issue #174），要濾掉
    weddingId = weddings.json?.find(wedding => !wedding.deletedAt)?.weddingId
  }
  must(weddingId, '找不到可用的婚禮，請用 --wedding <weddingId> 指定')

  // 1. 建暫時帳號並各自登入
  const reception = { username: `tmp-revoke-desk-${suffix}`, password: randomUUID(), nextPassword: randomUUID() }
  const createdReception = await call('POST', `/weddings/${weddingId}/reception-accounts`, { token: admin, body: { username: reception.username, password: reception.password } })
  must(createdReception.status === 201, `建立暫時接待帳號失敗（${createdReception.status}）`)
  const receptionPath = `/weddings/${weddingId}/reception-accounts/${createdReception.json.accountId}`
  cleanups.push(() => call('DELETE', receptionPath, { token: admin }))
  const receptionProbe = `/weddings/${weddingId}/reception-status`
  const receptionToken = await login(reception.username, reception.password)
  must(receptionToken, '暫時接待帳號登入失敗')
  check('接待帳號：重設前憑證可用', (await call('GET', receptionProbe, { token: receptionToken })).status, 200)

  let couple = null
  let coupleToken = null
  let couplePath = null
  if (!receptionOnly) {
    couple = { username: `tmp-revoke-couple-${suffix}`, password: randomUUID(), nextPassword: randomUUID() }
    const createdCouple = await call('POST', '/users', { token: admin, body: { username: couple.username, password: couple.password, displayName: '憑證驗收暫時帳號' } })
    must(createdCouple.status === 201, `建立暫時新人帳號失敗（${createdCouple.status}）`)
    couplePath = `/users/${createdCouple.json.userId}`
    cleanups.push(() => call('DELETE', couplePath, { token: admin }))
    coupleToken = await login(couple.username, couple.password)
    must(coupleToken, '暫時新人帳號登入失敗')
    check('新人帳號：重設前憑證可用', (await call('GET', '/weddings', { token: coupleToken })).status, 200)

    // 2. 只改顯示名稱不該讓憑證失效；重設密碼後舊憑證 401，而且不誤傷別的帳號
    check('新人帳號：改顯示名稱', (await call('PATCH', couplePath, { token: admin, body: { displayName: '憑證驗收暫時帳號（改名）' } })).status, 200)
    check('新人帳號：只改顯示名稱後憑證仍可用', (await call('GET', '/weddings', { token: coupleToken })).status, 200)
    check('新人帳號：重設密碼', (await call('PATCH', couplePath, { token: admin, body: { password: couple.nextPassword } })).status, 200)
    check('新人帳號：重設前的憑證 → 401', (await call('GET', '/weddings', { token: coupleToken })).status, 401)
    check('接待帳號：別的帳號重設密碼後，自己的憑證仍可用', (await call('GET', receptionProbe, { token: receptionToken })).status, 200)
  }

  // 3. 接待帳號：只改帳號名稱不失效；重設密碼後舊憑證 401
  const renamed = await call('PATCH', receptionPath, { token: admin, body: { username: `${reception.username}-renamed` } })
  check('接待帳號：改帳號名稱', renamed.status, 200)
  // 改名成功才換成新名字，後面用新密碼登入要用實際生效的帳號名
  if (renamed.status === 200)
    reception.username = renamed.json.username
  check('接待帳號：只改帳號名稱後憑證仍可用', (await call('GET', receptionProbe, { token: receptionToken })).status, 200)
  check('接待帳號：重設密碼', (await call('PATCH', receptionPath, { token: admin, body: { password: reception.nextPassword } })).status, 200)
  check('接待帳號：重設前的憑證 → 401', (await call('GET', receptionProbe, { token: receptionToken })).status, 401)
  check('管理者：別的帳號重設密碼後，自己的憑證仍可用', (await call('GET', '/weddings', { token: admin })).status, 200)

  // 4. 新密碼登入拿到的憑證可用
  const receptionNext = await login(reception.username, reception.nextPassword)
  check('接待帳號：新密碼登入後憑證可用', receptionNext ? (await call('GET', receptionProbe, { token: receptionNext })).status : 0, 200)
  if (couple) {
    const coupleNext = await login(couple.username, couple.nextPassword)
    check('新人帳號：新密碼登入後憑證可用', coupleNext ? (await call('GET', '/weddings', { token: coupleNext })).status : 0, 200)
  }
}
catch (error) {
  failed = true
  console.error(`✗ 中止：${error.message}`)
}
finally {
  // 5. 清掉暫時帳號（失敗也要清）
  for (const cleanup of cleanups.reverse()) {
    const res = await cleanup().catch(() => ({ status: 0 }))
    if (res.status !== 204) {
      failed = true
      console.error(`✗ 清除暫時帳號失敗（${res.status}），請到管理端手動刪除 tmp-revoke-*-${suffix}`)
    }
  }
}

console.log(failed ? '\n驗收未通過' : '\n驗收通過')
process.exit(failed ? 1 : 0)
