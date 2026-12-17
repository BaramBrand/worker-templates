# SSC Execution Service — Termux Ready Bundle

Zero-cost, no-card, no-local-server-hardware bundle containing:
- `sql/01_schema.sql` — SQLite / Cloudflare D1 schema (`factories`, `factory_lanes`, `workspaces`, `agent_roles`, `execution_tasks`, `execution_artifacts`)
- `sql/02_seed_roster_and_workspaces.sql` — Seed data for 12 logical workspaces, 16 agent roles, factories, lanes, and starter tasks
- `src/worker.ts` & `wrangler.toml` — Cloudflare Worker claim, execution, completion, and retry loop with zero-cost guardrails
- `.github/workflows/ssc-batch-executor.yml` — GitHub Actions scheduled/manual batch executor with concurrency and timeout guardrails
- `termux_run.sh` — Termux helper script (`init`, `run`, `status`, `d1-seed`)

## Quick Start in Android Termux

1. Install `sqlite` and `unzip` if needed:
   ```bash
   pkg update -y && pkg install -y sqlite unzip
   ```
2. Unzip into your Termux home directory:
   ```bash
   mkdir -p ~/ssc-exec && unzip -o ssc-termux-pack.zip -d ~/ssc-exec && cd ~/ssc-exec
   chmod +x termux_run.sh
   ```
3. Initialize local SQLite DB, inspect seeded workspaces/roles, and run a local batch:
   ```bash
   ./termux_run.sh init
   ./termux_run.sh status
   ./termux_run.sh run
   ```
4. Optional — Seed a remote Cloudflare D1 database from Termux:
   ```bash
   ./termux_run.sh d1-seed ssc_execution_db
   ```
