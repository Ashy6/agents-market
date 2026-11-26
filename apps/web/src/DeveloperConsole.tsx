import { useState, type FormEvent } from 'react'

type Price = { inputUsdPerMillion: number; outputUsdPerMillion: number; currency: 'USD'; source: string }
type Model = { id: string; owned_by: string; pricing?: Price | null }
type Completion = {
  choices: Array<{ message: { content: string } }>
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; estimated_cost_usd?: number | null } | null
}
type Result = { model: string; id: string; time: number; completion: Completion }
type UsageSummary = {
  month: string
  usage: { requests: number; inputTokens: number; outputTokens: number; totalTokens: number; estimatedCostUsd: number }
  budget: { monthlyTokenLimit: number | null; monthlyCostLimitUsd: number | null; hardLimit: boolean } | null
}
type AgentSummary = { id: string; category?: string }

const sampleModels: Model[] = [
  { id: 'gpt-4o-mini', owned_by: 'openai', pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, currency: 'USD', source: 'catalog' } },
  { id: 'deepseek-v3-general', owned_by: 'deepseek', pricing: null },
  { id: 'doubao-pro-32k', owned_by: 'volcengine', pricing: null },
]
const initialPrompt = '用三句话解释 API 网关的作用。'
const sampleAnswer = 'API 网关为应用提供统一的模型调用入口。它校验调用方身份，并将请求转发给对应的模型服务。平台可以根据网关返回的请求 ID 和用量追踪每次调用。'
const card = 'am-card p-5 sm:p-6'
const field = 'am-input mt-2 w-full'
const button = 'am-button-primary'
const sampleSummary: UsageSummary = {
  month: new Date().toISOString().slice(0, 7),
  usage: { requests: 7, inputTokens: 6450, outputTokens: 8523, totalTokens: 14973, estimatedCostUsd: 0.0178 },
  budget: { monthlyTokenLimit: 100000, monthlyCostLimitUsd: 10, hardLimit: false },
}

function estimateTextTokens(text: string) {
  const cjk = [...text].filter(character => /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character)).length
  return Math.max(1, cjk + Math.ceil((text.length - cjk) / 4))
}

function estimateUsd(price: Price | null | undefined, inputTokens: number, outputTokens: number) {
  if (!price) return null
  return (inputTokens * price.inputUsdPerMillion + outputTokens * price.outputUsdPerMillion) / 1_000_000
}

function money(value: number | null | undefined) {
  return value == null ? '待配置' : `$${value < 0.01 ? value.toFixed(6) : value.toFixed(4)}`
}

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
  const [summary, setSummary] = useState<UsageSummary>(sampleSummary)
  const [agentCategories, setAgentCategories] = useState<Record<string, number>>({ '通用协作': 3, '研发与测试': 2, '产品与规划': 1 })
  const [subAgentCount, setSubAgentCount] = useState(4)
  const [roundsPerAgent, setRoundsPerAgent] = useState(3)
  const [inputBudgetPerTurn, setInputBudgetPerTurn] = useState(2000)
  const [outputBudgetPerTurn, setOutputBudgetPerTurn] = useState(1000)
  const [budgetTokens, setBudgetTokens] = useState(100000)
  const [budgetUsd, setBudgetUsd] = useState(10)
  const [hardLimit, setHardLimit] = useState(false)
  const envChat = import.meta.env.VITE_BACKEND_CHAT_API
  const baseUrl = envChat ? new URL(envChat, window.location.origin).origin : ''
  const headers = { Authorization: `Bearer ${key.trim()}`, 'Content-Type': 'application/json' }
  const selectedPrice = models.find(item => item.id === model)?.pricing
  const estimatedPromptTokens = estimateTextTokens(prompt)
  const requestMaxCost = estimateUsd(selectedPrice, estimatedPromptTokens, limit)
  const plannedTurns = subAgentCount * roundsPerAgent
  const plannedTokens = plannedTurns * (inputBudgetPerTurn + outputBudgetPerTurn)
  const plannedCost = estimateUsd(selectedPrice, plannedTurns * inputBudgetPerTurn, plannedTurns * outputBudgetPerTurn)

  function switchMode(nextDemo: boolean) {
    setDemo(nextDemo)
    setModels(nextDemo ? sampleModels : [])
    setModel(nextDemo ? sampleModels[0].id : '')
    setKey('')
    setLoaded(false)
    setResult(null)
    setError('')
    setSummary(sampleSummary)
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
      const usageResponse = await fetch(`${baseUrl}/v1/usage/summary`, { headers, signal: AbortSignal.timeout(10_000) })
      const nextSummary = await readResponse<UsageSummary>(usageResponse)
      setSummary(nextSummary)
      setBudgetTokens(nextSummary.budget?.monthlyTokenLimit ?? 100000)
      setBudgetUsd(nextSummary.budget?.monthlyCostLimitUsd ?? 10)
      setHardLimit(nextSummary.budget?.hardLimit ?? false)
      const agentResponse = await fetch(`${baseUrl}/agents`, { signal: AbortSignal.timeout(10_000) })
      if (agentResponse.ok) {
        const agentData = await agentResponse.json() as { items: AgentSummary[] }
        setAgentCategories(agentData.items.reduce<Record<string, number>>((counts, agent) => {
          const category = agent.category || '未分类'
          counts[category] = (counts[category] || 0) + 1
          return counts
        }, {}))
      }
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

  async function saveBudget() {
    if (demo || !key.trim()) return
    setBusy(true)
    setError('')
    try {
      await readResponse(await fetch(`${baseUrl}/v1/budget`, {
        method: 'PUT', headers,
        body: JSON.stringify({ monthlyTokenLimit: budgetTokens, monthlyCostLimitUsd: budgetUsd, hardLimit }),
      }))
      const usageResponse = await fetch(`${baseUrl}/v1/usage/summary`, { headers })
      setSummary(await readResponse<UsageSummary>(usageResponse))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存预算失败')
    } finally { setBusy(false) }
  }

  const usage = result?.completion.usage
  return (
    <div className="am-shell min-h-screen text-slate-900">
      <header className="am-header sticky top-0 z-20">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-4">
          <a href="/" className="flex items-center gap-3"><span className="am-brand-mark">AM</span><span><span className="block text-sm font-bold tracking-tight">Agent Market</span><span className="block text-[10px] font-medium tracking-wide text-slate-500">DEVELOPER PLATFORM</span></span></a>
          <nav className="flex items-center gap-1"><a href="/" className="am-nav-link hidden sm:block">助手对话</a><a href="/workspace" className="am-nav-link">协作工作台</a></nav>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-5 py-8 sm:py-12">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="am-eyebrow">GATEWAY & BILLING</div>
            <h1 className="mt-2 text-3xl font-bold tracking-tight sm:text-4xl">开发者控制台</h1>
            <p className="mt-2 text-sm text-slate-600">管理模型网关、调用预算和多 Agent 成本，一处掌握每次执行。</p>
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
          <p className="mb-5 rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">安全演示模式：使用固定示例响应与用量，不发送模型请求，也不会产生费用。</p>
        ) : (
          <form className={`${card} mb-5`} onSubmit={event => { event.preventDefault(); void loadModels() }}>
            <label htmlFor="gateway-key" className="text-sm font-semibold">平台网关访问密钥</label>
            <p className="mt-1 text-xs text-slate-500">
              填写 Worker 的 GATEWAY_BOOTSTRAP_KEY；不要填写 OpenAI、DeepSeek 或火山方舟 API Key。
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <input id="gateway-key" type="password" autoComplete="off" disabled={busy} value={key}
                className={`${field} mt-0 min-w-48 flex-1`} placeholder="GATEWAY_BOOTSTRAP_KEY（不是模型供应商密钥）"
                onChange={event => { setKey(event.target.value); setLoaded(false); setModels([]); setModel(''); setResult(null); setError('') }} />
              <button className={button} disabled={busy || !key.trim()}>加载模型</button>
            </div>
            {loaded && <p role="status" className="mt-2 text-sm text-slate-600">{models.length ? `已加载 ${models.length} 个模型` : '网关尚未配置可用的文本模型。'}</p>}
          </form>
        )}
        {error && <p role="alert" className="mb-5 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}

        <section className="mb-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="用量概览">
          {[
            ['本月请求', summary.usage.requests.toLocaleString(), demo ? '演示统计' : summary.month],
            ['Token 消耗', summary.usage.totalTokens.toLocaleString(), `输入 ${summary.usage.inputTokens.toLocaleString()} · 输出 ${summary.usage.outputTokens.toLocaleString()}`],
            ['预估费用', money(summary.usage.estimatedCostUsd), '按模型目录价格估算'],
            ['子 Agent', subAgentCount.toLocaleString(), `${Object.keys(agentCategories).length} 个可用分类`],
          ].map(([label, value, description]) => (
            <div key={label} className={`${card} relative overflow-hidden transition hover:-translate-y-0.5 hover:shadow-lg`}>
              <div className="absolute right-0 top-0 h-16 w-16 rounded-bl-full bg-gradient-to-br from-teal-50 to-blue-50" />
              <p className="text-sm font-medium text-slate-500">{label}</p>
              <p className="relative mt-3 text-3xl font-bold tracking-tight">{value}</p>
              <p className="mt-3 text-sm text-emerald-800">{description}</p>
            </div>
          ))}
        </section>

        <section className={`${card} mb-5`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div><h2 className="text-lg font-semibold">多 Agent Token 与费用预算</h2><p className="mt-1 text-sm text-slate-600">请求前按子 Agent 数量、轮次和单轮上限计算最大预算。</p></div>
            <div className="text-right"><p className="text-2xl font-bold">{plannedTokens.toLocaleString()} Token</p><p className="text-sm text-slate-600">最大预估 {money(plannedCost)}</p></div>
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-sm font-medium">子 Agent 数量<input aria-label="子 Agent 数量" type="number" min={1} max={50} className={field} value={subAgentCount} onChange={event => setSubAgentCount(Math.max(1, event.target.valueAsNumber || 1))} /></label>
            <label className="text-sm font-medium">每个 Agent 轮次<input aria-label="每个 Agent 轮次" type="number" min={1} max={20} className={field} value={roundsPerAgent} onChange={event => setRoundsPerAgent(Math.max(1, event.target.valueAsNumber || 1))} /></label>
            <label className="text-sm font-medium">单轮输入预算<input aria-label="单轮输入预算" type="number" min={1} className={field} value={inputBudgetPerTurn} onChange={event => setInputBudgetPerTurn(Math.max(1, event.target.valueAsNumber || 1))} /></label>
            <label className="text-sm font-medium">单轮输出预算<input aria-label="单轮输出预算" type="number" min={1} className={field} value={outputBudgetPerTurn} onChange={event => setOutputBudgetPerTurn(Math.max(1, event.target.valueAsNumber || 1))} /></label>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {Object.entries(agentCategories).sort((a, b) => b[1] - a[1]).map(([category, count]) => <span key={category} className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-700">{category} · {count}</span>)}
          </div>
          <div className="mt-5 grid gap-4 border-t border-slate-100 pt-5 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
            <label className="text-sm font-medium">月度 Token 预算<input aria-label="月度 Token 预算" type="number" min={1} className={field} value={budgetTokens} onChange={event => setBudgetTokens(event.target.valueAsNumber)} /></label>
            <label className="text-sm font-medium">月度费用预算（USD）<input aria-label="月度费用预算" type="number" min={0.01} step={0.01} className={field} value={budgetUsd} onChange={event => setBudgetUsd(event.target.valueAsNumber)} /></label>
            <label className="flex h-10 items-center gap-2 text-sm"><input type="checkbox" checked={hardLimit} onChange={event => setHardLimit(event.target.checked)} />超额时硬拦截</label>
            <button type="button" className={button} disabled={demo || busy || !loaded} onClick={() => void saveBudget()}>保存预算</button>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100"><div className={`h-full ${summary.budget?.monthlyTokenLimit && summary.usage.totalTokens / summary.budget.monthlyTokenLimit >= 0.8 ? 'bg-amber-500' : 'bg-emerald-600'}`} style={{ width: `${Math.min(100, summary.budget?.monthlyTokenLimit ? summary.usage.totalTokens / summary.budget.monthlyTokenLimit * 100 : 0)}%` }} /></div>
        </section>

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
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
              <div className="flex justify-between"><span>预计输入</span><strong>{estimatedPromptTokens.toLocaleString()} Token</strong></div>
              <div className="mt-1 flex justify-between"><span>本次最大费用</span><strong>{money(requestMaxCost)}</strong></div>
              {!selectedPrice && <p className="mt-2 text-xs text-amber-700">该模型对应实际 Endpoint，需配置单价后才能估算费用。</p>}
            </div>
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
                {usage?.estimated_cost_usd != null && <p className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">本次估算费用：{money(usage.estimated_cost_usd)}</p>}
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
