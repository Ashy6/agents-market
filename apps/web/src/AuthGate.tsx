import { useEffect, useState, type ReactNode } from 'react'
import { completeLogin, getAccessToken, isLocalAuthMode, isOidcConfigured, startLogin } from './auth'

export default function AuthGate({ children }: { children: ReactNode }) {
  const configured = isOidcConfigured()
  const localMode = isLocalAuthMode()
  const isCallback = window.location.pathname.replace(/\/$/, '') === '/auth/callback'
  const [state, setState] = useState<'loading' | 'authenticated' | 'anonymous' | 'error'>(
    localMode ? 'authenticated' : 'loading',
  )
  const [error, setError] = useState('')

  useEffect(() => {
    if (localMode) return
    if (!configured) {
      setError('生产 OIDC 尚未配置。请设置 Issuer、Client ID 和 Audience。')
      setState('error')
      return
    }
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
  }, [configured, isCallback, localMode])

  if (state === 'authenticated') return <>{children}</>
  return (
    <main className="am-shell relative flex min-h-screen items-center justify-center overflow-hidden p-6 text-slate-900">
      <div className="absolute -left-24 top-1/4 h-72 w-72 rounded-full bg-teal-300/25 blur-3xl" />
      <div className="absolute -right-24 bottom-1/4 h-80 w-80 rounded-full bg-blue-300/25 blur-3xl" />
      <section className="am-card relative w-full max-w-md p-8 shadow-2xl sm:p-10">
        <span className="am-brand-mark mb-6 h-12 w-12 rounded-2xl">AM</span>
        <div className="am-eyebrow">SECURE WORKSPACE</div>
        <h1 className="mt-2 text-3xl font-bold tracking-tight">欢迎回到 Agent Market</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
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
          className="am-button-primary mt-7 w-full py-3"
        >
          {state === 'loading' ? '正在验证登录…' : '使用组织账号登录'}
        </button>
      </section>
    </main>
  )
}
