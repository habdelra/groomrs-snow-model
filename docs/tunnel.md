# Exposing the local service to Boxel with ngrok

Boxel's automations call the snow-model service through `callApi` operations, which need an HTTPS URL and a key. Until the service is hosted, it runs on a workstation under Docker Compose and an [ngrok](https://ngrok.com/) tunnel gives it a public HTTPS address. This document is the operator's guide to setting that up and keeping it running. What callers send is in the [API overview](api/overview.md#base-url-and-authentication).

```text
Boxel automation run ──callApi──▶ https://<dev-domain>.ngrok-free.dev ──ngrok agent──▶ 127.0.0.1:8090 (snow-model)
                         Authorization: Bearer {{apiKey}}
```

Two separate secrets are involved. Don't mix them up:

| Secret             | Where it lives                                             | What it does                                                                                         |
| ------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| ngrok authtoken    | `~/.config/ngrok/ngrok.yml` (`ngrok config add-authtoken`) | Lets the ngrok agent on this machine open tunnels on your ngrok account. **Never give it to Boxel.** |
| Snow-model API key | `.env` as `SNOW_MODEL_API_KEYS` (`mise run key:new`)       | What callers send as `Authorization: Bearer <key>`. This is the key shared into the Boxel workspace. |

## One-time setup

1. **Install ngrok and sign in.** Install the agent (v3), then `ngrok config add-authtoken <token>` with the token from <https://dashboard.ngrok.com/get-started/your-authtoken>. `ngrok config check` confirms it.
2. **Find the account's dev domain.** Every ngrok account, including the free plan, has one static dev domain such as `something-something.ngrok-free.dev`. It's listed at <https://dashboard.ngrok.com/domains> (description "Your dev domain"). A new account without one gets `ERR_NGROK_15013`; claim it on that page.
3. **Create the API key and set the domain** in `.env` (gitignored, mode 600; Compose and mise both read it):

   ```sh
   mise run key:new                                         # writes SNOW_MODEL_API_KEYS, never prints it
   echo 'NGROK_URL=https://<your-dev-domain>' >> .env
   mise run stack:up                                        # restart so the service enforces the key
   ```

4. **Run the tunnel as a service**, so it outlives the terminal and restarts when it exits:

   ```sh
   mise run tunnel-service install      # systemd user unit groomrs-snow-model-tunnel
   mise run tunnel-service status
   ```

   A user service runs while you're logged in. To keep it running without a login and start it at boot, enable lingering once: `sudo loginctl enable-linger $USER`.

5. **Check it from outside:**

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://<your-dev-domain>/v1/resorts    # 401: no key
   curl -s https://<your-dev-domain>/health/live                                    # {"ok":true}
   ```

6. **Give Boxel the key.** Pipe it in so it never appears on screen or in a chat transcript, then share it into the workspace whose automations call the service:

   ```sh
   boxel keys sign-in
   sed -n 's/^SNOW_MODEL_API_KEYS=//p' .env | cut -d, -f1 | boxel keys add groomrs-snow-model --stdin
   boxel keys share groomrs-snow-model --realm https://app.boxel.ai/<owner>/<workspace>/ --as "GROOMRS snow model"
   ```

   Leave the key's anonymous use off (`boxel keys anonymous`): a workspace that lets signed-out visitors make calls would otherwise let them spend it. `mise run key:copy` puts the key on the clipboard instead, for pasting into Boxel's secure window.

7. **Initialize each resort's season** before its first refresh, through the tunnel or locally: `POST /v1/resorts/:id/seasons/:season/initialize` ([endpoint](api/endpoints.md#post-v1resortsidseasonsseasoninitialize)). A refresh is `blocked` until then.

## The tasks

| Task                                | What it does                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run key:new [--rotate]`       | Writes a new key to `.env`. `--rotate` puts the new key first and keeps the previous one valid, so Boxel can switch without downtime; remove the old one from `.env` by hand afterwards. Restart with `mise run stack:up` either way. |
| `mise run key:copy`                 | Copies the first key to the clipboard without printing it.                                                                                                                                                                            |
| `mise run tunnel`                   | Runs `ngrok http 127.0.0.1:8090 --url $NGROK_URL` in the foreground. It **refuses to start** unless `SNOW_MODEL_API_KEYS` is set, the running service answers `401` without a key, and `200` with the key from `.env`.                |
| `mise run tunnel-service <command>` | `install` writes and starts `~/.config/systemd/user/groomrs-snow-model-tunnel.service` (runs `mise run tunnel`, `Restart=always` every 15 s); `uninstall`, `status`, `logs`.                                                          |

Because the tunnel task checks the key before exposing anything, the service unit simply retries while the stack is still starting; once the service answers correctly the tunnel comes up.

## Day to day

- **Restart after changing `.env`:** `mise run stack:up` for a key change, `systemctl --user restart groomrs-snow-model-tunnel` for a domain change.
- **Logs:** `mise run tunnel-service logs` for the agent, `mise run stack:logs snow-model` for the service. The agent also serves its inspector at <http://127.0.0.1:4040>, with every request through the tunnel.
- **While the machine is off** or the stack is down, Boxel's calls fail with an ngrok error (`ERR_NGROK_3200`, endpoint offline, or `ERR_NGROK_8012`, upstream refused). Automations retry on their next tick; nothing is lost on the service side.
- **Rotating the key:** `mise run key:new --rotate`, `mise run stack:up`, `boxel keys replace groomrs-snow-model --stdin` (same pipe as above), then drop the old key from `.env` and restart again.

## Things that will surprise you

- **Without `NGROK_URL` the address changes on every restart.** Even though the account had a dev domain, `ngrok http` without `--url` came up on a hostname derived from the machine's IPv6 address (`2136-2600-….ngrok-free.app`, then `61ee-2600-….ngrok-free.app` after a restart). Boxel ties a key's approval to the host its operation sends to, so always set `NGROK_URL`.
- **The free plan allows one agent session.** Stop any other `ngrok` process (a foreground `mise run tunnel`, another project's tunnel) before the service starts, or it fails to connect.
- **Browser interstitial.** ngrok's free domains can answer browser-like requests with a warning page instead of the API. Boxel's operations should send `ngrok-skip-browser-warning: 1` alongside the key.
- **Agent shells and `systemctl --user`.** A shell without a login session (some agent or SSH shells) has no `XDG_RUNTIME_DIR`, and `systemctl --user` fails with "Failed to connect to user scope bus". The `tunnel-service` task sets `XDG_RUNTIME_DIR=/run/user/$(id -u)` and the matching `DBUS_SESSION_BUS_ADDRESS` itself; do the same when calling `systemctl --user` by hand.
- **ngrok from Claude Code.** ngrok has an MCP server (`claude mcp add --transport http --scope user ngrok https://mcp.ngrok.com/mcp`, then sign in from `/mcp`; a running session needs a restart to see a newly added server) and agent skills (`npx skills add ngrok/skills -g -a claude-code`). The MCP's `gw_list_domains` shows the dev domain; `gw_list_endpoints` shows whether the tunnel is up.

## When this moves to hosting

The tunnel is a stopgap. When the service is hosted, its URL changes, so the Boxel operations change and every automation that calls them needs its key approved again. Set `SNOW_MODEL_API_KEYS` in the host's environment the same way; the service code doesn't change.
