import { useEffect, useRef, useState } from 'react'
import { authFetch } from './auth'
import type { WorkflowNode } from './WorkflowEditor'

export type Proposal = {
  requirement:string
  workflow:{id:string;name:string;version:number;nodes:WorkflowNode[]}
  analysis:{scenario:string;brief:string;mode:string}
  roles:{role:string;name:string;agent:null|{id:string;name:string;modelId:string}}[]
  model:string
  executionEnabled:boolean
  confirmation:string
  agentIds:string[]
  estimate:{tokens:number;usd:number|null}
}

export default function PlanDialog({base,initial,onClose,onApply}:{
  base:string
  initial:{goal:string;tokens:number;usd:number}
  onClose:()=>void
  onApply:(proposal:Proposal,tokens:number,usd:number)=>Promise<void>
}) {
  const ref=useRef<HTMLDialogElement>(null)
  const [goal,setGoal]=useState(initial.goal)
  const [tokens,setTokens]=useState(initial.tokens)
  const [usd,setUsd]=useState(initial.usd)
  const [models,setModels]=useState<{modelId:string;displayName:string;planning:boolean}[]>([])
  const [modelId,setModelId]=useState('')
  useEffect(()=>{
    const abort=new AbortController()
    void authFetch(base+'/models',{signal:abort.signal}).then(async r=>{
      if(!r.ok)return
      const data=await r.json()
      if(!abort.signal.aborted)setModels(data.items.filter((item:{planning:boolean})=>item.planning))
    }).catch(()=>{})
    return ()=>abort.abort()
  },[base])
  const [plan,setPlan]=useState<Proposal>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();return ()=>dialog.close()},[])
  async function submit(){
    if(busy)return
    setBusy(true)
    setError('')
    try{
      if(plan&&!plan.model){await onApply(plan,tokens,usd);return}
      const res=await authFetch(base+'/agents/team-plan',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({modelId:plan?.model||modelId,requirement:goal,tokenBudget:tokens,costBudgetUsd:usd,createMissing:!!plan,
          confirmation:plan?.confirmation,scenario:plan?.analysis.scenario})
      })
      const result=await res.json() as Proposal & {error?:string}
      if(!res.ok||!result.workflow)throw new Error(result.error||'规划失败，请重新生成')
      if(plan)await onApply(result,tokens,usd)
      else {setPlan(result);ref.current?.scrollTo(0,0)}
    }catch(e){setError(e instanceof Error?e.message:'无法完成规划')}
    finally{setBusy(false)}
  }
  const over=plan && (plan.estimate.tokens>tokens || plan.estimate.usd===null || plan.estimate.usd>usd)
  return <dialog ref={ref} aria-labelledby="plan-title" onCancel={e=>{e.preventDefault();if(!busy)onClose()}}
    className="m-auto max-h-[90dvh] w-[min(680px,94vw)] overflow-y-auto rounded-2xl bg-white text-slate-900 shadow-xl backdrop:bg-slate-950/40">
    <form onSubmit={e=>{e.preventDefault();void submit()}}>
      <header className="flex items-center justify-between border-b px-5 py-4 sm:px-8">
        <div><p className="text-xs text-slate-500">项目规划　 /　 {plan?'02　团队与预算':'01　项目需求'}</p>
        <h2 id="plan-title" className="mt-2 text-xl font-semibold">{plan?plan.workflow.name.split(' · ')[0]+'方案':'这次希望团队交付什么？'}</h2></div>
        <button type="button" className="am-button-secondary" disabled={busy} onClick={onClose}>关闭</button>
      </header>
      <div className="space-y-5 p-5 text-sm sm:p-8">
      {!plan?<fieldset disabled={busy} className="space-y-5">
        {models.length>0&&<label className="block font-medium">团队模型<select value={modelId} onChange={e=>setModelId(e.target.value)} className="am-input mt-2 block w-full"><option value="">使用服务端默认模型</option>{models.map(m=><option key={m.modelId} value={m.modelId}>{m.displayName}</option>)}</select></label>}
        <label className="block font-medium">目标与验收标准<textarea autoFocus required maxLength={20000} rows={5} value={goal} onChange={e=>setGoal(e.target.value)}
          placeholder="例如，开发一个在线商城，包含商品、购物车和订单。验收时要能从选购走到下单。" className="am-input mt-2 block w-full resize-y leading-6"/></label>
        <div className="grid grid-cols-2 gap-4">
          <label>费用上限（美元）<input type="number" required min={0.01} step={0.01} max={1000000} className="am-input mt-2 w-full" value={usd||''} onChange={e=>setUsd(Number(e.target.value))}/></label>
          <label>Token 上限<input type="number" required min={1} max={1000000000} className="am-input mt-2 w-full" value={tokens||''} onChange={e=>setTokens(Number(e.target.value))}/></label>
        </div>
        {import.meta.env.VITE_AUTH_MODE==='guest' && <p className="rounded-lg bg-teal-50 p-3 text-sm leading-6 text-teal-900">无需登录或填写密钥。金额仅作资源估算，不向访客收款。共享额度用完后暂停，不切换付费模型。项目仅绑定本浏览器，请及时下载交付文件。</p>}
        <p className="text-sm leading-6 text-slate-500">先预览分工和步骤。已接通模型时，生成方案会调用一次模型。确认前不会创建成员或启动工作流。</p>
      </fieldset>:<>
        <p className="whitespace-pre-wrap break-words leading-6">{plan.analysis.brief}</p>
        <p className="text-slate-600">{plan.analysis.mode==='rules'?'规则规划':'主 Agent 分析'} · {plan.roles.length} 位成员 · {plan.workflow.nodes.length} 个节点</p>
        <ul className="grid gap-x-6 sm:grid-cols-2">{plan.roles.map(r=><li key={r.role} className="flex justify-between gap-2 border-b py-2"><span>{r.name}</span><span className="text-slate-500">{r.agent?r.agent.name:plan.model?'待创建':'草稿'}</span></li>)}</ul>
        <ol className="space-y-2">{plan.workflow.nodes.map((n,i)=><li key={n.key} className="flex gap-3"><span className="w-5 text-right tabular-nums text-slate-400">{i+1}</span><span className={n.kind==='approval'?'font-semibold text-teal-800':''}>{n.name}</span>
          {n.parallelGroup&&<span className="text-slate-500">并行</span>}</li>)}</ol>
        <div className="border-t pt-4 leading-6"><strong>上限 ${usd} · {tokens.toLocaleString()} Token</strong>
          <p>预计 {plan.estimate.tokens.toLocaleString()} Token · {plan.estimate.usd===null?'暂无可用报价':'约 $'+plan.estimate.usd.toFixed(4)}</p>
          <p className="text-xs text-slate-500">按每次输入 2,000、输出 1,000 Token 粗估，不含返工和规划调用。</p></div>
        {over&&plan?.model&&<p role="alert" className="text-amber-800">{plan.estimate.usd===null?"缺少模型报价，暂不能确认团队。":"预计用量超过上限，请返回调整。"}</p>}
        <p className="rounded-lg bg-slate-100 p-3 leading-6">{!plan.model?'暂无已验证模型。可将流程载入画布，暂不创建成员或执行任务。':'使用 '+plan.model+'。确认将创建缺少的角色并选择团队。'+(!plan.executionEnabled?'自动执行已关闭。':'发布后可启动。')}</p>
      </>}
      {error&&<p role="alert" className="text-red-700">{error}</p>}
      </div>
      <footer className="sticky bottom-0 flex justify-end gap-3 border-t bg-white p-4 sm:px-8">
        {plan&&<button type="button" disabled={busy} className="am-button-secondary" onClick={()=>{setPlan(undefined);setError('')}}>修改需求</button>}
        <button disabled={busy||!goal.trim()||!!(over&&plan?.model)} className="am-button-primary">{busy?'正在处理…':!plan?'生成方案':plan.model?'确认团队与预算':'载入流程草稿'}</button>
      </footer>
    </form>
  </dialog>
}
