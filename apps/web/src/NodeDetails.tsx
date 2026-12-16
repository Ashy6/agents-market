import { useEffect, useRef } from 'react'
import type { WorkflowNode } from './WorkflowEditor'
import type { State } from './Rehearsal'
import type { NodeRun, ExecutionAudit } from './Workspace'

const labels:Record<string,string> = {pending:'等待前置任务',ready:'等待执行',running:'执行中',reviewing:'独立审查中',blocked:'已阻塞',rejected:'已打回',succeeded:'已完成',failed:'执行失败',cancelled:'已取消'}
const roles:Record<string,string> = {owner:'用户', 'product-manager':'产品经理','tech-lead':'技术负责人','independent-reviewer':'独立审查员','frontend-engineer':'前端工程师','backend-engineer':'后端工程师','ui-designer':'UI 设计师','integration-engineer':'集成工程师','qa-engineer':'测试工程师',teacher:'主讲教师',exercise:'习题设计师',editor:'主编',writer:'撰稿人',researcher:'研究员',analyst:'分析师'}

export function describe(node:WorkflowNode,run:NodeRun|undefined,simulation:State|null){
  if(simulation){
    if(simulation.done.includes(node.key))return '演练完成 · 100%'
    if(node.dependencies.some(key=>!simulation.done.includes(key)))return '等待前置任务 · 0%'
    if(node.kind==='review'&&(simulation.failures[node.key]||0)>=(node.maxReviewRounds??5))return '已暂停 · 待人工决定'
    return node.kind==='approval'?'演练 · 待确认':node.kind==='review'?'演练 · 待审查':'演练 · 可执行'
  }
  if(!run)return '草稿 · 未启动'
  const status=run.status==='blocked'&&node.kind==='approval'?'等待用户审批':labels[run.status]||run.status
  return status+' · '+run.progress+'%'
}
function read(value?:string|null){
  if(!value)return ''
  try {const data=JSON.parse(value);return String(data?.text??data?.message??data?.code??JSON.stringify(data,null,2))}
  catch{return value}
}
// Build an inert document from allowed markup only. Never interpolate source into the host DOM.
export function staticPreview(source:string) {
  const template=document.createElement('template')
  template.innerHTML=source
  const allowed=new Set('main section article header footer nav aside div span p h1 h2 h3 h4 h5 h6 ul ol li strong em small b i pre code br hr label button input textarea select option table thead tbody tr th td style form a'.split(' '))
  for(const element of Array.from(template.content.querySelectorAll('*'))) {
    if (element.namespaceURI!=='http://www.w3.org/1999/xhtml' || !allowed.has(element.localName)) {
      element.remove()
      continue
    }
    for (const attribute of Array.from(element.attributes))
      if (!['id','class','style','placeholder','disabled','checked','value'].includes(attribute.name)) element.removeAttribute(attribute.name)
  }
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta charset="utf-8">`+template.innerHTML
}

function ProjectFiles({raw}:{raw?:string|null}) {
  if (!raw) return null
  let files: Record<string,unknown>
  try { files = JSON.parse(raw)?.files } catch { return null }
  if (!files || typeof files !== 'object') return null
  return <section>
    <h3 className="font-semibold">交付文件 · 源码预览</h3>
    <p className="my-2 text-xs text-slate-600">生成代码未在此浏览器执行。请审查后在隔离环境测试。</p>
    {typeof files['index.html']==='string' && <details className="py-3">
      <summary className="cursor-pointer text-teal-800">页面预览 · 静态布局，不执行脚本</summary>
      <iframe title="交付页面静态预览" sandbox="" referrerPolicy="no-referrer" className="mt-3 h-96 w-full rounded-lg border" srcDoc={staticPreview(files['index.html'])}/>
    </details>}
    {['index.html','server.mjs','test.mjs','README.md'].map(name=>{
      const source=files[name]
      if(typeof source!=='string') return null
      return <details className="border-t py-3" key={name}>
        <summary className="cursor-pointer font-mono">{name}</summary>
        <button className="am-button-secondary my-2" onClick={()=>{
          const link=document.createElement('a')
          const url=URL.createObjectURL(new Blob([source],{type:'application/octet-stream'}))
          link.href=url
          link.download=name
          link.click()
          setTimeout(()=>URL.revokeObjectURL(url),30000)
        }}>下载 {name}</button>
        <pre className="max-h-96 overflow-auto rounded-lg bg-slate-950 p-3 text-xs text-white">{source}</pre>
      </details>
    })}
  </section>
}

export default function NodeDetails({node,nodes,runs,audit,simulation,onSelect,control,agent,stale}:{
  node:WorkflowNode;nodes:WorkflowNode[];runs:Map<string,NodeRun>;audit:ExecutionAudit|null;simulation:State|null
  onSelect:(key:string)=>void;control:string;agent?:string;stale:boolean
}){
  const ref=useRef<HTMLDialogElement>(null)
  useEffect(()=>{const el=ref.current!;el.showModal();return ()=>el.close()},[])
  const run=runs.get(node.key)
  const attempts=(audit?.items??[]).filter(a=>a.source==='workflow'&&a.nodeKey===node.key).sort((a,b)=>b.startedAt.localeCompare(a.startedAt))
  const latest=attempts[0]
  const output=read(run?.outputJson)
  const artifact = node.key==='owner_acceptance' ? runs.get('integration') : run
  const hasFiles = Boolean(artifact?.outputJson?.match(/^\s*\{\s*"files"\s*:/))
  const message=read(run?.errorJson)
  const status=describe(node,run,simulation)
  const group=(title:string,items:WorkflowNode[])=>items.length>0&&<section><h3 className="mb-2 font-semibold">{title}</h3>
    {items.map(n=><button type="button" key={n.key} onClick={()=>onSelect(n.key)} className="flex w-full flex-wrap justify-between gap-2 border-t py-3 text-left hover:text-teal-800"><span>{n.name}</span><span className="text-xs text-slate-500">{describe(n,runs.get(n.key),simulation)} →</span></button>)}</section>
  return <dialog ref={ref} aria-labelledby="detail-title" onCancel={e=>{e.preventDefault();onSelect('')}} className="m-auto max-h-[90dvh] w-[min(560px,94vw)] overflow-auto rounded-2xl bg-white text-sm text-slate-900 shadow-xl backdrop:bg-slate-950/40">
    <header className="sticky top-0 flex items-center justify-between gap-4 border-b bg-white p-5">
      <div><p className="mb-1 text-xs text-slate-500">{simulation?'流程演练':run?'运行详情':'流程草稿'}　/　{roles[node.agentRole]||node.agentRole}</p><h2 id="detail-title" className="text-lg font-semibold">{node.name}</h2></div>
      <button className="am-button-secondary shrink-0" onClick={()=>onSelect('')}>关闭</button>
    </header>
    <div className="space-y-5 p-5">
      <section aria-live="polite" className="rounded-lg bg-slate-50 p-4 leading-6">
        <strong className="text-teal-800">{status}</strong>
        {stale&&<p role="alert">同步失败，当前显示上次记录。</p>}
        {run&&control!=='active'&&<p>{control==='paused'?'整个流程已暂停':'整个流程已取消'}</p>}
        {run&&<p>{agent||latest?.agentName||roles[node.agentRole]||node.agentRole} · 第 {run.attempt} 次执行</p>}
        <p>{simulation?'本地模拟，未调用 Agent。':!run?'启动后显示实际执行记录。':latest?.status==='running'&&['running','reviewing'].includes(run.status)?'正在等待模型返回结果。':run.status==='blocked'&&node.kind==='approval'?'查看下方前置成果，在节点列表批准或填写修改意见。':run.status==='succeeded'?'此节点已结束。':run.status==='ready'?'任务已就绪，等待执行器领取。':run.status==='pending'?'依赖全部通过后才能开始。':'请查看执行记录和阻塞信息。'}</p>
        {node.kind==='review'&&<p>最多 {node.maxReviewRounds??5} 轮审查{simulation?' · 未通过 '+(simulation.failures[node.key]||0)+' 次':''}</p>}
        {message&&<p className="break-words text-red-800">{message}</p>}
      </section>
      {hasFiles && <ProjectFiles raw={artifact?.outputJson}/>}
      {!hasFiles&&output&&<section><h3 className="font-semibold">节点产出</h3><p className="mt-2 whitespace-pre-wrap break-words leading-6">{output}</p></section>}
      {group('前置任务',nodes.filter(n=>node.dependencies.includes(n.key)))}
      {group('下一步',nodes.filter(n=>n.dependencies.includes(node.key)))}
      {group('可退回',nodes.filter(n=>node.rollbackTargets.includes(n.key)))}
      {attempts.length>0&&<section><h3 className="font-semibold">执行记录</h3>{attempts.map(a=><div key={a.id} className="mt-2 border-t py-2 text-xs leading-6">
        <p>{new Date(a.startedAt).toLocaleString()} · {a.modelId} · {labels[a.status]}</p>
        <p>{a.durationMs==null?'耗时待记录':a.durationMs+' ms'} · {a.totalTokens??'—'} Token · 缓存命中 {a.cachedInputTokens??'—'} · 推理 {a.reasoningTokens??'—'} · {a.estimatedCostUsd==null?'费用待记录':'$'+a.estimatedCostUsd.toFixed(6)}</p>
        {a.errorMessage&&<p className="break-words text-red-800">{a.errorMessage}</p>}
      </div>)}</section>}
    </div>
  </dialog>
}
