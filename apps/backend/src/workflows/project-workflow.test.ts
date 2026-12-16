import { sendWorkflowEvent } from "../rooms/api";
import { readFileSync } from "node:fs";
import { buildPlan } from "../orchestration/planner";
import { ProjectWorkflow } from "./project-workflow";

// Exercise real orchestration SQL; replace only Cloudflare bindings and external actors.
test("PRD rejection, branch rework, three-way join and unchanged delivery", async () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    const graph = buildPlan("软件开发");
    db.exec(readFileSync("migrations/0001_orchestration_foundation.sql","utf8"));
    db.exec(readFileSync("migrations/0010_workflow_controls.sql","utf8"));
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("INSERT INTO projects VALUES ('p','org','test','active',NULL,'t','t'); INSERT INTO project_rooms VALUES ('room','p','test',NULL,NULL,'t','t'); INSERT INTO organization_members VALUES ('org','owner','owner','t'),('org','viewer','viewer','t')");
    db.prepare("INSERT INTO workflow_revisions VALUES ('rev','wf',1,?,NULL,'t')").run(JSON.stringify(graph));
    db.exec("INSERT INTO workflow_runs(id,workflow_revision_id,status,created_at,updated_at) VALUES ('r','rev','queued','t','t')");
    for(const node of graph.nodes) db.prepare("INSERT INTO node_runs(id,workflow_run_id,node_key,status,created_at,updated_at) VALUES (?,'r',?,'pending','t','t')").run(node.key,node.key);
    const DB = {prepare(sql:string) {
      const stmt=db.prepare(sql);
      return {bind(...args: string[]) {
        const params=Object.fromEntries(args.map((value,i)=>["?"+(i+1),value]));
        return {first:()=>stmt.get(params),all:()=>({results:stmt.all(params)}),run:()=>({meta:stmt.run(params)})};
      }};
    }};
    db.exec("UPDATE workflow_runs SET room_id='room'");
    const seen = new Set<string>();
    const engine = new ProjectWorkflow({} as never,{DB} as never);
    const step = {
      do: async (_:string, fn:()=>unknown)=>fn(),
      waitForEvent: async (_:string,{type:wire}:{type:string})=>{
        const type=Buffer.from(wire.slice(1),"base64url").toString();
        expect(seen.has(type)).toBe(false);
        seen.add(type);
        const [action,key]=type.split(":");
        if(action==="node.completed"){
          if(key==="integration") expect(db.prepare("SELECT COUNT(*) n FROM node_runs WHERE node_key IN ('frontend_review','backend_review','ui_review') AND status='succeeded'").get()?.n).toBe(3);
          db.prepare("UPDATE node_runs SET output_json=? WHERE node_key=? AND status='ready'").run(JSON.stringify({key}),key);
          return {payload:{}};
        }
        const reject = type==="review.result:frontend_review:1" || (key==="prd_approval" && ![...seen].some(x=>x.includes("approval-rework")));
        if (action==="approval.decision") {
          const sent: {type:string;payload:unknown}[]=[];
          const env={DB,AUTH_MODE:"oidc",PROJECT_WORKFLOW:{get:()=>({sendEvent:(event:typeof sent[number])=>sent.push(event)})}};
          const submit=(userId:string,version=Number(type.split(":")[2]))=>sendWorkflowEvent(
            new Request("https://test/events",{method:"POST",body:JSON.stringify({type:action+":"+key,
              payload:{decision:reject?"rejected":"approved",nodeRunId:key,version,reason:"test"}})}),
            env as never,{kind:"user",auth:{userId,organizationId:"org"} as never},"r");
          expect((await submit("viewer")).status).toBe(403);
          expect((await submit("owner",0)).status).toBe(409);
          const responses=await Promise.all([submit("owner"),submit("owner")]);
          expect(responses.map(r=>r.status).sort()).toEqual([202,409]);
          expect(sent.map(e=>e.type)).toEqual([wire]);
          return sent[0];
        }
        return {payload:{actorId:"test",decision:reject?"rejected":"approved",reason:"test"}};
      },
    };
    await engine.run({payload:{workflowRunId:"r"}} as never,step as never);
    expect(db.prepare("SELECT COUNT(*) n FROM approvals").get()?.n).toBe(4);
    expect(db.prepare("SELECT MAX(attempt) n FROM node_runs WHERE node_key='backend'").get()?.n).toBe(1);
    expect(db.prepare("SELECT MAX(attempt) n FROM node_runs WHERE node_key='frontend'").get()?.n).toBe(2);
    expect(db.prepare("SELECT output_json FROM node_runs WHERE node_key='delivery'").get()?.output_json).toBe('{"key":"integration"}');
    expect(db.prepare("SELECT progress FROM workflow_runs").get()?.progress).toBe(100);
  } finally { db.close(); }
});
