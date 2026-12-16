import { workflowEventType } from "../workflows/event-type";
import { descendantNodeKeys } from "../orchestration/recovery-api";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "../api";
import {
  calculateWorkflowProgress,
  evaluateWorkflowCondition,
  getWorkflowLevels,
  validateWorkflowGraph,
  type NodeStatus,
  type WorkflowGraph,
  type WorkflowNodeDefinition,
} from "../orchestration/software-development";

export type ProjectWorkflowParams = {
  workflowRunId: string;
};

type DecisionPayload = {
  decision: "approved" | "rejected" | "needs_changes";
  actorId?: string;
  rollbackTarget?: string;
  reason?: string;
  findings?: string[];
};

type NodeCompletionPayload = {
  artifactIds?: string[];
  summary?: string;
};

export class ProjectWorkflow extends WorkflowEntrypoint<Env, ProjectWorkflowParams> {
  private async loadGraph(runId: string): Promise<WorkflowGraph> {
    if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
    const row = await this.env.DB.prepare(
      `SELECT revision.graph_json AS graphJson
         FROM workflow_runs run
         JOIN workflow_revisions revision ON revision.id = run.workflow_revision_id
        WHERE run.id = ?1`,
    ).bind(runId).first<{ graphJson: string }>();
    if (!row) throw new Error(`Workflow run not found: ${runId}`);
    const graph = JSON.parse(row.graphJson) as WorkflowGraph;
    validateWorkflowGraph(graph);
    return graph;
  }

  private async updateNode(runId: string, nodeKey: string, status: string, progress = 0): Promise<number> {
    if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
    const now = new Date().toISOString();
    const updated = await this.env.DB.prepare(
      `UPDATE node_runs
          SET status = ?1, progress = ?2, version = version + 1, updated_at = ?3,
              completed_at = CASE WHEN ?1 = 'succeeded' THEN ?3 ELSE completed_at END,
              lease_owner = CASE WHEN ?1 = 'running' THEN lease_owner ELSE NULL END,
              lease_expires_at = CASE WHEN ?1 = 'running' THEN lease_expires_at ELSE NULL END
        WHERE workflow_run_id = ?4 AND node_key = ?5
          AND attempt = (SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id = ?4 AND node_key = ?5) RETURNING version`,
    ).bind(status, progress, now, runId, nodeKey).first<{version:number}>();
    if (!updated) throw new Error("Missing node: "+nodeKey);
    const nodes = await this.env.DB.prepare(
      `SELECT node_key AS nodeKey, status, progress FROM node_runs
        WHERE workflow_run_id = ?1
          AND attempt = (SELECT MAX(n2.attempt) FROM node_runs n2
            WHERE n2.workflow_run_id = node_runs.workflow_run_id AND n2.node_key = node_runs.node_key)`,
    ).bind(runId).all<{ nodeKey: string; status: NodeStatus; progress: number }>();
    const statuses = Object.fromEntries(nodes.results.map((node) => [node.nodeKey, node.status]));
    const nodeProgress = Object.fromEntries(nodes.results.map((node) => [node.nodeKey, node.progress]));
    const workflowProgress = calculateWorkflowProgress(await this.loadGraph(runId), statuses, nodeProgress);
    await this.env.DB.prepare(
      `UPDATE workflow_runs SET progress = ?1, updated_at = ?2 WHERE id = ?3`,
    ).bind(workflowProgress, now, runId).run();
    if (this.env.ProjectRoomAgent) {
      const run = await this.env.DB.prepare(
        `SELECT room_id AS roomId FROM workflow_runs WHERE id = ?1`,
      ).bind(runId).first<{ roomId: string | null }>();
      if (run?.roomId) {
        try {
          await this.env.ProjectRoomAgent.getByName(run.roomId).updateWorkflowProgress(
            runId,
            workflowProgress,
            { nodeKey, status, progress },
          );
        } catch (error) {
          // Realtime delivery is an optimization. A transient Durable Object failure
          // must not roll back or retry a workflow step whose D1 state is committed.
          console.warn("workflow_progress_broadcast_failed", {
            runId,
            roomId: run.roomId,
            message: error instanceof Error ? error.message : "unknown_error",
          });
        }
      }
    }
    return updated.version;
  }

  private async appendEvent(
    runId: string,
    eventType: string,
    payload: unknown,
    actorId = "project-workflow",
  ): Promise<void> {
    if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
    await this.env.DB.prepare(
      `INSERT INTO workflow_events
        (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
       SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, ?3, 'system', ?4, ?5, ?6
         FROM workflow_events WHERE workflow_run_id = ?2`,
    ).bind(
      crypto.randomUUID(),
      runId,
      eventType,
      actorId,
      JSON.stringify(payload),
      new Date().toISOString(),
    ).run();
  }

  private async waitForAgentNode(step: WorkflowStep, runId: string, nodeKey: string, suffix = "initial") {
    await step.do(`${nodeKey}-${suffix}-ready`, async () => {
      await this.updateNode(runId, nodeKey, "ready", 0);
      await this.appendEvent(runId, "node.ready", { nodeKey, suffix });
      return { nodeKey };
    });
    const event = await step.waitForEvent<NodeCompletionPayload>(`${nodeKey}-${suffix}-completed`, {
      type: workflowEventType(`node.completed:${nodeKey}:${suffix}`),
      timeout: "7 days",
    });
    await step.do(`${nodeKey}-${suffix}-commit`, async () => {
      await this.updateNode(runId, nodeKey, "succeeded", 100);
      await this.appendEvent(runId, "node.succeeded", { nodeKey, suffix, result: event.payload });
      return { nodeKey, completed: true };
    });
  }

  private async waitForApproval(
    step: WorkflowStep,
    runId: string,
    nodeKey: string,
    correctionNode: string,
    gate?: WorkflowNodeDefinition,
    cycle = 0,
  ) {
    for (let round = 1; round <= 5; round += 1) {
      const waiting = await step.do(`${nodeKey}-round-${round}-waiting`, async () => {
        const version = await this.updateNode(runId, nodeKey, "blocked", 0);
        await this.appendEvent(runId, "approval.requested", { nodeKey, round });
        return { nodeKey, round, version };
      });
      const event = await step.waitForEvent<DecisionPayload>(`${nodeKey}-round-${round}-decision`, {
        type: workflowEventType(`approval.decision:${nodeKey}:${waiting.version}`),
        timeout: "30 days",
      });
      await step.do(`${nodeKey}-round-${round}-audit`,async()=>{
        await this.env.DB!.prepare(`INSERT INTO approvals
          (id,workflow_run_id,node_run_id,requested_from,status,request_json,decision_json,requested_at,decided_at)
          SELECT ?1,workflow_run_id,id,?2,?3,?4,?5,updated_at,?6 FROM node_runs
          WHERE workflow_run_id=?7 AND node_key=?8 ORDER BY attempt DESC LIMIT 1
          ON CONFLICT(id) DO NOTHING`).bind(runId+":"+nodeKey+":"+cycle+":"+round,event.payload.actorId,event.payload.decision,
            JSON.stringify(waiting),JSON.stringify(event.payload),new Date().toISOString(),runId,nodeKey).run();
        return true;
      });
      if (event.payload.decision === "approved") {
        await step.do(`${nodeKey}-round-${round}-approved`, async () => {
          await this.updateNode(runId, nodeKey, "succeeded", 100);
          await this.appendEvent(runId, "approval.approved", { ...event.payload, round }, event.payload.actorId);
          return { approved: true };
        });
        return;
      }
      await step.do(`${nodeKey}-round-${round}-rejected`, async () => {
        if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
        await this.updateNode(runId, nodeKey, "rejected", 100);
        await this.appendEvent(runId, "approval.rejected", { ...event.payload, round }, event.payload.actorId);
        if (event.payload.rollbackTarget || round===5) return {rejected:true};
        const now = new Date().toISOString();
        await this.env.DB.prepare(
          `INSERT INTO node_runs
            (id, workflow_run_id, node_key, agent_revision_id, attempt, status, progress,
             input_json, output_json, error_json, version, created_at, updated_at)
           SELECT ?1, workflow_run_id, node_key, agent_revision_id, attempt + 1,
                  'pending', 0, json_set(COALESCE(input_json,'{}'),'$.feedback',json(?5)), NULL, NULL, 0, ?2, ?2
             FROM node_runs WHERE workflow_run_id = ?3 AND node_key = ?4
             ORDER BY attempt DESC LIMIT 1`,
        ).bind(crypto.randomUUID(), now, runId, correctionNode, JSON.stringify(event.payload)).run();
        return { rejected: true };
      });
      if (event.payload.rollbackTarget) return event.payload;
      if (round===5) break;
      await this.waitForAgentNode(step, runId, correctionNode, `approval-rework-${cycle}-${round}`);
      if (gate) {
        const limit = gate.maxReviewRounds ?? 5;
        await this.runReview(step,runId,gate.key,correctionNode,limit,cycle*100+round*limit);
      }
    }
    throw new Error(`${nodeKey} exceeded five approval revisions`);
  }

  private async runReview(
    step: WorkflowStep,
    runId: string,
    reviewNode: string,
    correctionNode: string,
    maxRounds = 5,
    offset = 0,
  ) {
    for (let round = offset + 1; round <= maxRounds + offset; round += 1) {
      await step.do(`${reviewNode}-round-${round}-ready`, async () => {
        await this.updateNode(runId, reviewNode, "reviewing", Math.round(((round - offset - 1) / maxRounds) * 100));
        await this.appendEvent(runId, "review.requested", { nodeKey: reviewNode, round });
        return { round };
      });
      const event = await step.waitForEvent<DecisionPayload>(`${reviewNode}-round-${round}-result`, {
        type: workflowEventType(`review.result:${reviewNode}:${round}`),
        timeout: "7 days",
      });
      await step.do(`${reviewNode}-round-${round}-record`, async () => {
        if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
        const node = await this.env.DB.prepare(
          `SELECT id FROM node_runs WHERE workflow_run_id = ?1 AND node_key = ?2 ORDER BY attempt DESC LIMIT 1`,
        ).bind(runId, reviewNode).first<{ id: string }>();
        if (!node) throw new Error(`Missing node run: ${reviewNode}`);
        await this.env.DB.prepare(
          `INSERT INTO review_results
            (id, node_run_id, reviewer_agent_revision_id, round_no, verdict, findings_json, created_at)
           VALUES (?1, ?2, (SELECT agent_revision_id FROM node_runs WHERE id=?2), ?3, ?4, ?5, ?6)
           ON CONFLICT(node_run_id, round_no) DO NOTHING`,
        ).bind(
          `${node.id}:${round}`,
          node.id,
          round,
          event.payload.decision,
          JSON.stringify({ reason: event.payload.reason, findings: event.payload.findings ?? [] }),
          new Date().toISOString(),
        ).run();
        await this.env.DB.prepare("UPDATE node_runs SET output_json=?1, error_json=NULL WHERE id=?2")
          .bind(JSON.stringify(event.payload),node.id).run();
        return { recorded: true };
      });
      if (event.payload.decision === "approved") {
        await step.do(`${reviewNode}-approved${offset ? "-"+offset : ""}`, async () => {
          await this.updateNode(runId, reviewNode, "succeeded", 100);
          return { approved: true };
        });
        return;
      }
      if (round >= maxRounds + offset) break;
      await step.do(`${reviewNode}-round-${round}-return`,async()=>this.updateNode(runId,reviewNode,"rejected",0));
      await step.do(`${correctionNode}-rework-${round}-attempt`, async () => {
        if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
        const now = new Date().toISOString();
        await this.env.DB.prepare(
          `INSERT INTO node_runs
            (id, workflow_run_id, node_key, agent_revision_id, attempt, status, progress,
             input_json, output_json, error_json, version, created_at, updated_at)
           SELECT ?1, workflow_run_id, node_key, agent_revision_id, attempt + 1,
                  'pending', 0, json_set(COALESCE(input_json,'{}'),'$.feedback',json(?5)), NULL, NULL, 0, ?2, ?2
             FROM node_runs WHERE workflow_run_id = ?3 AND node_key = ?4
             ORDER BY attempt DESC LIMIT 1`,
        ).bind(crypto.randomUUID(), now, runId, correctionNode, JSON.stringify(event.payload)).run();
        await this.appendEvent(runId, "node.rolled_back", {
          from: reviewNode,
          to: correctionNode,
          reviewRound: round,
        });
        return { attemptCreated: true };
      });
      await this.waitForAgentNode(step, runId, correctionNode, `rework-${round}`);
    }

    const blocked = await step.do(`${reviewNode}-max-rounds${offset ? "-"+offset : ""}`, async () => {
      const version = await this.updateNode(runId, reviewNode, "blocked", 100);
      await this.appendEvent(runId, "review.max_rounds_reached", { nodeKey: reviewNode, rounds: maxRounds });
      return { blocked: true, version };
    });
    const override = await step.waitForEvent<DecisionPayload>(`${reviewNode}-owner-override${offset ? "-"+offset : ""}`, {
      type: workflowEventType(`review.owner-decision:${reviewNode}:${blocked.version}`),
      timeout: "30 days",
    });
    if (override.payload.decision !== "approved") throw new Error(`${reviewNode} stopped after ${maxRounds} rounds`);
    await step.do(`${reviewNode}-owner-approved${offset ? "-"+offset : ""}`, async () => {
      await this.updateNode(runId, reviewNode, "succeeded", 100);
      await this.appendEvent(runId, "review.owner_override", override.payload, override.payload.actorId);
      return { approved: true };
    });
  }

  private async executeNode(
    step: WorkflowStep,
    runId: string,
    node: WorkflowNodeDefinition,
    graph: WorkflowGraph,
    cycle = 0,
  ): Promise<DecisionPayload | undefined> {
    const alreadySucceeded = await step.do(`${node.key}-resume-state`, async () => {
      if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
      const current = await this.env.DB.prepare(
        `SELECT status FROM node_runs
          WHERE workflow_run_id = ?1 AND node_key = ?2
          ORDER BY attempt DESC LIMIT 1`,
      ).bind(runId, node.key).first<{ status: string }>();
      return current?.status === "succeeded";
    });
    if (alreadySucceeded) return;
    if (node.condition) {
      const matched = await step.do(`${node.key}-condition-check`, async () => {
        if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
        const source = await this.env.DB.prepare(
          `SELECT output_json AS outputJson FROM node_runs
            WHERE workflow_run_id = ?1 AND node_key = ?2
            ORDER BY attempt DESC LIMIT 1`,
        ).bind(runId, node.condition!.sourceNodeKey).first<{ outputJson: string | null }>();
        const output = source?.outputJson ? JSON.parse(source.outputJson) as unknown : undefined;
        return evaluateWorkflowCondition(node.condition!, output);
      });
      if (!matched) {
        await step.do(`${node.key}-condition-skip`, async () => {
          if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
          await this.env.DB.prepare(
            `UPDATE node_runs SET output_json = ?1
              WHERE workflow_run_id = ?2 AND node_key = ?3
                AND attempt = (SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id = ?2 AND node_key = ?3)`,
          ).bind(JSON.stringify({ skipped: true, reason: "condition_not_matched", condition: node.condition }), runId, node.key).run();
          await this.updateNode(runId, node.key, "succeeded", 100);
          await this.appendEvent(runId, "node.skipped", { nodeKey: node.key, condition: node.condition });
          return { skipped: true };
        });
        return;
      }
    }
    const order = getWorkflowLevels(graph).flat().map((item) => item.key);
    const correctionNode = [...node.rollbackTargets]
      .sort((left, right) => order.indexOf(right) - order.indexOf(left))[0];
    if (node.kind === "approval") {
      const gate = graph.nodes.find(n=>node.dependencies.includes(n.key) && n.kind==="review" &&
        n.dependencies.length===1 && n.dependencies[0]===correctionNode);
      return this.waitForApproval(step, runId, node.key, correctionNode, gate,cycle);
    }
    if (node.kind === "review") {
      await this.runReview(step, runId, node.key, correctionNode, node.maxReviewRounds ?? 5,cycle*100);
      return;
    }
    if (node.key === "delivery" && node.dependencies.includes("integration") && node.dependencies.includes("owner_acceptance")) {
      await step.do("deliver-accepted-integration", async () => {
        const result = await this.env.DB!.prepare(`UPDATE node_runs SET output_json = (
          SELECT output_json FROM node_runs WHERE workflow_run_id=?1 AND node_key='integration'
          AND status='succeeded' AND attempt=(SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id=?1 AND node_key='integration'))
          WHERE workflow_run_id=?1 AND node_key='delivery' AND status='pending'
          AND attempt=(SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id=?1 AND node_key='delivery')
          AND EXISTS (SELECT 1 FROM node_runs WHERE workflow_run_id=?1 AND node_key='owner_acceptance' AND status='succeeded'
            AND attempt=(SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id=?1 AND node_key='owner_acceptance'))
          RETURNING output_json AS output`).bind(runId).first<{output:string}>();
        if (!result?.output) throw new Error("Missing accepted integration");
        return true;
      });
      await step.do("confirm-delivery", async () => this.updateNode(runId, node.key, "succeeded", 100));
      return;
    }
    await this.waitForAgentNode(step, runId, node.key,cycle ? "revision-"+cycle : "initial");
  }

  async run(event: Readonly<WorkflowEvent<ProjectWorkflowParams>>, step: WorkflowStep): Promise<unknown> {
    const runId = event.payload.workflowRunId;
    const graph = await step.do("workflow-load-graph", async () => this.loadGraph(runId));
    await step.do("workflow-start", async () => {
      if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
      await this.env.DB.prepare(
        `UPDATE workflow_runs SET status = 'running', started_at = ?1, updated_at = ?1 WHERE id = ?2`,
      ).bind(new Date().toISOString(), runId).run();
      await this.appendEvent(runId, "workflow.started", {});
      return { runId };
    });

    try {
      for (let cycle=0; cycle<=3; cycle++) {
        // Replay must never reuse a prior cycle's durable steps, signals or approval versions.
        const scoped = cycle===0 ? step : {
          do: (name:string, fn:()=>Promise<unknown>)=>step.do("cycle-"+cycle+"-"+name,fn as never),
          waitForEvent: (name:string, options:never)=>step.waitForEvent("cycle-"+cycle+"-"+name,options),
        } as unknown as WorkflowStep;
        let rollback: DecisionPayload | undefined;
        for (const level of getWorkflowLevels(graph)) {
          const results=await Promise.all(level.map(node=>this.executeNode(scoped,runId,node,graph,cycle)));
          rollback=results.find(result=>result?.rollbackTarget);
          if (rollback) break;
        }
        const target=rollback?.rollbackTarget;
        if (!target) break;
        if (cycle>=3) throw new Error("workflow_revision_limit");
        if (!graph.nodes.some(n=>n.key===target && ["task","merge"].includes(n.kind))) throw new Error("Invalid correction target");
        const affected=[...descendantNodeKeys(graph,target)];
        if (!affected.includes("owner_acceptance")) throw new Error("Not an acceptance dependency");
        await scoped.do("invalidate-descendants",async()=>{
          const now=new Date().toISOString();
          await this.env.DB!.batch(affected.map(key=>this.env.DB!.prepare(
            `INSERT INTO node_runs(id,workflow_run_id,node_key,agent_revision_id,attempt,status,progress,input_json,version,created_at,updated_at)
             SELECT ?1,workflow_run_id,node_key,agent_revision_id,attempt+1,'pending',0,
               CASE WHEN node_key=?2 THEN json_set(input_json,'$.feedback',json(?3)) ELSE json_remove(input_json,'$.feedback') END,
               ?4,?5,?5 FROM node_runs WHERE workflow_run_id=?6 AND node_key=?7 ORDER BY attempt DESC LIMIT 1
             ON CONFLICT(id) DO NOTHING`).bind(runId+":cycle:"+cycle+":"+key,target,JSON.stringify(rollback),(cycle+1)*1000,now,runId,key)));
          await this.appendEvent(runId,"workflow.invalidated",{target,affected,cycle},rollback?.actorId);
          return true;
        });
      }

      await step.do("workflow-complete", async () => {
        if (!this.env.DB) throw new Error("D1 binding DB is required for ProjectWorkflow");
        const now = new Date().toISOString();
        await this.env.DB.prepare(
          `UPDATE workflow_runs SET status = 'succeeded', progress = 100,
            completed_at = ?1, updated_at = ?1 WHERE id = ?2`,
        ).bind(now, runId).run();
        await this.appendEvent(runId, "workflow.succeeded", {});
        return { runId, status: "succeeded" };
      });
      return { runId, status: "succeeded" };
    } catch (error) {
      await step.do("workflow-failed", async () => {
        if (!this.env.DB) return { failed: true };
        const now = new Date().toISOString();
        await this.env.DB.prepare(
          `UPDATE workflow_runs SET status = 'failed', completed_at = ?1, updated_at = ?1 WHERE id = ?2`,
        ).bind(now, runId).run();
        await this.appendEvent(runId, "workflow.failed", {
          message: error instanceof Error ? error.message : "Workflow failed",
        });
        return { failed: true };
      });
      throw error;
    }
  }
}
