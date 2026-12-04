import { jwtVerify, SignJWT } from 'jose'

// JWT payload：身分三要素＋憑證版本號，其餘資訊由 server 端以 userId 回查
export interface AuthTokenPayload {
  userId: string
  role: string
  weddingId: string | null
  // 簽發當下帳號的 tokenVersion；中介層拿它比對資料列，對不上＝已被重設密碼作廢（issue #234）
  tokenVersion: number
}

function secretKey(): Uint8Array {
  return new TextEncoder().encode(useRuntimeConfig().jwtSecret)
}

export async function signAuthToken(payload: AuthTokenPayload): Promise<string> {
  return await new SignJWT({ role: payload.role, weddingId: payload.weddingId, ver: payload.tokenVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.userId)
    .setIssuedAt()
    .setExpirationTime(useRuntimeConfig().jwtExpiresIn)
    .sign(secretKey())
}

// 驗證失敗（簽章不符／過期／格式錯誤）回 null，由呼叫端決定 401 或 fallback
export async function verifyAuthToken(token: string): Promise<AuthTokenPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey())
    if (!payload.sub)
      return null
    // 完全沒有 ver 的憑證是 issue #234 上線前簽發的，當成 0（不把已登入的人踢掉）；
    // 有 ver 就必須是非負安全整數，其他型別一律整張作廢，不做寬鬆轉型
    const tokenVersion = 'ver' in payload ? payload.ver : 0
    if (typeof tokenVersion !== 'number' || !Number.isSafeInteger(tokenVersion) || tokenVersion < 0)
      return null
    return {
      userId: payload.sub,
      role: typeof payload.role === 'string' ? payload.role : '',
      weddingId: typeof payload.weddingId === 'string' ? payload.weddingId : null,
      tokenVersion,
    }
  }
  catch {
    return null
  }
}
