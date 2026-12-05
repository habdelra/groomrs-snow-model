---
name: ngrok-tunnel
description: How Boxel reaches the locally run snow-model service — the API keys (api_keys table, src/api/keys.ts and auth.ts, SNOW_MODEL_API_KEY in .env), the ngrok tunnel on the account's dev domain (NGROK_URL), the tunnel and tunnel-service mise tasks, and the traps found setting them up. Use when touching auth, the key or tunnel tasks, when Boxel's calls to the service fail, or when the service moves to hosting.
---

# The ngrok tunnel and the API key

The operator guide is `docs/tunnel.md`; read it first. This skill is what an agent needs on top of it.

- **Two secrets, never mixed.** The ngrok authtoken (`~/.config/ngrok/ngrok.yml`) runs the agent; snow-model API keys (issued with `mise run key:create`, stored hashed in `api_keys`) are what callers send; Boxel has its own. Never propose giving Boxel the authtoken.
- **Never print the API key.** Use `key:create --env` (to `.env`) or `--raw` piped into `boxel keys add … --stdin`; don't `cat .env` into a transcript or create a key without one of those flags (the default prints it). Boxel gets its key through that pipe or the secure window, never through a chat.
- **Keys carry one permission, `can_add_resorts`** (`api_keys.can_add_resorts`, `Caller.canAddResorts`), checked only by `POST /v1/resorts` (403 `forbidden` without it). Issue it with `key:create --can-add-resorts`, never on Boxel's everyday key: the operator keeps an admin key in `.env` as `SNOW_MODEL_ADMIN_KEY` (`--env-name SNOW_MODEL_ADMIN_KEY`, which replaces only that variable), and a resort-bootstrap automation gets its own key via `--raw`. The tunnel self-check and `key:copy` still use `SNOW_MODEL_API_KEY`. The permission is fixed at issue; to change it, issue a new key and revoke the old one.
- **Auth lives in the service** (`src/api/auth.ts`, an `onRequest` hook): every route but `/health/live` needs `Authorization: Bearer <key>` matching a live row of `api_keys` by SHA-256 hash; the key's name goes on the request's log lines. The tunnel task refuses to expose a service that answers without a key. Keep both properties; `docs/api-keys.md` has the rest.
- **Tests send the key** through `test/helpers/api.ts` (`authHeaders()`): `SNOW_MODEL_API_KEY` from `.env`, or, when unset as in CI, a key the helper issues in the stack's database. mise reloads `.env` even under `env -u`, so to test the unset path run node by its full path (`mise which node`). `api(path, { auth: false })` sends none.
- **Always pass `--url $NGROK_URL`.** Without it the agent used an IPv6-derived hostname that changed on restart, although the account had a dev domain. A changed host means Boxel's operations and key approvals change.
- **Free plan: one agent session.** Stop a foreground `mise run tunnel` before `tunnel-service` starts, and vice versa.
- **`systemctl --user` from an agent shell** needs `XDG_RUNTIME_DIR=/run/user/$(id -u)` and `DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus`.
- **Checking it:** `curl -s -o /dev/null -w '%{http_code}' $NGROK_URL/v1/resorts` must be `401`; with the key, `200`. The agent inspector is on `127.0.0.1:4040` (`/api/tunnels` gives the public URL). With the ngrok MCP connected, `gw_list_domains` and `gw_list_endpoints` answer the same from the account side.
