import {readFileSync,readdirSync} from "node:fs";
import {createWorkflowRun, sendWorkflowEvent} from "../rooms/api";
import {planAgentTeam} from "../orchestration/team-plan";
import {runAutomaticExecutions} from "../orchestration/automatic-executor";
import {ProjectWorkflow} from "./project-workflow";
import type {Env} from "../api";
import type {UserAuthContext} from "../auth";

test.each([["",13],["frontend",18],["technical_design",24],["prd",26]] as const)("rollback %s: anonymous owner: plan, budget, execution, review, approvals, metered four-file delivery",async(target,count)=>{
  const {DatabaseSync}=process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db=new DatabaseSync(":memory:");
  try {
    for(const name of readdirSync("migrations").filter(n=>n.endsWith(".sql")).sort()) db.exec(readFileSync("migrations/"+name,"utf8"));
    db.exec("INSERT INTO organizations VALUES('org','guest','t'); INSERT INTO users VALUES('owner','sub','guest','t'); INSERT INTO organization_members VALUES('org','owner','owner','t'); INSERT INTO projects VALUES ('p','org','test','active',NULL,'t','t'); INSERT INTO project_rooms VALUES ('room','p','test',NULL,NULL,'t','t')");
    const DB={prepare(sql:string){
      const stmt=db.prepare(sql);
      return {bind(...values:string[]){
        const params=Object.fromEntries(values.map((v,i)=>["?"+(i+1),v]));
        return {first:()=>stmt.get(params),all:()=>({results:stmt.all(params)}),run:()=>({meta:stmt.run(params)})};
      }};
    },batch:(stmts:{run:()=>unknown}[])=>stmts.map(s=>s.run())};
    const sent=new Map<string,{payload:unknown}>();
    const files={"index.html":"<html>test</html>","server.mjs":"export {}","test.mjs":"import 'node:test'","README.md":"test"};
    const env={DB,AUTH_MODE:"guest",GATEWAY_BOOTSTRAP_KEY:"test-gateway-secret",VERIFIED_TEXT_MODELS:"cf-llama-31-fast",
      AUTO_AGENT_ALLOWED_PROVIDERS:"cloudflare",AUTO_AGENT_EXECUTION:"enabled",AUTO_CHAT_ALLOWED_MODELS:"cf-llama-31-fast",
      PROJECT_WORKFLOW:{create:()=>{},get:()=>({sendEvent:(e:{type:string;payload:unknown})=>sent.set(e.type,e)})},
      AI:{run:async (_:string,input:{messages:{content:string}[]})=>{
        const message=input.messages.at(-1)!.content;
        const response=message.startsWith("执行第") ? JSON.stringify({decision:"approved",reason:"ok",findings:[]})
          :message.startsWith("执行节点 integration") ? JSON.stringify(files) : "软件开发";
        return {response,usage:{prompt_tokens:100,completion_tokens:30}};
      }}} as unknown as Env;
    const auth={userId:"owner",organizationId:"org",organizationRole:"owner"} as UserAuthContext;
    const post=(body:unknown)=>new Request("https://test",{method:"POST",body:JSON.stringify(body)});
    const goal={requirement:"软件开发",tokenBudget:100000,costBudgetUsd:1};
    const preview=await (await planAgentTeam(post(goal),env,auth)).json<{confirmation:string}>();
    const team=await (await planAgentTeam(post({...goal,confirmation:preview.confirmation,createMissing:true,scenario:"software"}),env,auth)).json<{agentIds:string[];workflow:unknown}>();
    expect(team.agentIds).toHaveLength(8);
    team.agentIds.forEach((id,i)=>db.prepare("INSERT INTO room_agent_assignments(room_id,agent_id,workflow_order,active,joined_at) VALUES ('room',?,?,1,'t')").run(id,i));
    db.exec("INSERT INTO workflow_definitions(id,project_id,name,current_revision_id,created_by,created_at,updated_at) VALUES('wf','p','software','rev','owner','t','t')");
    db.prepare("INSERT INTO workflow_revisions VALUES ('rev','wf',1,?,'owner','t')").run(JSON.stringify(team.workflow));
    const run=await (await createWorkflowRun(post({...goal,workflowRevisionId:"rev"}),env,auth,"room")).json<{id:string}>();
    expect(run.id).toBeTruthy();
    let drain=Promise.resolve();
    const step={do:async(_:string,fn:()=>unknown)=>fn(),waitForEvent:async(_:string,{type}:{type:string})=>{
      expect(type).toMatch(/^[a-zA-Z0-9_-]{1,100}$/);
      const [action,key,version]=Buffer.from(type.slice(1),"base64url").toString().split(":");
      if(action==="approval.decision"){
        expect(db.prepare("SELECT active_since FROM workflow_runs").get()?.active_since).toBeNull();
        const node=db.prepare("SELECT id FROM node_runs WHERE node_key=? ORDER BY attempt DESC LIMIT 1").get(key);
        if(key==="owner_acceptance" && !target) {
          db.exec("SAVEPOINT rounds");
          for(let i=0;i<3;i++)db.prepare("INSERT INTO workflow_events SELECT ?,?,MAX(sequence_no)+1,'workflow.invalidated','system','test','{}','t' FROM workflow_events").run("round"+i,run.id);
          const capped=await sendWorkflowEvent(post({type:action+":"+key,payload:{decision:"rejected",rollbackTarget:"prd",reason:"again",nodeRunId:node?.id,version:Number(version)}}),env,{kind:"user",auth},run.id);
          expect(capped.status).toBe(409);
          db.exec("ROLLBACK TO rounds; RELEASE rounds");
        }
        const reject=target && key==="owner_acceptance" && Number(version)<1000;
        const res=await sendWorkflowEvent(post({type:action+":"+key,payload:{decision:reject?"rejected":"approved",reason:"update",rollbackTarget:reject?target:undefined,nodeRunId:node?.id,version:Number(version)}}),env,{kind:"user",auth},run.id);
        expect(res.status).toBe(202);
      } else {
        drain=drain.then(async()=>{
          for(let i=0;i<5&&!sent.has(type);i++){
            const result=await runAutomaticExecutions(env);
            if(result.failed) throw Error(JSON.stringify(db.prepare("SELECT error_message FROM agent_execution_attempts WHERE status='failed'").all()));
            if(!result.scanned) break;
          }
        });
        await drain;
      }
      expect([...sent.keys()]).toContain(type);
      return sent.get(type);
    }};
    await new ProjectWorkflow({} as never,env).run({payload:{workflowRunId:run.id}} as never,step as never);
    expect(JSON.parse(String(db.prepare("SELECT output_json AS data FROM node_runs WHERE node_key='delivery' ORDER BY attempt DESC LIMIT 1").get()?.data)).files).toEqual(files);
    expect(db.prepare("SELECT count(*) AS n FROM gateway_usage_events WHERE workflow_run_id IS NOT NULL").get()?.n).toBe(count);
    expect(db.prepare("SELECT COUNT(*) n FROM node_runs WHERE node_key='backend'").get()?.n).toBe(target==="technical_design"||target==="prd"?2:1);
    expect(db.prepare("SELECT COUNT(*) n FROM node_runs WHERE node_key='delivery' AND output_json IS NOT NULL").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM gateway_budget_reservations").get()?.n).toBe(0);
  } finally {db.close();}
});
