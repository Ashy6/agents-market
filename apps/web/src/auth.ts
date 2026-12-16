type OidcDiscovery = {
  authorization_endpoint: string
  token_endpoint: string
  end_session_endpoint?: string
}

const ACCESS_TOKEN_KEY = 'agents-market.access-token'
const ID_TOKEN_KEY = 'agents-market.id-token'
const PKCE_VERIFIER_KEY = 'agents-market.pkce-verifier'
const OAUTH_STATE_KEY = 'agents-market.oauth-state'

const issuer = (import.meta.env.VITE_OIDC_ISSUER || '').replace(/\/$/, '')
const clientId = import.meta.env.VITE_OIDC_CLIENT_ID || ''
const audience = import.meta.env.VITE_OIDC_AUDIENCE || ''
const scope = import.meta.env.VITE_OIDC_SCOPE || 'openid profile email'
const authMode = import.meta.env.VITE_AUTH_MODE || (import.meta.env.DEV ? 'local' : 'oidc')

export function isLocalAuthMode(): boolean {
  return authMode === 'local' || authMode === 'guest'
}

export function isOidcConfigured(): boolean {
  return Boolean(issuer && clientId)
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomValue(size = 32): string {
  const bytes = new Uint8Array(size)
  crypto.getRandomValues(bytes)
  return base64Url(bytes)
}

async function discovery(): Promise<OidcDiscovery> {
  const response = await fetch(`${issuer}/.well-known/openid-configuration`)
  if (!response.ok) throw new Error('无法读取 OIDC 配置')
  return response.json() as Promise<OidcDiscovery>
}

export function getAccessToken(): string | null {
  return sessionStorage.getItem(ACCESS_TOKEN_KEY)
}

export function authHeaders(): Record<string, string> {
  if (authMode === 'guest') {
    const key='agents-market.guest.v1'
    let value=localStorage.getItem(key)
    if (!value || !/^guest_[A-Za-z0-9_-]{43}$/.test(value)) {
      value='guest_'+randomValue()
      localStorage.setItem(key,value)
    }
    return {Authorization:'Bearer '+value}
  }
  const token = getAccessToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  for (const [key, value] of Object.entries(authHeaders())) headers.set(key, value)
  return fetch(input, { ...init, headers })
}

export async function startLogin(): Promise<void> {
  if (!isOidcConfigured()) throw new Error('OIDC 尚未配置')
  const verifier = randomValue(64)
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const state = randomValue()
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier)
  sessionStorage.setItem(OAUTH_STATE_KEY, state)

  const metadata = await discovery()
  const url = new URL(metadata.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', `${window.location.origin}/auth/callback`)
  url.searchParams.set('scope', scope)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (audience) url.searchParams.set('audience', audience)
  window.location.assign(url)
}

export async function completeLogin(url = new URL(window.location.href)): Promise<void> {
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const expectedState = sessionStorage.getItem(OAUTH_STATE_KEY)
  const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY)
  if (!code || !state || !expectedState || state !== expectedState || !verifier) {
    throw new Error('登录回调校验失败，请重新登录')
  }

  const metadata = await discovery()
  const response = await fetch(metadata.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: `${window.location.origin}/auth/callback`,
    }),
  })
  if (!response.ok) throw new Error('OIDC 令牌交换失败')
  const tokens = await response.json() as { access_token?: string; id_token?: string }
  if (!tokens.access_token) throw new Error('OIDC 未返回 access_token')
  sessionStorage.setItem(ACCESS_TOKEN_KEY, tokens.access_token)
  if (tokens.id_token) sessionStorage.setItem(ID_TOKEN_KEY, tokens.id_token)
  sessionStorage.removeItem(PKCE_VERIFIER_KEY)
  sessionStorage.removeItem(OAUTH_STATE_KEY)
}

export async function logout(): Promise<void> {
  const idToken = sessionStorage.getItem(ID_TOKEN_KEY)
  sessionStorage.removeItem(ACCESS_TOKEN_KEY)
  sessionStorage.removeItem(ID_TOKEN_KEY)
  if (!isOidcConfigured()) return
  const metadata = await discovery()
  if (!metadata.end_session_endpoint) {
    window.location.assign('/')
    return
  }
  const url = new URL(metadata.end_session_endpoint)
  url.searchParams.set('post_logout_redirect_uri', window.location.origin)
  if (idToken) url.searchParams.set('id_token_hint', idToken)
  window.location.assign(url)
}
