import { useEffect, useState } from 'react'
import type { WorkflowNode } from './WorkflowEditor'

export type State = { done:string[]; failures:Record<string,number> }
const initial:State={done:[],failures:{}}

export function redo(nodes:WorkflowNode[],state:State,key:string,target:string):State {
  const affected=new Set([target])
  for(let i=0;i<nodes.length;i++) for(const node of nodes){
    if(node.dependencies.some(k=>affected.has(k))) affected.add(node.key)
  }
  return {done:state.done.filter(k=>!affected.has(k)),failures:{...state.failures,[key]:(state.failures[key]??0)+1}}
}

export function ready(nodes:WorkflowNode[],done:string[]){
  return nodes.filter(n=>!done.includes(n.key)&&n.dependencies.every(k=>done.includes(k)))
}

export default function Rehearsal({nodes,onUpdate}:{nodes:WorkflowNode[];onUpdate?:(s:State|null)=>void}){
  const [state,set]=useState<State>(initial)
  const [active,start]=useState(false)
  useEffect(()=>{onUpdate?.(active?state:null)},[active,state,onUpdate])
  useEffect(()=>()=>onUpdate?.(null),[onUpdate])
  const next=ready(nodes,state.done)
  const complete=nodes.length===state.done.length
  const unsupported=nodes.some(n=>n.condition)
  return <div className="border-b bg-white px-4 py-2 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h3 className="font-semibold">{active?'流程演练 · '+state.done.length+' / '+nodes.length:'流程演练'}</h3>
      <p className="text-xs text-slate-500">{unsupported?'条件节点需要真实输入，暂不能演练。':'仅模拟流程，不调用模型。'}</p></div>
      <button className="am-button-secondary" disabled={unsupported} onClick={()=>{start(!active);set(initial)}}>{active?'结束演练':'开始演练'}</button>
    </div>
    {active && <div aria-live="polite">
      {complete && <p className="mt-4 text-teal-800">演练完成。所有步骤已通过，未生成真实交付物。</p>}
      {!complete&&!next.length&&<p role="alert">没有可推进的节点，请检查依赖。</p>}
      {next.map(node=>{
        const failures=state.failures[node.key]||0
        const stopped=node.kind==='review'&&failures>=(node.maxReviewRounds??5)
        const decision=node.kind==='review'||node.kind==='approval'
        return <div key={node.key} className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
          <span className="mr-auto font-medium">{node.name}{failures>0?' · 已退回 '+failures+' 次':''}</span>
          {stopped?<span className="text-amber-800">轮询达到上限，等待用户决定</span>:decision&&node.rollbackTargets.map(target=>
            <button key={target} className="am-button-secondary" onClick={()=>set(s=>{
              if(node.kind==='review'&&failures+1>=(node.maxReviewRounds??5))return {...s,failures:{...s.failures,[node.key]:failures+1}}
              return redo(nodes,s,node.key,target)
            })}>退回{nodes.find(n=>n.key===target)?.name}</button>)}
          <button className="am-button-primary" onClick={()=>set(s=>({...s,done:[...s.done,node.key]}))}>{stopped?'人工放行':decision?'通过':'模拟完成'}</button>
        </div>
      })}
    </div>}
  </div>
}
