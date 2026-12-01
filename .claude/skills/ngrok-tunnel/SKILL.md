---
name: ngrok-tunnel
description: How Boxel reaches the locally run snow-model service — the shared API key (SNOW_MODEL_API_KEYS in .env, src/api/auth.ts), the ngrok tunnel on the account's dev domain (NGROK_URL), the tunnel and tunnel-service mise tasks, and the traps found setting them up. Use when touching auth, the key or tunnel tasks, when Boxel's calls to the service fail, or when the service moves to hosting.
---

# The ngrok tunnel and the API key

The operator guide is `docs/tunnel.md`; read it first. This skill is what an agent needs on top of it.

- **Two secrets, never mixed.** The ngrok authtoken (`~/.config/ngrok/ngrok.yml`) runs the agent; the snow-model API key (`.env`, `SNOW_MODEL_API_KEYS`) is what Boxel sends. Never propose giving Boxel the authtoken.
- **Never print the API key.** Read it into a variable or pipe it (`sed -n 's/^SNOW_MODEL_API_KEYS=//p' .env | cut -d, -f1`); don't `cat .env` into a transcript. Boxel gets it through `boxel keys add … --stdin` or the secure window, never through a chat.
- **Auth lives in the service** (`src/api/auth.ts`, an `onRequest` hook): every route but `/health/live` needs `Authorization: Bearer <key>` once keys are set; digests are compared with `timingSafeEqual`; no keys means open, which is only safe on 127.0.0.1. The tunnel task refuses to expose a service that answers without a key. Keep both properties.
- **Tests send the key** through `test/helpers/api.ts` (`authHeaders()`, from `SNOW_MODEL_API_KEYS` via mise's `.env` loading). `api(path, { auth: false })` sends none.
- **Always pass `--url $NGROK_URL`.** Without it the agent used an IPv6-derived hostname that changed on restart, although the account had a dev domain. A changed host means Boxel's operations and key approvals change.
- **Free plan: one agent session.** Stop a foreground `mise run tunnel` before `tunnel-service` starts, and vice versa.
- **`systemctl --user` from an agent shell** needs `XDG_RUNTIME_DIR=/run/user/$(id -u)` and `DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus`.
- **Checking it:** `curl -s -o /dev/null -w '%{http_code}' $NGROK_URL/v1/resorts` must be `401`; with the key, `200`. The agent inspector is on `127.0.0.1:4040` (`/api/tunnels` gives the public URL). With the ngrok MCP connected, `gw_list_domains` and `gw_list_endpoints` answer the same from the account side.
