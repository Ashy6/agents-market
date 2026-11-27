import type { Env } from "../api";
import type { UserAuthContext } from "../auth";

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const ALLOWED_CONTENT_TYPES = new Set([
  "application/json",
  "application/pdf",
  "application/zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/csv",
  "text/markdown",
  "text/plain",
]);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadArtifact(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  workflowRunId: string,
): Promise<Response> {
  if (!env.DB || !env.ARTIFACTS) return json({ error: "D1 and ARTIFACTS bindings are required" }, 503);
  const length = Number(request.headers.get("content-length") || "0");
  if (length > MAX_ARTIFACT_BYTES) return json({ error: "Artifact exceeds 10 MiB limit" }, 413);
  const artifactType = request.headers.get("x-artifact-type")?.trim();
  if (!artifactType) return json({ error: "x-artifact-type header is required" }, 400);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(artifactType)) {
    return json({ error: "Invalid artifact type" }, 400);
  }
  const contentType = (request.headers.get("content-type") || "application/octet-stream")
    .split(";", 1)[0].trim().toLowerCase();
  if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
    return json({ error: "Artifact content type is not allowed" }, 415);
  }

  const run = await env.DB.prepare(
    `SELECT wr.id, wr.room_id AS roomId, r.project_id AS projectId, p.organization_id AS organizationId
       FROM workflow_runs wr
       JOIN project_rooms r ON r.id = wr.room_id
       JOIN projects p ON p.id = r.project_id
      WHERE wr.id = ?1 AND p.organization_id = ?2`,
  ).bind(workflowRunId, auth.organizationId).first<{
    id: string; roomId: string; projectId: string; organizationId: string;
  }>();
  if (!run) return json({ error: "Workflow run not found" }, 404);

  const data = await request.arrayBuffer();
  if (data.byteLength > MAX_ARTIFACT_BYTES) return json({ error: "Artifact exceeds 10 MiB limit" }, 413);
  const contentHash = hex(await crypto.subtle.digest("SHA-256", data));
  const artifactId = crypto.randomUUID();
  const storageKey = `${auth.organizationId}/${run.projectId}/${workflowRunId}/${artifactId}/1`;
  await env.ARTIFACTS.put(storageKey, data, {
    httpMetadata: { contentType },
    customMetadata: { contentHash, artifactType, workflowRunId },
  });
  try {
    await env.DB.prepare(
      `INSERT INTO artifacts
        (id, project_id, workflow_run_id, node_run_id, artifact_type, version, storage_key,
         content_hash, metadata_json, created_by_type, created_by_id, created_at)
       VALUES (?1, ?2, ?3, NULL, ?4, 1, ?5, ?6, ?7, 'user', ?8, ?9)`,
    ).bind(
      artifactId,
      run.projectId,
      workflowRunId,
      artifactType,
      storageKey,
      contentHash,
      JSON.stringify({ contentType, size: data.byteLength }),
      auth.userId,
      new Date().toISOString(),
    ).run();
  } catch (error) {
    await env.ARTIFACTS.delete(storageKey);
    throw error;
  }
  return json({ id: artifactId, artifactType, version: 1, contentHash, size: data.byteLength }, 201);
}

export async function downloadArtifact(
  env: Env,
  auth: UserAuthContext,
  artifactId: string,
): Promise<Response> {
  if (!env.DB || !env.ARTIFACTS) return json({ error: "D1 and ARTIFACTS bindings are required" }, 503);
  const artifact = await env.DB.prepare(
    `SELECT a.storage_key AS storageKey, a.content_hash AS contentHash, a.metadata_json AS metadataJson
       FROM artifacts a
       JOIN projects p ON p.id = a.project_id
      WHERE a.id = ?1 AND p.organization_id = ?2`,
  ).bind(artifactId, auth.organizationId).first<{
    storageKey: string; contentHash: string; metadataJson: string;
  }>();
  if (!artifact) return json({ error: "Artifact not found" }, 404);
  const object = await env.ARTIFACTS.get(artifact.storageKey);
  if (!object) return json({ error: "Artifact object is missing" }, 410);
  const metadata = JSON.parse(artifact.metadataJson) as { contentType?: string };
  return new Response(object.body, {
    headers: {
      "Content-Type": metadata.contentType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="artifact-${artifactId}"`,
      "ETag": artifact.contentHash,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}

export async function listWorkflowArtifacts(
  env: Env,
  auth: UserAuthContext,
  workflowRunId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  const run = await env.DB.prepare(
    `SELECT wr.id FROM workflow_runs wr
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(workflowRunId, auth.organizationId).first<{ id: string }>();
  if (!run) return json({ error: "Workflow run not found" }, 404);
  const [stored, outputs] = await Promise.all([
    env.DB.prepare(
      `SELECT a.id, a.artifact_type AS artifactType, a.version, a.node_run_id AS nodeRunId,
              nr.node_key AS nodeKey, a.metadata_json AS metadataJson,
              a.created_by_type AS createdByType, a.created_by_id AS createdById,
              a.created_at AS createdAt
         FROM artifacts a LEFT JOIN node_runs nr ON nr.id = a.node_run_id
        WHERE a.workflow_run_id = ?1 ORDER BY a.created_at ASC`,
    ).bind(workflowRunId).all<{
      id: string; artifactType: string; version: number; nodeRunId: string | null;
      nodeKey: string | null; metadataJson: string; createdByType: string; createdById: string; createdAt: string;
    }>(),
    env.DB.prepare(
      `SELECT id, node_key AS nodeKey, attempt, output_json AS outputJson,
              completed_at AS completedAt, updated_at AS updatedAt
         FROM node_runs WHERE workflow_run_id = ?1 AND output_json IS NOT NULL
          AND attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
            WHERE latest.workflow_run_id = node_runs.workflow_run_id AND latest.node_key = node_runs.node_key)
        ORDER BY created_at ASC`,
    ).bind(workflowRunId).all<{
      id: string; nodeKey: string; attempt: number; outputJson: string; completedAt: string | null; updatedAt: string;
    }>(),
  ]);
  const storedItems = stored.results.map(({ metadataJson, ...artifact }) => {
    let metadata: Record<string, unknown> = {};
    try { metadata = JSON.parse(metadataJson) as Record<string, unknown>; } catch { /* legacy metadata */ }
    return {
      ...artifact,
      source: "r2" as const,
      size: typeof metadata.size === "number" ? metadata.size : null,
      contentType: typeof metadata.contentType === "string" ? metadata.contentType : null,
      downloadPath: `/artifacts/${artifact.id}`,
    };
  });
  const outputItems = outputs.results.map((output) => ({
    id: `node-output:${output.id}`,
    artifactType: "agent-node-output",
    version: output.attempt,
    nodeRunId: output.id,
    nodeKey: output.nodeKey,
    createdByType: "agent",
    createdById: null,
    createdAt: output.completedAt ?? output.updatedAt,
    source: "node-output" as const,
    size: new TextEncoder().encode(output.outputJson).byteLength,
    contentType: "application/json",
    downloadPath: `/workflow-runs/${workflowRunId}/node-runs/${output.id}/output`,
  }));
  return json({ items: [...storedItems, ...outputItems].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
}

export async function downloadNodeOutput(
  env: Env,
  auth: UserAuthContext,
  workflowRunId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  const output = await env.DB.prepare(
    `SELECT nr.node_key AS nodeKey, nr.output_json AS outputJson
       FROM node_runs nr
       JOIN workflow_runs wr ON wr.id = nr.workflow_run_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE nr.id = ?1 AND nr.workflow_run_id = ?2 AND nr.output_json IS NOT NULL
        AND project.organization_id = ?3`,
  ).bind(nodeRunId, workflowRunId, auth.organizationId).first<{ nodeKey: string; outputJson: string }>();
  if (!output) return json({ error: "Node output not found" }, 404);
  return new Response(output.outputJson, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${output.nodeKey}-output.json"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}
