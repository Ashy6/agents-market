import { useEffect, useState, type ReactNode } from 'react'
import { completeLogin, getAccessToken, isOidcConfigured, startLogin } from './auth'

export default function AuthGate({ children }: { children: ReactNode }) {
  const configured = isOidcConfigured()
  const isCallback = window.location.pathname.replace(/\/$/, '') === '/auth/callback'
  const [state, setState] = useState<'loading' | 'authenticated' | 'anonymous' | 'error'>(
    configured ? 'loading' : 'authenticated',
  )
  const [error, setError] = useState('')

  useEffect(() => {
    if (!configured) return
    if (!isCallback) {
      setState(getAccessToken() ? 'authenticated' : 'anonymous')
      return
    }
    void completeLogin()
      .then(() => {
        window.history.replaceState({}, '', '/')
        setState('authenticated')
      })
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : '登录失败')
        setState('error')
      })
  }, [configured, isCallback])

  if (state === 'authenticated') return <>{children}</>
  return (
    <main className="min-h-screen bg-slate-950 text-white flex items-center justify-center p-6">
      <section className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-8 shadow-2xl">
        <h1 className="text-2xl font-semibold">Agent Market</h1>
        <p className="mt-3 text-sm leading-6 text-slate-300">
          登录后才能访问私有 Agent、创建团队和运行多智能体工作流。
        </p>
        {state === 'error' && <p className="mt-4 rounded-lg bg-red-950 p-3 text-sm text-red-200">{error}</p>}
        <button
          type="button"
          disabled={state === 'loading'}
          onClick={() => void startLogin().catch((reason: unknown) => {
            setError(reason instanceof Error ? reason.message : '无法开始登录')
            setState('error')
          })}
          className="mt-6 w-full rounded-lg bg-blue-600 px-4 py-2.5 font-medium hover:bg-blue-500 disabled:opacity-50"
        >
          {state === 'loading' ? '正在验证登录…' : '使用组织账号登录'}
        </button>
      </section>
    </main>
  )
}
