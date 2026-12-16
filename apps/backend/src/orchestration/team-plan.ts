import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { createAgent, listAgents } from "../data/agents";
import { enabled } from "../lib/ai/availability";
import { MODEL_LIST } from "../data/list";
import { handleGateway } from "../gateway";
import { buildPlan, classify, roles, type Scenario } from "./planner";
import { getModelPrice, estimateCostMicrousd, microusdToUsd } from "../billing/pricing";

async function interpret(goal:string, model:string, env:Env) {
  const fallback = {scenario:classify(goal), brief:goal, mode:"rules"};
  if (!model || !env.GATEWAY_BOOTSTRAP_KEY) return fallback;
  try {
    const result = await handleGateway(new Request("https://internal/v1/chat/completions",{
      method:"POST", headers:{authorization:"Bearer "+env.GATEWAY_BOOTSTRAP_KEY,"content-type":"application/json"},
      body:JSON.stringify({model,max_tokens:400,messages:[
        {role:"system",content:"只输出 JSON，scenario 取 software、education、writing、research 之一，brief 用中文概括目标、交付物、验收标准和待确认问题，不虚构。"},
        {role:"user",content:goal}
      ]})
    }),env,"/v1/chat/completions");
    const data = await result.json<{choices?:{message:{content:string}}[]}>();
    const parsed = JSON.parse(data.choices?.[0]?.message.content ?? "");
    if (["software","education","writing","research"].includes(parsed.scenario) &&
      typeof parsed.brief==="string" && parsed.brief.trim()) {
      return {scenario:parsed.scenario as Scenario,brief:parsed.brief.slice(0,1200),mode:"model"};
    }
  } catch { /* A planning outage must not prevent a draft. */ }
  return fallback;
}

export async function planAgentTeam(request:Request, env:Env, auth:UserAuthContext):Promise<Response>{
  const body = await request.json<Record<string,unknown>>().catch(()=>null);
  const goal = typeof body?.requirement==="string"?body.requirement.trim():"";
  const tokens=Number(body?.tokenBudget??100000), usd=Number(body?.costBudgetUsd??10);
  const fail=(error:string,status=400)=>Response.json({error},{status});
  if (!goal || goal.length>20000 || !Number.isInteger(tokens) || tokens<1 || tokens>1e9 ||
      !Number.isFinite(usd) || usd<0.01 || usd>1e6) return fail("请检查需求、Token 和费用上限");
  const commit=body?.createMissing===true;
  const available = (env.VERIFIED_TEXT_MODELS??"").split(",").map(x=>x.trim()).filter(id=>
    MODEL_LIST.some(m=>m.modelId===id && enabled(env,id) &&
      env.AUTO_AGENT_ALLOWED_PROVIDERS?.split(",").map(x=>x.trim()).includes(m.provider) &&
      (!env.AUTO_CHAT_ALLOWED_MODELS || env.AUTO_CHAT_ALLOWED_MODELS.split(",").map(x=>x.trim()).includes(id))));
  const model = typeof body?.modelId==="string" && body.modelId ? body.modelId : available[0]??"";
  if(model && !available.includes(model)) return fail("所选模型未启用，请刷新后重新选择",409);
  const scenario=body?.scenario;
  if (commit && auth.organizationRole==="viewer") return fail("无权组队",403);
  if (commit && !model) return fail("暂无可执行模型，可先编辑草稿",409);
  const analysis = commit && typeof scenario==="string" && ["software","education","writing","research"].includes(scenario)
    ? {scenario:scenario as Scenario,mode:"confirmed",brief:goal}
    : await interpret(goal,model,env);
  let workflow;
  try { workflow=buildPlan(goal,analysis.scenario); } catch {return fail("请至少选择一项交付内容");}
  if (env.AUTO_AGENT_EXECUTION === "enabled") workflow=buildPlan("软件开发","software");
  const keys=[...new Set(workflow.nodes.map(n=>n.agentRole).filter(r=>r!=="owner"))] as (keyof typeof roles)[];
  const existing=await listAgents(env,{organizationId:auth.organizationId});
  const proposed=keys.map(role=>({role,name:roles[role],agent:existing.find(a=>a.modelId===model && a.systemPrompt.startsWith("角色标识："+role+"\n"))??null,created:false}));
  const calls=workflow.nodes.filter(n=>n.kind!=="approval" && !(n.key==="delivery" && n.dependencies.includes("integration"))).length;
  const price=model?getModelPrice(model,env):null;
  const estimate={tokens:calls*3000,usd:price?microusdToUsd(estimateCostMicrousd(price,calls*2000,calls*1000)):null};
  const signature=JSON.stringify([goal,tokens,usd,model,workflow,estimate,proposed.map(p=>p.agent?.id)]);
  const confirmation=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(signature)))).join("-");
  if(commit && body?.confirmation!==confirmation) return fail("团队或预算已变化，请重新预览",409);
  if (commit && (estimate.usd===null || estimate.tokens>tokens || estimate.usd>usd)) return fail("报价缺失或预计用量超过预算，请重新规划",422);
  if(commit) for(const item of proposed){
    if(item.agent) continue;
    item.agent=await createAgent({modelId:model,name:item.name+" Agent",temperature:0.2,
      systemPrompt:"角色标识："+item.role+"\n你是"+item.name+"。基于已批准的输入执行当前节点，列出交付内容及验收依据，禁止虚构执行结果。"},
      env,{organizationId:auth.organizationId,userId:auth.userId});
    item.created=true;
  }
  const agentIds=proposed.flatMap(p=>p.agent?[p.agent.id]:[]);
  return Response.json({executionEnabled:env.AUTO_AGENT_EXECUTION==="enabled",requirement:goal,workflow,analysis,confirmation,model,roles:proposed,agentIds,
    estimate,
    summary:{childAgentCount:keys.length,createdCount:proposed.filter(p=>p.created).length,
      reusedCount:proposed.filter(p=>p.agent&&!p.created).length,categories:[...new Set(proposed.map(p=>p.agent?.category).filter(Boolean))]}},
    {status:commit?201:200});
}
