---
name: snow-model-testing
description: How groomrs-snow-model is tested — node:test unit tests on native TypeScript, real-SNOWPACK fixtures, the integration suite that runs against the live Compose stack with real Open-Meteo data, how to pick hindcast dates and idempotency keys so reruns stay deterministic, and how CI runs it. Use when adding or changing tests, regenerating fixtures, debugging a failing integration test, or editing .github/workflows/ci.yml.
---

# Testing

Both tiers use `node:test` + `node:assert/strict` on `.ts` files run natively by Node 24. Don't add Vitest or Jest: they transpile, which the no-build setup avoids.

| Tier                             | Command                     | Needs               |
| -------------------------------- | --------------------------- | ------------------- |
| Unit (`test/unit`)               | `mise run test`             | nothing             |
| Integration (`test/integration`) | `mise run test:integration` | `mise run stack:up` |
| Both                             | `mise run test:all`         | the stack           |

Run one file with `node --test test/unit/parse.test.ts`, or filter by name with `mise run test -- --test-name-pattern "phase"`.

**Rebuild before integration runs.** The service under test is the container, which holds a copy of `src/`, so run `mise run stack:up` (it builds) after any `src/` change. A stale image produced a phantom failure once: `profileDepthCm` "didn't work" because the container predated it.

Capture runs to a file (`mise run test:integration > /tmp/it.log 2>&1`) and grep for `✖` / `not ok`. Don't pipe through `tail` and lose the details.

## Unit fixtures

`test/fixtures/vail-base-run.{smet,pro,sno}` are real SNOWPACK 3.7.0 outputs from Vail base, a forecast from 2026-02-01, truncated to 25 hours and 2 profiles. They were produced by the service, not written by hand. To regenerate:

1. Run a refresh.
2. `docker compose cp snow-model:/data/runs/<runId>/output/BASE_run.smet test/fixtures/...`.
3. Truncate it, and update the exact-value assertions in `test/unit/parse.test.ts`.

Column fixtures (`test/unit/column.test.ts`), real SNOWPACK output from El Colorado two months after closing (a forecast from 2026-12-05):

- `el-colorado-base-melt-out.smet`: a melting-out point. A forecast storm builds 21 cm on bare ground (11–13 Dec) and it melts below 5 cm on 15 Dec 17:00.
- `el-colorado-{base,mid}-bare.smet`: an all-points-bare resort, 48 h below 1.1 cm. Their melt-out times (25 Nov, 3 Dec) are what that day's spin-up stored.

Divergence (`test/unit/diverge.test.ts`): `test/fixtures/diverged` is a real failed computation (Blue Mountain summit with `MO_HOLTSLAG`: the partial `.smet` and the stdout log). `test/helpers/fake-snowpack.ts` is an executable SNOWPACK stand-in. In replay mode it replays that failure when the input `.sno` has layers and succeeds from bare ground; `FAKE_SNOWPACK_DEPTH_FACTOR` makes it a deep column, `FAKE_SNOWPACK_SHORT_STEP_WORKS` makes a run with a shorter step succeed, `FAKE_SNOWPACK_NEUTRAL_FAILS` makes the NEUTRAL fallback fail too, and `FAKE_SNOWPACK_SUCCESS_CM` sets the depth a successful run writes. `FAKE_SNOWPACK_FAILURES` lists several failures for one run, each with its time, depth and the setting that gets past it. Point `config.snowpackBin` at it with a stubbed `openMeteo.hourly`, so `runPointResilient` runs with no Docker or database.

Refresh-level recovery (`test/integration/model-recovery.test.ts`) drives `SnowModel` job by job with the fake in plan mode (`FAKE_SNOWPACK_PLAN`: per-station depth, melt, which runs fail, and whether a shorter step works) and stubbed weather. It needs only the stack's Postgres and creates and drops its own scratch database, so it never touches the service's data. It covers a `not_modelled` point, a deep-column advance failure that must not leave the point stuck, and `melted_out_at` carried from one saved state to the next refresh.

To check the refresh-level `not_modelled` path end to end without touching the shared stack, run a host service on another port against its own database (`DATABASE_URL=…/groomrs_snow_model_scratch PORT=8091 DATA_DIR=<scratch> SNOWPACK_BIN=<wrapper>`), with a wrapper around `scripts/snowpack-in-docker.sh` that fails one station's forecast runs. Its worker then can't claim the stack's jobs. Kill it by PID, not `pkill -f "node src/server.ts"`, which also matches the container's process.

**mise's `[env]` overrides variables you set on the command line.** `SNOW_MODEL_URL=http://127.0.0.1:8091 mise exec -- node --test …` still gets `.mise.toml`'s `:8090`, so the tests silently hit the shared stack (and `.env`'s `SNOW_MODEL_API_KEY` comes back too). To point tests at a scratch service, run node by its full path: `env -u SNOW_MODEL_API_KEY SNOW_MODEL_URL=http://127.0.0.1:8091 DATABASE_URL=…/groomrs_snow_model_scratch $(mise which node) --test --test-concurrency=1 test/integration/resorts.test.ts`. The scratch service itself (`node src/server.ts` with `PORT=8091`, its own `DATABASE_URL` and `DATA_DIR`, `WORKER_ENABLED=false`, `SNOWPACK_BIN=scripts/snowpack-in-docker.sh`) creates and migrates its database on start, never restarts the shared Compose project, and is how route changes can be checked end to end while the shared stack serves Boxel. Drop the scratch database afterwards.

Route unit tests (`test/unit/add-resort.test.ts`) build a Fastify app with `registerAuth` (a stub `findCaller`) and `registerRoutes` (a stand-in `resortStore`, `openMeteo: {} as OpenMeteoClient`) and use `app.inject`, so they need no database.

The Open-Meteo client is tested against an injected `fetchImpl` stand-in that answers any date range. Use the client's `now` option to test cache TTL and archive behaviour.

## Integration tests: rules that keep them deterministic

- **Hindcast dates sit in last winter**, where archived weather no longer changes: Blue Mountain and Vail use `asOf 2026-02-01` (initialize, `spinupDays: 30`) and `2026-02-03` (refresh, 48 h).
  - Both resorts have snow then (Blue Mountain summit about 32 cm, Vail summit about 63 cm), so "summit has snow" is a safe assertion.
  - When moving dates to a newer winter, check the ECMWF coverage first (`open-meteo-self-host`).
- **Idempotency keys include `RUN_NONCE`** (`test/helpers/api.ts`), so reruns against the same database create fresh jobs and a fresh lineage. The refresh test then sees its own lineage and must run `advance` + `forecast` per point. Before lineages existed, a rerun reused a 3 Feb checkpoint left by an earlier run and skipped `advance`.
- **"Current season" picks a resort that is in season today, on purpose** (`current-season.test.ts`): a closed season's melting snowpack is where SNOWPACK can diverge, and the in-season test checks a forecast on a real column. A second test picks a resort **out** of season (El Colorado in the northern winter) and asserts the job completes, every point keeps its 337 hours of forcing, and each `column` agrees with its `met` (`present` iff some hour ≥ 5 cm). It doesn't assert `melted_out`: a 14-day forecast storm can make a closed resort's column `present`.
- **Resorts can't be deleted, so no test creates one on the shared stack.** `resort-store.test.ts` creates them in its own scratch database instead (like `model-recovery.test.ts`): `buildServer()` in-process with the worker off and `snowpackBin: '/bin/false'`, `app.inject`, close, build again to check the reload. It talks to no running service, so `SNOW_MODEL_URL` doesn't matter to it. `resorts.test.ts` checks `POST /v1/resorts` against Vail's own config (`200`) and a changed copy (`409`), plus `403`/`400`, with keys it issues itself (`issueKey`, revoked in `after`). Lists of resorts are filtered to the seeds, since a stack may hold resorts added through the API.
- Tests read Postgres directly through `dbQuery` (PG* from `.mise.toml`) to check what was recorded, such as no new `model_runs` on an idempotent retry.
- **Observations can't be deleted, so the observations suite uses fixed observation keys** (`it/...`). Its first batch sends the whole starting set, which amends back whatever an earlier run left changed. Only the batch idempotency keys carry `RUN_NONCE`. Keep any new observation in that starting set, or reruns will see leftovers.
- **State `scenario: 'natural'` in a refresh that must be natural.** The default becomes `managed` once the database holds observations for that resort and season, which the observations suite leaves behind for Blue Mountain 2025/26.
- The observations suite initializes its own lineage and refreshes straight after, because the managed chain builds on the most recent completed spin-up.
- Integration files run serially (`--test-concurrency=1`). The service runs jobs of different resorts side by side (`WORKER_CONCURRENCY`), but never two of one resort together, so a suite that queues jobs for one resort still sees them run in order.
- The integration tests and `docs/api/` describe the same behaviour. When a test pins down something new a client can observe (a status code, an error reason, a series length), check the docs say the same (see the `api-docs` skill).

## Timing

- Warm caches: about 70 s for the integration suite, most of it El Colorado's 6-month spin-up.
- After `stack:down -v` (cold weather cache and Open-Meteo cache): several minutes.

## CI (.github/workflows/ci.yml)

- `check`: `jdx/mise-action`, `pnpm install --frozen-lockfile`, then `mise run typecheck`, `lint` and `test`.
- `integration`: `mise run stack:up` with `OPEN_METEO_CACHE_SIZE=2GB`, then `mise run test:integration`. On failure it uploads `docker compose logs` as the `compose-logs` artifact.
- CI pulls real data from Open-Meteo's public S3 bucket every run. There's nothing to cache usefully: the Open-Meteo cache file is preallocated and service data is per-run.
