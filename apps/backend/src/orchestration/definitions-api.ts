import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { validateWorkflowGraph, type WorkflowGraph } from "./software-development";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function bodyGraph(request: Request): Promise<WorkflowGraph> {
  const body = await request.json() as { workflow?: WorkflowGraph };
  const graph = body.workflow;
  validateWorkflowGraph(graph as WorkflowGraph);
  return graph as WorkflowGraph;
}

async function definitionAccess(env: Env, auth: UserAuthContext, workflowId: string) {
  if (!env.DB) return null;
  return env.DB.prepare(
    `SELECT definition.id, definition.project_id AS projectId, definition.name,
            definition.current_revision_id AS currentRevisionId,
            definition.draft_graph_json AS draftGraphJson,
            definition.draft_version AS draftVersion,
            definition.published_version AS publishedVersion,
            definition.published_draft_version AS publishedDraftVersion,
            definition.updated_at AS updatedAt
       FROM workflow_definitions definition
       JOIN projects project ON project.id = definition.project_id
      WHERE definition.id = ?1 AND project.organization_id = ?2`,
  ).bind(workflowId, auth.organizationId).first<{
    id: string; projectId: string; name: string; currentRevisionId: string | null;
    draftGraphJson: string | null; draftVersion: number; publishedVersion: number; publishedDraftVersion: number; updatedAt: string;
  }>();
}

export async function listWorkflowDefinitions(
  env: Env,
  auth: UserAuthContext,
  projectId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  const project = await env.DB.prepare(
    `SELECT id FROM projects WHERE id = ?1 AND organization_id = ?2`,
  ).bind(projectId, auth.organizationId).first();
  if (!project) return json({ error: "Project not found" }, 404);
  const rows = await env.DB.prepare(
    `SELECT id, name, current_revision_id AS currentRevisionId, draft_graph_json AS draftGraphJson,
            draft_version AS draftVersion, published_version AS publishedVersion,
            published_draft_version AS publishedDraftVersion,
            updated_at AS updatedAt
       FROM workflow_definitions
      WHERE project_id = ?1 AND draft_graph_json IS NOT NULL ORDER BY updated_at DESC`,
  ).bind(projectId).all<{
    id: string; name: string; currentRevisionId: string | null;
    draftGraphJson: string; draftVersion: number; publishedVersion: number; publishedDraftVersion: number; updatedAt: string;
  }>();
  return json({ items: rows.results.map(({ draftGraphJson, ...row }) => ({
    ...row,
    workflow: JSON.parse(draftGraphJson) as WorkflowGraph,
  })) });
}

export async function createWorkflowDefinition(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  projectId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole === "viewer") return json({ error: "Viewer role cannot create workflows" }, 403);
  const project = await env.DB.prepare(
    `SELECT id FROM projects WHERE id = ?1 AND organization_id = ?2`,
  ).bind(projectId, auth.organizationId).first();
  if (!project) return json({ error: "Project not found" }, 404);
  let graph: WorkflowGraph;
  try { graph = await bodyGraph(request); } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Invalid workflow graph" }, 400);
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO workflow_definitions
      (id, project_id, name, current_revision_id, created_by, created_at, updated_at,
       draft_graph_json, draft_version, published_version, published_draft_version)
     VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?5, ?6, 1, 0, 0)`,
  ).bind(id, projectId, graph.name.trim(), auth.userId, now, JSON.stringify(graph)).run();
  return json({ id, name: graph.name.trim(), draftVersion: 1, publishedVersion: 0, currentRevisionId: null, workflow: graph }, 201);
}

export async function updateWorkflowDraft(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  workflowId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole === "viewer") return json({ error: "Viewer role cannot edit workflows" }, 403);
  const definition = await definitionAccess(env, auth, workflowId);
  if (!definition) return json({ error: "Workflow not found" }, 404);
  let graph: WorkflowGraph;
  try { graph = await bodyGraph(request); } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Invalid workflow graph" }, 400);
  }
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE workflow_definitions
        SET name = ?1, draft_graph_json = ?2, draft_version = draft_version + 1, updated_at = ?3
      WHERE id = ?4`,
  ).bind(graph.name.trim(), JSON.stringify(graph), now, workflowId).run();
  return json({
    id: workflowId,
    name: graph.name.trim(),
    draftVersion: Number(definition.draftVersion) + 1,
    publishedVersion: Number(definition.publishedVersion),
    publishedDraftVersion: Number(definition.publishedDraftVersion),
    currentRevisionId: definition.currentRevisionId,
    workflow: graph,
  });
}

export async function publishWorkflowDefinition(
  env: Env,
  auth: UserAuthContext,
  workflowId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole === "viewer") return json({ error: "Viewer role cannot publish workflows" }, 403);
  const definition = await definitionAccess(env, auth, workflowId);
  if (!definition) return json({ error: "Workflow not found" }, 404);
  if (!definition.draftGraphJson) return json({ error: "Workflow has no draft to publish" }, 409);
  const graph = JSON.parse(definition.draftGraphJson) as WorkflowGraph;
  try { validateWorkflowGraph(graph); } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Invalid workflow graph" }, 400);
  }
  const revisionId = crypto.randomUUID();
  const revisionNo = Number(definition.publishedVersion) + 1;
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO workflow_revisions
        (id, workflow_id, revision_no, graph_json, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    ).bind(revisionId, workflowId, revisionNo, JSON.stringify({ ...graph, version: revisionNo }), auth.userId, now),
    env.DB.prepare(
      `UPDATE workflow_definitions
          SET current_revision_id = ?1, published_version = ?2,
              published_draft_version = draft_version, updated_at = ?3
        WHERE id = ?4`,
    ).bind(revisionId, revisionNo, now, workflowId),
  ]);
  return json({
    id: workflowId,
    revisionId,
    publishedVersion: revisionNo,
    draftVersion: Number(definition.draftVersion),
    publishedDraftVersion: Number(definition.draftVersion),
    workflow: { ...graph, version: revisionNo },
  });
}

export async function listWorkflowRevisions(
  env: Env,
  auth: UserAuthContext,
  workflowId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  const definition = await definitionAccess(env, auth, workflowId);
  if (!definition) return json({ error: "Workflow not found" }, 404);
  const rows = await env.DB.prepare(
    `SELECT id, revision_no AS revisionNo, graph_json AS graphJson,
            created_by AS createdBy, created_at AS createdAt
       FROM workflow_revisions WHERE workflow_id = ?1 ORDER BY revision_no DESC`,
  ).bind(workflowId).all<{
    id: string; revisionNo: number; graphJson: string; createdBy: string | null; createdAt: string;
  }>();
  return json({ items: rows.results.map(({ graphJson, ...row }) => ({
    ...row,
    current: row.id === definition.currentRevisionId,
    workflow: JSON.parse(graphJson) as WorkflowGraph,
  })) });
}

export async function restoreWorkflowRevision(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  workflowId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole === "viewer") return json({ error: "Viewer role cannot restore workflows" }, 403);
  const definition = await definitionAccess(env, auth, workflowId);
  if (!definition) return json({ error: "Workflow not found" }, 404);
  let revisionId = "";
  try {
    const body = await request.json() as { revisionId?: unknown };
    revisionId = typeof body.revisionId === "string" ? body.revisionId.trim() : "";
  } catch { /* handled below */ }
  if (!revisionId) return json({ error: "revisionId is required" }, 400);
  const revision = await env.DB.prepare(
    `SELECT revision_no AS revisionNo, graph_json AS graphJson
       FROM workflow_revisions WHERE id = ?1 AND workflow_id = ?2`,
  ).bind(revisionId, workflowId).first<{ revisionNo: number; graphJson: string }>();
  if (!revision) return json({ error: "Workflow revision not found" }, 404);
  const graph = JSON.parse(revision.graphJson) as WorkflowGraph;
  validateWorkflowGraph(graph);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE workflow_definitions
        SET name = ?1, draft_graph_json = ?2, draft_version = draft_version + 1, updated_at = ?3
      WHERE id = ?4`,
  ).bind(graph.name, JSON.stringify(graph), now, workflowId).run();
  return json({
    id: workflowId,
    restoredFromRevisionId: revisionId,
    restoredFromVersion: revision.revisionNo,
    draftVersion: Number(definition.draftVersion) + 1,
    publishedVersion: Number(definition.publishedVersion),
    publishedDraftVersion: Number(definition.publishedDraftVersion),
    currentRevisionId: definition.currentRevisionId,
    workflow: graph,
  });
}
