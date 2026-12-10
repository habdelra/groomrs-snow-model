# groomrs-snow-model

The GROOMRS snow-model service. For each configured ski resort it pulls hourly weather from a self-hosted [Open-Meteo](https://open-meteo.com/), runs the SLF [SNOWPACK](https://snowpack.slf.ch/) model (with MeteoIO) at the resort's base/mid/summit points, keeps each point's seasonal snowpack state, and serves the raw results over HTTP.

It is the "separate snow-model service" in the GROOMRS system architecture (`groomrs-design/groomrs-system-architecture.md`). Boxel's scheduling pipeline calls it, normalizes the result and publishes cards.

**Building the scheduled jobs that call this service?** Start with `groomrs-design/groomrs-observations-automation-handoff.md`. It says what is ready on both sides, what the forecast-refresh automation has to send and ask for, and what this service still needs before Boxel can call it: a season initialized per resort, and a stable way to reach it (see [Calling it from Boxel](#calling-it-from-boxel)). The calls themselves are in [API (v1)](#api-v1) and [`docs/observations.md`](docs/observations.md).

**What it does not do:**

- **No interpretation.** It returns physical quantities: weather forcing, snow depth, layer densities, grain types, temperatures and so on. Carving quality, condition labels and confidence belong to Boxel's deterministic rules and AI analysis.
- **No imperial units.** Everything is metric (see [Units](#units)). Boxel converts for display.
- **No publishing.** It never writes to Boxel. The pipeline is the publication boundary.

## Stage 1 scope

- Runs locally under Docker Compose. Every caller needs an API key issued to them (stored hashed, see [`docs/api-keys.md`](docs/api-keys.md)), and `mise run tunnel` exposes the service to Boxel over ngrok.
- Two snowpacks per point: **natural** (weather only) and **managed** (weather plus observed grooming and machine snow). See [`docs/observations.md`](docs/observations.md).
- No snowmaking is assumed over the forecast, and no per-resort production rate or base-depth bias is learned yet.
- Seed resorts: Blue Mountain (PA), Vail (CO) and El Colorado (Chile), from the YAML files in `config/resorts`. More can be added at runtime with `POST /v1/resorts` and a key that has the `can_add_resorts` permission; they are stored in the `resorts` table and loaded beside the seeds at startup.

## Prerequisites

- [mise](https://mise.jdx.dev/), which pins Node 24 and pnpm (`.mise.toml`).
- Docker with Compose v2. Open-Meteo wants roughly 8 GB of RAM and an x86-64 CPU with AVX2.

```sh
mise trust && mise install
pnpm install
```

## Quick start

Every endpoint except `GET /health/live` needs an API key, sent as `Authorization: Bearer <key>` ([details](docs/api/overview.md#base-url-and-authentication), [issuing keys](docs/api-keys.md)). Issue one for yourself into `.env` once (the guard skips it when `.env` already has one, since each `key:create` mints a new key and leaves the old one live), then load it into the shell without printing it:

```sh
mise run stack:up                      # Postgres + Open-Meteo + snow-model, waits until healthy
grep -q '^SNOW_MODEL_API_KEY=' .env 2>/dev/null \
  || mise run key:create --name "<you> (local)" --email <you> --env   # once: writes SNOW_MODEL_API_KEY to .env
set -a; . ./.env; set +a               # load the key; never echo it
AUTH="Authorization: Bearer $SNOW_MODEL_API_KEY"

curl -s localhost:8090/health/live                       # {"ok":true}, the only open path
curl -s -H "$AUTH" localhost:8090/health
curl -s -H "$AUTH" localhost:8090/v1/resorts
curl -s -o /dev/null -w '%{http_code}\n' localhost:8090/v1/resorts   # 401 without the key
```

Spin up last winter at Vail and get a 48-hour result (with `AUTH` set as above):

```sh
curl -s -XPOST -H "$AUTH" localhost:8090/v1/resorts/vail-co/seasons/2025-26/initialize \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"vail-2025-26","asOf":"2026-02-01T12:00:00Z","spinupDays":30}'
# → {"jobId":"…"}; poll until status is "complete"
curl -s -H "$AUTH" localhost:8090/v1/jobs/<jobId>

curl -s -XPOST -H "$AUTH" localhost:8090/v1/resorts/vail-co/refresh \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"vail-2026-02-03","asOf":"2026-02-03T06:00:00Z","horizonHours":48}'
curl -s -H "$AUTH" localhost:8090/v1/jobs/<jobId>                       # → resultId
curl -s -H "$AUTH" 'localhost:8090/v1/results/<resultId>?profileDepthCm=20'
```

## Tasks

Run everything through mise. It activates the pinned toolchain and the host-side environment (`PG*`, `OPEN_METEO_URL`, `SNOW_MODEL_URL`, `DATA_DIR`). Task scripts live in `mise-tasks/`; `mise tasks` lists them.

| Task                                                                                                              | What it does                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run stack:up`                                                                                               | Build and start the Compose stack, waiting until every service is healthy.                                                                                                                                                                                       |
| `mise run stack:down`                                                                                             | Stop it. `mise run stack:down -- -v` also deletes the volumes (database, model data, Open-Meteo cache).                                                                                                                                                          |
| `mise run stack:logs [service]`                                                                                   | Follow logs from `snow-model`, `open-meteo` or `postgres`.                                                                                                                                                                                                       |
| `mise run dev`                                                                                                    | Run the service on the host with `node --watch`, against the Compose Postgres and Open-Meteo. Stops the containerized service so port 8090 is free. Without a local `snowpack` binary it runs SNOWPACK from the service image (`scripts/snowpack-in-docker.sh`). |
| `mise run start`                                                                                                  | Run the service on the host without watching.                                                                                                                                                                                                                    |
| `mise run migrate`                                                                                                | Create the database if it's missing, then apply migrations. Also `migrate down [n]`, `migrate create <name>`, `migrate create-removal <name>`.                                                                                                                   |
| `mise run probe:open-meteo [resortId…] [-- --models a,b]`                                                         | Report variable completeness, history reach and forecast reach per point and model.                                                                                                                                                                              |
| `mise run key:create --name <who> --email <email> [--env\|--env-name <VAR>\|--raw] [--stdin] [--can-add-resorts]` | Issue an API key to a person; only its hash is stored. `--can-add-resorts` lets it add resorts. See [`docs/api-keys.md`](docs/api-keys.md).                                                                                                                      |
| `mise run key:list` / `mise run key:revoke <id\|prefix>`                                                          | List keys (never the keys themselves), or revoke one.                                                                                                                                                                                                            |
| `mise run key:copy`                                                                                               | Copy `.env`'s `SNOW_MODEL_API_KEY` to the clipboard without printing it.                                                                                                                                                                                         |
| `mise run tunnel`                                                                                                 | Expose the service over HTTPS with ngrok at `NGROK_URL`. Refuses unless the running service rejects a request without the key and accepts the key in `.env`.                                                                                                     |
| `mise run tunnel-service [install\|uninstall\|status\|logs]`                                                      | Run `tunnel` as a systemd user service that restarts on exit and outlives the terminal. `loginctl enable-linger $USER` also keeps it up without a login and starts it at boot.                                                                                   |
| `mise run typecheck`                                                                                              | `tsc --noEmit`.                                                                                                                                                                                                                                                  |
| `mise run lint` / `mise run lint:fix`                                                                             | ESLint and Prettier.                                                                                                                                                                                                                                             |
| `mise run test`                                                                                                   | Unit tests. No services needed.                                                                                                                                                                                                                                  |
| `mise run test:integration`                                                                                       | Integration tests against the running stack.                                                                                                                                                                                                                     |
| `mise run test:all`                                                                                               | Both.                                                                                                                                                                                                                                                            |

There is no build step. Node 24 runs the TypeScript directly (type stripping), so `node src/server.ts` is the entry point both on the host and in the container.

## Configuration

| Variable                            | Default                 |                                                                                                                                                                                           |
| ----------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                      | –                       | Postgres connection string. When unset, node-postgres reads `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` and `PGDATABASE`.                                                                  |
| `PGSSLMODE`                         | –                       | Set to `require` for a managed Postgres such as RDS.                                                                                                                                      |
| `AUTO_MIGRATE`                      | `true`                  | Create the database if missing and run migrations on startup.                                                                                                                             |
| `OPEN_METEO_URL`                    | `http://127.0.0.1:8080` | Base URL of the Open-Meteo API (self-hosted or hosted).                                                                                                                                   |
| `DATA_DIR`                          | `./data`                | Root for weather cache, run directories, checkpoints and results.                                                                                                                         |
| `PORT` / `HOST`                     | `8090` / `127.0.0.1`    | Listen address (`0.0.0.0` in the container).                                                                                                                                              |
| `SNOWPACK_BIN`                      | `snowpack`              | SNOWPACK executable.                                                                                                                                                                      |
| `SNOWPACK_TIMEOUT_MS`               | `900000`                | Per-run timeout.                                                                                                                                                                          |
| `WORKER_ENABLED` / `WORKER_POLL_MS` | `true` / `1000`         | In-process job worker.                                                                                                                                                                    |
| `WORKER_CONCURRENCY`                | `3`                     | Jobs the worker runs at once. Two jobs of one resort never run together.                                                                                                                  |
| `SNOW_MODEL_API_KEY`                | –                       | Host-side only: the key the local tools, integration tests and `mise run tunnel` call with. In `.env`, written by `key:create --env`.                                                     |
| `SNOW_MODEL_ADMIN_KEY`              | –                       | Host-side only, optional: a key with `can_add_resorts`, for adding resorts with `POST /v1/resorts`. In `.env`, written by `key:create --can-add-resorts --env-name SNOW_MODEL_ADMIN_KEY`. |
| `NGROK_URL`                         | –                       | `mise run tunnel` only: the ngrok domain to serve on, such as `https://<name>.ngrok-free.app`.                                                                                            |
| `OPEN_METEO_CACHE_SIZE`             | `4GB`                   | Compose only: Open-Meteo's on-disk cache, preallocated at full size.                                                                                                                      |

## API (v1)

All numbers are metric, and every numeric field names its unit (`airTempC`, `snowDepthCm`, `densityKgM3`). Times are ISO-8601 UTC. `GET /v1/schema` returns the JSON Schema of the requests and the result document.

**Client documentation lives in [`docs/`](docs/README.md)**: every endpoint with examples, the job lifecycle and idempotency, a field-by-field reference for the result document, and the error codes. This section is a summary.

| Endpoint                                                      |                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                 | SNOWPACK version, Open-Meteo reachability, database and migration head.                                                                                                                                                                                                            |
| `GET /v1/resorts`, `GET /v1/resorts/:id`                      | Resort config, model points and `configVersion`.                                                                                                                                                                                                                                   |
| `POST /v1/resorts`                                            | Add a resort from its config (the YAML schema, as JSON), for keys with `can_add_resorts`. `201` new, `200` identical retry, `409 resort_exists` for a different config under the same id. The season still needs initializing.                                                     |
| `GET /v1/resorts/:id/weather?point=&start=&end=`              | Normalized hourly weather for one point, at most 31 days.                                                                                                                                                                                                                          |
| `POST /v1/resorts/:id/seasons/:season/initialize`             | Seasonal spin-up through the start of `asOf`'s UTC day. Season ids look like `2025-26` (north) or `2026` (south). Body: `{ idempotencyKey, asOf?, spinupDays? }`.                                                                                                                  |
| `POST /v1/resorts/:id/refresh`                                | Advance the saved state to the start of `asOf`'s UTC day with past weather, then run `horizonHours` (≤ 336, the 14-day forecast reach) forward from a copy. Body: `{ idempotencyKey, asOf?, horizonHours?, scenario?, groomingDefault?, snowmakingForecast?, snowmakingSeason? }`. |
| `POST /v1/resorts/:id/observations`                           | Store new or amended grooming, snowmaking and base-depth observations. No model runs. Body: `{ idempotencyKey, through, observations }`.                                                                                                                                           |
| `GET /v1/resorts/:id/observations/latest`                     | The last observation received per kind, so the caller sends only what is newer.                                                                                                                                                                                                    |
| `GET /v1/resorts/:id/observations?kind=&from=&to=&revisions=` | What is stored; `revisions=all` includes superseded revisions.                                                                                                                                                                                                                     |
| `GET /v1/jobs/:id`                                            | `queued`, `running`, `blocked`, `complete` or `failed`, plus per-point progress, the error and `resultId`.                                                                                                                                                                         |
| `GET /v1/results/:id`, `GET /v1/resorts/:id/results/latest`   | The result document. `?profileDepthCm=N` keeps only layers within N cm of the surface.                                                                                                                                                                                             |
| `GET /v1/runs/:runId/files/<path>`                            | Native files from a run: `io.ini`, `input/*.smet`, `output/*.pro` and so on.                                                                                                                                                                                                       |

Jobs are idempotent: reposting the same body with the same `idempotencyKey` returns the existing job, and reusing a key for a different body is a `409`. A job is `blocked` when it can't proceed until something changes: `not_initialized`, `before_spinup`, `weather_coverage` or `unknown_resort`.

A result document holds, for each point:

- `state`: the checkpoint the forecast started from, and its lineage;
- `forcing`: hourly weather;
- `met`: SNOWPACK's hourly series, such as snow depth, SWE, surface temperature, energy fluxes, new snow and skier penetration;
- `profiles`: layer stacks every 3 h, surface first, with density, temperature, liquid water, grain size, bond size, grain type and hand hardness.

Each point also has `column`: whether the natural snowpack has a usable snow column (≥ 5 cm) over the window, `present`, `melted_out` or `not_modelled` (a managed result adds `managed.column`). A point that has melted out or that SNOWPACK cannot model never fails the job. It also carries provenance (weather model and retrieval time, whether the weather was archived or forecast, SNOWPACK and service versions) and any data gaps.

A refresh is `managed` when the resort has observations for the season, unless the body says `"scenario": "natural"`. A managed result's points are the managed snowpack, and each carries `managed`: the natural depth for comparison, the grooming passes and machine snow applied, and what was done about each base-depth reading.

### Units

SNOWPACK and SMET files on disk keep SNOWPACK's native SI units (K, m, fractions). Everything else is metric: °C, cm for depths and heights, mm for water, kg/m³, m/s, W/m² and %. All conversions live in `src/units.ts`.

## How it works

```text
Open-Meteo (self-hosted, reads Open-Meteo's public S3 bucket)
  └─ hourly weather per point (elevation-downscaled), cached by month under DATA_DIR/weather
       └─ SMET forcing (TA K, RH 0–1, VW, DW, ISWR, PSUM, PSUM_PH, CLD oktas)
            └─ SNOWPACK + MeteoIO (ILWR from AllSkyLW, phase fallback PRECSPLITTING)
                 ├─ past weather → saved state (.sno checkpoint), one lineage per spin-up
                 └─ forecast → run from a copy of the state, never saved
                      └─ parse .smet/.pro → result document (metric)
```

- **Model points** follow vertical drop: 1 point under 300 m, base and summit under 800 m, otherwise base, mid and summit.
- **Seasons**: a northern season spans the new year (`2025/26`), a southern one is a calendar year. Spin-up starts `spinupDays` (default 75) before the typical opening, from bare ground.
- **Jobs** live in Postgres and run in an in-process worker, up to `WORKER_CONCURRENCY` at once but never two of one resort together. A running job holds a lease. If the process dies, the lease lapses and the job is claimed again, resuming from the checkpoints it already saved.

## Data layout

Files under `DATA_DIR`, in the tools' native formats:

```text
weather/open-meteo/<model>/<resort>/<point>/<YYYY-MM>.<hash>.json   raw responses (archived months never refetched)
runs/<runId>/io.ini, input/<POINT>.smet, input/<POINT>.sno,         one SNOWPACK execution
            output/<POINT>_run.{smet,pro,sno,haz}, snowpack.*.log, weather-sources.json
states/<resort>/<point>/<season>/<validTime>.<runId>.sno            checkpoints
results/<resultId>.json                                             result documents
```

Postgres tables (`migrations/`):

| Table                    | Holds                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs`                   | One row per requested job, with its idempotency key, status, lease and error.                                                                                                           |
| `model_runs`             | One SNOWPACK execution: point, kind, window, versions and run directory.                                                                                                                |
| `state_checkpoints`      | Saved state per point and valid time, with its lineage, its scenario (natural or managed), when its snow column melted out and, for managed states, a hash of the inputs that built it. |
| `observations`           | Every observation received, append-only, with a revision per amendment.                                                                                                                 |
| `observation_batches`    | Each observations request: idempotency key, the `through` time stated, and the answer given.                                                                                            |
| `base_depth_resolutions` | What the model did about one base-depth reading at one point.                                                                                                                           |
| `results`                | Result documents.                                                                                                                                                                       |

## Observations

Boxel sends what it observed; the service stores it and applies it in the managed snowpack. [`docs/observations.md`](docs/observations.md) has the full description.

- **Grooming** is applied on the nights it was seen. SNOWPACK only has a fixed nightly schedule, so the managed chain runs the past one day per SNOWPACK run and sets the switch per day.
- **Base depth** is never copied in. Machine snow is read from how the resort's figure changes: a rise between readings beyond what the model explains is answered with hours of machine snow on hours cold enough to make it, and a fall takes machine snow back. A figure that sits still, or sits far from an unseeded model, adds nothing.
- **Snowmaking sightings** sharpen where that machine snow goes. They never say how much was made.
- **An amendment to a past day** re-runs from that day. Each saved managed state carries a hash of its inputs, so states built from superseded observations are simply not reused.

## Adding a resort

Add `config/resorts/<id>.yaml` (elevations in metres; cite your sources), run `mise run probe:open-meteo <id>` to pick a weather model, then initialize a season. `.claude/skills/add-a-resort` has the details.

## Tests

- **Unit** (`test/unit`, `node:test`): unit conversions, season maths, the resort registry, the SMET writer, and parsers checked against real SNOWPACK output fixtures.
- **Integration** (`test/integration`): runs against the live stack with real data. It covers:
  - health checks;
  - weather for every point of every resort;
  - full hindcasts for Blue Mountain and Vail (spin-up, advance, forecast, file download, profile trimming);
  - idempotency and blocked jobs;
  - El Colorado's current season through a live forecast.

CI (`.github/workflows/ci.yml`) runs the type check, lint and unit tests in one job, and the integration suite against the Compose stack in another.

## Calling it from Boxel

Boxel's automations call the service through `callApi` operations, so it has to be reachable over HTTPS with a key. Until it is hosted, it runs here and ngrok tunnels to it:

```sh
grep -q '^SNOW_MODEL_API_KEY=' .env 2>/dev/null \
  || mise run key:create --name "Local tools" --email <you> --env   # key for the local tools, in .env (skip if the quick start made one)
mise run tunnel-service install   # ngrok on NGROK_URL, kept running; refuses unless keys are enforced
mise run key:create --name "Boxel <workspace> automations" --email <you> --raw \
  | boxel keys add groomrs-snow-model --stdin                  # Boxel's own key, never displayed
```

- **Keep the domain stable.** A Boxel key approval is tied to the host its operation sends to, so a new URL means new operations and a new approval. Put the account's ngrok dev domain in `.env` as `NGROK_URL`.
- **Full setup, operations and gotchas:** [`docs/tunnel.md`](docs/tunnel.md).
- **Initialize each resort's season** before its first refresh (`POST /v1/resorts/:id/seasons/:season/initialize`). A refresh is blocked until then.
- **Keep the tunnel running** with `mise run tunnel-service install`: a systemd user service that restarts it whenever it exits. The Compose stack restarts with Docker. A run while either is down gets an error from ngrok, and the automation retries on its next tick.

See [authentication](docs/api/overview.md#base-url-and-authentication) for what callers send.

## Licences and attribution

- Weather data: [Open-Meteo](https://open-meteo.com/), CC BY 4.0. Attribution is required wherever the data is shown. The Open-Meteo server is AGPL-3.0 and runs unmodified in its own container.
- [SNOWPACK](https://snowpack.slf.ch/) and MeteoIO by WSL Institute for Snow and Avalanche Research SLF, LGPL-3.0. They are installed from SLF's release `.deb` (version pinned in the `Dockerfile`).
