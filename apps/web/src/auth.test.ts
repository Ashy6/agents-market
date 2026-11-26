import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authFetch, authHeaders } from './auth'

describe('frontend auth transport', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('adds the OIDC access token without overwriting other headers', async () => {
    sessionStorage.setItem('agents-market.access-token', 'token-1')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))

    await authFetch('/api/agents', { headers: { 'X-Request': 'request-1' } })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get('Authorization')).toBe('Bearer token-1')
    expect(headers.get('X-Request')).toBe('request-1')
    expect(authHeaders()).toEqual({ Authorization: 'Bearer token-1' })
  })

  it('does not invent a bearer token in local development', () => {
    expect(authHeaders()).toEqual({})
  })
})
