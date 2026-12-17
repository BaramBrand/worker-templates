export interface Env {
  DB: D1Database;
  WORKER_ID?: string;
  MAX_BATCH_SIZE?: string;
  LEASE_SECONDS?: string;
  MAX_ATTEMPTS?: string;
  GH_REPO?: string;
  GH_WORKFLOW_FILE?: string;
  GH_TOKEN?: string;
}

interface ClaimedTask {
  task_id: string;
  factory_id: string;
  lane_id: string;
  workspace_id: string;
  assigned_role_id: string;
  task_type: string;
  payload_json: string;
  attempts: number;
  max_retries: number;
  call_sign: string;
  display_name: string;
  system_mandate: string;
  workspace_name: string;
  seed_manifest_json: string;
}

const DEFAULTS = {
  maxBatchSize: 3,
  leaseSeconds: 90,
  maxAttempts: 3,
  maxPayloadBytes: 65536,
};

function getGuardrails(env: Env) {
  return {
    workerId: env.WORKER_ID || "edge-worker-01",
    maxBatchSize: Math.min(Math.max(Number(env.MAX_BATCH_SIZE || DEFAULTS.maxBatchSize), 1), 5),
    leaseSeconds: Math.min(Math.max(Number(env.LEASE_SECONDS || DEFAULTS.leaseSeconds), 30), 300),
    maxAttempts: Math.min(Math.max(Number(env.MAX_ATTEMPTS || DEFAULTS.maxAttempts), 1), 5),
  };
}

function utf8ByteLength(input: string): number {
  return new TextEncoder().encode(input).length;
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runExecutionCycle(env));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/run" && (request.method === "POST" || request.method === "GET")) {
      const summary = await runExecutionCycle(env);
      return Response.json(summary, { status: 200 });
    }
    if (url.pathname === "/health") {
      return Response.json({ ok: true, zero_cost_guardrails: true }, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  },
};

export async function runExecutionCycle(env: Env) {
  const guard = getGuardrails(env);
  const claimed = await claimTasks(env, guard.workerId, guard.maxBatchSize, guard.leaseSeconds, guard.maxAttempts);
  const results: Array<{ task_id: string; status: "completed" | "failed"; detail: string }> = [];

  for (const task of claimed) {
    try {
      const artifact = await executeTask(task, env);
      await completeTask(env, task, artifact, guard.workerId);
      results.push({ task_id: task.task_id, status: "completed", detail: artifact.summary });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await failOrRequeueTask(env, task, message, guard.maxAttempts);
      results.push({ task_id: task.task_id, status: "failed", detail: message });
    }
  }

  return {
    worker_id: guard.workerId,
    claimed_count: claimed.length,
    results,
  };
}

async function claimTasks(
  env: Env,
  workerId: string,
  batchSize: number,
  leaseSeconds: number,
  maxAttempts: number
): Promise<ClaimedTask[]> {
  const nowIso = new Date().toISOString();
  const leaseUntilIso = new Date(Date.now() + leaseSeconds * 1000).toISOString();

  const candidates = await env.DB.prepare(
    `SELECT t.task_id
     FROM execution_tasks t
     WHERE t.attempts < ?1
       AND (
         t.status = 'queued'
         OR (t.status = 'leased' AND t.lease_expires_at IS NOT NULL AND t.lease_expires_at < ?2)
       )
     ORDER BY t.created_at ASC
     LIMIT ?3`
  )
    .bind(maxAttempts, nowIso, batchSize)
    .all<{ task_id: string }>();

  const claimedIds: string[] = [];

  for (const row of candidates.results ?? []) {
    const claimRes = await env.DB.prepare(
      `UPDATE execution_tasks
       SET status = 'leased',
           worker_id = ?1,
           lease_expires_at = ?2,
           attempts = attempts + 1,
           updated_at = ?3
       WHERE task_id = ?4
         AND attempts < ?5
         AND (
           status = 'queued'
           OR (status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?3)
         )`
    )
      .bind(workerId, leaseUntilIso, nowIso, row.task_id, maxAttempts)
      .run();

    if ((claimRes.meta?.changes ?? 0) > 0) {
      claimedIds.push(row.task_id);
    }
  }

  if (claimedIds.length === 0) {
    return [];
  }

  const placeholders = claimedIds.map((_, idx) => `?${idx + 1}`).join(", ");
  const joined = await env.DB.prepare(
    `SELECT
       t.task_id,
       t.factory_id,
       t.lane_id,
       t.workspace_id,
       t.assigned_role_id,
       t.task_type,
       t.payload_json,
       t.attempts,
       r.max_retries,
       r.call_sign,
       r.display_name,
       r.system_mandate,
       w.name AS workspace_name,
       w.seed_manifest_json
     FROM execution_tasks t
     JOIN agent_roles r ON r.role_id = t.assigned_role_id
     JOIN workspaces w ON w.workspace_id = t.workspace_id
     WHERE t.task_id IN (${placeholders})`
  )
    .bind(...claimedIds)
    .all<ClaimedTask>();

  return joined.results ?? [];
}

async function executeTask(task: ClaimedTask, env: Env) {
  if (utf8ByteLength(task.payload_json) > DEFAULTS.maxPayloadBytes) {
    throw new Error(`Payload exceeds ${DEFAULTS.maxPayloadBytes}-byte zero-cost guard`);
  }

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(task.payload_json || "{}");
  } catch {
    throw new Error("Invalid payload_json");
  }

  let ciDispatched = false;
  if (payload.offload === "github_actions" && env.GH_REPO && env.GH_WORKFLOW_FILE && env.GH_TOKEN) {
    const ghRes = await fetch(
      `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/${env.GH_WORKFLOW_FILE}/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "ssc-edge-worker",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ref: "main",
          inputs: {
            task_id: task.task_id,
            role_call_sign: task.call_sign,
            workspace_id: task.workspace_id,
          },
        }),
      }
    );
    if (!ghRes.ok) {
      throw new Error(`GitHub dispatch failed with status ${ghRes.status}`);
    }
    ciDispatched = true;
  }

  const artifactContent = JSON.stringify(
    {
      executed_by: `${task.call_sign} (${task.display_name})`,
      workspace: `${task.workspace_id} — ${task.workspace_name}`,
      task_type: task.task_type,
      attempt: task.attempts,
      ci_dispatched: ciDispatched,
      guardrails: { cost_usd: 0, card_required: false, local_hardware_required: false },
      payload_echo: payload,
    },
    null,
    2
  );

  return {
    artifactKind: "report",
    contentText: artifactContent,
    summary: `Executed ${task.task_type} via ${task.call_sign} on ${task.workspace_id}`,
    resultJson: JSON.stringify({
      ok: true,
      executed_by: task.call_sign,
      ci_dispatched: ciDispatched,
      completed_at: new Date().toISOString(),
    }),
  };
}

async function completeTask(
  env: Env,
  task: ClaimedTask,
  artifact: { artifactKind: string; contentText: string; summary: string; resultJson: string },
  workerId: string
) {
  const nowIso = new Date().toISOString();
  const artifactId = `art-${task.task_id}-a${task.attempts}`;

  const insertArtifact = env.DB.prepare(
    `INSERT INTO execution_artifacts (artifact_id, task_id, role_id, artifact_kind, content_text, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
  ).bind(artifactId, task.task_id, task.assigned_role_id, artifact.artifactKind, artifact.contentText, nowIso);

  const markCompleted = env.DB.prepare(
    `UPDATE execution_tasks
     SET status = 'completed',
         lease_expires_at = NULL,
         result_json = ?1,
         updated_at = ?2
     WHERE task_id = ?3 AND worker_id = ?4`
  ).bind(artifact.resultJson, nowIso, task.task_id, workerId);

  await env.DB.batch([insertArtifact, markCompleted]);
}

async function failOrRequeueTask(env: Env, task: ClaimedTask, errorMessage: string, maxAttempts: number) {
  const nowIso = new Date().toISOString();
  const effectiveCap = Math.min(task.max_retries || maxAttempts, maxAttempts);
  const nextStatus = task.attempts < effectiveCap ? "queued" : "failed";

  const failureResult = JSON.stringify({
    ok: false,
    attempt: task.attempts,
    max_attempts: effectiveCap,
    error: errorMessage,
    recorded_at: nowIso,
  });

  await env.DB.prepare(
    `UPDATE execution_tasks
     SET status = ?1,
         lease_expires_at = NULL,
         result_json = ?2,
         updated_at = ?3
     WHERE task_id = ?4`
  )
    .bind(nextStatus, failureResult, nowIso, task.task_id)
    .run();
}
