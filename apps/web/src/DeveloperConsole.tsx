import { useState, type FormEvent } from 'react'

type Model = { id: string; owned_by: string }
type Completion = {
  choices: Array<{ message: { content: string } }>
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null
}
type Result = { model: string; id: string; time: number; completion: Completion }

const sampleModels = [
  { id: 'gpt-4o-mini', owned_by: 'openai' },
  { id: 'deepseek-v3-general', owned_by: 'deepseek' },
  { id: 'doubao-pro-32k', owned_by: 'volcengine' },
]
const initialPrompt = '用三句话解释 API 网关的作用。'
const sampleAnswer = 'API 网关为应用提供统一的模型调用入口。它校验调用方身份，并将请求转发给对应的模型服务。平台可以根据网关返回的请求 ID 和用量追踪每次调用。'
const card = 'rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6'
const field = 'mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-teal-700 focus:outline-none focus:ring-2 focus:ring-teal-700/20'
const button = 'rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-900 disabled:opacity-50'

class GatewayError extends Error {
  constructor(message: string, readonly requestId: string) {
    super(message)
  }
}

async function readResponse<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) {
    throw new GatewayError(
      data?.error?.message ?? `网关响应异常（HTTP ${response.status}）`,
      response.headers.get('x-request-id') ?? '',
    )
  }
  return data as T
}

export default function DeveloperConsole() {
  const [demo, setDemo] = useState(true)
  const [key, setKey] = useState('')
  const [models, setModels] = useState<Model[]>(sampleModels)
  const [model, setModel] = useState(sampleModels[0].id)
  const [prompt, setPrompt] = useState(initialPrompt)
  const [limit, setLimit] = useState(256)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [loaded, setLoaded] = useState(false)
  const envChat = import.meta.env.VITE_BACKEND_CHAT_API
  const baseUrl = envChat ? new URL(envChat, window.location.origin).origin : ''
  const headers = { Authorization: `Bearer ${key.trim()}`, 'Content-Type': 'application/json' }

  function switchMode(nextDemo: boolean) {
    setDemo(nextDemo)
    setModels(nextDemo ? sampleModels : [])
    setModel(nextDemo ? sampleModels[0].id : '')
    setKey('')
    setLoaded(false)
    setResult(null)
    setError('')
  }

  async function loadModels() {
    if (!key.trim()) return
    setBusy(true)
    setError('')
    setModels([])
    setModel('')
    setLoaded(false)
    try {
      const response = await fetch(`${baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(10_000) })
      const { data } = await readResponse<{ data: Model[] }>(response)
      setModels(data)
      setModel(data[0]?.id ?? '')
      setLoaded(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载模型失败')
    } finally {
      setBusy(false)
    }
  }

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!model || !prompt.trim() || busy) return
    setError('')
    setResult(null)
    if (demo) {
      setResult({
        model,
        id: 'demo',
        time: 0,
        completion: {
          choices: [{ message: { content: sampleAnswer } }],
          usage: { prompt_tokens: 18, completion_tokens: 62, total_tokens: 80 },
        },
      })
      return
    }

    setBusy(true)
    const started = performance.now()
    try {
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt.trim() }], max_tokens: limit }),
        signal: AbortSignal.timeout(65_000),
      })
      const completion = await readResponse<Completion>(response)
      setResult({ completion, id: response.headers.get('x-request-id') ?? '', model, time: Math.round(performance.now() - started) })
    } catch (cause) {
      const id = cause instanceof GatewayError ? cause.requestId : ''
      setError(`${cause instanceof Error ? cause.message : '调用失败'}${id ? `（请求 ID：${id}）` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const usage = result?.completion.usage
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-4">
          <span className="font-semibold tracking-tight">Agents Market</span>
          <a href="/" className="text-sm font-medium text-teal-800 hover:underline">返回助手对话</a>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-5 py-8 sm:py-12">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">开发者控制台</h1>
            <p className="mt-2 text-sm text-slate-600">测试模型网关，查看响应和 Token 用量。</p>
          </div>
          <div className="flex rounded-lg border border-slate-200 bg-white p-1" aria-label="调用模式">
            {[true, false].map(mode => (
              <button key={String(mode)} type="button" aria-pressed={demo === mode} disabled={busy}
                className={`rounded-md px-3 py-1.5 text-sm ${demo === mode ? 'bg-teal-50 font-semibold text-teal-900' : 'text-slate-600'}`}
                onClick={() => switchMode(mode)}>{mode ? '演示模式' : '真实网关'}</button>
            ))}
          </div>
        </div>

        {demo ? (
          <p className="mb-5 rounded-lg bg-teal-50 px-4 py-3 text-sm text-teal-900">演示模式使用固定示例响应与用量，不发送模型请求。</p>
        ) : (
          <form className={`${card} mb-5`} onSubmit={event => { event.preventDefault(); void loadModels() }}>
            <label htmlFor="gateway-key" className="text-sm font-semibold">网关 API Key</label>
            <div className="mt-2 flex flex-wrap gap-2">
              <input id="gateway-key" type="password" autoComplete="off" disabled={busy} value={key}
                className={`${field} mt-0 min-w-48 flex-1`} placeholder="输入 Worker 的 GATEWAY_BOOTSTRAP_KEY"
                onChange={event => { setKey(event.target.value); setLoaded(false); setModels([]); setModel(''); setResult(null); setError('') }} />
              <button className={button} disabled={busy || !key.trim()}>加载模型</button>
            </div>
            {loaded && <p role="status" className="mt-2 text-sm text-slate-600">{models.length ? `已加载 ${models.length} 个模型` : '网关尚未配置可用的文本模型。'}</p>}
          </form>
        )}
        {error && <p role="alert" className="mb-5 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

        <div className="grid items-start gap-5 lg:grid-cols-2">
          <form onSubmit={run} className={card}>
            <h2 className="mb-5 text-lg font-semibold">测试请求</h2>
            <label className="block text-sm font-medium">模型
              <select className={field} disabled={busy || !models.length} value={model} onChange={event => setModel(event.target.value)}>
                {!models.length && <option value="">请先加载模型</option>}
                {models.map(item => <option key={item.id} value={item.id}>{item.id} · {item.owned_by}</option>)}
              </select>
            </label>
            <label className="mt-4 block text-sm font-medium">用户消息
              <textarea className={field} rows={5} required maxLength={100000} value={prompt} onChange={event => setPrompt(event.target.value)} />
            </label>
            <label className="mt-4 block text-sm font-medium">输出 Token 上限
              <input type="number" className={field} required min={1} max={4096} value={Number.isNaN(limit) ? '' : limit} onChange={event => setLimit(event.target.valueAsNumber)} />
            </label>
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <code className="text-xs text-slate-500">POST /v1/chat/completions</code>
              <button className={button} disabled={busy || !model || !prompt.trim()}>{busy ? '处理中…' : '发送请求'}</button>
            </div>
          </form>
          <section className={card} aria-live="polite">
            <h2 className="mb-5 text-lg font-semibold">响应与用量</h2>
            {result ? (
              <>
                <p className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-4 text-sm leading-relaxed">
                  {result.completion.choices[0]?.message.content || '模型未返回文本。'}
                </p>
                {usage ? (
                  <dl className="mt-4 grid grid-cols-3 gap-2">
                    {[['输入 Token', usage.prompt_tokens], ['输出 Token', usage.completion_tokens], ['合计 Token', usage.total_tokens]].map(([label, value]) => (
                      <div key={label} className="rounded-lg border border-slate-200 p-2 sm:p-3">
                        <dt className="text-xs text-slate-600">{label}</dt><dd className="mt-1 text-xl font-semibold">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : <p className="mt-4 text-sm text-slate-600">上游未返回完整 Token 用量。</p>}
                <dl className="mt-4 space-y-1 break-all text-sm text-slate-600">
                  <div><dt className="inline font-medium">模型 </dt><dd className="inline">{result.model}</dd></div>
                  {!demo && <div><dt className="inline font-medium">耗时 </dt><dd className="inline">{result.time} ms</dd></div>}
                  <div><dt className="inline font-medium">请求 ID </dt><dd className="inline font-mono">{result.id || '未返回'}</dd></div>
                </dl>
              </>
            ) : <p className="rounded-lg bg-slate-50 p-4 text-sm text-slate-600">发送请求后在这里查看结果。</p>}
          </section>
        </div>
      </main>
    </div>
  )
}
