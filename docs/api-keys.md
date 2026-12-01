# API keys

Every request to the snow-model service except [`GET /health/live`](api/endpoints.md#get-healthlive) needs an API key, sent as `Authorization: Bearer <key>` ([what callers send](api/overview.md#base-url-and-authentication)). This document is for whoever runs the service and issues keys.

## How keys are kept

- A key is `gsm_` followed by 32 random bytes (base64url). It is shown **once**, when it's created.
- The database (`api_keys`) stores only its **SHA-256 hash**, never the key. A request is matched by hashing the key it sends. A lost key can't be recovered, only replaced.
- Each key is **issued to a person**: a name and an email, so whoever is behind a caller's traffic can be followed up. The service adds the key's name to the log line of every request it authenticates (`"apiKey": "<name>"`).
- `last_used_at` records when a key was last used (refreshed at most once a minute). A **revoked** key stops working at once and stays listed, so past use stays attributable.

## Issuing, listing and revoking

```sh
mise run key:create --name "Boxel groomrs-beta automations" --email someone@example.com
#   created gsm_AbCdEf… (<id>) for Boxel groomrs-beta automations
#   key (shown once, only its hash is stored): gsm_…
mise run key:list
#   gsm_AbCdEf…  <id>  live  Boxel groomrs-beta automations <someone@example.com>  created …  last used …
mise run key:revoke <id or gsm_ prefix>
```

`key:create` options:

| Option    | Effect                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--env`   | Saves the key to `.env` as `SNOW_MODEL_API_KEY` instead of printing it. The local tools, the integration tests and `mise run tunnel`'s self-check use that key.           |
| `--raw`   | Writes only the key to stdout (the summary goes to stderr), for a pipe: `mise run key:create … --raw \| boxel keys add groomrs-snow-model --stdin`. Nothing is displayed. |
| `--stdin` | Imports an existing secret (at least 32 characters) instead of generating one, e.g. when moving a caller's key to a new deployment.                                       |

The tasks talk to the database with the same `DATABASE_URL` / `PG*` settings as the service, and apply migrations first, so they work against a fresh database.

Issue **one key per caller** (Boxel's automations, the local tools, a teammate's script) rather than sharing one, so each can be revoked and attributed on its own.

## Replacing a key

1. Issue the new key and give it to the caller (for Boxel, `--raw` piped into `boxel keys replace groomrs-snow-model --stdin`).
2. Once the caller is using it (`key:list` shows its `last used`), revoke the old one.

Both keys work in between, so there is no gap.

## Tests

The integration tests call with `SNOW_MODEL_API_KEY` when it's set. Otherwise, as in CI's fresh stack, `test/helpers/api.ts` issues a key named "integration tests" in the stack's database on first use.
