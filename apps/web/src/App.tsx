import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Chat as AIChat, useChat } from '@ai-sdk/react'
import { DefaultChatTransport, type UIMessage } from 'ai'
import ReactMarkdown from 'react-markdown'
import { authFetch, authHeaders, isOidcConfigured, logout } from './auth'
import {
  loadConversationHistory,
  saveConversationHistory,
  deleteConversationHistory
} from './utils/storage'

type Agent = {
  id: string
  modelId: string
  name: string
  systemPrompt: string
  temperature: number
  category: string
  editable: boolean
}

type AgentListResponse = {
  items: Agent[]
}

type ModelCapabilities = {
  streaming: boolean
  tools: boolean
  vision: boolean
  json: boolean
}

type ModelListItem = {
  id: number
  modelId: string
  provider: 'deepseek' | 'openai' | 'volcengine'
  displayName: string
  summary: string
  recommendedFor: readonly string[]
  capabilities: ModelCapabilities
  defaultAgent: {
    name: string
    systemPrompt: string
    temperature: number
  }
}

type ModelListResponse = {
  items: ModelListItem[]
}

type RoleDraft = { name: string; prompt: string; temperature: number }
const draftKey = 'market.role-drafts.v1'
const alex: RoleDraft = {
  name: 'Alex · 产品经理',
  prompt: '角色标识：product-manager\n你是待办应用项目的产品经理 Alex。先核对登录、存储、分类和截止日期，只追问未确认事项。经用户确认后输出版本化 PRD，列出用户故事、功能边界、异常和编号验收条件。覆盖增删改、完成状态、刷新保留和移动端体验。不得代替用户审批，不得虚构测试或开发结果。预算上限 2 美元，报价不明时先报告风险。',
  temperature: 0.2,
}
function readDrafts(): RoleDraft[] {
  try {
    const values = JSON.parse(localStorage.getItem(draftKey) || '[]')
    return Array.isArray(values) ? values.filter(d=>typeof d?.name==='string' && typeof d.prompt==='string' && Number.isFinite(d.temperature)) : []
  } catch {return []}
}
function preview(messages: UIMessage[]) {
  return messages[messages.length-1]?.parts.filter(p=>p.type==='text').map(p=>p.text).join(' ').slice(0,100) || ''
}

function App() {
  const example = new URLSearchParams(window.location.search).get('demo')==='alex'
  const [drafts,setDrafts]=useState(readDrafts)
  const [saved,setSaved]=useState('')
  const backendApiUrl = import.meta.env?.VITE_BACKEND_CHAT_API || '/api/chat'

  const [agents, setAgents] = useState<Agent[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const active = useRef<string|null>(null)
  const transcript = useRef<HTMLElement>(null)
  const follow = useRef(true)
  const [recent,setRecent] = useState<Record<string,{text:string,time:number,unread:boolean}>>({})
  React.useLayoutEffect(()=>{
    active.current=selectedAgentId
    follow.current=true
    if(selectedAgentId) setRecent(prev=>prev[selectedAgentId]?.unread ?
      {...prev,[selectedAgentId]:{...prev[selectedAgentId],unread:false}} : prev)
  },[selectedAgentId])
  const [inputs, setInputs] = useState<Record<string,string>>({})
  const input = inputs[selectedAgentId ?? ''] ?? ''
  const setInput = (value:string) => setInputs(prev=>({...prev,[selectedAgentId ?? '']:value}))
  const [recommendStatus, setRecommendStatus] = useState('')
  const [models, setModels] = useState<ModelListItem[]>([])
  const [isCreateOpen, setIsCreateOpen] = useState(example)
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [createName, setCreateName] = useState(example?alex.name:'')
  const [createModelId, setCreateModelId] = useState('')
  const [createSystemPrompt, setCreateSystemPrompt] = useState(example?alex.prompt:'')
  const [createTemperature, setCreateTemperature] = useState(example?alex.temperature:0.7)
  const [createError, setCreateError] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [isSidebarOpen, setIsSidebarOpen] = useState(false)
  const [isEditorExpanded, setIsEditorExpanded] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [recommendQuery, setRecommendQuery] = useState('')
  const [isRecommending, setIsRecommending] = useState(false)
  const [recommendations, setRecommendations] = useState<Array<{ agent: Agent; score: number }>>([])
  const [agentSearch, setAgentSearch] = useState('')
  const [agentCategory, setAgentCategory] = useState('全部')
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadRetry, setLoadRetry] = useState(0)

  // Keep in-flight streams with their original contact, even while another is visible.
  const [sessions] = useState(() => new Map<string, AIChat<UIMessage>>())
  const chat = useMemo(() => {
    const key = 'direct-v2:' + (selectedAgentId ?? '')
    const existing = sessions.get(key)
    if (existing) return existing
    const session = new AIChat<UIMessage>({
      id: key,
      transport: new DefaultChatTransport({ api: backendApiUrl, headers: authHeaders }),
      messages: selectedAgentId ? loadConversationHistory(key).messages : [],
      onFinish: ({messages}) => {
        if (!selectedAgentId) return
        const time=Date.now()
        saveConversationHistory(key, {messages, updatedAt:time})
        const unread=active.current!==selectedAgentId && messages[messages.length-1]?.role==='assistant'
        setRecent(prev=>({...prev,[selectedAgentId]:{text:preview(messages),time,unread}}))
      },
    })
    sessions.set(key, session)
    return session
  }, [backendApiUrl, selectedAgentId, sessions])

  const { messages, setMessages, sendMessage, status, error: chatError } = useChat({ chat })
  const isLoading = status === 'submitted' || status === 'streaming'

  React.useLayoutEffect(()=>{
    if (transcript.current && follow.current) transcript.current.scrollTop=transcript.current.scrollHeight
  },[messages,selectedAgentId])

  // Load agents from backend
  useEffect(() => {
    const loadAgents = async () => {
      setAgentsLoading(true)
      setLoadError('')
      try {
        const agentsApi = backendApiUrl.replace('/chat', '/agents')
        const response = await authFetch(agentsApi)
        if (!response.ok) throw new Error('Failed to load agents')
        const data: AgentListResponse = await response.json()
        setAgents(data.items)

        const history:typeof recent={}
        for(const a of data.items){
          const h=loadConversationHistory('direct-v2:'+a.id)
          if(h.messages?.length) history[a.id]={time:h.updatedAt,text:preview(h.messages),unread:false}
        }
        setRecent(history)
        setSelectedAgentId(Object.keys(history).sort((a,b)=>history[b].time-history[a].time)[0] ?? data.items[0]?.id ?? null)
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : '加载 Agent 失败')
      } finally {
        setAgentsLoading(false)
      }
    }
    void loadAgents()
  }, [backendApiUrl, loadRetry])

  // Load models from backend
  useEffect(() => {
    const loadModels = async () => {
      try {
        const modelsApi = backendApiUrl.replace('/chat', '/models')
        const response = await authFetch(modelsApi)
        if (!response.ok) throw new Error('Failed to load models')
        const data: ModelListResponse = await response.json()
        setModels(data.items)
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : '加载模型失败')
      }
    }
    void loadModels()
  }, [backendApiUrl, loadRetry])

  // Handle send message
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const text = input.trim()
    if (!text || isLoading || !selectedAgentId) return

    const agent = agents.find((a) => a.id === selectedAgentId)
    if (!agent) return

    setInput('')
    follow.current=true
    setRecent(prev=>({...prev,[agent.id]:{text,time:Date.now(),unread:false}}))
    void sendMessage(
      { text },
      {
        body: {
          agentId: agent.id,
        },
      }
    )
  }

  // Handle clear conversation
  const handleClear = () => {
    if (selectedAgentId) {
      if (isLoading) return
      deleteConversationHistory(chat.id)
      setInput('')
      setRecent(prev=>{const next={...prev};delete next[selectedAgentId];return next})
      chat.clearError()
      setMessages([])
    }
  }

  const selectedAgent = agents.find((a) => a.id === selectedAgentId)
  const categories = useMemo(
    () => ['全部', ...Array.from(new Set(agents.map((agent) => agent.category).filter(Boolean))).sort()],
    [agents],
  )
  const filteredAgents = useMemo(() => {
    const query = agentSearch.trim().toLowerCase()
    return agents.filter((agent) => {
      const matchesCategory = agentCategory === '全部' || agent.category === agentCategory
      const matchesQuery = !query || `${agent.name} ${agent.modelId} ${agent.systemPrompt} ${agent.category}`.toLowerCase().includes(query)
      return matchesCategory && matchesQuery
    }).sort((a,b)=>(recent[b.id]?.time??0)-(recent[a.id]?.time??0))
  }, [agents, agentCategory, agentSearch,recent])
  const selectedCreateModel = models.find((m) => m.modelId === createModelId) || null

  const openCreate = () => {
    setCreateError(null)
    setEditingAgentId(null)
    setIsCreateOpen(true)
    setCreateName('')
    setCreateModelId('')
    setCreateSystemPrompt('')
    setCreateTemperature(0.7)
  }

  const loadDraft = (d:RoleDraft) => {
    openCreate()
    setCreateName(d.name)
    setCreateSystemPrompt(d.prompt)
    setCreateTemperature(d.temperature)
    setSaved('')
  }
  const saveDraft = () => {
    const name=createName.trim(), prompt=createSystemPrompt.trim()
    if (!name || !prompt) return setCreateError('请填写角色名称和系统提示')
    try {
      const current=readDrafts()
      const old=current.find(d=>d.name===name)
      if(old && (old.prompt!==prompt || old.temperature!==createTemperature) && !window.confirm('要更新本机同名草稿吗？'))return
      const next=[{name,prompt,temperature:createTemperature},...current.filter(d=>d.name!==name)]
      localStorage.setItem(draftKey,JSON.stringify(next))
      setDrafts(next)
      setSaved(name)
      setCreateError(null)
      setIsCreateOpen(false)
      setIsSidebarOpen(true)
      if(example)window.history.replaceState(null,'',window.location.pathname)
    } catch {setCreateError('浏览器未能保存草稿，请检查本地存储权限')}
  }
  const openEdit = (agent: Agent) => {
    if (!agent.editable) return
    setCreateError(null)
    setEditingAgentId(agent.id)
    setCreateName(agent.name)
    setCreateModelId(agent.modelId)
    setCreateSystemPrompt(agent.systemPrompt)
    setCreateTemperature(agent.temperature)
    setIsCreateOpen(true)
  }

  const closeCreate = () => {
    if (isCreating) return
    setIsCreateOpen(false)
  }

  const applyModelDefaults = (modelId: string) => {
    const m = models.find((x) => x.modelId === modelId)
    if (!m) return
    setCreateName(m.defaultAgent.name)
    setCreateSystemPrompt(m.defaultAgent.systemPrompt)
    setCreateTemperature(m.defaultAgent.temperature)
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isCreating) return
    setCreateError(null)

    const name = createName.trim()
    const modelId = createModelId.trim()
    const systemPrompt = createSystemPrompt.trim()

    if (!name) return setCreateError('请输入 Agent 名称')
    if (!modelId) return setCreateError('请选择模型')
    if (!systemPrompt) return setCreateError('请输入系统提示词')

    const agentsApi = backendApiUrl.replace('/chat', '/agents')
    setIsCreating(true)
    try {
      const res = await authFetch(editingAgentId ? `${agentsApi}/${encodeURIComponent(editingAgentId)}` : agentsApi, {
        method: editingAgentId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          modelId,
          systemPrompt,
          temperature: createTemperature,
        }),
      })

      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(err?.error || '创建失败')
      }

      const created = (await res.json()) as Agent

      const listRes = await authFetch(agentsApi)
      if (listRes.ok) {
        const data: AgentListResponse = await listRes.json()
        setAgents(data.items)
      }

      setSelectedAgentId(created.id)
      setIsCreateOpen(false)
      setEditingAgentId(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : '创建失败'
      setCreateError(message)
    } finally {
      setIsCreating(false)
    }
  }

  const handleDeleteAgent = async () => {
    if (!editingAgentId || isCreating) return
    const agent = agents.find((item) => item.id === editingAgentId)
    if (!agent || !window.confirm(`确定删除 Agent“${agent.name}”吗？此操作会保留历史审计，但会从市场下架。`)) return
    const agentsApi = backendApiUrl.replace('/chat', '/agents')
    setIsCreating(true)
    setCreateError(null)
    try {
      const response = await authFetch(`${agentsApi}/${encodeURIComponent(editingAgentId)}`, { method: 'DELETE' })
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error || '删除失败')
      }
      const listResponse = await authFetch(agentsApi)
      if (listResponse.ok) {
        const data = await listResponse.json() as AgentListResponse
        setAgents(data.items)
        setSelectedAgentId((current) => current === editingAgentId ? data.items[0]?.id ?? null : current)
      }
      setIsCreateOpen(false)
      setEditingAgentId(null)
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : '删除失败')
    } finally {
      setIsCreating(false)
    }
  }

  const handleRecommend = async () => {
    if (!recommendQuery.trim() || isRecommending) return
    setIsRecommending(true)
    setRecommendStatus('')
    setRecommendations([])
    try {
      const recommendApi = backendApiUrl.replace('/chat', '/agents/recommend')
      const res = await authFetch(recommendApi, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: recommendQuery, topK: 3 }),
      })
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json() as { mode: string; items?: Array<{ agent: Agent; score: number }> }
      setRecommendStatus(!data.items?.length ? '没有匹配的智能体，试试具体的角色或任务。' :
        data.mode === 'semantic' ? '语义推荐' : '语义检索暂不可用，已按关键词匹配')
      setRecommendations(data.items ?? [])
    } catch (error) {
      setRecommendStatus('推荐失败，请稍后重试。')
    } finally {
      setIsRecommending(false)
    }
  }

  const formatText = useCallback((before: string, after: string, placeholder = '') => {
    const ta = textareaRef.current
    if (!ta) return
    const start = ta.selectionStart
    const end = ta.selectionEnd
    const selected = input.slice(start, end) || placeholder
    const newValue = input.slice(0, start) + before + selected + after + input.slice(end)
    setInput(newValue)
    requestAnimationFrame(() => {
      ta.focus()
      const newStart = start + before.length
      ta.setSelectionRange(newStart, newStart + selected.length)
      ta.style.height = 'auto'
      ta.style.height = `${ta.scrollHeight}px`
    })
  }, [input])

  const handleSelectAgent = (agentId: string) => {
    setSelectedAgentId(agentId)
    setIsSidebarOpen(false)
  }

  return (
    <div className="am-shell flex h-dvh flex-col">
      {/* Header */}
      <header className="am-header z-20 flex min-h-14 items-center gap-1 px-2 sm:px-6">
        {/* Hamburger menu — mobile only */}
        <button
          className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 md:hidden"
          onClick={() => setIsSidebarOpen(true)}
          aria-label="打开菜单"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <a href="/" className="flex items-center gap-3"><span className="am-brand-mark">AM</span><span className="hidden sm:block"><span className="block text-sm font-bold tracking-tight">Agent Market</span><span className="block text-[10px] font-medium tracking-wide text-slate-500">PERSONAL AI DESK</span></span></a>
        <a href="/workspace" className="am-nav-link ml-auto whitespace-nowrap"><span className="hidden sm:inline">多智能体工作台</span><span className="sm:hidden">群聊</span></a>
        {isOidcConfigured() && (
          <button type="button" onClick={() => void logout()} className="am-nav-link">
            退出
          </button>
        )}
        <a href="/console" className="am-nav-link whitespace-nowrap">开发者控制台</a>
      </header>

      <div className="flex-1 flex overflow-hidden relative">
        {/* Mobile overlay backdrop */}
        {isSidebarOpen && (
          <div
            className="fixed inset-0 bg-black bg-opacity-40 z-40 md:hidden"
            onClick={() => setIsSidebarOpen(false)}
          />
        )}

        {/* Agent List Sidebar */}
        <aside
          className={`
            fixed inset-y-0 left-0 z-50 w-80 max-w-[94vw] border-r border-slate-200 bg-white md:shadow-none shadow-2xl backdrop-blur-xl flex flex-col
            transform transition-transform duration-200
            md:relative md:translate-x-0 md:z-auto md:flex md:flex-shrink-0
            ${isSidebarOpen ? 'translate-x-0' : '-translate-x-full'}
          `}
        >
          <div className="border-b border-slate-200 p-4">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold">会话</h2><a href="/workspace" className="px-2 text-sm text-slate-500 hover:text-teal-700">项目群聊</a>
              {/* Close button — mobile only */}
              <button
                className="md:hidden ml-auto text-gray-400 hover:text-gray-600 text-xl leading-none"
                onClick={() => setIsSidebarOpen(false)}
                aria-label="关闭菜单"
              >
                ×
              </button>
              <button
                onClick={openCreate}
                className="am-button-primary ml-auto px-3 py-1.5"
              >
                新建
              </button>
            </div>
            {saved&&<p role="status" className="mt-3 text-sm text-teal-800">已保存本机草稿 · {saved}</p>}
            {drafts.length>0&&<div className="mt-3 max-h-44 overflow-auto border-t pt-2"><h3 className="text-xs text-slate-500">本机草稿 · 未发布</h3>{drafts.map(d=><button key={d.name} className="block w-full truncate py-2 text-left text-sm text-teal-800" onClick={()=>loadDraft(d)}>{d.name}</button>)}</div>}
            <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
              <input
                value={agentSearch}
                onChange={(event) => setAgentSearch(event.target.value)}
                placeholder="搜索名称、角色、模型"
                className="am-input min-w-0 py-1.5"
                aria-label="搜索 Agent"
              />
              <select
                value={agentCategory}
                onChange={(event) => setAgentCategory(event.target.value)}
                className="am-input max-w-28 py-1.5"
                aria-label="Agent 分类"
              >
                {categories.map((category) => <option key={category}>{category}</option>)}
              </select>
            </div>
          </div>
          {/* 智能推荐区块 */}
          <div className="border-b border-slate-200 bg-slate-50/70 p-3">
            <div className="flex gap-2">
              <input
                value={recommendQuery}
                disabled={isRecommending}
                maxLength={500}
                onChange={(e) => {setRecommendQuery(e.target.value); setRecommendations([]); setRecommendStatus('')}}
                onKeyDown={(e) => e.key === 'Enter' && void handleRecommend()}
                placeholder="描述任务，匹配智能体"
                className="am-input min-w-0 flex-1 py-1.5"
              />
              <button
                onClick={() => void handleRecommend()}
                disabled={!agents.length || isRecommending || !recommendQuery.trim()}
                className="am-button-accent whitespace-nowrap px-2.5 py-1.5"
              >
                {isRecommending ? '…' : '推荐'}
              </button>
            </div>
            <div role="status" className="mt-1 text-xs text-slate-600">{recommendStatus}</div>
            {recommendations.length > 0 && (
              <div className="mt-2 space-y-1">

                {recommendations.map(({ agent }, rank) => (
                  <button
                    key={agent.id}
                    onClick={() => handleSelectAgent(agent.id)}
                    className="w-full rounded-xl border border-blue-200 bg-blue-50 px-2.5 py-2 text-left transition-colors hover:bg-blue-100"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-blue-900 truncate">{agent.name}</span>
                      <span className="text-xs text-blue-500 ml-1 shrink-0">第 {rank+1} 位</span>
                    </div>
                    <div className="text-xs text-blue-600 opacity-70 truncate">{agent.modelId}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {agentsLoading && <div className="space-y-2 p-2" aria-label="正在加载 Agent"><div className="am-skeleton h-14" /><div className="am-skeleton h-14" /><div className="am-skeleton h-14" /></div>}
            {!agentsLoading && filteredAgents.map((agent) => (
              <div key={agent.id} className={`flex items-start rounded-xl transition-all ${agent.id === selectedAgentId ? 'bg-teal-50 text-teal-950 ring-1 ring-teal-200 shadow-sm' : 'text-slate-700 hover:bg-slate-50'}`}>
                <button aria-pressed={agent.id === selectedAgentId} onClick={() => handleSelectAgent(agent.id)} className="flex items-center gap-3 min-w-0 flex-1 px-3 py-3 text-left">
                  <span aria-hidden="true" className="relative grid h-10 w-10 shrink-0 place-items-center rounded-full font-semibold" style={{background:['#dbeafe','#ccfbf1','#ede9fe','#ffedd5','#fce7f3'][agent.name.charCodeAt(0)%5],color:'#334155'}}>
                    {agent.name.slice(0,1)}
                    {recent[agent.id]?.unread && <span className="absolute right-0 top-0 h-3 w-3 rounded-full border-2 border-white bg-red-500"/>}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span className="truncate text-sm font-medium">{agent.name}</span>
                      {recent[agent.id]?.time && <span className="ml-auto text-[10px] text-slate-500">{new Date(recent[agent.id].time).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</span>}
                    </span>
                    <span className="mt-1 block truncate text-xs text-slate-500">{inputs[agent.id] ? '[草稿] '+inputs[agent.id] : (recent[agent.id]?.unread?'[未读] ':'')+(recent[agent.id]?.text || agent.category || agent.modelId)}</span>
                  </span>
                </button>

              </div>
            ))}
            {!agentsLoading && !loadError && agents.length === 0 && <div className="px-4 py-8 text-sm text-slate-600"><h3 className="font-semibold text-slate-900">暂无可用的对话模型</h3><p className="my-2">仍可在工作台规划团队、预览预算和编辑流程。</p><a href="/workspace" className="font-medium text-teal-800 underline">去规划项目</a></div>}
          {!agentsLoading && agents.length > 0 && filteredAgents.length === 0 && <div className="am-empty mx-2 my-6"><div className="am-empty-icon">⌕</div><div className="font-medium text-slate-700">没有匹配的 Agent</div><div className="mt-1 text-xs text-slate-400">调整搜索条件，或创建一个新角色。</div></div>}
          </div>
        </aside>

        {/* Create Agent Modal */}
        {isCreateOpen && (
          <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 p-4">
            <div className="am-card max-h-[90vh] w-full max-w-2xl overflow-hidden shadow-2xl">
              <div className="flex items-center justify-between p-4 border-b border-gray-200">
                <div>
                  <div className="am-eyebrow">AGENT PROFILE</div>
                  <h2 className="text-xl font-semibold">{editingAgentId ? '编辑 Agent' : '创建 Agent'}</h2>
                </div>
                <button
                  onClick={closeCreate}
                  className="text-gray-400 hover:text-gray-600 text-2xl"
                >
                  ×
                </button>
              </div>

              <form onSubmit={handleCreate} className="p-6 overflow-y-auto max-h-[calc(90vh-8rem)]">
                <div className="space-y-4">
                  {createError && (
                    <div className="p-3 rounded bg-red-50 text-red-700 text-sm">{createError}</div>
                  )}

                  <div>
                    {!editingAgentId&&<div className="mb-4 rounded-lg bg-slate-50 p-3 text-sm leading-6">{models.length?'选择模型后可正式创建。':'暂无可用模型，可先保存角色草稿。'}草稿只保存在此浏览器，请勿填写密钥。<button type="button" className="ml-2 text-teal-800 underline" onClick={()=>loadDraft(alex)}>使用 Alex 示例</button></div>}
                    <label className="block text-sm font-medium mb-2">使用模型（发布时必填）</label>
                    <select
                      value={createModelId}
                      onChange={(e) => {
                        const v = e.target.value
                        setCreateModelId(v)
                        setCreateError(null)
                        if (!createName.trim() && !createSystemPrompt.trim()) applyModelDefaults(v)
                      }}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none"
                      required
                    >
                      <option value="">选择模型...</option>
                      {models
                        .slice()
                        .sort((a, b) => a.id - b.id)
                        .map((m) => (
                          <option key={m.modelId} value={m.modelId}>
                            {m.displayName} ({m.modelId})
                          </option>
                        ))}
                    </select>

                    {selectedCreateModel && (
                      <div className="mt-2 p-3 rounded border border-gray-200 bg-gray-50 text-sm">
                        <div className="font-medium mb-1">{selectedCreateModel.summary}</div>
                        <div className="text-gray-600">
                          适合：{selectedCreateModel.recommendedFor.join(' / ')}
                        </div>
                        <div className="text-gray-600 mt-1">
                          能力：流式 {selectedCreateModel.capabilities.streaming ? '✓' : '✗'} · 工具{' '}
                          {selectedCreateModel.capabilities.tools ? '✓' : '✗'} · 视觉{' '}
                          {selectedCreateModel.capabilities.vision ? '✓' : '✗'} · JSON{' '}
                          {selectedCreateModel.capabilities.json ? '✓' : '✗'}
                        </div>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="block text-sm font-medium mb-2">Agent 名称 *</label>
                    <input
                      type="text"
                      value={createName}
                      onChange={(e) => setCreateName(e.target.value)}
                      placeholder="例如：专业代码助手"
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium mb-2">系统提示 (System Prompt) *</label>
                    <textarea
                      value={createSystemPrompt}
                      onChange={(e) => setCreateSystemPrompt(e.target.value)}
                      placeholder="例如：你是一个专业的代码助手，擅长解决编程问题..."
                      rows={7}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none resize-none"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium mb-2">
                      温度 (Temperature): {createTemperature.toFixed(1)}
                    </label>
                    <input
                      type="range"
                      min={0}
                      max={2}
                      step={0.1}
                      value={createTemperature}
                      onChange={(e) => setCreateTemperature(Number(e.target.value))}
                      className="w-full"
                    />
                    <p className="mt-1 text-sm text-gray-500">
                      控制回答的随机性。0 = 更确定，2 = 更随机创造
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 mt-6 pt-4 border-t border-gray-200">
                  {editingAgentId && (
                    <button type="button" onClick={() => void handleDeleteAgent()} disabled={isCreating} className="mr-auto rounded-lg border border-red-200 px-4 py-2 text-red-700 hover:bg-red-50 disabled:opacity-50">
                      删除
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeCreate}
                    disabled={isCreating}
                    className="px-4 py-2 rounded-lg border border-gray-300 hover:bg-gray-50 disabled:opacity-50"
                  >
                    取消
                  </button>
                  {!editingAgentId&&<button type="button" className="am-button-primary" disabled={isCreating} onClick={saveDraft}>保存本机草稿</button>}
                  <button
                    type="submit"
                    disabled={isCreating||!createModelId}
                    className="px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-gray-300"
                  >
                    {isCreating ? '保存中...' : editingAgentId ? '保存新版本' : '创建'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Chat Area */}
        <div className="flex-1 flex flex-col min-w-0">
          {loadError && <div role="alert" className="am-alert-error m-3 mb-0"><span className="min-w-0 flex-1">{loadError}</span><button type="button" onClick={() => setLoadRetry((value) => value + 1)} className="am-button-secondary shrink-0 px-3 py-1.5 text-xs">重试</button><button type="button" onClick={() => setLoadError('')} aria-label="关闭错误" className="px-1 text-lg">×</button></div>}
          {selectedAgent && <div className="border-b border-slate-200 bg-white px-5 py-3 flex items-center gap-3">
            <strong className="truncate">{selectedAgent.name}</strong>
            <span className="text-xs text-slate-500 truncate">{isLoading ? '正在回复…' : selectedAgent.modelId}</span>
            {selectedAgent.editable && <button className="ml-auto text-sm text-teal-700" onClick={()=>openEdit(selectedAgent)}>编辑</button>}
          </div>}
          {chatError && <div role="alert" className="am-alert-error">回复失败，请重试。</div>}
          <main ref={transcript} onScroll={e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<70}} key={selectedAgentId} className="am-scrollbar bg-[#f5f6f8] flex-1 overflow-y-auto p-4 sm:p-6">
            {messages.length === 0 ? (
              <div className="flex items-center justify-center h-full">
                <div className="am-card mx-2 max-w-xl p-7 text-center text-slate-500 sm:p-12">
                  <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-teal-100 to-blue-100 text-xl font-black text-teal-800">AI</div>
                  <div className="mb-2 text-lg font-semibold text-slate-800">
                    {selectedAgent?.name || '选择一个 Agent 开始对话'}
                  </div>
                  <div className="text-sm">
                    {selectedAgent?.systemPrompt || '点击左上角菜单选择 Agent'}
                  </div>
                  {selectedAgent && (
                    <div className="mt-4 flex flex-wrap justify-center gap-2 text-xs">
                      <span className="rounded-full bg-teal-50 px-3 py-1 text-teal-800">{selectedAgent.category}</span>
                      <span className="rounded-full bg-slate-100 px-3 py-1">{selectedAgent.modelId}</span>
                      <span className="rounded-full bg-slate-100 px-3 py-1">温度 {selectedAgent.temperature.toFixed(1)}</span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="max-w-4xl mx-auto space-y-4">
                {messages.map((message) => (
                  <div
                    key={message.id}
                    className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'
                      }`}
                  >
                    <div
                      className={`max-w-[90%] rounded-2xl px-4 py-3 shadow-sm md:max-w-[75%] ${message.role === 'user'
                          ? 'rounded-br-sm bg-blue-600 text-white'
                          : 'rounded-bl-sm border border-slate-200 bg-white'
                        }`}
                    >
                      <ReactMarkdown>
                        {message.parts
                          .filter((p) => p.type === 'text')
                          .map((p) => p.text)
                          .join('')}
                      </ReactMarkdown>
                    </div>
                  </div>
                ))}
                {isLoading && (
                  <div className="flex justify-start">
                    <div className="bg-white border border-gray-200 rounded-lg px-4 py-2">
                      <div className="flex gap-1">
                        <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" />
                        <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0.1s' }} />
                        <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0.2s' }} />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </main>

          {/* Input Area */}
          <footer className="border-t border-slate-200 bg-white/90 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur-xl md:px-6 md:pb-5">
            <div className="flex items-center gap-2 mb-2 text-sm text-gray-600">
              <span className="text-xs text-slate-500">Enter 发送 · Shift + Enter 换行</span>
              <button
                disabled={isLoading || !selectedAgentId}
                onClick={handleClear}
                className="ml-auto text-blue-600 hover:text-blue-800 whitespace-nowrap"
              >
                新对话
              </button>
            </div>

            {isEditorExpanded ? (
              /* ── 展开态：工具栏 + textarea ── */
              <div className="mx-auto max-w-4xl rounded-2xl border border-teal-400 bg-white shadow-lg shadow-slate-900/5 transition-colors">
                {/* 工具栏 */}
                <div className="flex items-center gap-0.5 px-2 py-1 border-b border-gray-200">
                  <ToolbarButton title="粗体 (Ctrl+B)" onClick={() => formatText('**', '**', '粗体文字')}>
                    <span className="font-bold text-sm">B</span>
                  </ToolbarButton>
                  <ToolbarButton title="斜体 (Ctrl+I)" onClick={() => formatText('*', '*', '斜体文字')}>
                    <span className="italic text-sm">I</span>
                  </ToolbarButton>
                  <ToolbarButton title="行内代码" onClick={() => formatText('`', '`', 'code')}>
                    <span className="font-mono text-xs">{'<>'}</span>
                  </ToolbarButton>
                  <div className="w-px h-4 bg-gray-200 mx-1" />
                  <ToolbarButton title="代码块" onClick={() => formatText('```\n', '\n```', '代码内容')}>
                    <span className="font-mono text-xs">{'```'}</span>
                  </ToolbarButton>
                  <ToolbarButton title="引用" onClick={() => formatText('> ', '', '引用内容')}>
                    <span className="text-sm">"</span>
                  </ToolbarButton>
                  <ToolbarButton title="无序列表" onClick={() => formatText('- ', '', '列表项')}>
                    <span className="text-sm">•—</span>
                  </ToolbarButton>
                  {/* 收起按钮 */}
                  <button
                    type="button"
                    title="收起"
                    onClick={() => {
                      setIsEditorExpanded(false)
                      requestAnimationFrame(() => inputRef.current?.focus())
                    }}
                    className="ml-auto p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
                  >
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5l5.25 5.25" />
                    </svg>
                  </button>
                </div>
                {/* 编辑区 */}
                <form onSubmit={handleSubmit} className="flex gap-2 p-2">
                  <textarea
                    ref={textareaRef}
                    value={input}
                    onChange={(e) => {
                      setInput(e.target.value)
                      e.target.style.height = 'auto'
                      e.target.style.height = `${e.target.scrollHeight}px`
                    }}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        handleSubmit(e as unknown as React.FormEvent)
                      }
                      if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
                        e.preventDefault()
                        formatText('**', '**', '粗体文字')
                      }
                      if ((e.metaKey || e.ctrlKey) && e.key === 'i') {
                        e.preventDefault()
                        formatText('*', '*', '斜体文字')
                      }
                    }}
                    placeholder="输入消息，支持 Markdown 格式..."
                    rows={3}
                    className="flex-1 resize-none focus:outline-none text-sm md:text-base min-w-0 max-h-64 leading-relaxed"
                    disabled={isLoading}
                    autoFocus
                  />
                  <button
                    type="submit"
                    aria-label={isLoading ? '正在发送' : '发送'}
                    disabled={isLoading || !input.trim()}
                    className="self-end px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:bg-gray-300 disabled:cursor-not-allowed whitespace-nowrap text-sm md:text-base shrink-0"
                  >
                    {isLoading ? '...' : '发送'}
                  </button>
                </form>
              </div>
            ) : (
              /* Compact composer */
              <form onSubmit={handleSubmit}>
                <div className="mx-auto flex max-w-4xl items-center gap-2 rounded-2xl border border-slate-300 bg-white px-3 py-2 shadow-lg shadow-slate-900/5 transition focus-within:border-teal-500 focus-within:ring-4 focus-within:ring-teal-500/10">
                  <textarea rows={2}
                    ref={inputRef}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        handleSubmit(e as unknown as React.FormEvent)
                      }
                    }}
                    placeholder="输入消息，支持 Markdown 格式..."
                    className="flex-1 resize-none focus:outline-none text-sm md:text-base min-w-0 bg-transparent"
                    disabled={isLoading}
                  />
                  {/* 展开按钮 */}
                  <button
                    type="button"
                    title="展开编辑器"
                    onClick={() => {
                      setIsEditorExpanded(true)
                    }}
                    className="shrink-0 p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
                  >
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
                    </svg>
                  </button>
                  <button
                    type="submit"
                    aria-label={isLoading ? '正在发送' : '发送'}
                    disabled={isLoading || !input.trim()}
                    className="am-button-primary shrink-0 whitespace-nowrap px-4 py-1.5"
                  >
                    {isLoading ? '...' : '发送'}
                  </button>
                </div>
              </form>
            )}
          </footer>
        </div>
      </div>
    </div>
  )
}

function ToolbarButton({
  onClick,
  title,
  children,
}: {
  onClick: () => void
  title: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onMouseDown={(e) => {
        e.preventDefault() // 防止 textarea 失去焦点
        onClick()
      }}
      className="px-1.5 py-0.5 rounded text-gray-600 hover:bg-gray-100 hover:text-gray-900 transition-colors min-w-[24px] flex items-center justify-center"
    >
      {children}
    </button>
  )
}

export default App
