import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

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
  rehearsing?:boolean
  onInspect?: (key:string)=>void
  activity?: Record<string,string>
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
const CANVAS_MIN_WIDTH = 320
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
  const rows=buildLevels(nodes)
  const lanes=Math.max(1,...rows.map(row=>row.length))
  rows.forEach((level, levelIndex) => {
    level.forEach((node, laneIndex) => positions.set(node.key, {
      x: 36 + (laneIndex+(lanes-level.length)/2) * 218,
      y: 44 + levelIndex * 120,
    }))
  })
  return positions
}

export default function WorkflowEditor({ nodes, onChange, onReset, rehearsing, onInspect, activity, disabled = false }: Props) {
  const fallbackPositions = autoLayout(nodes)
  const canvasRef = useRef<HTMLDivElement>(null)
  const firstKey=nodes[0]?.key
  useLayoutEffect(()=>{
    const view=canvasRef.current?.parentElement
    if(view && canvasRef.current){
      view.scrollTop=0
      view.scrollLeft=Math.max(0,(canvasRef.current.offsetWidth-view.clientWidth)/2)
    }
  },[firstKey])
  const moved = useRef(false)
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
    canvasRef.current?.parentElement?.scrollTo?.(0,0)
    onChange(nodes.map((node) => ({ ...node, position: positions.get(node.key) })))
  }

  const beginDrag = (event: ReactPointerEvent<HTMLButtonElement>, node: WorkflowNode) => {
    moved.current=false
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
    const origin=nodes.find(n=>n.key===drag.key)
    if(!moved.current && origin && Math.hypot(event.clientX-rect.left-drag.offsetX-positionFor(origin).x,event.clientY-rect.top-drag.offsetY-positionFor(origin).y)<6)return
    moved.current=true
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
    if(field==='dependencies')return node.dependencies.includes(target)?disconnect(target,key):link(target,key)
    const current = node[field]
    update(key, { [field]: current.includes(target) ? current.filter((item) => item !== target) : [...current, target] })
  }

  const [hint,setHint]=useState('')
  const [wire,setWire]=useState<{from:string,x:number,y:number}|null>(null)
  const [edge,setEdge]=useState<{from:string,to:string}|null>(null)
  const fixed=()=>nodes.map(n=>({...n,position:positionFor(n)}))
  const link=(from:string,to:string)=>{
    setWire(null)
    if(disabled)return
    const source=nodes.find(n=>n.key===from), dest=nodes.find(n=>n.key===to)
    if(!source||!dest)return
    if(from===to || ancestorKeys(source).includes(to))return setHint('不能连接自身或形成循环依赖')
    if(dest.dependencies.includes(from))return setHint('这条连接已存在')
    onChange(fixed().map(n=>n.key===to?{...n,dependencies:[...n.dependencies,from]}:n))
    setEdge(null)
    setHint(source.name+' → '+dest.name+' 已连接')
  }
  const disconnect=(from:string,to:string)=>{
    if(disabled)return
    onChange(fixed().map(n=>n.key===to?{...n,dependencies:n.dependencies.filter(k=>k!==from)}:n))
    setEdge(null)
    setHint('已断开依赖，请确认打回目标和条件仍有效')
  }
  const addNode=(point?:{x:number,y:number},split?:{from:string,to:string})=>{
    if(disabled||nodes.length>=30)return setHint('最多支持 30 个节点')
    const parent=canvasRef.current?.parentElement
    const graph=fixed()
    const a=graph.find(n=>n.key===split?.from), b=graph.find(n=>n.key===split?.to)
    const x=Math.min(4780,Math.max(20,Math.round(point?.x??(a&&b?(a.position.x+b.position.x)/2:(parent?.scrollLeft??0)+48))))
    let y=Math.max(20,Math.min(4700,Math.round(point?.y??(a&&b?(a.position.y+b.position.y)/2:(parent?.scrollTop??0)+44))))
    if(a&&b && b.position.y-a.position.y>=100 && b.position.y-a.position.y<190 && graph.every(n=>n.position.y<4850)){
      const boundary=b.position.y
      for(const n of graph)if(n.position.y>=boundary)n.position={...n.position,y:n.position.y+120}
      y=boundary
    }
    for(let i=0;i<=nodes.length;i++){
      if(!graph.some(n=>Math.abs(n.position.x-x)<NODE_WIDTH+24 && Math.abs(n.position.y-y)<NODE_HEIGHT+16))break
      y=(y+104)%4800+4
    }
    const key='task_'+crypto.randomUUID().slice(0,8)
    const next:WorkflowNode={key,name:'新 Agent 任务',kind:'task',agentRole:'general-agent',dependencies:a?[a.key]:[],rollbackTargets:[],weight:10,position:{x,y}}
    if(a&&b)b.dependencies=b.dependencies.map(k=>k===a.key?key:k)
    graph.splice(b?graph.indexOf(b):graph.length,0,{...next,position:{x,y}})
    onChange(graph)
    setEdge(null);setWire(null);setSelectedKey(key)
    setHint(a&&b?'已插入步骤，原有依赖已重新连接':'已创建独立任务，拖动底部端点连接下一步')
    requestAnimationFrame(()=>canvasRef.current?.querySelector<HTMLElement>('[data-node="'+key+'"]')?.scrollIntoView?.({block:'nearest',inline:'nearest'}))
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

  return <div className="flow-editor" onKeyDown={e=>{if(e.key==="Escape"){setEdge(null);setWire(null);setHint("")}}}>
    <div className="flex flex-wrap items-center gap-2">
      <span className="rounded-full bg-violet-50 px-2.5 py-1 text-xs text-violet-700">{nodes.length} 个节点 · 依赖相同的节点自动并行</span>
      <div className="ml-auto flex flex-wrap gap-2">
        <button type="button" onClick={arrangeNodes} disabled={disabled} className="am-button-secondary px-3 py-1.5 text-xs">自动排列</button>
        <button type="button" onClick={onReset} disabled={disabled} className="am-button-secondary px-3 py-1.5 text-xs">恢复软件开发模板</button>
        <button type="button" onClick={()=>addNode()} disabled={disabled || nodes.length >= 30} className="am-button-primary px-3 py-1.5 text-xs">＋ 添加节点</button>
      </div>
    </div>
    {disabled && <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">{rehearsing?'演练期间仅可查看节点，结束演练后可继续编辑。':'工作流启动后版本已冻结。新运行可以继续编辑新版本。'}</div>}
    {!disabled && <div className="flow-status" role="status">{edge?<><span>{nodes.find(n=>n.key===edge.from)?.name} → {nodes.find(n=>n.key===edge.to)?.name}</span><button onClick={()=>addNode(undefined,edge)}>插入节点</button><button onClick={()=>disconnect(edge.from,edge.to)}>断开连线</button><button onClick={()=>setEdge(null)}>取消</button></>:hint||'双击空白处新增 · 拖动底部圆点连线 · 点击连线插入步骤'}</div>}
    {nodes.length>5 && <nav className="flow-jump" aria-label="定位流程阶段">
      {nodes.filter((n,i)=>i===0||['technical_design','frontend','integration','owner_acceptance'].includes(n.key)||i===nodes.length-1).map(n=><button key={n.key} onClick={()=>{
        const el=canvasRef.current?.querySelector<HTMLElement>('[data-node="'+n.key+'"]')
        el?.scrollIntoView?.({block:'center',inline:'center'})
        setSelectedKey(n.key)
      }}>{({prd:'产品',technical_design:'技术方案',frontend:'并行开发',integration:'集成测试',owner_acceptance:'用户验收',delivery:'交付'} as Record<string,string>)[n.key]||n.name}</button>)}
    </nav>}
    <div className="am-scrollbar flow-viewport overflow-auto rounded-xl border border-slate-200 bg-slate-100/80" aria-label="工作流自由拖拽画布">
      <div ref={canvasRef}
        onClick={e=>{if(e.target===e.currentTarget){setWire(null);setEdge(null);setHint('')}}}
        onDoubleClick={e=>{if(!disabled && e.target===e.currentTarget){const rect=e.currentTarget.getBoundingClientRect();addNode({x:e.clientX-rect.left-NODE_WIDTH/2,y:e.clientY-rect.top-NODE_HEIGHT/2})}}} className="relative bg-[radial-gradient(circle,_#cbd5e1_1px,_transparent_1px)] [background-size:20px_20px]" style={{ width: canvasWidth, height: canvasHeight }}>
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-label="节点连接">
          <defs><marker id="workflow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#94a3b8" /></marker></defs>
          {nodes.flatMap((node) => node.dependencies.map((dependency) => {
            const source = nodes.find((candidate) => candidate.key === dependency)
            if (!source) return null
            const from = positionFor(source)
            const to = positionFor(node)
            const startX=from.x+NODE_WIDTH/2, startY=from.y+NODE_HEIGHT
            const endX=to.x+NODE_WIDTH/2, endY=to.y
            const middle=(startY+endY)/2
            const outer=canvasWidth-14-8*node.dependencies.indexOf(dependency)
            const path=endY-startY>160 || endY<=startY
              ? `M ${startX} ${startY} v 20 H ${outer} V ${endY-20} H ${endX} V ${endY}`
              : `M ${startX} ${startY} C ${startX} ${middle}, ${endX} ${middle}, ${endX} ${endY}`
            return <g key={dependency+':'+node.key}>
              <path d={path} fill="none" stroke={edge?.from===dependency&&edge.to===node.key?'#2563eb':'#94a3b8'} strokeWidth="2" markerEnd="url(#workflow-arrow)" />
              {!disabled&&<path d={path} stroke="transparent" strokeWidth="15" fill="none" role="button" tabIndex={0}
                aria-label={source.name+' 到 '+node.name} className="pointer-events-stroke cursor-pointer hover:stroke-blue-500/20 focus:stroke-blue-500/30"
                style={{pointerEvents:'stroke'}} onClick={()=>{setWire(null);setEdge({from:dependency,to:node.key})}}
                onKeyDown={e=>{if(e.key==='Enter')setEdge({from:dependency,to:node.key})}}/>}
            </g>
          }))}
          {!disabled&&wire&&nodes.filter(n=>n.key===wire.from).map(n=><line key={n.key} x1={positionFor(n).x+NODE_WIDTH/2} y1={positionFor(n).y+NODE_HEIGHT} x2={wire.x} y2={wire.y} stroke="#2563eb" strokeDasharray="5 3" strokeWidth={2}/>)}
        </svg>
        {nodes.map((node) => {
          const position = positionFor(node)
          const palette = node.kind === 'approval' ? 'border-amber-300 bg-amber-50 text-amber-950' : node.kind === 'review' ? 'border-violet-300 bg-violet-50 text-violet-950' : node.kind === 'merge' ? 'border-blue-300 bg-blue-50 text-blue-950' : 'border-teal-300 bg-teal-50 text-teal-950'
          return <button
            key={node.key} title={node.name} data-node={node.key} data-kind={node.kind}
            type="button"
            aria-label={`${onInspect?'查看':'移动'}节点 ${node.name}`}
            disabled={disabled&&!onInspect}
            onPointerDown={(event) => beginDrag(event, node)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onClick={e=>{setSelectedKey(node.key);if(!moved.current||!e.detail)onInspect?.(node.key)}}
            onKeyDown={(event) => {
              if (disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
              event.preventDefault()
              const delta = event.shiftKey ? 32 : 8
              update(node.key, { position: {
                x: Math.min(4800,Math.max(0, position.x + (event.key === 'ArrowLeft' ? -delta : event.key === 'ArrowRight' ? delta : 0))),
                y: Math.min(4800,Math.max(0, position.y + (event.key === 'ArrowUp' ? -delta : event.key === 'ArrowDown' ? delta : 0))),
              } })
            }}
            className={`absolute rounded-xl border p-3 text-left shadow-md transition focus:z-10 ${palette} ${selectedKey === node.key ? 'ring-4 ring-teal-400/30' : ''} ${disabled ? 'cursor-pointer' : 'touch-none cursor-grab active:cursor-grabbing'}`}
            style={{ left: position.x, top: position.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
          >
            <span className="block truncate text-xs font-semibold">{node.name}</span>
            <span className="mt-1 block truncate text-[10px] opacity-70">{activity?.[node.key] || kindLabels[node.kind]}</span>
            <span className="absolute bottom-1.5 right-2 text-[9px] opacity-50">{node.dependencies.length ? `${node.dependencies.length} 个依赖` : '起点'}</span>
          </button>
        })}
        {!disabled && nodes.map(node=>{
          const {x,y}=positionFor(node)
          return <div key={'ports-'+node.key}>
            <button type="button" data-node={node.key} aria-label={'连接到 '+node.name}
              onClick={()=>wire?link(wire.from,node.key):setHint('先选择上游节点的底部端点')}
              style={{left:x+NODE_WIDTH/2-12,top:y-12}} className="flow-port flow-in"><span/></button>
            <button type="button" aria-label={'从 '+node.name+' 连线'} aria-pressed={wire?.from===node.key}
              className="flow-port flow-out" style={{left:x+NODE_WIDTH/2-12,top:y+NODE_HEIGHT-12}}
              onPointerDown={e=>{
                if(e.button!==0)return
                e.currentTarget.setPointerCapture(e.pointerId)
                setEdge(null);setHint('拖至目标节点，或点击目标顶部端点')
                setWire({from:node.key,x:x+NODE_WIDTH/2,y:y+NODE_HEIGHT+24})
              }}
              onPointerMove={e=>{
                if(!e.currentTarget.hasPointerCapture(e.pointerId)||!canvasRef.current)return
                const r=canvasRef.current.getBoundingClientRect()
                setWire({from:node.key,x:e.clientX-r.left,y:e.clientY-r.top})
              }}
              onPointerUp={e=>{
                const target=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>('[data-node]')?.dataset.node
                if(target)link(node.key,target)
                else if(!e.currentTarget.contains(document.elementFromPoint(e.clientX,e.clientY))){setWire(null);setHint('已取消连线')}
              }}
              onPointerCancel={()=>setWire(null)}
              onClick={e=>{if(!e.detail)setWire({from:node.key,x:x+NODE_WIDTH/2,y:y+NODE_HEIGHT+24})}}><span/></button>
          </div>
        })}
      </div>
    </div>
    {!disabled && <details className="mt-3"><summary className="cursor-pointer text-sm font-medium text-slate-700">编辑节点、依赖与预算</summary>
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
    </div></details>}
  </div>
}
