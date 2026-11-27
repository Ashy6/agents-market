import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

export type WorkflowNodeKind = 'task' | 'approval' | 'review' | 'merge'
export type WorkflowConditionOperator = 'equals' | 'not_equals' | 'exists' | 'not_exists'

export type WorkflowNode = {
  key: string
  name: string
  kind: WorkflowNodeKind
  agentRole: string
  dependencies: string[]
  rollbackTargets: string[]
  parallelGroup?: string
  weight: number
  maxReviewRounds?: number
  optional?: boolean
  tokenBudget?: number
  costBudgetUsd?: number
  position?: { x: number; y: number }
  condition?: {
    sourceNodeKey: string
    path?: string
    operator: WorkflowConditionOperator
    value?: unknown
  }
}

type Props = {
  nodes: WorkflowNode[]
  onChange: (nodes: WorkflowNode[]) => void
  onReset: () => void
  disabled?: boolean
}

const kindLabels: Record<WorkflowNodeKind, string> = {
  task: 'Agent 任务',
  approval: '甲方审批',
  review: '独立审查',
  merge: '汇聚/联调',
}

const NODE_WIDTH = 184
const NODE_HEIGHT = 72
const CANVAS_MIN_WIDTH = 980
const CANVAS_MIN_HEIGHT = 440

function buildLevels(nodes: WorkflowNode[]): WorkflowNode[][] {
  const completed = new Set<string>()
  const remaining = new Set(nodes.map((node) => node.key))
  const levels: WorkflowNode[][] = []
  while (remaining.size > 0) {
    const level = nodes.filter((node) => remaining.has(node.key) && node.dependencies.every((key) => completed.has(key)))
    if (level.length === 0) return [nodes]
    levels.push(level)
    level.forEach((node) => { remaining.delete(node.key); completed.add(node.key) })
  }
  return levels
}

function autoLayout(nodes: WorkflowNode[]): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>()
  buildLevels(nodes).forEach((level, levelIndex) => {
    level.forEach((node, laneIndex) => positions.set(node.key, {
      x: 36 + levelIndex * 224,
      y: 44 + laneIndex * 108,
    }))
  })
  return positions
}

export default function WorkflowEditor({ nodes, onChange, onReset, disabled = false }: Props) {
  const levels = buildLevels(nodes)
  const fallbackPositions = autoLayout(nodes)
  const canvasRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ key: string; pointerId: number; offsetX: number; offsetY: number } | null>(null)
  const [selectedKey, setSelectedKey] = useState(nodes[0]?.key || '')
  const positionFor = (node: WorkflowNode) => node.position || fallbackPositions.get(node.key) || { x: 36, y: 44 }
  const canvasWidth = Math.max(CANVAS_MIN_WIDTH, ...nodes.map((node) => positionFor(node).x + NODE_WIDTH + 48))
  const canvasHeight = Math.max(CANVAS_MIN_HEIGHT, ...nodes.map((node) => positionFor(node).y + NODE_HEIGHT + 48))
  const update = (key: string, patch: Partial<WorkflowNode>) => {
    onChange(nodes.map((node) => node.key === key ? { ...node, ...patch } : node))
  }

  const arrangeNodes = () => {
    const positions = autoLayout(nodes)
    onChange(nodes.map((node) => ({ ...node, position: positions.get(node.key) })))
  }

  const beginDrag = (event: ReactPointerEvent<HTMLButtonElement>, node: WorkflowNode) => {
    if (disabled || !canvasRef.current) return
    const rect = canvasRef.current.getBoundingClientRect()
    const position = positionFor(node)
    dragRef.current = {
      key: node.key,
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left - position.x,
      offsetY: event.clientY - rect.top - position.y,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setSelectedKey(node.key)
  }

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId || !canvasRef.current) return
    const rect = canvasRef.current.getBoundingClientRect()
    update(drag.key, { position: {
      x: Math.round(Math.max(12, Math.min(4800, event.clientX - rect.left - drag.offsetX)) / 8) * 8,
      y: Math.round(Math.max(12, Math.min(4800, event.clientY - rect.top - drag.offsetY)) / 8) * 8,
    } })
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null
  }

  const toggleReference = (key: string, field: 'dependencies' | 'rollbackTargets', target: string) => {
    const node = nodes.find((item) => item.key === key)
    if (!node) return
    const current = node[field]
    update(key, { [field]: current.includes(target) ? current.filter((item) => item !== target) : [...current, target] })
  }

  const addNode = () => {
    const previous = nodes[nodes.length - 1]
    const suffix = Date.now().toString(36).slice(-7)
    onChange([...nodes, {
      key: `task_${suffix}`,
      name: '新 Agent 任务',
      kind: 'task',
      agentRole: 'general-agent',
      dependencies: previous ? [previous.key] : [],
      rollbackTargets: previous ? [previous.key] : [],
      weight: 10,
    }])
  }

  const removeNode = (key: string) => {
    if (nodes.length <= 1) return
    onChange(nodes.filter((node) => node.key !== key).map((node) => ({
      ...node,
      dependencies: node.dependencies.filter((item) => item !== key),
      rollbackTargets: node.rollbackTargets.filter((item) => item !== key),
    })))
  }

  const ancestorKeys = (node: WorkflowNode) => {
    const result = new Set<string>()
    const queue = [...node.dependencies]
    while (queue.length > 0) {
      const key = queue.shift()!
      if (result.has(key)) continue
      result.add(key)
      queue.push(...(nodes.find((candidate) => candidate.key === key)?.dependencies || []))
    }
    return [...result]
  }

  return <div className="am-card mb-4 p-4">
    <div className="flex flex-wrap items-center gap-2">
      <div><div className="am-eyebrow">WORKFLOW DESIGNER</div><h3 className="mt-1 font-medium">可视化工作流编辑器</h3></div>
      <span className="rounded-full bg-violet-50 px-2.5 py-1 text-xs text-violet-700">{nodes.length} 个节点 · 依赖相同的节点自动并行</span>
      <div className="ml-auto flex gap-2">
        <button type="button" onClick={arrangeNodes} disabled={disabled} className="am-button-secondary px-3 py-1.5 text-xs">自动排列</button>
        <button type="button" onClick={onReset} disabled={disabled} className="am-button-secondary px-3 py-1.5 text-xs">恢复软件开发模板</button>
        <button type="button" onClick={addNode} disabled={disabled || nodes.length >= 30} className="am-button-primary px-3 py-1.5 text-xs">＋ 添加节点</button>
      </div>
    </div>
    {disabled && <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">工作流启动后版本已冻结。新运行可以继续编辑新版本。</div>}
    <div className="am-scrollbar mt-3 overflow-auto rounded-xl border border-slate-200 bg-slate-100/80" aria-label="工作流自由拖拽画布">
      <div className="sticky left-0 top-0 z-20 flex w-fit items-center gap-2 rounded-br-xl bg-slate-900/90 px-3 py-2 text-[10px] text-white backdrop-blur">
        <span>自由画布</span><span className="text-slate-300">拖动节点调整位置 · 箭头表示依赖 · 自动吸附 8px 网格</span>
      </div>
      <div ref={canvasRef} className="relative bg-[radial-gradient(circle,_#cbd5e1_1px,_transparent_1px)] [background-size:20px_20px]" style={{ width: canvasWidth, height: canvasHeight }}>
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
          <defs><marker id="workflow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#94a3b8" /></marker></defs>
          {nodes.flatMap((node) => node.dependencies.map((dependency) => {
            const source = nodes.find((candidate) => candidate.key === dependency)
            if (!source) return null
            const from = positionFor(source)
            const to = positionFor(node)
            const startX = from.x + NODE_WIDTH
            const startY = from.y + NODE_HEIGHT / 2
            const endX = to.x
            const endY = to.y + NODE_HEIGHT / 2
            const bend = Math.max(36, Math.abs(endX - startX) / 2)
            return <path key={`${dependency}:${node.key}`} d={`M ${startX} ${startY} C ${startX + bend} ${startY}, ${endX - bend} ${endY}, ${endX} ${endY}`} fill="none" stroke="#94a3b8" strokeWidth="2" markerEnd="url(#workflow-arrow)" />
          }))}
        </svg>
        {nodes.map((node) => {
          const position = positionFor(node)
          const palette = node.kind === 'approval' ? 'border-amber-300 bg-amber-50 text-amber-950' : node.kind === 'review' ? 'border-violet-300 bg-violet-50 text-violet-950' : node.kind === 'merge' ? 'border-blue-300 bg-blue-50 text-blue-950' : 'border-teal-300 bg-teal-50 text-teal-950'
          return <button
            key={node.key}
            type="button"
            aria-label={`移动节点 ${node.name}`}
            disabled={disabled}
            onPointerDown={(event) => beginDrag(event, node)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onClick={() => setSelectedKey(node.key)}
            onKeyDown={(event) => {
              if (disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
              event.preventDefault()
              const delta = event.shiftKey ? 32 : 8
              update(node.key, { position: {
                x: Math.max(0, position.x + (event.key === 'ArrowLeft' ? -delta : event.key === 'ArrowRight' ? delta : 0)),
                y: Math.max(0, position.y + (event.key === 'ArrowUp' ? -delta : event.key === 'ArrowDown' ? delta : 0)),
              } })
            }}
            className={`absolute touch-none rounded-xl border p-3 text-left shadow-md transition focus:z-10 ${palette} ${selectedKey === node.key ? 'ring-4 ring-teal-400/30' : ''} ${disabled ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'}`}
            style={{ left: position.x, top: position.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
          >
            <span className="block truncate text-xs font-semibold">{node.name}</span>
            <span className="mt-1 block truncate text-[10px] opacity-70">{kindLabels[node.kind]}{node.parallelGroup ? ` · ${node.parallelGroup}` : ''}</span>
            <span className="absolute bottom-1.5 right-2 text-[9px] opacity-50">{node.dependencies.length ? `${node.dependencies.length} 个依赖` : '起点'}</span>
          </button>
        })}
      </div>
    </div>
    <div className="am-scrollbar mt-3 grid max-h-[560px] gap-3 overflow-auto xl:grid-cols-2">
      {nodes.map((node, index) => <div key={node.key} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">{index + 1}</span>
          <input aria-label={`${node.key} 节点名称`} value={node.name} disabled={disabled} onChange={(event) => update(node.key, { name: event.target.value })} className="am-input min-w-0 flex-1 py-1.5 text-sm font-medium" />
          <button type="button" aria-label={`删除 ${node.name}`} onClick={() => removeNode(node.key)} disabled={disabled || nodes.length <= 1} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-30">×</button>
        </div>
        <div className="mt-1 pl-9 text-[10px] text-slate-400">节点键：{node.key}</div>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="text-[10px] text-slate-500">类型<select value={node.kind} disabled={disabled} onChange={(event) => {
            const kind = event.target.value as WorkflowNodeKind
            const fallback = node.dependencies[0] || nodes[Math.max(0, index - 1)]?.key
            update(node.key, {
              kind,
              agentRole: kind === 'approval' ? 'owner' : node.agentRole === 'owner' ? 'general-agent' : node.agentRole,
              rollbackTargets: (kind === 'approval' || kind === 'review') && node.rollbackTargets.length === 0 && fallback ? [fallback] : node.rollbackTargets,
            })
          }} className="am-input mt-1 w-full py-1.5">{Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="text-[10px] text-slate-500">Agent 角色<input value={node.agentRole} disabled={disabled || node.kind === 'approval'} onChange={(event) => update(node.key, { agentRole: event.target.value })} className="am-input mt-1 w-full py-1.5" /></label>
          <label className="text-[10px] text-slate-500">权重<input type="number" min={1} max={1000} value={node.weight} disabled={disabled} onChange={(event) => update(node.key, { weight: Math.max(1, event.target.valueAsNumber || 1) })} className="am-input mt-1 w-full py-1.5" /></label>
          <label className="text-[10px] text-slate-500">并行组<input value={node.parallelGroup || ''} disabled={disabled} placeholder="可选" onChange={(event) => update(node.key, { parallelGroup: event.target.value || undefined })} className="am-input mt-1 w-full py-1.5" /></label>
        </div>
        {node.kind === 'review' && <label className="mt-2 block text-[10px] text-slate-500">最大轮询次数<input type="number" min={1} max={10} value={node.maxReviewRounds || 5} disabled={disabled} onChange={(event) => update(node.key, { maxReviewRounds: Math.min(10, Math.max(1, event.target.valueAsNumber || 1)) })} className="am-input ml-2 w-20 py-1" /></label>}
        {(node.kind === 'task' || node.kind === 'merge') && <label className="mt-2 flex items-center gap-2 text-[10px] text-slate-600"><input type="checkbox" checked={Boolean(node.optional)} disabled={disabled} onChange={(event) => update(node.key, { optional: event.target.checked || undefined })} />允许甲方在故障时跳过此非关键节点</label>}
        {node.kind !== 'approval' && <div className="mt-2 grid grid-cols-2 gap-2 rounded-lg border border-cyan-100 bg-cyan-50/60 p-2">
          <label className="text-[10px] text-cyan-800">节点 Token 上限<input aria-label={`${node.name} Token 预算`} type="number" min={128} max={1000000} value={node.tokenBudget || ''} disabled={disabled} placeholder="继承工作流预算" onChange={(event) => update(node.key, { tokenBudget: event.target.value ? Math.max(128, event.target.valueAsNumber || 128) : undefined })} className="am-input mt-1 w-full py-1.5" /></label>
          <label className="text-[10px] text-cyan-800">节点费用上限 USD<input aria-label={`${node.name} 费用预算`} type="number" min={0.000001} max={10000} step={0.001} value={node.costBudgetUsd || ''} disabled={disabled} placeholder="继承工作流预算" onChange={(event) => update(node.key, { costBudgetUsd: event.target.value ? Math.max(0.000001, event.target.valueAsNumber || 0.000001) : undefined })} className="am-input mt-1 w-full py-1.5" /></label>
        </div>}
        {node.dependencies.length > 0 && <div className="mt-2 rounded-lg border border-violet-100 bg-violet-50/60 p-2">
          <label className="flex items-center gap-2 text-[10px] font-semibold text-violet-800"><input type="checkbox" checked={Boolean(node.condition)} disabled={disabled} onChange={(event) => update(node.key, {
            condition: event.target.checked ? { sourceNodeKey: ancestorKeys(node)[0], operator: 'exists' } : undefined,
          })} />条件满足时才执行</label>
          {node.condition && <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="text-[10px] text-slate-500">来源节点<select value={node.condition.sourceNodeKey} disabled={disabled} onChange={(event) => update(node.key, { condition: { ...node.condition!, sourceNodeKey: event.target.value } })} className="am-input mt-1 w-full py-1.5">{ancestorKeys(node).map((key) => <option key={key} value={key}>{nodes.find((item) => item.key === key)?.name || key}</option>)}</select></label>
            <label className="text-[10px] text-slate-500">输出路径<input value={node.condition.path || ''} disabled={disabled} placeholder="如 decision.approved" onChange={(event) => update(node.key, { condition: { ...node.condition!, path: event.target.value || undefined } })} className="am-input mt-1 w-full py-1.5" /></label>
            <label className="text-[10px] text-slate-500">判断<select value={node.condition.operator} disabled={disabled} onChange={(event) => update(node.key, { condition: { ...node.condition!, operator: event.target.value as WorkflowConditionOperator } })} className="am-input mt-1 w-full py-1.5"><option value="exists">存在</option><option value="not_exists">不存在</option><option value="equals">等于</option><option value="not_equals">不等于</option></select></label>
            {(node.condition.operator === 'equals' || node.condition.operator === 'not_equals') && <label className="text-[10px] text-slate-500">比较值<input value={typeof node.condition.value === 'string' ? node.condition.value : JSON.stringify(node.condition.value ?? '')} disabled={disabled} placeholder="true / false / 文本" onChange={(event) => {
              let value: unknown = event.target.value
              try {
                const parsed = JSON.parse(event.target.value) as unknown
                value = parsed === null || ['string', 'number', 'boolean'].includes(typeof parsed) ? parsed : event.target.value
              } catch { /* plain string is valid */ }
              update(node.key, { condition: { ...node.condition!, value } })
            }} className="am-input mt-1 w-full py-1.5" /></label>}
          </div>}
        </div>}
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <fieldset disabled={disabled}><legend className="text-[10px] font-semibold text-slate-500">前置依赖（全部完成后执行）</legend><div className="mt-1 flex max-h-24 flex-wrap gap-1 overflow-auto">{nodes.filter((item) => item.key !== node.key).map((candidate) => <label key={candidate.key} className={`cursor-pointer rounded border px-1.5 py-1 text-[10px] ${node.dependencies.includes(candidate.key) ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-500'}`}><input type="checkbox" className="sr-only" checked={node.dependencies.includes(candidate.key)} onChange={() => toggleReference(node.key, 'dependencies', candidate.key)} />{candidate.name}</label>)}</div></fieldset>
          <fieldset disabled={disabled}><legend className="text-[10px] font-semibold text-slate-500">可打回节点</legend><div className="mt-1 flex max-h-24 flex-wrap gap-1 overflow-auto">{nodes.filter((item) => item.key !== node.key).map((candidate) => <label key={candidate.key} className={`cursor-pointer rounded border px-1.5 py-1 text-[10px] ${node.rollbackTargets.includes(candidate.key) ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-slate-200 bg-white text-slate-500'}`}><input type="checkbox" className="sr-only" checked={node.rollbackTargets.includes(candidate.key)} onChange={() => toggleReference(node.key, 'rollbackTargets', candidate.key)} />{candidate.name}</label>)}</div></fieldset>
        </div>
      </div>)}
    </div>
  </div>
}
