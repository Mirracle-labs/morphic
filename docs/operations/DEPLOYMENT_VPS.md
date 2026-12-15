# Morphic Gateway — VPS Deployment and Reverse Proxy Guide

VPS configuration for self-hosted production without the Cloudflare CDN,
including the two-node (multi-server) deployment from Pooling Phase 2.

---

## 1. Topology and network architecture

### 1.1 One node (baseline)

- **API process**: listens on `API_PORT` (default `8787`); the examples below use `3001`. The server sets no bind address, so it listens on **all interfaces**. Close the port with the firewall so that only Nginx can reach it.
- **TLS termination**: Nginx is the reverse proxy and terminates TLS on port **443** (HTTPS).
  * *PayPal note*: PayPal webhooks are delivered **only** to port 443 with a valid SSL/TLS certificate (for example Let's Encrypt / Certbot).
- **One instance**: run **one instance** of the Node.js API on the VPS (systemd or PM2).
- **Redis is required for multi-node**: `REDIS_URL` must be set. Without Redis, the rate limiter, concurrency slots and circuit breaker fall back to per-process state that is not shared and is lost on restart.

### 1.2 Two nodes (Pooling Phase 2)

```
                        ┌──────────────────────────────┐
Internet ── 443 ──────► │ Server 1                     │
                        │  Nginx (SPOF)                │
                        │  API node 1  ─────────────┐  │
                        │  Redis (SPOF) ◄───────────┼──┼── private link
                        └───────────────────────────┼──┘   (Tailscale/WireGuard)
                                                    │
                        ┌───────────────────────────▼──┐
                        │ Server 2                     │
                        │  API node 2                  │
                        └──────────────────────────────┘
                                     │
                                     ▼
                              Neon Postgres (external)
```

- Both nodes use the **same `DATABASE_URL`** (Neon needs **no** tunnel) and the **same `.env`** (secrets, provider keys, payment config).
- Redis is shared over a **private link** (Tailscale preferred, or WireGuard). Redis is **never** exposed to the public.
- Background jobs use the `job_leases` table in Postgres, so each interval runs a job on one node only (`JOB_LEASE_ENABLED=true`, the default).
- Server 2 starts as a `backup` upstream in Nginx. After observation it can be promoted to active-active.

> **Availability:** Nginx **and** Redis on Server 1 remain **single points of failure**.
> Two servers on the same ISP and power add **capacity**, not **availability**.
> Upgrade path: managed Redis (with replication) and/or Cloudflare Tunnel with one connector
> per server. Audit details: `docs/operations/MULTI_NODE_AUDIT.md`.

---

## 2. Nginx configuration

### 2.1 One node

Add this reverse proxy block to your Nginx server block:

```nginx
location / {
    proxy_pass http://127.0.0.1:3001;          # The internal Morphic API port
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;

    # IMPORTANT: overwrite X-Forwarded-For with the real connection IP ($remote_addr).
    # Do not use $proxy_add_x_forwarded_for: an outside client could inject a fake IP
    # at the start of the header to fool the rate limiter or bypass an IP filter.
    proxy_set_header X-Forwarded-For $remote_addr;

    # Tell the API the original request came over HTTPS
    proxy_set_header X-Forwarded-Proto $scheme;

    # Clear the CF-Connecting-IP header sent by outside clients.
    # This deployment does not use Cloudflare, so an attacker could forge the header
    # unless the reverse proxy removes it.
    proxy_set_header CF-Connecting-IP "";

    # Standard buffer and timeout settings
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_connect_timeout 15s;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;
}
```

### 2.2 Two nodes (upstream)

Use the complete example file: **`deploy/nginx/morphic-multi-node.conf.example`**. The core of it:

```nginx
upstream morphic_api {
    least_conn;
    server 100.64.0.1:3001 max_fails=3 fail_timeout=10s;          # Server 1
    server 100.64.0.2:3001 backup max_fails=3 fail_timeout=10s;   # Server 2 (at first)
    keepalive 32;
}

location / {
    proxy_pass http://morphic_api;
    proxy_http_version 1.1;
    proxy_set_header Connection "";

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header CF-Connecting-IP "";

    # SSE: do not buffer responses.
    proxy_buffering off;
    proxy_cache off;

    proxy_connect_timeout 15s;
    # Must be >= UPSTREAM_TOTAL_TIMEOUT_MS + 30 seconds.
    proxy_send_timeout 330s;
    proxy_read_timeout 330s;

    # ONLY error/timeout. Do NOT add `non_idempotent`: retrying POST
    # /v1/chat/completions can send a completion twice (double cost and
    # risk of double billing).
    proxy_next_upstream error timeout;
}
```

### 2.3 The headers

1. `proxy_pass http://…`: forwards traffic to the internal API (loopback or private link).
2. `proxy_set_header Host $host`: passes on the domain the client asked for.
3. `proxy_set_header X-Real-IP $remote_addr`: the IP of the outermost client connected to Nginx.
4. `proxy_set_header X-Forwarded-For $remote_addr`: overwrites the hop header with the real remote IP seen by Nginx, so an attacker cannot send their own `X-Forwarded-For: 1.1.1.1`.
5. `proxy_set_header X-Forwarded-Proto $scheme`: passes the protocol (`https`) to the Hono API.
6. `proxy_set_header CF-Connecting-IP ""`: removes a forged Cloudflare header.
7. `proxy_buffering off`: required for SSE streaming (`/v1/chat/completions`, `/v1/messages`).
8. `proxy_next_upstream error timeout`: retry only on connection failure or timeout. By default Nginx does not retry non-idempotent methods (POST/PATCH); adding `non_idempotent` enables that and is dangerous for billing.

---

## 3. Private link between nodes

- **Tailscale (recommended)**: install on both servers and use the `100.x` addresses for the Nginx upstream and for `REDIS_URL` / the Redis bind address. Traffic is encrypted and no public port is needed.
- **WireGuard**: an equal alternative; make sure only the private subnet is routed.
- Neon **needs no tunnel**: the connection is outbound HTTPS/WebSocket. `DATABASE_URL` is the same on both nodes.
- `.env` must be the same on both nodes for every secret (provider encryption key, payment credentials, alert tokens). Do not copy `.env` over an insecure channel.
- Redis listens **only** on the private link interface, not on a public `0.0.0.0`.

---

## 4. Redis for production and multi-node

Minimum configuration:

```conf
bind 100.64.0.1 127.0.0.1
protected-mode yes
requirepass <strong-random-password>
maxmemory 32mb
maxmemory-policy allkeys-lru
save ""
appendonly no
```

- `requirepass`: required. Never run Redis without a password on a VPS.
- `maxmemory 32mb --maxmemory-policy allkeys-lru`: enough for rate limit counters, the concurrency sorted set, the circuit hash, trial keys and alert cooldowns at the current scale.
- `--save ""`: no snapshots. Restarting Redis clears state (counters and circuits reset), which is intended. Do not add persistence only to keep rate limit counters.
- **Watch `evicted_keys` and keep it at 0.** Eviction silently removes counters and state:
  ```bash
  redis-cli -a "$REDIS_PASSWORD" INFO stats | grep evicted_keys
  redis-cli -a "$REDIS_PASSWORD" INFO memory | grep -E 'used_memory|maxmemory'
  redis-cli -a "$REDIS_PASSWORD" INFO keyspace
  ```
  If `evicted_keys` grows, raise `maxmemory` or shorten key TTLs. Do not let eviction continue.
- Redis is a **SPOF** while it lives on Server 1. If it dies, the API keeps serving (fail open: limits and circuits are not enforced), but shared state is gone until Redis returns.
- **Redis over a tunnel** (Tailscale/WireGuard): set `REDIS_COMMAND_TIMEOUT_MS=250` (the client default of 100 ms is too aggressive for a tunnel round trip). Keep `REDIS_CONNECT_TIMEOUT_MS=1000`.

### 4.1 docker-compose (local development)

`docker-compose.yml` runs Redis with:

- `--maxmemory 32mb --maxmemory-policy allkeys-lru --save ""`
- `requirepass` from `REDIS_PASSWORD` (local default: `morphic`)
- the port published on **`127.0.0.1` only**
- an authenticated healthcheck

`REDIS_URL` of the `api` service uses the same password automatically. If `REDIS_PASSWORD` has special characters, URL-encode it in `REDIS_URL` (for example `p@ss` → `p%40ss`). This configuration is for local use; production uses a private link and a strong secret.

---

## 5. Required environment for home-server and multi-node deployments

| Variable | Value | Why |
|---|---|---|
| `NODE_ENV` | `production` | Payment config validation, production behaviour |
| `DATABASE_URL` | same on both nodes | Neon, no tunnel |
| `REDIS_URL` | `redis://:<password>@<private-ip>:6379` | Shared state |
| `REDIS_PASSWORD` | strong secret | `requirepass` (compose and production) |
| `REDIS_COMMAND_TIMEOUT_MS` | `250` | Redis over a tunnel |
| `REQUIRE_REDIS` | `true` (multi-node) | Fail at boot when `REDIS_URL` is empty, instead of silently running per process |
| `JOB_LEASE_ENABLED` | `true` (default) | One node per interval for the background jobs |
| `UPSTREAM_TOTAL_TIMEOUT_MS` | `300000` | Total timeout per attempt; the concurrency slot TTL is derived from it |
| `UPSTREAM_TTFB_TIMEOUT_MS` | `15000` (default) | Streaming time to first byte |
| `ANTHROPIC_TOTAL_TIMEOUT_MS` | `180000` (default) | `/v1/messages` |

Notes:

- Set `UPSTREAM_TOTAL_TIMEOUT_MS` **explicitly** on a home server (for example `300000`). It decides the concurrency slot TTL (`ceil(total/1000) + 61` seconds); if it is too small, a slot can expire while its request is still running.
- Nginx `proxy_read_timeout` must be **≥ `UPSTREAM_TOTAL_TIMEOUT_MS` + 30 s** (300000 ms → 330 s).
- `JOB_LEASE_ENABLED=false` is only an escape hatch for a single node. Do not use it with multi-node or PM2 cluster mode.
- `REQUIRE_REDIS=true` is required for two nodes: without it, a configuration mistake silently runs limits and circuits per node.

---

## 6. Shutdown behaviour

On `SIGTERM` or `SIGINT`, `apps/api/src/index.ts` calls `server.close()`, waits for billing settlements already in flight (at most 10 seconds), then exits. It does **not** wait for open requests or streams. On restart or deploy:

- SSE streams in progress are cut.
- A reservation that was not settled is released by a later sweep (possibly on another node).
- A job that stopped after taking a lease runs again at the next interval (all jobs are idempotent).

A full drain of in-flight requests is not implemented. Restart outside busy hours. Background: `docs/operations/MULTI_NODE_AUDIT.md` §4.

---

## 7. Multi-node limits

Read this before moving Server 2 from `backup` to active-active.

- **The reasoning echo cache is per process.** The Phase 4 cache (`domain/anthropic/reasoning-cache.ts`) is not shared between nodes. A tool follow-up that lands on the other node loses the cached reasoning; an entry with `reasoning_echo_required=true` can be rejected upstream (`reasoning_content must be passed back`). For now use sticky routing per API key, pin that traffic to one node, or move the cache to Redis.
- **Streams are not drained on shutdown** (see section 6).
- **`sweepStaleDuitkuPayments` can call the gateway twice.** Normally the job lease lets only one node run each tick. Two nodes can overlap when leases are off (`JOB_LEASE_ENABLED=false`) or one sweep runs longer than the lease window (48 s), because this sweep does not `claimPayment` first. The database effect still happens once (idempotent), so it is a redundant external call, not a double credit.
- **Redis and Nginx on Server 1 remain SPOFs.** If Server 1 dies, both nodes lose shared Redis and Nginx cannot forward traffic. Upgrade path: managed Redis and/or Cloudflare Tunnel with a connector on each server.

Full details: `docs/operations/MULTI_NODE_AUDIT.md`.

## 8. Go-live checklist on the VPS

1. [ ] An SSL/TLS certificate is active on the domain, listening on port 443.
2. [ ] The VPS firewall (UFW) blocks the API port from the internet. With two nodes, only the private link can reach it.
3. [ ] `REDIS_URL` reaches Redis with a password; Redis is on the private link only.
4. [ ] `REQUIRE_REDIS=true` for multi-node; the boot log has no `[ratelimit] REDIS_URL unset`.
5. [ ] `JOB_LEASE_ENABLED=true`; each job runs once per interval across both nodes.
6. [ ] `evicted_keys` stays `0` after a load test.
7. [ ] `UPSTREAM_TOTAL_TIMEOUT_MS` is set explicitly and `proxy_read_timeout` ≥ that value + 30 s.
8. [ ] Nginx: `proxy_buffering off`, `proxy_next_upstream error timeout` (no `non_idempotent`).
9. [ ] `NODE_ENV=production` and `PAYPAL_ENVIRONMENT=live` are set.
10. [ ] The webhook URL is registered in the PayPal Live REST App: `https://<api-domain>/webhooks/paypal`.
11. [ ] The API boot log has no loopback IP warning (`[ip] client IP resolved to loopback...`).
12. [ ] Server 2 starts as `backup`; promote to active-active after observation.
13. [ ] The Nginx and Redis SPOF on Server 1 is accepted in writing (or upgrade to managed Redis / Cloudflare Tunnel).
14. [ ] A decision on the reasoning echo cache (sticky session / Redis / pin to one node) before `reasoning_echo_required` traffic goes to two nodes.
