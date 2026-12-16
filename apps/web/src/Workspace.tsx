import {useLayoutEffect} from 'react'
import NodeDetails, {describe} from './NodeDetails'
import type { State as Simulation } from './Rehearsal'
import Rehearsal from './Rehearsal'
import PlanDialog, { type Proposal } from './PlanDialog'
import { useEffect, useMemo, useRef, useState } from 'react'
import { authFetch } from './auth'
import WorkflowEditor, { type WorkflowNode } from './WorkflowEditor'

type Agent = { id: string; name: string; modelId: string; category?: string }
type Project = { id: string; name: string }
type Room = { id: string; name: string; socketPath?: string }
type RunGuard = {
  attempts:number; cycles:number; activeSeconds:number; idleSeconds:number; failedKey:string|null
  reason:'node_failed'|'time_limit'|'stalled'|'attempt_limit'|null
}
type WorkflowRunSummary = { id: string; name: string; status: string; controlState: 'active' | 'paused' | 'cancelled'; progress: number; createdAt: string }
type WorkflowGraph = { id: string; name: string; version: number; nodes: WorkflowNode[] }
type WorkflowDefinition = {
  id: string
  name: string
  currentRevisionId: string | null
  draftVersion: number
  publishedVersion: number
  publishedDraftVersion: number
  workflow: WorkflowGraph
}
type WorkflowRevision = {
  id: string
  revisionNo: number
  current: boolean
  createdAt: string
  workflow: WorkflowGraph
}
export type NodeRun = {
  outputJson?: string | null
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
type RecoveryIssue = {
  id: string
  nodeKey: string
  nodeName: string
  nodeKind: string | null
  attempt: number
  status: string
  issue: 'failed' | 'expired_lease' | 'review_failure' | 'dead_letter'
  optional: boolean
  errorCode: string | null
  errorMessage: string | null
  leaseOwner: string | null
  leaseExpiresAt: string | null
  recoveryCount?: number
}
export type ExecutionAudit = {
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
    cachedInputTokens?: number | null
    reasoningTokens?: number | null
    totalTokens: number | null
    estimatedCostUsd: number | null
    errorCode: string | null
    errorMessage: string | null
    startedAt: string
    completedAt: string | null
    durationMs: number | null
  }>
}
type ScopeBudget = {
  scope: 'project' | 'workflow'
  scopeId: string
  budget: { tokenLimit: number; costLimitUsd: number; hardLimit: boolean; warningPercent: number; updatedAt: string } | null
  usage: { requests: number; totalTokens: number; estimatedCostUsd: number; reservedTokens: number; reservedCostUsd: number }
  utilization: { tokenPercent: number; costPercent: number; warning: boolean; exceeded: boolean }
}
type AgentBudget = {
  agentId: string
  budget: { tokenLimit: number; costLimitUsd: number; hardLimit: boolean; warningPercent: number; concurrencyLimit: number; updatedAt: string } | null
  usage: { requests: number; totalTokens: number; estimatedCostUsd: number; reservedTokens: number; reservedCostUsd: number; activeConcurrency: number }
  utilization: { tokenPercent: number; costPercent: number; warning: boolean; exceeded: boolean }
}
type ChatMessage = {
  sequenceNo?: number
  id: string
  senderType: 'user' | 'agent' | 'system'
  senderId: string
  text: string
  replyToId?: string | null
  createdAt: string
}
type RoomEvent = { type: string; [key: string]: unknown }

async function readApiJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null
  if (!response.ok || !body) throw new Error(body?.error || fallbackMessage)
  return body
}

function appendUniqueMessage(current: ChatMessage[], message: ChatMessage): ChatMessage[] {
  return current.some((item) => item.id === message.id) ? current : [...current, message]
}

function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const merged = new Map(incoming.map((message) => [message.id, message]))
  current.forEach((message) => { if (!merged.has(message.id)) merged.set(message.id, message) })
  return [...merged.values()].sort((a, b) => (a.sequenceNo ?? Infinity) - (b.sequenceNo ?? Infinity) || a.createdAt.localeCompare(b.createdAt))
}

const statusColor: Record<string, string> = {
  succeeded: 'bg-emerald-500 text-white',
  running: 'bg-blue-500 text-white',
  reviewing: 'bg-violet-500 text-white',
  ready: 'bg-amber-400 text-slate-950',
  blocked: 'bg-orange-500 text-white',
  rejected: 'bg-red-500 text-white',
  failed: 'bg-red-700 text-white',
  cancelled: 'bg-slate-700 text-white',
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
  const softwareTemplate=useRef<WorkflowGraph|null>(null)
  const [workflowTemplate, setWorkflowTemplate] = useState<WorkflowGraph | null>(null)
  const [workflowDefinitionId, setWorkflowDefinitionId] = useState('')
  const [publishedRevisionId, setPublishedRevisionId] = useState('')
  const [draftVersion, setDraftVersion] = useState(0)
  const [publishedVersion, setPublishedVersion] = useState(0)
  const [publishedDraftVersion, setPublishedDraftVersion] = useState(0)
  const [workflowDirty, setWorkflowDirty] = useState(false)
  const [workflowRevisions, setWorkflowRevisions] = useState<WorkflowRevision[]>([])
  const [restoreRevisionId, setRestoreRevisionId] = useState('')
  const [nodeRuns, setNodeRuns] = useState<NodeRun[]>([])
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  const [executionAudit, setExecutionAudit] = useState<ExecutionAudit | null>(null)
  const [recoveryIssues, setRecoveryIssues] = useState<RecoveryIssue[]>([])
  const [recoveryDrafts, setRecoveryDrafts] = useState<Record<string, string>>({})
  const [projectBudget, setProjectBudget] = useState<ScopeBudget | null>(null)
  const [workflowBudget, setWorkflowBudget] = useState<ScopeBudget | null>(null)
  const [projectBudgetTokens, setProjectBudgetTokens] = useState(500000)
  const [projectBudgetUsd, setProjectBudgetUsd] = useState(50)
  const [projectBudgetHard, setProjectBudgetHard] = useState(true)
  const [workflowBudgetTokens, setWorkflowBudgetTokens] = useState(100000)
  const [workflowBudgetUsd, setWorkflowBudgetUsd] = useState(10)
  const [workflowBudgetHard, setWorkflowBudgetHard] = useState(true)
  const [budgetAgentId, setBudgetAgentId] = useState('')
  const [agentBudget, setAgentBudget] = useState<AgentBudget | null>(null)
  const [agentBudgetTokens, setAgentBudgetTokens] = useState(50000)
  const [agentBudgetUsd, setAgentBudgetUsd] = useState(5)
  const [agentBudgetHard, setAgentBudgetHard] = useState(true)
  const [agentConcurrencyLimit, setAgentConcurrencyLimit] = useState(2)
  const [workflowRunId, setWorkflowRunId] = useState('')
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRunSummary[]>([])
  const [requirement, setRequirement] = useState('')
  const [guardSnapshot,setGuardSnapshot]=useState<{id:string;guard:RunGuard}|null>(null)
  const guard=guardSnapshot?.id===workflowRunId ? guardSnapshot?.guard : null
  const [workflowStatus, setWorkflowStatus] = useState('not_started')
  const [workflowControlState, setWorkflowControlState] = useState<'active' | 'paused' | 'cancelled'>('active')
  const [liveProgress, setWorkflowProgress] = useState(0)
  const [simulation,setSimulation]=useState<Simulation|null>(null)
  const [inspect,setInspect]=useState('')
  const [stale,setStale]=useState(false)
  const inspected=workflowNodes.find(n=>n.key===inspect)
  const workflowProgress=simulation?Math.round(100*workflowNodes.reduce((sum,n)=>sum+(simulation.done.includes(n.key)?n.weight:0),0)/Math.max(1,workflowNodes.reduce((sum,n)=>sum+n.weight,0))):liveProgress
  const [targets,setTargets]=useState<Record<string,string>>({})
  const target=targets[roomId] || 'all'
  const setTarget=(value:string)=>setTargets(prev=>({...prev,[roomId]:value}))
  const [roomDrafts,setRoomDrafts]=useState<Record<string,string>>({})
  const input=roomDrafts[roomId] || ''
  const setInput=(value:string)=>setRoomDrafts(prev=>({...prev,[roomId]:value}))
  const visibleRoom=useRef(roomId)
  const roomLog=useRef<HTMLDivElement>(null)
  const followRoom=useRef(true)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  useLayoutEffect(()=>{
    visibleRoom.current=roomId
    if(roomId)setSelectedAgents([])
    followRoom.current=true
    setMessages([])
  },[roomId])
  useLayoutEffect(()=>{
    if (roomLog.current && followRoom.current) roomLog.current.scrollTop=roomLog.current.scrollHeight
  },[messages])
  const [typingAgentId, setTypingAgentId] = useState('')
  const [chatNotice, setChatNotice] = useState('')
  const [error, setError] = useState('')
  const [teamPlanStatus, setTeamPlanStatus] = useState('')
  const [feedback,setFeedback]=useState<Record<string,string>>({})
  const [planningTeam, setPlanningTeam] = useState(()=>new URLSearchParams(location.search).get('plan')==='1')
  const [socketStatus, setSocketStatus] = useState<'disconnected' | 'connecting' | 'open' | 'error'>('disconnected')
  const [socketRetryNonce, setSocketRetryNonce] = useState(0)
  const [mobilePane, setMobilePane] = useState<'chat' | 'workflow'>('chat')
  const [returnTarget,setReturnTarget]=useState("integration")
  const [restartNodeKey, setRestartNodeKey] = useState('')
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
    const data = await readApiJson<{ items: Project[] }>(response, '无法加载项目列表')
    setProjects(data.items)
    setProjectId((current) => current || data.items[0]?.id || '')
  }

  useEffect(() => {
    void Promise.all([
      authFetch(`${apiBase}/agents`).then((response) => readApiJson<{ items: Agent[] }>(response, '无法加载 Agent 列表')).then((data) => {
        setAgents(data.items)
        if(!visibleRoom.current)setSelectedAgents(current=>current.length?current:data.items.slice(0, 3).map((agent) => agent.id))
        setBudgetAgentId((current) => current || data.items[0]?.id || '')
      }),
      authFetch(`${apiBase}/workflow-templates/software-development`).then((response) => readApiJson<{ workflow: WorkflowGraph }>(response, '无法加载工作流模板'))
        .then((data) => {
          softwareTemplate.current=data.workflow
          setWorkflowTemplate(current=>current??data.workflow)
          setWorkflowNodes(current=>current.length?current:data.workflow.nodes)
        }),
      loadProjects(),
    ]).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '加载工作台失败'))
  }, [])

  useEffect(() => {
    if(softwareTemplate.current && !new URLSearchParams(location.search).has('plan')){
      setWorkflowTemplate(softwareTemplate.current)
      setWorkflowNodes(softwareTemplate.current.nodes)
    }
    setRooms([])
    setRoomId('')
    if (!projectId) return
    let cancelled=false
    void authFetch(`${apiBase}/projects/${encodeURIComponent(projectId)}/rooms`)
      .then((response) => {if(!response.ok)throw Error();return response.json()})
      .then((data: { items: Room[] }) => {
        if(cancelled)return
        setRooms(data.items)
        setRoomId((current) => data.items.some((room) => room.id === current) ? current : data.items[0]?.id || '')
      })
      .catch(()=>{if(!cancelled)setError('加载群聊列表失败')})
    return ()=>{cancelled=true}
  }, [apiBase, projectId])

  useEffect(() => {
    setWorkflowDefinitionId('')
    setPublishedRevisionId('')
    setDraftVersion(0)
    setPublishedVersion(0)
    setPublishedDraftVersion(0)
    setWorkflowDirty(false)
    setWorkflowRevisions([])
    setRestoreRevisionId('')
    if (!projectId || new URLSearchParams(location.search).has('plan')) return
    let cancelled=false
    void authFetch(`${apiBase}/projects/${encodeURIComponent(projectId)}/workflows`)
      .then(async (response) => {
        if (!response.ok) return
        const data = await response.json() as { items: WorkflowDefinition[] }
        const latest = data.items[0]
        if (cancelled || !latest) return
        setWorkflowDefinitionId(latest.id)
        setPublishedRevisionId(latest.currentRevisionId || '')
        setDraftVersion(latest.draftVersion)
        setPublishedVersion(latest.publishedVersion)
        setPublishedDraftVersion(latest.publishedDraftVersion)
        setWorkflowTemplate(latest.workflow)
        setWorkflowNodes(latest.workflow.nodes)
        return authFetch(`${apiBase}/workflows/${encodeURIComponent(latest.id)}/revisions`)
      })
      .then(async (response) => {
        if (!response?.ok) return
        const data = await response.json() as { items: WorkflowRevision[] }
        if(cancelled)return
        setWorkflowRevisions(data.items)
        setRestoreRevisionId(data.items[0]?.id || '')
      })
      .catch(()=>{if(!cancelled)setError('加载工作流失败')})
    return ()=>{cancelled=true}
  }, [apiBase, projectId])

  useEffect(() => {
    setAgentBudget(null)
    if (!budgetAgentId) return
    let cancelled=false
    void authFetch(`${apiBase}/agents/${encodeURIComponent(budgetAgentId)}/budget`)
      .then(async (response) => {
        if (!response.ok) return
        const data = await response.json() as AgentBudget
        if(cancelled)return
        setAgentBudget(data)
        if (data.budget) {
          setAgentBudgetTokens(data.budget.tokenLimit)
          setAgentBudgetUsd(data.budget.costLimitUsd)
          setAgentBudgetHard(data.budget.hardLimit)
          setAgentConcurrencyLimit(data.budget.concurrencyLimit)
        }
      })
      .catch(()=>{if(!cancelled)setError('加载成员预算失败')})
    return ()=>{cancelled=true}
  }, [apiBase, budgetAgentId])

  useEffect(() => {
    setProjectBudget(null)
    if (!projectId) return
    let cancelled=false
    void authFetch(`${apiBase}/projects/${encodeURIComponent(projectId)}/budget`)
      .then(async (response) => {
        if (!response.ok) return
        const data = await response.json() as ScopeBudget
        if(cancelled)return
        setProjectBudget(data)
        if (data.budget) {
          setProjectBudgetTokens(data.budget.tokenLimit)
          setProjectBudgetUsd(data.budget.costLimitUsd)
          setProjectBudgetHard(data.budget.hardLimit)
        }
      })
      .catch(()=>{if(!cancelled)setError('加载项目预算失败')})
    return ()=>{cancelled=true}
  }, [apiBase, projectId])

  useEffect(() => {
    socketRef.current?.close()
    setWorkflowRunId('')
    setWorkflowRuns([])
    setNodeRuns([])
    setArtifacts([])
    setExecutionAudit(null)
    setRecoveryIssues([])
    setRecoveryDrafts({})
    setMessages([])
    setTypingAgentId('')
    setChatNotice('')
    setSocketStatus(roomId ? 'connecting' : 'disconnected')
    if (!roomId) return
    let cancelled = false
    void authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/workflow-runs`)
      .then(async (response) => {
        if (!response.ok) throw new Error('无法加载工作流历史')
        return response.json() as Promise<{ items: WorkflowRunSummary[] }>
      })
      .then(({ items }) => {
        if (cancelled) return
        setWorkflowRuns(items)
        const resumable = items.find((run) => !['succeeded', 'cancelled'].includes(run.status))
        if (resumable && !new URLSearchParams(location.search).has('plan')) setWorkflowRunId(resumable.id)
      })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : '加载工作流历史失败') })
    void authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/members`)
      .then(async (response) => {
        if (!response.ok) throw new Error('无法加载群成员')
        return response.json() as Promise<{ items: Array<{ agentId: string }> }>
      })
      .then(({ items }) => {
        if (!cancelled) setSelectedAgents(items.map((member) => member.agentId))
      })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : '加载群成员失败') })
    void authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/messages`)
      .then(async (response) => {
        if (!response.ok) throw new Error('无法加载群聊历史')
        return response.json() as Promise<{ items: ChatMessage[] }>
      })
      .then(({ items }) => {
        if (!cancelled) setMessages((current) => mergeMessages(current, items))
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
        socket.onopen = () => { if(cancelled || visibleRoom.current!==roomId)return; setSocketStatus('open'); setChatNotice('') }
        socket.onmessage = (event) => {
          if(cancelled || visibleRoom.current!==roomId)return
          try {
            const incoming = JSON.parse(event.data) as RoomEvent
            if (incoming.type === 'error') {setChatNotice(String(incoming.error || '发送失败'));setTypingAgentId('')}
            else if (incoming.type === 'room.user-message') {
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
            } else if (incoming.type === 'room.turn-retrying') {
              setTypingAgentId(String(incoming.agentId || ''))
              setChatNotice(`回复暂时失败，正在自动重试（${incoming.attempt || 1}/${incoming.maxAttempts || 3}）…`)
            } else if (incoming.type === 'room.turn-failed') {
              setTypingAgentId('')
              const failure = incoming.failure as { messageId?: string; agentId?: string; text?: string; replyToId?: string; createdAt?: string } | undefined
              if (failure?.messageId && failure.text) {
                setMessages((current) => appendUniqueMessage(current, {
                  id: failure.messageId!,
                  senderType: 'system',
                  senderId: 'system',
                  text: failure.text!,
                  replyToId: failure.replyToId || null,
                  createdAt: failure.createdAt || new Date().toISOString(),
                }))
                setChatNotice('')
              } else {
                setChatNotice('Agent 回复失败，失败记录已保存，可稍后重试或切换模型。')
              }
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
        socket.onerror = () => {
          if(cancelled || visibleRoom.current!==roomId)return
          setSocketStatus('error')
          setChatNotice('实时连接不可用，已自动切换为兼容模式；消息仍可正常发送和同步。')
        }
        socket.onclose = () => {
          if (cancelled) return
          setSocketStatus((current) => current === 'error' ? current : 'disconnected')
        }
        socketRef.current = socket
      })
      .catch(() => {
        if(cancelled || visibleRoom.current!==roomId)return
        setSocketStatus('error')
        setChatNotice('实时连接不可用，已自动切换为兼容模式；消息仍可正常发送和同步。')
      })
    return () => { cancelled = true; socketRef.current?.close(); socketRef.current=null }
  }, [apiBase, chatApi, roomId, socketRetryNonce])

  useEffect(() => {
    if (!roomId || socketStatus === 'open') return
    let cancelled = false
    const refreshMessages = async () => {
      try {
        const response = await authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/messages`)
        if (!response.ok) return
        const data = await response.json() as { items: ChatMessage[] }
        if (!cancelled) setMessages((current) => mergeMessages(current, data.items))
      } catch { /* keep the existing messages and retry on the next interval */ }
    }
    void refreshMessages()
    const timer = window.setInterval(() => void refreshMessages(), 3000)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [apiBase, roomId, socketStatus])

  useEffect(() => {
    setInspect('')
    setStale(false)
    setNodeRuns([])
    setExecutionAudit(null)
    if (!workflowRunId) return
    let cancelled=false
    let busy=false
    const refresh = async () => {
      if(cancelled||busy)return
      busy=true
      try {
      const [workflowResponse, artifactResponse, auditResponse, budgetResponse, recoveryResponse] = await Promise.all([
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/artifacts`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/execution-audit`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/budget`),
        authFetch(`${apiBase}/workflow-runs/${workflowRunId}/recovery`),
      ])
      if (!workflowResponse.ok) throw new Error('同步失败')
      const data = await workflowResponse.json() as {
        run: { guard:RunGuard; status: string; controlState: 'active' | 'paused' | 'cancelled'; progress: number }
        workflow: WorkflowGraph | null
        nodes: NodeRun[]
      }
      if(cancelled)return
      setStale(!auditResponse.ok)
      setGuardSnapshot({id:workflowRunId,guard:data.run.guard})
      setWorkflowStatus(data.run.status)
      setWorkflowControlState(data.run.controlState)
      setWorkflowProgress(data.run.progress)
      setWorkflowRuns((current) => current.map((run) => run.id === workflowRunId ? {
        ...run, status: data.run.status, controlState: data.run.controlState, progress: data.run.progress,
      } : run))
      setNodeRuns(data.nodes)
      if (data.workflow) {
        setWorkflowNodes(data.workflow.nodes)
        setRestartNodeKey((current) => data.workflow!.nodes.some((node) => node.key === current) ? current : data.workflow!.nodes[0]?.key || '')
      }
      if (artifactResponse.ok) {
        const artifactData = await artifactResponse.json() as { items: Artifact[] }
        setArtifacts(artifactData.items)
      }
      if(cancelled)return
      if (auditResponse.ok) {
        const audit = await auditResponse.json() as ExecutionAudit
        if(cancelled)return
        setExecutionAudit(audit)
      }
      if (budgetResponse.ok) {
        const budgetData = await budgetResponse.json() as ScopeBudget
        setWorkflowBudget(budgetData)
        if (budgetData.budget) {
          setWorkflowBudgetTokens(budgetData.budget.tokenLimit)
          setWorkflowBudgetUsd(budgetData.budget.costLimitUsd)
          setWorkflowBudgetHard(budgetData.budget.hardLimit)
        }
      }
      if (recoveryResponse.ok) {
        const recoveryData = await recoveryResponse.json() as { items: RecoveryIssue[] }
        if(!cancelled)setRecoveryIssues(recoveryData.items)
      }
      } catch {if(!cancelled)setStale(true)} finally {busy=false}
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 15000)
    return () => {cancelled=true; window.clearInterval(timer)}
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
      body: JSON.stringify({ name: roomName, agentIds: selectedAgents.filter(id=>agents.some(a=>a.id===id)) }),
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

  const moveSelectedAgent = (agentId: string, direction: -1 | 1) => {
    setSelectedAgents((current) => {
      const index = current.indexOf(agentId)
      const targetIndex = index + direction
      if (index < 0 || targetIndex < 0 || targetIndex >= current.length) return current
      const next = [...current]
      ;[next[index], next[targetIndex]] = [next[targetIndex], next[index]]
      return next
    })
  }

  const applyProposal = async (plan: Proposal, tokens: number, usd: number) => {
    if (workflowRunId) throw new Error('请先切换到新工作流')

    setWorkflowDefinitionId('')
    setPublishedRevisionId('')
    setWorkflowRevisions([])
    setRestoreRevisionId('')
    setDraftVersion(0)
    setPublishedDraftVersion(0)
    setPublishedVersion(0)
    setWorkflowTemplate(plan.workflow)
    setWorkflowNodes(plan.workflow.nodes)
    setWorkflowDirty(true)
    setWorkflowBudgetTokens(tokens)
    setWorkflowBudgetUsd(usd)
    setWorkflowBudgetHard(true)
    setRequirement(plan.requirement)
    if (plan.model) {
      setAgents(current => {
        const merged = new Map(current.map(agent => [agent.id,agent]))
        plan.roles.forEach(({agent}) => { if(agent) merged.set(agent.id,agent) })
        return [...merged.values()]
      })
      setSelectedAgents(plan.agentIds)
    }
    setPlanningTeam(false)
    setMobilePane('workflow')
    setTeamPlanStatus(plan.model ? '团队已选定，请创建群聊或同步成员，再发布流程。' : '已生成规则草稿。暂无可执行模型，未创建成员。')
  }

  const workflowGraph = (): WorkflowGraph => ({
    id: workflowTemplate?.id || 'custom-workflow-v1',
    name: workflowTemplate?.name || '自定义多 Agent 工作流',
    version: Math.max(1, publishedVersion + 1),
    nodes: workflowNodes,
  })

  const saveWorkflowDraft = async (): Promise<string | null> => {
    if (!projectId) return null
    const response = await authFetch(workflowDefinitionId
      ? `${apiBase}/workflows/${encodeURIComponent(workflowDefinitionId)}/draft`
      : `${apiBase}/projects/${encodeURIComponent(projectId)}/workflows`, {
      method: workflowDefinitionId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workflow: workflowGraph() }),
    })
    const data = await response.json().catch(() => null) as WorkflowDefinition & { error?: string } | null
    if (!response.ok || !data) { setError(data?.error || '保存工作流草稿失败'); return null }
    setWorkflowDefinitionId(data.id)
    setDraftVersion(data.draftVersion)
    setPublishedVersion(data.publishedVersion)
    setPublishedDraftVersion(data.publishedDraftVersion || 0)
    setPublishedRevisionId(data.currentRevisionId || '')
    setWorkflowDirty(false)
    return data.id
  }

  const publishWorkflow = async () => {
    const id = workflowDirty || !workflowDefinitionId ? await saveWorkflowDraft() : workflowDefinitionId
    if (!id) return
    const response = await authFetch(`${apiBase}/workflows/${encodeURIComponent(id)}/publish`, { method: 'POST' })
    const data = await response.json().catch(() => null) as {
      error?: string; revisionId?: string; publishedVersion?: number; draftVersion?: number; publishedDraftVersion?: number
    } | null
    if (!response.ok || !data?.revisionId) return setError(data?.error || '发布工作流版本失败')
    setPublishedRevisionId(data.revisionId)
    setPublishedVersion(data.publishedVersion || 0)
    setDraftVersion(data.draftVersion || draftVersion)
    setPublishedDraftVersion(data.publishedDraftVersion || data.draftVersion || 0)
    setWorkflowDirty(false)
    const revisionsResponse = await authFetch(`${apiBase}/workflows/${encodeURIComponent(id)}/revisions`)
    if (revisionsResponse.ok) {
      const revisions = await revisionsResponse.json() as { items: WorkflowRevision[] }
      setWorkflowRevisions(revisions.items)
      setRestoreRevisionId(revisions.items[0]?.id || '')
    }
  }

  const restoreWorkflowRevision = async () => {
    if (!workflowDefinitionId || !restoreRevisionId) return
    if (!window.confirm('把所选已发布版本恢复为当前草稿吗？现有已发布版本和运行记录不会被改写。')) return
    const response = await authFetch(`${apiBase}/workflows/${encodeURIComponent(workflowDefinitionId)}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: restoreRevisionId }),
    })
    const data = await response.json().catch(() => null) as (WorkflowDefinition & { error?: string }) | null
    if (!response.ok || !data) return setError(data?.error || '恢复工作流版本失败')
    setWorkflowNodes(data.workflow.nodes)
    setDraftVersion(data.draftVersion)
    setPublishedVersion(data.publishedVersion)
    setPublishedDraftVersion(data.publishedDraftVersion)
    setPublishedRevisionId(data.currentRevisionId || '')
    setWorkflowDirty(true)
  }

  const startWorkflow = async () => {
    if (!agents.length || !selectedAgents.length) return setError('暂无可用团队')
    if (!window.confirm(`确认使用当前群聊的团队执行已发布版本？上限 ${workflowBudgetTokens} Token / ${workflowBudgetUsd}`)) return
    if (!publishedRevisionId || workflowDirty || publishedDraftVersion !== draftVersion) {
      return setError('请先发布当前工作流草稿，再启动运行')
    }
    const response = await authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/workflow-runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requirement,
        workflowRevisionId: publishedRevisionId,
        tokenBudget: workflowBudgetTokens,
        costBudgetUsd: workflowBudgetUsd,
        hardBudgetLimit: workflowBudgetHard,
        budgetWarningPercent: 80,
      }),
    })
    if (!response.ok) return setError((await response.json().catch(()=>null))?.error || '启动工作流失败')
    const run = await response.json() as { id: string; status: string }
    setWorkflowRunId(run.id)
    setWorkflowStatus(run.status)
    setWorkflowControlState('active')
    setWorkflowRuns((current) => [{ id: run.id, name: workflowTemplate?.name || '自定义多 Agent 工作流', status: run.status, controlState: 'active', progress: 0, createdAt: new Date().toISOString() }, ...current])
  }

  const prepareNewWorkflow = () => {
    setWorkflowRunId('')
    setWorkflowStatus('not_started')
    setWorkflowControlState('active')
    setWorkflowProgress(0)
    setNodeRuns([])
    setArtifacts([])
    setExecutionAudit(null)
    setRecoveryIssues([])
    setRecoveryDrafts({})
    setWorkflowBudget(null)
    if (workflowTemplate) setWorkflowNodes(workflowTemplate.nodes.map((node) => ({ ...node, dependencies: [...node.dependencies], rollbackTargets: [...node.rollbackTargets] })))
  }

  const controlWorkflow = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!workflowRunId) return
    if (action === 'cancel' && !window.confirm('确定取消当前工作流吗？未完成节点会被终止，此操作不能直接恢复。')) return
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    })
    const data = await response.json().catch(() => null) as { error?: string; controlState?: 'active' | 'paused' | 'cancelled' } | null
    if (!response.ok) return setError(data?.error || '工作流控制操作失败')
    setWorkflowControlState(data?.controlState || (action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled'))
    setWorkflowRuns((current) => current.map((run) => run.id === workflowRunId ? {
      ...run,
      controlState: data?.controlState || (action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled'),
      status: action === 'cancel' ? 'cancelled' : run.status,
    } : run))
    if (action === 'cancel') {
      setWorkflowStatus('cancelled')
      setNodeRuns((current) => current.map((node) => ['succeeded', 'cancelled'].includes(node.status) ? node : { ...node, status: 'cancelled', leaseOwner: null, leaseExpiresAt: null }))
    }
  }

  const retryNode = async (node: NodeRun) => {
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/node-runs/${node.id}/retry`, { method: 'POST' })
    const data = await response.json().catch(() => null) as { error?: string; nodeRunId?: string; attempt?: number; status?: string } | null
    if (!response.ok || !data?.nodeRunId) return setError(data?.error || '重试节点失败')
    setNodeRuns((current) => current.map((item) => item.nodeKey === node.nodeKey ? {
      ...item, id: data.nodeRunId!, attempt: data.attempt || item.attempt + 1,
      status: data.status || 'ready', progress: 0, version: 0, errorJson: null,
      leaseOwner: null, leaseExpiresAt: null,
    } : item))
    setRecoveryIssues((current) => current.filter((issue) => issue.id !== node.id))
  }

  const reassignNode = async (nodeKey: string, agentId: string) => {
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/nodes/${encodeURIComponent(nodeKey)}/assignment`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId }),
    })
    const data = await response.json().catch(() => null) as { error?: string } | null
    if (!response.ok) return setError(data?.error || '改派节点失败')
    setNodeRuns((current) => current.map((node) => node.nodeKey === nodeKey ? { ...node, assignedAgentId: agentId } : node))
  }

  const releaseExpiredLease = async (issue: RecoveryIssue) => {
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/node-runs/${issue.id}/release-lease`, { method: 'POST' })
    const data = await response.json().catch(() => null) as { error?: string; status?: string } | null
    if (!response.ok) return setError(data?.error || '释放过期执行锁失败')
    setRecoveryIssues((current) => current.filter((item) => item.id !== issue.id))
    setNodeRuns((current) => current.map((node) => node.id === issue.id ? {
      ...node, status: data?.status || 'ready', leaseOwner: null, leaseExpiresAt: null,
    } : node))
  }

  const manuallyComplete = async (issue: RecoveryIssue, action: 'complete' | 'skip') => {
    setError('')
    const draft = recoveryDrafts[issue.id]?.trim() || ''
    if (action === 'complete' && !draft) return setError('请先填写人工节点产出')
    let output: unknown = draft
    if (draft) {
      try { output = JSON.parse(draft) } catch { /* plain text output is valid */ }
    }
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/node-runs/${issue.id}/manual-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, output: action === 'skip' ? { note: draft || '甲方跳过非关键节点' } : output, reason: draft }),
    })
    const data = await response.json().catch(() => null) as { error?: string } | null
    if (!response.ok) return setError(data?.error || '人工完成节点失败')
    setRecoveryIssues((current) => current.filter((item) => item.id !== issue.id))
    setNodeRuns((current) => current.map((node) => node.id === issue.id ? {
      ...node, status: 'running', progress: 100, errorJson: null, leaseOwner: null, leaseExpiresAt: null,
    } : node))
  }

  const saveBudget = async (scope: 'project' | 'workflow') => {
    const scopeId = scope === 'project' ? projectId : workflowRunId
    if (!scopeId) return
    const tokenLimit = scope === 'project' ? projectBudgetTokens : workflowBudgetTokens
    const costLimitUsd = scope === 'project' ? projectBudgetUsd : workflowBudgetUsd
    const hardLimit = scope === 'project' ? projectBudgetHard : workflowBudgetHard
    const path = scope === 'project'
      ? `/projects/${encodeURIComponent(scopeId)}/budget`
      : `/workflow-runs/${encodeURIComponent(scopeId)}/budget`
    const response = await authFetch(`${apiBase}${path}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokenLimit, costLimitUsd, hardLimit, warningPercent: 80 }),
    })
    const data = await response.json().catch(() => null) as ScopeBudget & { error?: string } | null
    if (!response.ok || !data) return setError(data?.error || '保存预算失败')
    if (scope === 'project') setProjectBudget(data)
    else setWorkflowBudget(data)
  }

  const saveAgentBudget = async () => {
    if (!budgetAgentId) return
    const response = await authFetch(`${apiBase}/agents/${encodeURIComponent(budgetAgentId)}/budget`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tokenLimit: agentBudgetTokens,
        costLimitUsd: agentBudgetUsd,
        hardLimit: agentBudgetHard,
        warningPercent: 80,
        concurrencyLimit: agentConcurrencyLimit,
      }),
    })
    const data = await response.json().catch(() => null) as AgentBudget & { error?: string } | null
    if (!response.ok || !data) return setError(data?.error || '保存 Agent 预算失败')
    setAgentBudget(data)
  }

  const sending=useRef(new Set<string>())
  const sendMessage = async () => {
    const text = input.trim()
    if (!text || !roomId || !agents.length || sending.current.has(roomId)) return
    if(target!=='all' && !selectedAgents.includes(target)) return setError('请选择当前群的成员')
    followRoom.current=true
    sending.current.add(roomId)
    try {
    const messageId = crypto.randomUUID()
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({
        type: 'user-message',
        messageId,
        text,
        mentions: [target],
      }))
      setChatNotice('')
      setInput('')
      return
    }
    setError('')
    const response = await authFetch(`${apiBase}/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, text, mentions: [target] }),
    })
    const data = await response.json().catch(() => null) as {
      error?: string
      message?: ChatMessage
      automationEnabled?: boolean
    } | null
    if (response.ok && data?.message) setRoomDrafts(prev=>prev[roomId]===input ? {...prev,[roomId]:''} : prev)
    if(visibleRoom.current!==roomId) return
    if (!response.ok || !data?.message) {
      setError(data?.error || '发送群聊消息失败')
      return
    }
    setMessages((current) => appendUniqueMessage(current, data.message!))
    setChatNotice(data.automationEnabled
      ? ''
      : '消息已保存，群聊回复暂时关闭。')
    } catch {if(visibleRoom.current===roomId)setError('发送失败，请检查网络后重试')}
    finally {sending.current.delete(roomId)}
  }

  const decide = async (nodeKey: string, decision: 'approved' | 'rejected') => {
    const reason = feedback[workflowRunId+':'+nodeKey]?.trim()
    if (decision==='rejected' && !reason) return setError('请填写具体修改意见')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: `approval.decision:${nodeKey}`, payload: { decision, reason, rollbackTarget: decision==='rejected' && nodeKey==='owner_acceptance' && runByKey.has("integration") ? returnTarget : undefined, nodeRunId: runByKey.get(nodeKey)?.id, version: runByKey.get(nodeKey)?.version } }),
    })
    if(!response.ok) return setError((await response.json().catch(()=>null))?.error || '审批提交失败，请刷新后重试')
    setFeedback(current=>({...current,[workflowRunId+':'+nodeKey]:''}))
  }

  const decideReview = async (nodeKey: string, decision: 'approved' | 'rejected') => {
    const reason=window.prompt(decision==='approved'?'请说明例外放行的依据及风险处置':'请说明停止流程的原因')?.trim()
    if (!reason) return
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: `review.owner-decision:${nodeKey}`, payload: { decision, reason, nodeRunId: runByKey.get(nodeKey)?.id, version: runByKey.get(nodeKey)?.version } }),
    })
    if (!response.ok) setError('提交审查兜底决定失败')
  }

  const retryReview = async (nodeRunId: string) => {
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/node-runs/${nodeRunId}/retry-review`, {
      method: 'POST',
    })
    if (!response.ok) return setError('重新执行自动审查失败')
    setRecoveryIssues((current) => current.filter((issue) => issue.id !== nodeRunId))
    setNodeRuns((current) => current.map((node) => node.id === nodeRunId ? { ...node, status: 'reviewing', errorJson: null } : node))
  }

  const restartFromNode = async () => {
    if (!workflowRunId || !restartNodeKey) return
    const node = workflowNodes.find((item) => item.key === restartNodeKey)
    if (!window.confirm(`将创建一个新的运行，保留该节点之前已完成的产出，并从“${node?.name || restartNodeKey}”及其下游重新执行。继续吗？`)) return
    setError('')
    const response = await authFetch(`${apiBase}/workflow-runs/${workflowRunId}/restart-from-node`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeKey: restartNodeKey }),
    })
    const data = await response.json().catch(() => null) as { error?: string; runId?: string; progress?: number } | null
    if (!response.ok || !data?.runId) return setError(data?.error || '从指定节点重启失败')
    const newRun: WorkflowRunSummary = {
      id: data.runId,
      name: `${workflowTemplate?.name || '工作流'} · 从 ${node?.name || restartNodeKey} 重启`,
      status: 'queued',
      controlState: 'active',
      progress: data.progress || 0,
      createdAt: new Date().toISOString(),
    }
    setWorkflowRuns((current) => [newRun, ...current])
    setWorkflowRunId(data.runId)
    setWorkflowStatus('queued')
    setWorkflowControlState('active')
    setWorkflowProgress(data.progress || 0)
    setRecoveryIssues([])
    setMobilePane('workflow')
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
    <div className="am-shell work-desk flex min-h-screen flex-col text-slate-900 lg:h-screen lg:min-h-0">
      {inspected&&<NodeDetails key={inspected.key} node={inspected} nodes={workflowNodes} runs={runByKey} audit={executionAudit} simulation={simulation} control={workflowControlState} stale={stale} agent={agents.find(a=>a.id===runByKey.get(inspected.key)?.assignedAgentId)?.name} onSelect={setInspect}/>}
      {planningTeam && <PlanDialog base={apiBase} initial={{goal:requirement,tokens:workflowBudgetTokens,usd:workflowBudgetUsd}} onClose={()=>setPlanningTeam(false)} onApply={applyProposal}/>}
      <header className="am-header sticky top-0 z-30 flex min-h-14 items-center gap-3 px-4 sm:px-6">
        <a href="/" className="flex items-center gap-3">
          <span className="am-brand-mark">AM</span>
          <span className="hidden sm:block"><span className="block text-sm font-bold tracking-tight text-slate-950">Agent Market</span></span>
        </a>
        <span className="ml-2 hidden h-6 w-px bg-slate-200 sm:block" />
        <span className="hidden text-sm font-medium text-slate-600 sm:block">协作工作台</span>
        <nav className="ml-auto flex items-center gap-1">
          <a href="/" className="am-nav-link whitespace-nowrap">私聊</a>
          {import.meta.env.VITE_AUTH_MODE === 'guest' && <span className="hidden text-xs text-slate-500 lg:block" title="仅本浏览器可访问，清除站点数据后无法找回，请及时下载成果">访客工作区 · 免费额度共享</span>}
          <a href="/console" className="am-nav-link whitespace-nowrap">开发者控制台</a>
        </nav>
      </header>
      {error && <div role="alert" className="mx-3 mt-3 flex items-center justify-between rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800 sm:mx-5"><span>{error}</span><button onClick={() => setError('')} className="ml-4 font-bold text-red-500" aria-label="关闭错误">×</button></div>}
      <div className="flex flex-wrap items-center gap-2 border-b bg-white px-4 py-2 sm:px-6">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{projects.find(p=>p.id===projectId)?.name || '新项目'}</div>
        </div>
        <button className="am-button-secondary" onClick={()=>{const panel=document.getElementById('project-options') as HTMLDetailsElement; panel.open=!panel.open}}>项目管理</button>
        <button className="am-button-primary" disabled={!!workflowRunId} onClick={()=>{if(!workflowDirty||window.confirm('新方案载入后会替换未保存的画布修改，继续吗？'))setPlanningTeam(true)}}>规划新流程</button>
        {publishedRevisionId && !workflowRunId && <button onClick={()=>void startWorkflow()} disabled={!agents.length || !roomId || !requirement.trim() || workflowDirty || publishedDraftVersion!==draftVersion} className="am-button-secondary">启动工作流</button>}
      </div>
      <details id="project-options" className="border-b bg-white px-4 py-2 sm:px-6">
        <summary className="cursor-pointer text-sm text-slate-600">切换或创建项目、群聊</summary>
        <div className="grid gap-3 py-2 xl:grid-cols-2">
          <div className="flex min-w-0 flex-col items-stretch gap-2 rounded-xl border border-slate-200 bg-white p-2 shadow-sm sm:flex-row sm:items-center">
            <span className="hidden rounded-lg bg-slate-100 px-2 py-1.5 text-xs font-semibold text-slate-500 sm:block">项目</span>
            <select aria-label="选择项目" value={projectId} onChange={(event) => setProjectId(event.target.value)} className="am-input min-w-0 flex-1 py-1.5">
              <option value="">选择项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
            <input aria-label="新项目名称" value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="新项目名称" className="am-input min-w-0 flex-1 py-1.5" />
            <button onClick={() => void createNewProject()} disabled={!projectName.trim()} className="am-button-secondary shrink-0 px-3 py-1.5">新建</button>
          </div>
          <div className="flex min-w-0 flex-col items-stretch gap-2 rounded-xl border border-slate-200 bg-white p-2 shadow-sm sm:flex-row sm:items-center">
            <span className="hidden rounded-lg bg-blue-50 px-2 py-1.5 text-xs font-semibold text-blue-600 sm:block">群聊</span>
            <select aria-label="选择群聊" value={roomId} onChange={(event) => setRoomId(event.target.value)} className="am-input min-w-0 flex-1 py-1.5">
              <option value="">选择群聊</option>{rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
            </select>
            <input aria-label="新群聊名称" value={roomName} onChange={(event) => setRoomName(event.target.value)} placeholder="新群聊名称" className="am-input min-w-0 flex-1 py-1.5" />
            <button onClick={() => void createNewRoom()} disabled={!agents.length || !projectId || !roomName.trim() || selectedAgents.length === 0} className="am-button-accent shrink-0 px-3 py-1.5">创建</button>
          </div>
        </div>
        <label className="block text-xs text-slate-600">当前任务<input value={requirement} onChange={e=>setRequirement(e.target.value)} className="am-input mt-1 w-full" /></label>
      </details>
      {teamPlanStatus && <div className="border-b border-teal-100 bg-teal-50 px-5 py-2 text-sm text-teal-900">{teamPlanStatus}</div>}
      <div className="grid grid-cols-2 border-b border-slate-200 bg-white p-2 lg:hidden" role="tablist" aria-label="工作台视图">
        <button type="button" role="tab" aria-selected={mobilePane === 'chat'} onClick={() => setMobilePane('chat')} className={`rounded-xl px-3 py-2 text-sm font-semibold ${mobilePane === 'chat' ? 'bg-teal-700 text-white' : 'text-slate-600'}`}>群聊与团队</button>
        <button type="button" role="tab" aria-selected={mobilePane === 'workflow'} onClick={() => setMobilePane('workflow')} className={`rounded-xl px-3 py-2 text-sm font-semibold ${mobilePane === 'workflow' ? 'bg-teal-700 text-white' : 'text-slate-600'}`}>工作流 · {workflowProgress}%</button>
      </div>
      <div className="grid grid-cols-1 gap-px bg-slate-200/80 lg:min-h-0 lg:flex-1 lg:grid-cols-[clamp(355px,32vw,490px)_minmax(0,1fr)]">
        <section className={`${mobilePane === 'chat' ? 'flex' : 'hidden'} min-h-[calc(100dvh-12rem)] flex-col bg-white/95 lg:flex lg:min-h-0`}>
          <div className="flex shrink-0 gap-2 overflow-x-auto border-b px-3 py-2" aria-label="当前项目群聊">
            {rooms.map(r=><button key={r.id} aria-pressed={roomId===r.id} onClick={()=>setRoomId(r.id)} className="whitespace-nowrap rounded-lg px-3 py-2 text-sm text-slate-600 aria-pressed:bg-teal-50 aria-pressed:font-semibold aria-pressed:text-teal-800">{r.name}</button>)}
            {!rooms.length && <span className="text-sm text-slate-500">请在上方创建项目群聊</span>}
          </div>
          <details className="members max-h-[45vh] shrink-0 overflow-auto border-b border-slate-200 px-4 py-3">
            <summary className="cursor-pointer text-sm font-medium">成员 {selectedAgents.filter(id=>agents.some(a=>a.id===id)).length}　·　调整发言顺序</summary>
            {roomId && <button className="am-button-primary mt-2" disabled={!selectedAgents.some(id=>agents.some(a=>a.id===id))} onClick={async()=>{const ids=selectedAgents.filter(id=>agents.some(a=>a.id===id));if(await syncRoomMembers(ids)){setSelectedAgents(ids);setChatNotice('群成员已同步')}}}>同步成员</button>}
            <div className="mt-2 flex flex-wrap gap-1.5">{Object.entries(selectedCategoryCounts).map(([category, count]) => <span key={category} className="rounded-full bg-slate-100 px-2 py-1 text-[11px] text-slate-600">{category} {count}</span>)}</div>
            {agents.length===0 && <a className="mt-3 block rounded-lg bg-slate-50 p-3 text-sm text-teal-800" href="/workspace?plan=1">暂无在线模型，打开工作流演练 →</a>}
            {agents.length>0 && selectedAgents.length > 0 && <div className="mt-3 rounded-xl border border-teal-100 bg-teal-50/40 p-2">
              <div className="mb-1.5 text-[11px] font-medium text-teal-900">@all 发言顺序（可调整后同步成员）</div>
              <div className="space-y-1">{selectedAgents.map((agentId, index) => {
                const agent = agents.find((item) => item.id === agentId)
                if(!agent)return <div key={agentId} className="p-1 text-xs text-slate-500">已停用成员 · 自动跳过，同步后移除</div>
                return <div key={agentId} className="flex items-center gap-2 rounded-lg bg-white px-2 py-1 text-xs">
                  <span className="flex h-5 w-5 items-center justify-center rounded bg-slate-900 text-[10px] font-bold text-white">{index + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{agent?.name || agentId}</span>
                  <button aria-label={`上移 ${agent?.name || agentId}`} disabled={index === 0} onClick={() => moveSelectedAgent(agentId, -1)} className="rounded px-1.5 py-0.5 hover:bg-slate-100 disabled:opacity-30">↑</button>
                  <button aria-label={`下移 ${agent?.name || agentId}`} disabled={index === selectedAgents.length - 1} onClick={() => moveSelectedAgent(agentId, 1)} className="rounded px-1.5 py-0.5 hover:bg-slate-100 disabled:opacity-30">↓</button>
                </div>
              })}</div>
            </div>}
            <div className="mt-2 flex flex-wrap gap-2">
              {agents.map((agent) => <label key={agent.id} className={`cursor-pointer rounded-full border px-2.5 py-1.5 text-xs transition ${selectedAgents.includes(agent.id) ? 'border-teal-200 bg-teal-50 text-teal-900' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'}`}>
                <input type="checkbox" checked={selectedAgents.includes(agent.id)} onChange={() => setSelectedAgents((current) => current.includes(agent.id) ? current.filter((id) => id !== agent.id) : [...current, agent.id])} className="mr-1" />
                {agent.name}<span className="ml-1 text-slate-400">· {agent.category || '未分类'}</span>
              </label>)}
            </div>
          </details>
          <div ref={roomLog} onScroll={e=>{const el=e.currentTarget;followRoom.current=el.scrollHeight-el.scrollTop-el.clientHeight<70}} className="am-scrollbar room-log flex-1 space-y-3 overflow-y-auto bg-slate-50 p-4 text-sm">
            {messages.length === 0 && <div className="mx-auto flex max-w-xs flex-col items-center py-14 text-center"><div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-teal-50 text-xl text-teal-700">@</div><div className="font-medium text-slate-700">召集团队开始协作</div><div className="mt-1 text-xs leading-5 text-slate-400">选择指定 Agent，或使用 @all 按工作流顺序依次发言。</div></div>}
            {messages.map((message) => {
              const isOwner = message.senderType === 'user'
              const agent = agents.find((item) => item.id === message.senderId)
              const isSystem = message.senderType === 'system'
              return <div key={message.id} className={`flex ${isOwner ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[88%] rounded-2xl px-3.5 py-2.5 shadow-sm ${isOwner ? 'room-owner' : isSystem ? 'border border-amber-200 bg-amber-50 text-amber-900' : 'room-agent rounded-bl-sm border border-slate-200 bg-white text-slate-800'}`}>
                  <div className={`mb-1 text-[11px] ${isOwner ? 'text-blue-100' : isSystem ? 'text-amber-700' : 'text-slate-500'}`}>{isOwner ? '甲方（你）' : isSystem ? '系统状态' : agent?.name || '历史成员'}</div>
                  <div className="whitespace-pre-wrap leading-relaxed">{message.text}</div>
                  <div className={`mt-1 text-[10px] ${isOwner ? 'text-blue-200' : 'text-slate-400'}`}>{new Date(message.createdAt).toLocaleTimeString()}</div>
                </div>
              </div>
            })}
            {typingAgentId && <div className="text-xs text-slate-500 animate-pulse">{agents.find((agent) => agent.id === typingAgentId)?.name || '群成员'} 正在输入…</div>}
            {chatNotice && <div className="rounded bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">{chatNotice}</div>}
          </div>
          <div className="room-compose">
            <select aria-label="选择提及对象" value={target} onChange={(event) => setTarget(event.target.value)} className="am-input max-w-36">
              <option value="all">@all</option>{agents.filter((agent) => selectedAgents.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>@{agent.name}</option>)}
            </select>
            <input disabled={!roomId || !agents.length} value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void sendMessage() }} placeholder="发送消息，Enter 确认" className="am-input min-w-0 flex-1" />
            <button onClick={() => void sendMessage()} disabled={!agents.length || !roomId || !input.trim()} className="am-button-accent">发送</button>
          </div>
          <div className="flex items-center border-t border-slate-100 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-500"><span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${socketStatus === 'open' ? 'bg-emerald-500' : socketStatus === 'error' ? 'bg-blue-500' : 'bg-amber-400'}`} />群聊连接：{socketStatus === 'open' ? '实时模式' : socketStatus === 'error' ? '兼容轮询模式' : socketStatus === 'connecting' ? '连接中' : '未连接'}{roomId && socketStatus !== 'open' && <button onClick={() => setSocketRetryNonce((value) => value + 1)} className="ml-auto rounded px-2 py-0.5 text-blue-700 hover:bg-blue-50">重新连接</button>}</div>
        </section>
        <section className={`${mobilePane === 'workflow' ? 'block' : 'hidden'} workflow-side am-scrollbar min-h-[calc(100dvh-12rem)] overflow-auto bg-white lg:block lg:min-h-0`}>
          <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
            <h2 className="text-sm font-semibold">工作流</h2>
            <div className="h-2 min-w-32 flex-1 overflow-hidden rounded-full bg-slate-200"><div className="h-full rounded-full bg-gradient-to-r from-teal-500 to-emerald-500 transition-all duration-500" style={{ width: `${workflowProgress}%` }} /></div>
            <span className="rounded-full bg-slate-900 px-3 py-1 text-xs font-semibold tabular-nums text-white">{workflowProgress}% · {simulation?'本地演练':!workflowRunId?'草稿':workflowControlState==='paused'?'已暂停':workflowStatus==='succeeded'?'已结束':guard?.reason?'调度已暂停':workflowStatus}</span>
            {workflowRuns.length > 0 && <select aria-label="选择工作流运行" value={workflowRunId} onChange={(event) => event.target.value ? setWorkflowRunId(event.target.value) : prepareNewWorkflow()} className="am-input max-w-56 py-1 text-xs">
              <option value="">新工作流</option>{workflowRuns.map((run) => <option key={run.id} value={run.id}>{run.name} · {run.status} · {new Date(run.createdAt).toLocaleString()}</option>)}
            </select>}
            {workflowRunId && <button onClick={prepareNewWorkflow} className="am-button-secondary px-2.5 py-1 text-xs">新建运行</button>}
            {workflowRunId && !['succeeded', 'cancelled'].includes(workflowStatus) && <div className="flex gap-1.5">
              {workflowControlState === 'active' ? <button onClick={() => void controlWorkflow('pause')} className="am-button-secondary px-2.5 py-1 text-xs">暂停</button> : workflowControlState === 'paused' ? <button onClick={() => void controlWorkflow('resume')} className="am-button-primary px-2.5 py-1 text-xs">继续</button> : null}
              <button onClick={() => void controlWorkflow('cancel')} className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-100">取消</button>
            </div>}
            {workflowRunId && (workflowControlState === 'paused' || ['failed', 'cancelled', 'succeeded'].includes(workflowStatus)) && <div className="flex min-w-0 items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 p-1.5">
              <select aria-label="选择重启节点" value={restartNodeKey} onChange={(event) => setRestartNodeKey(event.target.value)} className="am-input min-w-0 max-w-52 py-1 text-xs">
                {workflowNodes.map((node) => <option key={node.key} value={node.key}>从 {node.name} 开始</option>)}
              </select>
              <button onClick={() => void restartFromNode()} disabled={!restartNodeKey} className="shrink-0 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-40">派生重启</button>
            </div>}
          </div>
          {guard && workflowRunId && <section aria-live="polite" className="border-b px-4 py-2 text-xs text-slate-600">
            执行尝试 {guard.attempts}/80 · 跨阶段返工 {guard.cycles}/3 · 自动执行 {Math.floor(guard.activeSeconds/60)}/120 分钟
            {workflowStatus==='running' && workflowControlState==='active' && (guard.reason || guard.idleSeconds>=300 || guard.cycles>=3) &&
              <p className="mt-2 rounded-lg bg-amber-50 p-3 leading-5 text-amber-900">
                {guard.reason==='node_failed' ? (workflowNodes.find(n=>n.key===guard.failedKey)?.name || guard.failedKey)+' 已阻塞。请在故障恢复中心查看原因，修正后重试；其他分支的成果会保留。'
                 :guard.reason==='attempt_limit'?'已达到 80 次尝试上限，不再启动新任务。请检查预算，必要时暂停后派生新运行。'
                 :guard.reason==='time_limit'?'已累计执行 2 小时，停止调度。请暂停后从所需节点派生新运行。'
                 :guard.reason==='stalled'?'15 分钟没有节点进展，调度已停止。请检查成员和模型，暂停后点击继续以重新调度。'
                 :guard.idleSeconds>=300?'已超过 5 分钟没有节点进展，请检查执行记录。':'跨阶段返工已达上限，可验收、取消或另建运行。'}
              </p>}
          </section>}
          {!workflowRunId && workflowNodes.length>0 && <Rehearsal key={JSON.stringify(workflowNodes)} nodes={workflowNodes} onUpdate={setSimulation}/>}
          {workflowNodes.length > 0 && <WorkflowEditor
            nodes={workflowNodes}
            onInspect={setInspect}
            activity={Object.fromEntries(workflowNodes.map(n=>[n.key,describe(n,runByKey.get(n.key),simulation)]))}
            onChange={(nodes) => { setWorkflowNodes(nodes); setWorkflowDirty(true) }}
            onReset={()=>{const template=softwareTemplate.current;if(template && (!workflowDirty || window.confirm('替换尚未保存的画布修改？'))){setWorkflowTemplate(template);setWorkflowNodes(template.nodes);setWorkflowDirty(true)}}}
            rehearsing={!!simulation}
            disabled={Boolean(workflowRunId||simulation)}
          />}
          {projectId && <details className="am-card mb-4 p-4"><summary className="cursor-pointer text-sm font-medium">预算与并发设置</summary>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div><div className="am-eyebrow">BUDGET GUARDRAILS</div><h3 className="mt-1 font-medium">项目与工作流预算</h3></div>
              <span className="text-xs text-slate-500">80% 预警 · 硬限制采用并发原子预留</span>
            </div>
            <div className="mt-3 grid gap-3 xl:grid-cols-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <div className="mb-2 flex items-center justify-between"><span className="text-sm font-semibold">项目总预算</span><span className={`text-xs ${projectBudget?.utilization.warning ? 'text-amber-700' : 'text-slate-500'}`}>{projectBudget?.budget ? `${Math.max(projectBudget.utilization.tokenPercent, projectBudget.utilization.costPercent).toFixed(1)}% 已用` : '尚未设置'}</span></div>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <label className="text-[10px] text-slate-500">Token 上限<input aria-label="项目 Token 预算" type="number" min={1} value={projectBudgetTokens} onChange={(event) => setProjectBudgetTokens(Math.max(1, event.target.valueAsNumber || 1))} className="am-input mt-1 w-full py-1.5" /></label>
                  <label className="text-[10px] text-slate-500">费用上限 USD<input aria-label="项目费用预算" type="number" min={0.01} step={0.01} value={projectBudgetUsd} onChange={(event) => setProjectBudgetUsd(Math.max(0.01, event.target.valueAsNumber || 0.01))} className="am-input mt-1 w-full py-1.5" /></label>
                  <button onClick={() => void saveBudget('project')} className="am-button-secondary self-end px-3 py-1.5">保存</button>
                </div>
                <label className="mt-2 flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" disabled={import.meta.env.VITE_AUTH_MODE==='guest'} checked={projectBudgetHard} onChange={(event) => setProjectBudgetHard(event.target.checked)} />超额时阻止新模型调用</label>
              </div>
              <div className="rounded-xl border border-teal-200 bg-teal-50/60 p-3">
                <div className="mb-2 flex items-center justify-between"><span className="text-sm font-semibold">{workflowRunId ? '当前工作流预算' : '新工作流预算'}</span><span className={`text-xs ${workflowBudget?.utilization.warning ? 'text-amber-700' : 'text-slate-500'}`}>{workflowRunId && workflowBudget?.budget ? `${Math.max(workflowBudget.utilization.tokenPercent, workflowBudget.utilization.costPercent).toFixed(1)}% 已用` : '启动时自动写入'}</span></div>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
                  <label className="text-[10px] text-slate-500">Token 上限<input aria-label="工作流 Token 预算" type="number" min={1} value={workflowBudgetTokens} onChange={(event) => setWorkflowBudgetTokens(Math.max(1, event.target.valueAsNumber || 1))} className="am-input mt-1 w-full py-1.5" /></label>
                  <label className="text-[10px] text-slate-500">费用上限 USD<input aria-label="工作流费用预算" type="number" min={0.01} step={0.01} value={workflowBudgetUsd} onChange={(event) => setWorkflowBudgetUsd(Math.max(0.01, event.target.valueAsNumber || 0.01))} className="am-input mt-1 w-full py-1.5" /></label>
                  <button onClick={() => void saveBudget('workflow')} disabled={!workflowRunId} className="am-button-primary self-end px-3 py-1.5">更新</button>
                </div>
                <label className="mt-2 flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" disabled={import.meta.env.VITE_AUTH_MODE==='guest'} checked={workflowBudgetHard} onChange={(event) => setWorkflowBudgetHard(event.target.checked)} />超额时阻止新模型调用</label>
              </div>
              <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold">Agent 独立预算</span>
                  <span className={`text-xs ${agentBudget?.utilization.warning ? 'text-amber-700' : 'text-slate-500'}`}>{agentBudget?.budget ? `${Math.max(agentBudget.utilization.tokenPercent, agentBudget.utilization.costPercent).toFixed(1)}% 已用` : '尚未设置'}</span>
                </div>
                <select aria-label="预算 Agent" value={budgetAgentId} onChange={(event) => setBudgetAgentId(event.target.value)} className="am-input mb-2 w-full py-1.5 text-xs">
                  {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.category || '未分类'}</option>)}
                </select>
                <div className="grid grid-cols-3 gap-2">
                  <label className="text-[10px] text-slate-500">Token 上限<input aria-label="Agent Token 预算" type="number" min={1} value={agentBudgetTokens} onChange={(event) => setAgentBudgetTokens(Math.max(1, event.target.valueAsNumber || 1))} className="am-input mt-1 w-full py-1.5" /></label>
                  <label className="text-[10px] text-slate-500">费用 USD<input aria-label="Agent 费用预算" type="number" min={0.01} step={0.01} value={agentBudgetUsd} onChange={(event) => setAgentBudgetUsd(Math.max(0.01, event.target.valueAsNumber || 0.01))} className="am-input mt-1 w-full py-1.5" /></label>
                  <label className="text-[10px] text-slate-500">最大并发<input aria-label="Agent 最大并发" type="number" min={1} max={100} value={agentConcurrencyLimit} onChange={(event) => setAgentConcurrencyLimit(Math.min(100, Math.max(1, event.target.valueAsNumber || 1)))} className="am-input mt-1 w-full py-1.5" /></label>
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" checked={agentBudgetHard} onChange={(event) => setAgentBudgetHard(event.target.checked)} />超额阻止调用</label>
                  <button onClick={() => void saveAgentBudget()} disabled={!budgetAgentId} className="am-button-secondary px-3 py-1.5">保存</button>
                </div>
                <div className="mt-2 text-[10px] text-slate-500">活跃并发 {agentBudget?.usage.activeConcurrency || 0}/{agentBudget?.budget?.concurrencyLimit || agentConcurrencyLimit} · 调用 {agentBudget?.usage.requests || 0} 次</div>
              </div>
            </div>
          </details>}
          {workflowNodes.length > 0 && !workflowRunId && <div className="am-card mb-3 flex flex-wrap items-center gap-2 border-violet-200 bg-violet-50/40 p-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-slate-900">工作流版本</div>
              <div className="mt-0.5 text-[11px] text-slate-500">草稿 v{draftVersion || '未保存'} · 已发布 v{publishedVersion || '无'} {draftVersion === 0 ? '· 尚未保存' : workflowDirty || publishedDraftVersion !== draftVersion ? '· 有未发布更改' : '· 当前草稿已发布'}</div>
            </div>
            <button disabled={!projectId} onClick={() => void saveWorkflowDraft()} className="am-button-secondary px-3 py-1.5 text-xs">保存草稿</button>
            <button disabled={!projectId} onClick={() => void publishWorkflow()} className="am-button-primary px-3 py-1.5 text-xs">发布新版本</button>
            {workflowRevisions.length > 0 && <>
              <select aria-label="选择历史工作流版本" value={restoreRevisionId} onChange={(event) => setRestoreRevisionId(event.target.value)} className="am-input max-w-52 py-1 text-xs">
                {workflowRevisions.map((revision) => <option key={revision.id} value={revision.id}>v{revision.revisionNo}{revision.current ? ' · 当前发布' : ''} · {new Date(revision.createdAt).toLocaleString()}</option>)}
              </select>
              <button onClick={() => void restoreWorkflowRevision()} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100">恢复为草稿</button>
            </>}
          </div>}
          {workflowRunId && recoveryIssues.length > 0 && <div className="am-card mb-4 border-amber-300 bg-amber-50/40 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div><div className="am-eyebrow text-amber-700">RECOVERY CENTER</div><h3 className="mt-1 font-medium text-amber-950">故障恢复中心</h3></div>
              <span className="rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800">{recoveryIssues.length} 个待处理问题</span>
              <span className="ml-auto text-xs text-amber-700">所有恢复动作都会写入审计事件</span>
            </div>
            <div className="mt-3 grid gap-3 xl:grid-cols-2">
              {recoveryIssues.map((issue) => <div key={issue.id} className="rounded-xl border border-amber-200 bg-white p-3 shadow-sm">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1"><div className="font-medium text-slate-900">{issue.nodeName}</div><div className="mt-0.5 text-[10px] text-slate-500">{issue.nodeKey} · 第 {issue.attempt} 次 · {issue.status}</div></div>
                  <span className="rounded-full bg-red-50 px-2 py-1 text-[10px] font-medium text-red-700">{issue.issue === 'expired_lease' ? '执行锁过期' : issue.issue === 'review_failure' ? '自动审查失败' : issue.issue === 'dead_letter' ? '死信任务' : '节点失败'}</span>
                </div>
                {(issue.errorCode || issue.errorMessage) && <div className="mt-2 rounded-lg bg-red-50 px-2.5 py-2 text-xs text-red-700">{issue.errorCode && <span className="font-semibold">{issue.errorCode}：</span>}{issue.errorMessage || '未提供错误详情'}</div>}
                {issue.issue === 'expired_lease' && <div className="mt-2 text-xs text-slate-500">原执行者：{issue.leaseOwner || '未知'} · 到期：{issue.leaseExpiresAt ? new Date(issue.leaseExpiresAt).toLocaleString() : '未知'}</div>}
                {import.meta.env.VITE_AUTH_MODE!=='guest' && (issue.nodeKind === 'task' || issue.nodeKind === 'merge') && issue.issue !== 'expired_lease' && <textarea aria-label={`${issue.nodeName} 人工产出`} value={recoveryDrafts[issue.id] || ''} onChange={(event) => setRecoveryDrafts((current) => ({ ...current, [issue.id]: event.target.value }))} placeholder="填写人工产出；支持普通文本或 JSON" className="am-input mt-2 min-h-20 w-full resize-y text-xs" />}
                <div className="mt-2 flex flex-wrap justify-end gap-2">
                  {issue.issue === 'expired_lease' && <button onClick={() => void releaseExpiredLease(issue)} className="am-button-secondary px-3 py-1.5 text-xs">释放过期锁并重新排队</button>}
                  {(issue.issue === 'failed' || issue.issue === 'dead_letter') && (issue.nodeKind === 'task' || issue.nodeKind === 'merge') && <button onClick={() => { const node = nodeRuns.find((item) => item.id === issue.id); if (node) void retryNode(node) }} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700">{issue.issue === 'dead_letter' ? '解决死信并重试' : '重新执行'}</button>}
                  {(issue.issue === 'review_failure' || (issue.issue === 'dead_letter' && issue.nodeKind === 'review')) && <button onClick={() => void retryReview(issue.id)} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700">{issue.issue === 'dead_letter' ? '解决死信并重启审查' : '重新启动审查'}</button>}
                  {(issue.nodeKind === 'task' || issue.nodeKind === 'merge') && issue.issue !== 'expired_lease' && <button disabled={workflowControlState !== 'active'} onClick={() => void manuallyComplete(issue, 'complete')} className="am-button-primary px-3 py-1.5 text-xs disabled:opacity-40">提交人工产出并继续</button>}
                  {import.meta.env.VITE_AUTH_MODE!=='guest' && issue.optional && issue.issue !== 'expired_lease' && <button disabled={workflowControlState !== 'active'} onClick={() => void manuallyComplete(issue, 'skip')} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40">跳过非关键节点</button>}
                </div>
              </div>)}
            </div>
          </div>}
          {workflowRunId && <div className="am-card mb-4 p-4">
            <div className="flex items-center gap-3">
              <h3 className="font-medium">制品与 Agent 产出</h3>
              <span className="text-xs text-slate-500">{artifacts.length} 项</span>
              <label className="am-button-secondary ml-auto cursor-pointer px-3 py-1.5 text-xs">
                上传甲方制品
                <input type="file" className="hidden" onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) void uploadArtifact(file)
                  event.target.value = ''
                }} />
              </label>
            </div>
            {artifacts.length === 0 ? <div className="mt-2 text-xs text-slate-400">节点完成后，产出会自动出现在这里。</div> : <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {artifacts.map((artifact) => <button key={artifact.id} onClick={() => void downloadArtifact(artifact)} className="rounded-xl border border-slate-200 bg-slate-50/50 p-3 text-left transition hover:-translate-y-0.5 hover:border-blue-300 hover:bg-blue-50 hover:shadow-sm">
                <div className="truncate text-xs font-medium">{artifact.nodeKey || artifact.artifactType} · v{artifact.version}</div>
                <div className="mt-1 text-[10px] text-slate-500">{artifact.source === 'node-output' ? 'Agent 节点产出' : 'R2 制品'}{typeof artifact.size === 'number' ? ` · ${(artifact.size / 1024).toFixed(1)} KiB` : ''} · 点击下载</div>
              </button>)}
            </div>}
          </div>}
          {workflowRunId && executionAudit && <div className="am-card mb-4 p-4">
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
            <div className="am-scrollbar mt-3 max-h-56 overflow-auto rounded-xl border border-slate-200">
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
          <div className="relative space-y-3 before:absolute before:bottom-6 before:left-[1.9rem] before:top-6 before:w-px before:bg-gradient-to-b before:from-teal-300 before:via-slate-300 before:to-transparent">
            {workflowNodes.map((node, index) => {
              const run = runByKey.get(node.key)
              const status = run?.status || 'pending'
              const assignedAgent = agents.find((agent) => agent.id === run?.assignedAgentId)
              let automaticReviewFailed = false
              try { automaticReviewFailed = JSON.parse(run?.errorJson || '{}').code === 'automatic_review_failed' } catch { /* ignore malformed error */ }
              return <div key={node.key} className={`am-card relative p-4 transition hover:-translate-y-0.5 hover:shadow-lg ${status === 'running' || status === 'reviewing' ? 'border-blue-300 ring-4 ring-blue-100/60' : status === 'blocked' || status === 'rejected' || status === 'failed' ? 'border-amber-300' : ''}`}>
                <div className="flex items-center gap-3">
                  <span className="z-[1] flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-slate-900 text-xs font-bold text-white shadow-md ring-4 ring-white">{index + 1}</span>
                  <div><button onClick={()=>setInspect(node.key)} className="text-left font-medium hover:text-teal-800 hover:underline">{node.name}</button><div className="text-xs text-slate-500">{node.kind}{node.parallelGroup ? ` · 并行组 ${node.parallelGroup}` : ''}{run ? ` · 第 ${run.attempt} 次 · v${run.version}` : ''}</div></div>
                  <span className={`ml-auto rounded-full px-2 py-1 text-xs ${statusColor[status] || statusColor.pending}`}>{describe(node,run,simulation)}</span>
                </div>
                {run?.outputJson && <details className="mt-3 text-sm"><summary className="cursor-pointer text-teal-800">查看交付内容 · 第 {run.attempt} 版</summary>
                  <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words bg-slate-50 p-3 font-sans leading-6">{(()=>{try{const value=JSON.parse(run.outputJson);return typeof value?.text==='string'?value.text:run.outputJson}catch{return run.outputJson}})()}</pre></details>}
                {run?.assignedAgentId && <div className="mt-2 text-xs text-slate-600">负责人：{assignedAgent?.name || run.assignedAgentId} · {run.agentRole}</div>}
                {run && node.kind !== 'approval' && !['succeeded', 'cancelled'].includes(status) && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                  {import.meta.env.VITE_AUTH_MODE!=='guest' && <label className="text-slate-500">改派 Agent
                    <select aria-label={`${node.name} 改派 Agent`} value={run.assignedAgentId || ''} disabled={Boolean(run.leaseOwner && run.leaseExpiresAt && new Date(run.leaseExpiresAt) > new Date()) || workflowControlState === 'cancelled'} onChange={(event) => void reassignNode(node.key, event.target.value)} className="am-input ml-2 py-1 text-xs">
                      <option value="" disabled>选择 Agent</option>{agents.filter((agent) => selectedAgents.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                    </select>
                  </label>}
                  {status === 'failed' && (node.kind === 'task' || node.kind === 'merge') && <button onClick={() => void retryNode(run)} className="rounded-lg bg-amber-600 px-2.5 py-1 text-white">重试节点</button>}
                </div>}
                {run?.leaseOwner && <div className="mt-2 rounded bg-blue-50 px-2 py-1 text-xs text-blue-800">执行锁：{run.leaseOwner} · 到期 {run.leaseExpiresAt ? new Date(run.leaseExpiresAt).toLocaleTimeString() : '未知'}</div>}
                {node.kind === 'approval' && status === 'blocked' && <div className="mt-3 flex flex-wrap gap-2 justify-end">
                  {node.key==='owner_acceptance' && runByKey.has("integration") && <label className="w-full text-xs">打回后，所选节点及其下游将重新执行、审查与审批
                    <select className="am-input mt-1 w-full" value={returnTarget} onChange={e=>setReturnTarget(e.target.value)}>
                      {workflowNodes.filter(n=>['prd','technical_design','frontend','backend','ui','integration','testing'].includes(n.key)).map(n=><option key={n.key} value={n.key}>{n.name}</option>)}
                    </select></label>}
                  <textarea className="am-input w-full" aria-label="审批意见" placeholder="如需打回，请说明要修改的内容" maxLength={1000} value={feedback[workflowRunId+':'+node.key]||''} onChange={e=>setFeedback({...feedback,[workflowRunId+':'+node.key]:e.target.value})}/>
                  <button disabled={workflowControlState !== 'active' || (node.key==='owner_acceptance' && (guard?.cycles??0)>=3)} title={node.key==='owner_acceptance' && guard && guard.cycles>=3?'返工次数已达上限':undefined} onClick={() => void decide(node.key, 'rejected')} className="text-sm border border-red-300 text-red-700 rounded px-3 py-1 disabled:opacity-40">打回</button>
                  <button disabled={workflowControlState !== 'active'} onClick={() => void decide(node.key, 'approved')} className="text-sm bg-emerald-600 text-white rounded px-3 py-1 disabled:opacity-40">批准</button>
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
