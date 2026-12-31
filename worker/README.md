# GuruCMS `cc-worker` on InstaBox

Phase 1 worker daemon. It long-polls the Render control plane over outbound HTTPS, leases `target_runtime = instabox` jobs, and writes results back through `/api/workers/*`. It never receives `SUPABASE_SERVICE_ROLE_KEY`.

## Share the existing InstaBox Free VM

InstaBox Free allows **one** machine. Run `cc-worker` **alongside** the existing `musegraph-media-worker` on that VM.

- `MAX_CONCURRENCY=2` (also `CC_MAX_CONCURRENCY=2`)
- MuseGraph VC jobs stay serialized at 1 inside MuseGraph; this daemon does not start, stop, or signal MuseGraph
- The unit file caps CPU at 150% and RAM at 1 GiB so a runaway echo/PDF job cannot starve MuseGraph
- Do not bind inbound ports; InstaBox has no dedicated IPv4

## Prerequisites

1. Owner has reviewed and applied `supabase/0054_agent_command_center.sql` on Supabase. Until then `/api/workers/*` answers 503 and the daemon keeps polling.
2. Render env (dashboard, not committed):
   - `CC_WORKER_ID=instabox-1`
   - `CC_WORKER_SECRET=` a 32-byte random secret
3. Same secret on the VM in `/opt/gurucms/cc-worker.env` (mode 600).

Generate a secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Install on the InstaBox VM

```bash
sudo mkdir -p /opt/gurucms
sudo git clone https://github.com/TheLionKing7/PathGuru_Publishers.git /opt/gurucms
cd /opt/gurucms
sudo tee /opt/gurucms/cc-worker.env >/dev/null <<'EOF'
CC_CONTROL_PLANE_URL=https://pathguru-publishers.onrender.com
CC_WORKER_ID=instabox-1
CC_WORKER_SECRET=replace-with-the-same-secret-as-render
CC_WORKER_RUNTIME=instabox
CC_MAX_CONCURRENCY=2
MAX_CONCURRENCY=2
CC_WORKER_CAPABILITIES=echo_smoke
EOF
sudo chmod 600 /opt/gurucms/cc-worker.env
sudo cp worker/cc-worker.service /etc/systemd/system/cc-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now cc-worker
sudo systemctl status cc-worker --no-pager
```

Confirm MuseGraph is still running:

```bash
systemctl status musegraph-media-worker --no-pager || ps aux | grep -i musegraph
```

Foreground smoke (optional):

```bash
set -a && source /opt/gurucms/cc-worker.env && set +a
node worker/cc-worker.mjs
```

## How `instabox-wake` wakes this VM

The Box scheduler already runs `instabox-wake.mjs` every 5 minutes to wake the free VM when it has auto-suspended (30-minute idle). `cc-worker` does not replace that job.

- Keep the existing 5-minute `instabox-wake` tick. After wake, systemd restarts `cc-worker` if it was stopped with the VM, and the daemon resumes outbound polling.
- When GuruCMS enqueues an `instabox` task, the next wake/poll cycle leases it. Lease TTL is 600 seconds; stale claims are reaped by `reap_stale_agent_jobs()`.
- Pulse alerts Slack if an InstaBox worker heartbeat is older than 10 minutes while work is waiting.

## Phase 1 handler

`echo_smoke` returns `{ ok, handler, worker_id, echo, at }`. Later phases add WeasyPrint, coding harness, and Archon curator capabilities without changing the lease protocol.
