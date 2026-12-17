-- SSC Core Database Schema (SQLite / Cloudflare D1 Compatible)
-- Zero-cost, cardless, no-hardware execution queue, workspaces, and agent roster

CREATE TABLE IF NOT EXISTS factories (
  factory_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'canonical', -- 'canonical' | 'expansion' | 'lab'
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS factory_lanes (
  lane_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(factory_id),
  lane_code TEXT NOT NULL,
  name TEXT NOT NULL,
  concurrency_limit INTEGER NOT NULL DEFAULT 2
);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  oss_reference TEXT NOT NULL,
  default_lane_id TEXT REFERENCES factory_lanes(lane_id),
  seed_manifest_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'seeded'
);

CREATE TABLE IF NOT EXISTS agent_roles (
  role_id TEXT PRIMARY KEY,
  call_sign TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  domain TEXT NOT NULL, -- 'enterprise_lab' | 'factory_ops' | 'workspace_exec' | 'qa_security'
  primary_workspace_id TEXT REFERENCES workspaces(workspace_id),
  system_mandate TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL,
  max_retries INTEGER NOT NULL DEFAULT 3
);

CREATE TABLE IF NOT EXISTS execution_tasks (
  task_id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL REFERENCES factories(factory_id),
  lane_id TEXT NOT NULL REFERENCES factory_lanes(lane_id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
  assigned_role_id TEXT NOT NULL REFERENCES agent_roles(role_id),
  task_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- 'queued' | 'leased' | 'completed' | 'failed'
  worker_id TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS execution_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES execution_tasks(task_id),
  role_id TEXT NOT NULL REFERENCES agent_roles(role_id),
  artifact_kind TEXT NOT NULL, -- 'plan' | 'code' | 'schema' | 'report' | 'diff'
  content_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tasks_claim
  ON execution_tasks(status, lease_expires_at, lane_id);
