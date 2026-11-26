import { useEffect, useMemo, useRef, useState } from 'react'
import { authFetch } from './auth'

type Agent = { id: string; name: string; modelId: string; category?: string }
type Project = { id: string; name: string }
type Room = { id: string; name: string; socketPath?: string }
type WorkflowNode = { key: string; name: string; kind: string; parallelGroup?: string }
type NodeRun = {
  id: string
  nodeKey: string
  attempt: number
  status: string
  progress: number
  version: number
  leaseOwner?: string | null
  leaseExpiresAt?: string | null
  assignedAgentId?: string | null
  agentRole?: string | null
  errorJson?: string | null
}
type Artifact = {
  id: string
  artifactType: string
  version: number
  nodeRunId?: string | null
  nodeKey?: string | null
  source: 'r2' | 'node-output'
  size?: number | null
  contentType?: string | null
  downloadPath: string
  createdAt: string
}
type ExecutionAudit = {
  summary: {
    total: number
    byStatus: { running: number; succeeded: number; failed: number }
    agentCount: number
    modelCount: number
    averageDurationMs: number | null
    totalTokens: number
    estimatedCostUsd: number
  }
  items: Array<{
    id: string
    source: 'workflow' | 'chat'
    status: 'running' | 'succeeded' | 'failed'
    agentId: string | null
    agentName: string
    nodeKey: string | null
    provider: string
    modelId: string
    inputCharacters: number
    outputCharacters: number
    inputTokens: number | null
    outputTokens: number | null
    totalTokens: number | null
    estimatedCostUsd: number | null
    errorCode: string | null
    errorMessage: string | null
    startedAt: string
    completedAt: string | null
    durationMs: number | null
  }>
}
type ChatMessage = {
  id: string
  senderType: 'user' | 'agent' | 'system'
  senderId: string
  text: string
  replyToId?: string | null
  createdAt: string
}
type RoomEvent = { type: string; [key: string]: unknown }

function appendUniqueMessage(current: ChatMessage[], message: ChatMessage): ChatMessage[] {
  return current.some((item) => item.id === message.id) ? current : [...current, message]
}

const statusColor: Record<string, string> = {
  succeeded: 'bg-emerald-500 text-white',
  running: 'bg-blue-500 text-white',
  reviewing: 'bg-violet-500 text-white',
  ready: 'bg-amber-400 text-slate-950',
  blocked: 'bg-orange-500 text-white',
  rejected: 'bg-red-500 text-white',
  failed: 'bg-red-700 text-white',
  pending: 'bg-slate-200 text-slate-600',
}

export default function Workspace() {
  const chatApi = import.meta.env.VITE_BACKEND_CHAT_API || '/api/chat'
  const apiBase = chatApi.replace(/\/chat$/, '')
  const [agents, setAgents] = useState<Agent[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [rooms, setRooms] = useState<Room[]>([])
  const [roomId, setRoomId] = useState('')
  const [projectName, setProjectName] = useState('')
  const [roomName, setRoomName] = useState('')
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [workflowNodes, setWorkflowNodes] = useState<WorkflowNode[]>([])
  const [nodeRuns, setNodeRuns] = useState<NodeRun[]>([])
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [executionAudit, setExecutionAudit] = useState<ExecutionAudit | null>(null)
  const [workflowRunId, setWorkflowRunId] = useState('')
  const [requirement, setRequirement] = useState('')
  const [workflowStatus, setWorkflowStatus] = useState('not_started')
  const [workflowProgress, setWorkflowProgress] = useState(0)
  const [target, setTarget] = useState('all')
  const [input, setInput] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [typingAgentId, setTypingAgentId] = useState('')
  const [chatNotice, setChatNotice] = useState('')
  const [error, setError] = useState('')
  const [teamPlanStatus, setTeamPlanStatus] = useState('')
  const [planningTeam, setPlanningTeam] = useState(false)
  const [socketStatus, setSocketStatus] = useState<'disconnected' | 'connecting' | 'open' | 'error'>('disconnected')
  const socketRef = useRef<WebSocket | null>(null)

  const runByKey = useMemo(() => new Map(nodeRuns.map((node) => [node.nodeKey, node])), [nodeRuns])
  const selectedCategoryCounts = useMemo(() => agents
    .filter((agent) => selectedAgents.includes(agent.id))
    .reduce<Record<string, number>>((counts, agent) => {
      const category = agent.category || '未分类'
      counts[category] = (counts[category] || 0) + 1
      return counts
    }, {}), [agents, selectedAgents])

  const loadProjects = async () => {
    const response = await authFetch(`${apiBase}/projects`)
    if (!response.ok) return
    const data = await response.json() as { items: Project[] }
    setProjects(data.items)
    setProjectId((current) => current || data.items[0]?.id || '')
  }

  useEffect(() => {
    void Promise.all([
      authFetch(`${apiBase}/agents`).then((response) => response.json()).then((data: { items: Agent[] }) => {
        setAgents(data.items)
        setSelectedAgents(data.items.slice(0, 3).map((agent) => agent.id))
      }),
      authFetch(`${apiBase}/workflow-templates/software-development`).then((response) => response.json())
        .then((data: { workflow: { nodes: WorkflowNode[] } }) => setWorkflowNodes(data.workflow.nodes)),
      loadProjects(),
    ]).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '加载工作台失败'))
  }, [])

  useEffect(() => {
    if (!projectId) { setRooms([]); return }
    void authFetch(`${apiBase}/projects/${encodeURIComponent(projectId)}/rooms`)
      .then((response) => response.json())
      .then((data: { items: Room[] }) => {
        setRooms(data.items)
        setRoomId((current) => data.items.some((room) => room.id === current) ? current : data.items[0]?.id || '')
      })
  }, [apiBase, projectId])

  useEffect(() => {
    socketRef.current?.close()
    setMessages([])
    setTypingAgentId('')
    setChatNotice('')
    setSocketStatus(roomId ? 'connecting' : 'disconnected')
    if (!roomId) return
    let cancelled = false
    void authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/messages`)
      .then(async (response) => {
        if (!response.ok) throw new Error('无法加载群聊历史')
        return response.json() as Promise<{ items: ChatMessage[] }>
      })
      .then(({ items }) => {
        if (!cancelled) setMessages((current) => {
          const merged = new Map(items.map((message) => [message.id, message]))
          current.forEach((message) => merged.set(message.id, message))
          return [...merged.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        })
      })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : '加载群聊历史失败') })
    void authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/socket-token`, { method: 'POST' })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法获取群聊连接令牌')
        return response.json() as Promise<{ token: string }>
      })
      .then(({ token }) => {
        if (cancelled) return
        const backend = new URL(chatApi, window.location.origin)
        const socketUrl = new URL(`/agent-rooms/ProjectRoomAgent/${encodeURIComponent(roomId)}`, backend.origin)
        socketUrl.protocol = backend.protocol === 'https:' ? 'wss:' : 'ws:'
        socketUrl.searchParams.set('socket_token', token)
        const socket = new WebSocket(socketUrl)
        socket.onopen = () => setSocketStatus('open')
        socket.onmessage = (event) => {
          try {
            const incoming = JSON.parse(event.data) as RoomEvent
            if (incoming.type === 'room.user-message') {
              const message = incoming.message as { messageId: string; text: string; senderId?: string; createdAt?: string }
              setMessages((current) => appendUniqueMessage(current, {
                id: message.messageId,
                senderType: 'user',
                senderId: message.senderId || 'owner',
                text: message.text,
                createdAt: message.createdAt || new Date().toISOString(),
              }))
            } else if (incoming.type === 'room.agent-message') {
              const message = incoming.message as { messageId: string; agentId: string; text: string; replyToId: string; createdAt: string }
              setTypingAgentId('')
              setChatNotice('')
              setMessages((current) => appendUniqueMessage(current, {
                id: message.messageId,
                senderType: 'agent',
                senderId: message.agentId,
                text: message.text,
                replyToId: message.replyToId,
                createdAt: message.createdAt,
              }))
            } else if (incoming.type === 'room.agent-typing') {
              setTypingAgentId(String(incoming.agentId || ''))
              setChatNotice('')
            } else if (incoming.type === 'room.turn-failed') {
              setTypingAgentId('')
              setChatNotice(`${incoming.agentId || 'Agent'} 回复失败：${incoming.error || '未知错误'}`)
            } else if (incoming.type === 'room.automation-paused') {
              setTypingAgentId('')
              setChatNotice(String(incoming.reason || '群聊自动回复尚未启用'))
            } else if (incoming.type === 'workflow.progress') {
              const progress = Number(incoming.progress)
              if (Number.isFinite(progress)) setWorkflowProgress(progress)
              const node = incoming.node as { nodeKey?: string; status?: string; progress?: number } | undefined
              if (node?.nodeKey && node.status) {
                setNodeRuns((current) => current.map((item) => item.nodeKey === node.nodeKey
                  ? { ...item, status: node.status!, progress: Number(node.progress) || 0 }
                  : item))
              }
            }
          } catch { /* ignore malformed */ }
        }
        socket.onerror = () => { setSocketStatus('error'); setError('群聊 WebSocket 连接失败') }
        socket.onclose = () => setSocketStatus((current) => current === 'error' ? current : 'disconnected')
        socketRef.current = socket
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '群聊连接失败'))
    return () => { cancelled = true; socketRef.current?.close() }
  }, [apiBase, chatApi, roomId])

  useEffect(() => {
    if (!workflowRunId) return
    const refresh = async () => {
      const [workflowResponse, artifactResponse, auditResponse] = await Promise.all([
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/artifacts`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/execution-audit`),
      ])
      if (!workflowResponse.ok) return
      const data = await workflowResponse.json() as {
        run: { status: string; progress: number }
        nodes: NodeRun[]
      }
      setWorkflowStatus(data.run.status)
      setWorkflowProgress(data.run.progress)
      setNodeRuns(data.nodes)
      if (artifactResponse.ok) {
        const artifactData = await artifactResponse.json() as { items: Artifact[] }
        setArtifacts(artifactData.items)
      }
      if (auditResponse.ok) setExecutionAudit(await auditResponse.json() as ExecutionAudit)
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 15000)
    return () => window.clearInterval(timer)
  }, [apiBase, workflowRunId])

  const createNewProject = async () => {
    const response = await authFetch(`${apiBase}/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: projectName }),
    })
    if (!response.ok) return setError('创建项目失败')
    const project = await response.json() as Project
    setProjects((current) => [project, ...current])
    setProjectId(project.id)
    setProjectName('')
  }

  const createNewRoom = async () => {
    const response = await authFetch(`${apiBase}/projects/${encodeURIComponent(projectId)}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: roomName, agentIds: selectedAgents }),
    })
    if (!response.ok) return setError('创建群聊失败')
    const room = await response.json() as Room
    setRooms((current) => [room, ...current])
    setRoomId(room.id)
    setRoomName('')
  }

  const syncRoomMembers = async (agentIds = selectedAgents) => {
    if (!roomId) return true
    const response = await authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/members`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentIds }),
    })
    if (!response.ok) {
      const data = await response.json().catch(() => null) as { error?: string } | null
      setError(data?.error || '更新群成员失败')
      return false
    }
    return true
  }

  const planTeam = async () => {
    if (!requirement.trim() || planningTeam) return
    setPlanningTeam(true)
    setError('')
    setTeamPlanStatus('')
    try {
      const response = await authFetch(`${apiBase}/agents/team-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requirement: requirement.trim(), createMissing: true }),
      })
      const data = await response.json().catch(() => null) as {
        error?: string
        agentIds?: string[]
        roles?: Array<{ agent: Agent; created: boolean }>
        summary?: { childAgentCount: number; createdCount: number; reusedCount: number }
      } | null
      if (!response.ok || !data?.agentIds || !data.roles || !data.summary) {
        throw new Error(data?.error || '主 Agent 组队失败')
      }
      setAgents((current) => {
        const merged = new Map(current.map((agent) => [agent.id, agent]))
        data.roles!.forEach(({ agent }) => merged.set(agent.id, agent))
        return [...merged.values()]
      })
      setSelectedAgents(data.agentIds)
      if (!await syncRoomMembers(data.agentIds)) return
      setTeamPlanStatus(`已规划 ${data.summary.childAgentCount} 个子 Agent：新建 ${data.summary.createdCount}，复用 ${data.summary.reusedCount}${roomId ? '；已同步到当前群聊' : ''}`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '主 Agent 组队失败')
    } finally {
      setPlanningTeam(false)
    }
  }

  const startWorkflow = async () => {
    const response = await authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/workflow-runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requirement }),
    })
    if (!response.ok) return setError('启动工作流失败')
    const run = await response.json() as { id: string; status: string }
    setWorkflowRunId(run.id)
    setWorkflowStatus(run.status)
  }

  const sendMessage = () => {
    const text = input.trim()
    if (!text) return
    if (socketRef.current?.readyState !== WebSocket.OPEN) {
      setError('群聊尚未连接，请等待连接成功后重试')
      return
    }
    socketRef.current.send(JSON.stringify({
      type: 'user-message',
      messageId: crypto.randomUUID(),
      text,
      mentions: [target],
    }))
    setChatNotice('')
    setInput('')
  }

  const decide = async (nodeKey: string, decision: 'approved' | 'rejected') => {
    await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: `approval.decision:${nodeKey}`, payload: { decision } }),
    })
  }

  const decideReview = async (nodeKey: string, decision: 'approved' | 'rejected') => {
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: `review.owner-decision:${nodeKey}`, payload: { decision } }),
    })
    if (!response.ok) setError('提交审查兜底决定失败')
  }

  const retryReview = async (nodeRunId: string) => {
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/node-runs/${nodeRunId}/retry-review`, {
      method: 'POST',
    })
    if (!response.ok) setError('重新执行自动审查失败')
  }

  const downloadArtifact = async (artifact: Artifact) => {
    const response = await authFetch(`${apiBase}${artifact.downloadPath}`)
    if (!response.ok) return setError('下载制品失败')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = artifact.nodeKey ? `${artifact.nodeKey}-v${artifact.version}.json` : `artifact-${artifact.id}`
    link.click()
    URL.revokeObjectURL(url)
  }

  const uploadArtifact = async (file: File) => {
    if (!workflowRunId) return
    if (file.size > 10 * 1024 * 1024) return setError('制品不能超过 10 MiB')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Artifact-Type': 'owner-upload' },
      body: file,
    })
    if (!response.ok) return setError('上传制品失败')
    const refreshed = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/artifacts`)
    if (refreshed.ok) setArtifacts(((await refreshed.json()) as { items: Artifact[] }).items)
  }

  return (
    <div className="h-screen bg-slate-100 text-slate-900 flex flex-col">
      <header className="h-16 bg-slate-950 text-white px-5 flex items-center gap-4">
        <a href="/" className="font-semibold">Agent Market</a>
        <span className="text-slate-400">多智能体工作台</span>
        <a href="/console" className="ml-auto text-sm text-cyan-300">开发者控制台</a>
      </header>
      {error && <div className="bg-red-100 text-red-800 px-4 py-2 text-sm">{error}</div>}
      <div className="p-3 bg-white border-b flex flex-wrap gap-2 items-center">
        <select value={projectId} onChange={(event) => setProjectId(event.target.value)} className="border rounded px-2 py-1.5">
          <option value="">选择项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="新项目名称" className="border rounded px-2 py-1.5" />
        <button onClick={() => void createNewProject()} disabled={!projectName.trim()} className="bg-slate-800 text-white rounded px-3 py-1.5 disabled:opacity-40">创建项目</button>
        <select value={roomId} onChange={(event) => setRoomId(event.target.value)} className="border rounded px-2 py-1.5">
          <option value="">选择群聊</option>{rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
        </select>
        <input value={roomName} onChange={(event) => setRoomName(event.target.value)} placeholder="新群聊名称" className="border rounded px-2 py-1.5" />
        <button onClick={() => void createNewRoom()} disabled={!projectId || !roomName.trim() || selectedAgents.length === 0} className="bg-blue-600 text-white rounded px-3 py-1.5 disabled:opacity-40">创建群聊</button>
        <button onClick={() => void syncRoomMembers()} disabled={!roomId || selectedAgents.length === 0} className="border border-blue-300 text-blue-700 rounded px-3 py-1.5 disabled:opacity-40">更新群成员</button>
        <input value={requirement} onChange={(event) => setRequirement(event.target.value)} placeholder="项目基础需求（启动工作流必填）" className="min-w-72 flex-1 border rounded px-2 py-1.5" />
        <button onClick={() => void planTeam()} disabled={!requirement.trim() || planningTeam} className="bg-violet-600 text-white rounded px-3 py-1.5 disabled:opacity-40">{planningTeam ? '组队中…' : '主 Agent 组队'}</button>
        <button onClick={() => void startWorkflow()} disabled={!roomId || !requirement.trim() || Boolean(workflowRunId)} className="bg-emerald-600 text-white rounded px-3 py-1.5 disabled:opacity-40">启动工作流</button>
      </div>
      {teamPlanStatus && <div className="bg-violet-50 px-4 py-2 text-sm text-violet-800">{teamPlanStatus}</div>}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[42%_58%] gap-px bg-slate-300">
        <section className="bg-white flex flex-col min-h-0">
          <div className="p-3 border-b">
            <div className="flex items-center justify-between gap-3"><div className="font-medium">群聊成员</div><span className="text-xs text-slate-500">{selectedAgents.length} 个子 Agent · {Object.keys(selectedCategoryCounts).length} 类</span></div>
            <div className="mt-2 flex flex-wrap gap-1.5">{Object.entries(selectedCategoryCounts).map(([category, count]) => <span key={category} className="rounded-full bg-slate-100 px-2 py-1 text-[11px] text-slate-600">{category} {count}</span>)}</div>
            <div className="mt-2 flex flex-wrap gap-2">
              {agents.map((agent) => <label key={agent.id} className="text-xs border rounded-full px-2 py-1">
                <input type="checkbox" checked={selectedAgents.includes(agent.id)} onChange={() => setSelectedAgents((current) => current.includes(agent.id) ? current.filter((id) => id !== agent.id) : [...current, agent.id])} className="mr-1" />
                {agent.name}<span className="ml-1 text-slate-400">· {agent.category || '未分类'}</span>
              </label>)}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-3 text-sm">
            {messages.length === 0 && <div className="py-10 text-center text-slate-400">在群聊中 @ 一个 Agent 开始协作</div>}
            {messages.map((message) => {
              const isOwner = message.senderType === 'user'
              const agent = agents.find((item) => item.id === message.senderId)
              return <div key={message.id} className={`flex ${isOwner ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[85%] rounded-2xl px-3 py-2 ${isOwner ? 'bg-blue-600 text-white rounded-br-sm' : 'bg-slate-100 text-slate-800 rounded-bl-sm border'}`}>
                  <div className={`mb-1 text-[11px] ${isOwner ? 'text-blue-100' : 'text-slate-500'}`}>{isOwner ? '甲方（你）' : agent?.name || message.senderId}</div>
                  <div className="whitespace-pre-wrap leading-relaxed">{message.text}</div>
                  <div className={`mt-1 text-[10px] ${isOwner ? 'text-blue-200' : 'text-slate-400'}`}>{new Date(message.createdAt).toLocaleTimeString()}</div>
                </div>
              </div>
            })}
            {typingAgentId && <div className="text-xs text-slate-500 animate-pulse">{agents.find((agent) => agent.id === typingAgentId)?.name || typingAgentId} 正在输入…</div>}
            {chatNotice && <div className="rounded bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{chatNotice}</div>}
          </div>
          <div className="border-t p-3 flex gap-2">
            <select value={target} onChange={(event) => setTarget(event.target.value)} className="border rounded px-2">
              <option value="all">@all</option>{agents.filter((agent) => selectedAgents.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>@{agent.name}</option>)}
            </select>
            <input value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') sendMessage() }} placeholder="输入消息，仅被 @ 的 Agent 会进入发言队列" className="flex-1 border rounded px-3 py-2" />
            <button onClick={sendMessage} disabled={socketStatus !== 'open' || !input.trim()} className="bg-blue-600 text-white rounded px-4 disabled:opacity-40">发送</button>
          </div>
          <div className="border-t bg-slate-50 px-3 py-1.5 text-[11px] text-slate-500">群聊连接：{socketStatus}</div>
        </section>
        <section className="bg-slate-50 p-4 overflow-auto">
          <div className="flex items-center gap-4 mb-4">
            <h2 className="font-semibold">工作流流水线</h2>
            <div className="flex-1 h-2 rounded bg-slate-200"><div className="h-2 rounded bg-emerald-500" style={{ width: `${workflowProgress}%` }} /></div>
            <span className="text-sm tabular-nums">{workflowProgress}% · {workflowStatus}</span>
          </div>
          {workflowRunId && <div className="mb-4 rounded-xl border bg-white p-3 shadow-sm">
            <div className="flex items-center gap-3">
              <h3 className="font-medium">制品与 Agent 产出</h3>
              <span className="text-xs text-slate-500">{artifacts.length} 项</span>
              <label className="ml-auto cursor-pointer rounded border border-slate-300 px-3 py-1 text-xs text-slate-700 hover:bg-slate-50">
                上传甲方制品
                <input type="file" className="hidden" onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) void uploadArtifact(file)
                  event.target.value = ''
                }} />
              </label>
            </div>
            {artifacts.length === 0 ? <div className="mt-2 text-xs text-slate-400">节点完成后，产出会自动出现在这里。</div> : <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {artifacts.map((artifact) => <button key={artifact.id} onClick={() => void downloadArtifact(artifact)} className="rounded-lg border p-2 text-left hover:border-blue-300 hover:bg-blue-50">
                <div className="truncate text-xs font-medium">{artifact.nodeKey || artifact.artifactType} · v{artifact.version}</div>
                <div className="mt-1 text-[10px] text-slate-500">{artifact.source === 'node-output' ? 'Agent 节点产出' : 'R2 制品'}{typeof artifact.size === 'number' ? ` · ${(artifact.size / 1024).toFixed(1)} KiB` : ''} · 点击下载</div>
              </button>)}
            </div>}
          </div>}
          {workflowRunId && executionAudit && <div className="mb-4 rounded-xl border bg-white p-3 shadow-sm">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="font-medium">Agent 执行审计</h3>
              <span className="text-xs text-slate-500">仅统计当前工作流及启动后的群聊执行</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-6">
              <div className="rounded-lg bg-slate-50 p-2"><div className="text-[10px] text-slate-500">总执行</div><div className="text-lg font-semibold tabular-nums">{executionAudit.summary.total}</div></div>
              <div className="rounded-lg bg-emerald-50 p-2"><div className="text-[10px] text-emerald-700">成功</div><div className="text-lg font-semibold tabular-nums text-emerald-800">{executionAudit.summary.byStatus.succeeded}</div></div>
              <div className="rounded-lg bg-red-50 p-2"><div className="text-[10px] text-red-700">失败</div><div className="text-lg font-semibold tabular-nums text-red-800">{executionAudit.summary.byStatus.failed}</div></div>
              <div className="rounded-lg bg-blue-50 p-2"><div className="text-[10px] text-blue-700">执行中</div><div className="text-lg font-semibold tabular-nums text-blue-800">{executionAudit.summary.byStatus.running}</div></div>
              <div className="rounded-lg bg-violet-50 p-2"><div className="text-[10px] text-violet-700">Agent / 模型</div><div className="text-lg font-semibold tabular-nums text-violet-800">{executionAudit.summary.agentCount} / {executionAudit.summary.modelCount}</div></div>
              <div className="rounded-lg bg-cyan-50 p-2"><div className="text-[10px] text-cyan-700">Token / 费用</div><div className="text-sm font-semibold tabular-nums text-cyan-800">{executionAudit.summary.totalTokens.toLocaleString()} / ${executionAudit.summary.estimatedCostUsd.toFixed(4)}</div></div>
            </div>
            <div className="mt-3 max-h-56 overflow-auto rounded-lg border">
              {executionAudit.items.length === 0 ? <div className="p-3 text-xs text-slate-400">尚无自动执行记录。自动执行保持关闭时，这里不会产生模型调用。</div> : <table className="w-full min-w-[720px] text-left text-xs">
                <thead className="sticky top-0 bg-slate-50 text-slate-500"><tr><th className="p-2">时间</th><th className="p-2">来源</th><th className="p-2">Agent / 节点</th><th className="p-2">模型</th><th className="p-2">状态</th><th className="p-2">耗时</th><th className="p-2">Token / 费用</th></tr></thead>
                <tbody>{executionAudit.items.map((attempt) => <tr key={attempt.id} className="border-t align-top">
                  <td className="p-2 whitespace-nowrap">{new Date(attempt.startedAt).toLocaleString()}</td>
                  <td className="p-2">{attempt.source === 'workflow' ? '工作流' : '群聊'}</td>
                  <td className="p-2"><div className="font-medium">{attempt.agentName}</div>{attempt.nodeKey && <div className="text-[10px] text-slate-500">{attempt.nodeKey}</div>}</td>
                  <td className="p-2"><div>{attempt.modelId}</div><div className="text-[10px] text-slate-500">{attempt.provider}</div></td>
                  <td className="p-2"><span className={`rounded-full px-2 py-0.5 ${attempt.status === 'succeeded' ? 'bg-emerald-100 text-emerald-800' : attempt.status === 'failed' ? 'bg-red-100 text-red-800' : 'bg-blue-100 text-blue-800'}`}>{attempt.status}</span>{attempt.errorCode && <div title={attempt.errorMessage || ''} className="mt-1 max-w-44 truncate text-[10px] text-red-600">{attempt.errorCode}: {attempt.errorMessage}</div>}</td>
                  <td className="p-2 tabular-nums">{attempt.durationMs === null ? '—' : `${(attempt.durationMs / 1000).toFixed(1)}s`}</td>
                  <td className="p-2 tabular-nums">{attempt.totalTokens === null ? <span title="该记录来自计量关联上线前">未计量</span> : <><div>{attempt.inputTokens?.toLocaleString()} + {attempt.outputTokens?.toLocaleString()} = {attempt.totalTokens.toLocaleString()}</div><div className="text-[10px] text-slate-500">${(attempt.estimatedCostUsd ?? 0).toFixed(6)}</div></>}</td>
                </tr>)}</tbody>
              </table>}
            </div>
            <div className="mt-2 text-[10px] text-slate-400">Token 与费用来自网关实际用量并按执行记录归属；历史未关联记录显示为“未计量”。{executionAudit.summary.averageDurationMs !== null ? ` 平均耗时 ${(executionAudit.summary.averageDurationMs / 1000).toFixed(1)} 秒。` : ''}</div>
          </div>}
          <div className="space-y-3">
            {workflowNodes.map((node, index) => {
              const run = runByKey.get(node.key)
              const status = run?.status || 'pending'
              const assignedAgent = agents.find((agent) => agent.id === run?.assignedAgentId)
              let automaticReviewFailed = false
              try { automaticReviewFailed = JSON.parse(run?.errorJson || '{}').code === 'automatic_review_failed' } catch { /* ignore malformed error */ }
              return <div key={node.key} className="relative rounded-xl border bg-white p-4 shadow-sm">
                <div className="flex items-center gap-3">
                  <span className="w-7 h-7 rounded-full bg-slate-900 text-white flex items-center justify-center text-xs">{index + 1}</span>
                  <div><div className="font-medium">{node.name}</div><div className="text-xs text-slate-500">{node.kind}{node.parallelGroup ? ` · 并行组 ${node.parallelGroup}` : ''}{run ? ` · 第 ${run.attempt} 次 · v${run.version}` : ''}</div></div>
                  <span className={`ml-auto rounded-full px-2 py-1 text-xs ${statusColor[status] || statusColor.pending}`}>{status} {run ? `${run.progress}%` : ''}</span>
                </div>
                {run?.assignedAgentId && <div className="mt-2 text-xs text-slate-600">负责人：{assignedAgent?.name || run.assignedAgentId} · {run.agentRole}</div>}
                {run?.leaseOwner && <div className="mt-2 rounded bg-blue-50 px-2 py-1 text-xs text-blue-800">执行锁：{run.leaseOwner} · 到期 {run.leaseExpiresAt ? new Date(run.leaseExpiresAt).toLocaleTimeString() : '未知'}</div>}
                {node.kind === 'approval' && status === 'blocked' && <div className="mt-3 flex gap-2 justify-end">
                  <button onClick={() => void decide(node.key, 'rejected')} className="text-sm border border-red-300 text-red-700 rounded px-3 py-1">打回</button>
                  <button onClick={() => void decide(node.key, 'approved')} className="text-sm bg-emerald-600 text-white rounded px-3 py-1">批准</button>
                </div>}
                {node.kind === 'review' && status === 'blocked' && automaticReviewFailed && run && <div className="mt-3 flex items-center justify-between gap-3 rounded bg-amber-50 p-2 text-xs text-amber-800">
                  <span>自动审查连续失败，已停止重试以保护预算。</span>
                  <button onClick={() => void retryReview(run.id)} className="shrink-0 rounded bg-amber-600 px-3 py-1 text-white">重新审查</button>
                </div>}
                {node.kind === 'review' && status === 'blocked' && !automaticReviewFailed && <div className="mt-3 flex items-center justify-end gap-2">
                  <span className="mr-auto text-xs text-orange-700">已达到最大审查轮数，请甲方决定。</span>
                  <button onClick={() => void decideReview(node.key, 'rejected')} className="text-sm border border-red-300 text-red-700 rounded px-3 py-1">停止流程</button>
                  <button onClick={() => void decideReview(node.key, 'approved')} className="text-sm bg-emerald-600 text-white rounded px-3 py-1">甲方强制通过</button>
                </div>}
              </div>
            })}
          </div>
        </section>
      </div>
    </div>
  )
}
