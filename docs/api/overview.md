# API overview

The snow-model service models the snowpack at a ski resort's base, mid and summit points. It pulls hourly weather from [Open-Meteo](https://open-meteo.com/en/docs), runs [SNOWPACK](https://snowpack.slf.ch/), the snow-cover model from the WSL Institute for Snow and Avalanche Research SLF, and returns **raw physical quantities**: weather forcing, snow depth, snow water equivalent, energy fluxes and layer-by-layer snow profiles.

It models the **natural** snowpack from weather alone, and, once you send it grooming, snowmaking and base-depth observations, a **managed** snowpack that adds the grooming and machine snow they imply.

It does not interpret them. There are no condition labels, carving scores or confidence values in any response; deriving those is the client's job.

## Base URL and authentication

| Environment                          | Base URL                                    |
| ------------------------------------ | ------------------------------------------- |
| Local (Docker Compose)               | `http://127.0.0.1:8090`                     |
| Local, tunnelled (`mise run tunnel`) | the ngrok domain in `NGROK_URL`, over HTTPS |

Every request except [`GET /health/live`](endpoints.md#get-healthlive) must carry an API key issued to the caller ([how keys are issued](../api-keys.md)):

```http
Authorization: Bearer <key>
```

A request without a key, or with a key that is unknown or revoked, gets `401` with `error: "unauthorized"` and a `WWW-Authenticate: Bearer` header ([Errors](errors.md)). The key is accepted only in the `Authorization` header, never in the query string.

Every key may read and run the model. Adding a resort ([`POST /v1/resorts`](endpoints.md#post-v1resorts)) also needs the key's `can_add_resorts` permission; any other key gets `403` with `error: "forbidden"`.

Boxel calls the service through `callApi` operations whose `authorization` header takes the key from a workspace key share (`Bearer {{apiKey}}`). A request through an ngrok free domain should also send `ngrok-skip-browser-warning: 1`, so ngrok never answers with its browser interstitial instead of the API.

All request and response bodies are JSON (`application/json`), except the [native run files](endpoints.md#get-v1runsrunidfilespath), which are plain text. Send `content-type: application/json` with every `POST` body.

## Conventions

### Units

Everything is metric, and **every numeric field names its unit in its name**:

| Suffix     | Unit                      | Example                    |
| ---------- | ------------------------- | -------------------------- |
| `C`        | degrees Celsius           | `airTempC`                 |
| `Cm`       | centimetres               | `snowDepthCm`              |
| `Mm`       | millimetres (water)       | `sweMm`, `precipitationMm` |
| `M`        | metres                    | `elevationM`               |
| `Ms`       | metres per second         | `windSpeedMs`              |
| `Wm2`      | watts per square metre    | `sensibleHeatWm2`          |
| `KgM3`     | kilograms per cubic metre | `densityKgM3`              |
| `Pct`      | percent (0–100)           | `relativeHumidityPct`      |
| `Fraction` | fraction (0–1)            | `albedoFraction`           |
| `Deg`      | degrees from north        | `windDirectionDeg`         |
| `Hpa`      | hectopascals              | `surfacePressureHpa`       |
| `MmPerH`   | millimetres per hour      | `snowfallRateMmPerH`       |
| `MjM2`     | megajoules per m²         | `coldContentMjM2`          |

There are no imperial units anywhere. Convert on the client for display.

Most measured values are **nullable**. `null` means the value was missing from the source.

- **Weather** (`forcing` in results, and the weather endpoint) is passed through from Open-Meteo as is. The service never invents or interpolates a value, so missing hours stay `null`.
- **Model output** (`met` and `profiles`) comes from SNOWPACK, whose [MeteoIO](https://meteoio.slf.ch/doc-release/html/index.html) preprocessor fills short weather gaps and generates incoming longwave radiation before the model runs. A `met` value can therefore exist for an hour whose `forcing` value is `null`.

### Times

- All times are ISO-8601 in UTC, and responses always use the form `2026-02-03T00:00:00.000Z`.
- `asOf` in a request body must be a full ISO-8601 UTC time with a `Z` suffix, such as `2026-02-03T06:00:00Z`. An offset (`+02:00`) or a bare date (`2026-02-03`) is rejected with `400`.
- The weather endpoint's `start` and `end` query parameters are more lenient: anything JavaScript's `Date` can parse is accepted, including offsets and bare dates, and is converted to UTC. Encode `+` as `%2B` in a query string. Sending UTC with `Z` keeps this unambiguous.
- In hourly series, `time` is the hour the value is **valid at**. Instantaneous quantities (temperature, humidity, wind, cloud cover, pressure) are values at that instant. Sums and means (precipitation, rain, snowfall, shortwave radiation) cover the **preceding** hour, following Open-Meteo. The row at `03:00` holds the precipitation that fell from `02:00` to `03:00`. To total a UTC day from 00:00 to 24:00, sum the rows from `01:00` through the next day's `00:00`.
- Model runs work in whole UTC days: an `asOf` of `2026-02-03T06:00:00Z` means "state at `2026-02-03T00:00:00Z`".

### Resorts and model points

A resort is identified by a slug such as `vail-co`. [`GET /v1/resorts`](endpoints.md#get-v1resorts) lists them: a few built into the service, and any added with [`POST /v1/resorts`](endpoints.md#post-v1resorts). Both kinds behave the same, and a resort is never changed or removed through the API. Each resort is modelled at one to three **points**, chosen from its vertical drop:

| Vertical drop | Points                  |
| ------------- | ----------------------- |
| < 300 m       | `mid`                   |
| 300–799 m     | `base`, `summit`        |
| ≥ 800 m       | `base`, `mid`, `summit` |

Each point is an independent, flat, open-field snow column at the given elevation. Use the `points` array from the resort endpoint rather than assuming all three exist.

Every resort also has a `configVersion`, a 12-character hash of the resort's whole configuration and the SNOWPACK settings. An added resort's is computed the same way as a built-in one's, so the same config gives the same `configVersion` however it was added. It changes whenever any of that changes, including fields that don't affect the model, such as the resort's `name` or `sources`. Result documents record the `configVersion` that produced them. When it changes, the season has to be [initialized](endpoints.md#post-v1resortsidseasonsseasoninitialize) again before refreshes work.

### Seasons

The model keeps snowpack state per season, so seasons are part of the API:

| Hemisphere | Season runs             | Season id in a URL | Season id in a response |
| ---------- | ----------------------- | ------------------ | ----------------------- |
| `north`    | 1 July – 30 June        | `2025-26`          | `2025/26`               |
| `south`    | 1 January – 31 December | `2026`             | `2026`                  |

Note the different separator: URLs use a hyphen (`2025-26`), while response bodies use a slash (`2025/26`).

### Versioning

Paths are prefixed `/v1`, and result documents carry `"schemaVersion": "groomrs-snow-model/v1"`. Within v1, fields may be **added** but are never renamed, removed or changed in unit or meaning; any such change ships as v2. Clients should ignore fields they don't recognise. String enums (a `reason`, `readAs`, `readAsReason` or `status`) may also gain values within v1: treat an unknown value as opaque, never as an error.

## How the model works, from a client's point of view

The model has to build up a season's snowpack from bare ground before it can say anything about today. This happens in two job types:

1. **Initialize** (once per season, per configuration). A **spin-up** runs SNOWPACK from bare ground, starting `spinupDays` before the resort's typical opening day, through to the day you name. Spinning up is how a model builds a realistic starting state when no measured one exists. The snowpack at any date depends on all the weather since the first snowfall, so the run has to start before the snow does. It saves the resulting snowpack state for each point as a checkpoint. This can take minutes.
2. **Refresh** (as often as you like). First the saved state is advanced to the start of `asOf`'s UTC day using Open-Meteo's weather for the past hours, and that becomes the new checkpoint. Then the model runs forward `horizonHours` from a **copy** of that state, using Open-Meteo's forecast for future hours. The "past" weather is weather-model data (for example [ECMWF IFS](https://open-meteo.com/en/docs/ecmwf-api)), not station observations. The forecast never touches the saved state, so forecast error doesn't accumulate. A refresh produces a [result document](result-document.md).

Both are **asynchronous jobs**: you `POST` to create one, then poll `GET /v1/jobs/:id` until it finishes. See [Jobs](jobs.md).

### Observations and the managed snowpack

A third kind of call, **observations**, feeds the managed snowpack:

1. **Send observations** ([`POST /v1/resorts/:id/observations`](endpoints.md#post-v1resortsidobservations)): grooming seen on webcams, snowmaking seen, the base depth the resort reports, and manual entries, including "nothing seen" records. The service stores them, with revisions when you amend one, and runs nothing. This call is synchronous.
2. **Ask what it holds** ([`GET /v1/resorts/:id/observations/latest`](endpoints.md#get-v1resortsidobservationslatest)) before the next batch, and send only what is newer.
3. **Refresh.** Once a resort has observations for a season, or the season was initialized with its reported base depth (`baseDepthCm`), refreshes in that season are **managed** unless the request says `"scenario": "natural"`. A managed refresh applies every stored observation, day by day from the season's spin-up state, and forecasts from the result. Each point of a managed result carries a [`managed`](result-document.md#managed) block saying what was applied, with the natural depth beside the managed one.

Observations dated before the season's spin-up state are stored but not applied. The concepts, and the rules that turn observations into grooming and machine snow, are in [Observations](../observations.md).

## End-to-end example

```sh
BASE=http://127.0.0.1:8090
AUTH="Authorization: Bearer $SNOW_MODEL_API_KEY"   # your key; see Base URL and authentication

# 1. Find the resort and its model points.
curl -s -H "$AUTH" $BASE/v1/resorts/vail-co

# 2. Initialize the 2025/26 season through 1 Feb 2026.
curl -s -XPOST -H "$AUTH" $BASE/v1/resorts/vail-co/seasons/2025-26/initialize \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"initialize/vail-co/2025-26","asOf":"2026-02-01T12:00:00Z","spinupDays":30}'
# → 202 {"jobId":"9465f067-…","created":true,"job":{…,"status":"queued"}}

# 3. Poll until the job leaves "queued"/"running".
curl -s -H "$AUTH" $BASE/v1/jobs/9465f067-…
# → {"status":"complete","resultId":null,…}   (initialize jobs produce no result)

# 4. Refresh: advance to 3 Feb and run 48 hours forward.
curl -s -XPOST -H "$AUTH" $BASE/v1/resorts/vail-co/refresh \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"refresh/vail-co/2026-02-03","asOf":"2026-02-03T06:00:00Z","horizonHours":48}'
# → 202 {"jobId":"05557bb1-…",…}

# 5. Poll the refresh job; when complete it carries a resultId.
curl -s -H "$AUTH" $BASE/v1/jobs/05557bb1-…
# → {"status":"complete","resultId":"69a02752-…",…}

# 6. Fetch the result, keeping only the top 20 cm of each snow profile.
curl -s -H "$AUTH" "$BASE/v1/results/69a02752-…?profileDepthCm=20"
```

A daily pipeline normally initializes each season once, then calls refresh once per run with an idempotency key derived from the job kind, resort and date (for example `refresh/vail-co/2026-02-03`), so retries never duplicate work.

### With observations

The same pipeline with observations, at Blue Mountain (the ids are from the live stack and run through the other documents):

```sh
# 1. What does the service already hold?
curl -s -H "$AUTH" $BASE/v1/resorts/blue-mountain-pa/observations/latest
# → {"through":"2026-02-20T12:00:00.000Z","lastChangedAt":"…","latest":{…},"counts":{…}}

# 2. Send everything newer, with what you have sent up to.
curl -s -XPOST -H "$AUTH" $BASE/v1/resorts/blue-mountain-pa/observations \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"docs/blue-mountain-pa/obs/2026-02-21T12:00Z","through":"2026-02-21T12:00:00Z","observations":[…]}'
# → 201 {"batchId":"2e650e03-…","counts":{"accepted":3,"amended":0,"unchanged":0},"earliestAffected":"2026-02-21T00:30:00.000Z",…}
# (A second batch with a staff amendment followed, through 2026-02-21T15:00:00Z.)

# 3. Refresh. The resort has observations for 2025/26, so this is managed.
curl -s -XPOST -H "$AUTH" $BASE/v1/resorts/blue-mountain-pa/refresh \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"docs/refresh/blue-mountain-pa/2026-02-20/managed","asOf":"2026-02-20T06:00:00Z","horizonHours":48,"snowmakingForecast":"predicted"}'
# → 202 {"jobId":"b188223d-…",…}

# 4. Poll, then fetch the result.
curl -s -H "$AUTH" $BASE/v1/jobs/b188223d-…
# → {"status":"complete","resultId":"a3ed6917-…",…}
curl -s -H "$AUTH" "$BASE/v1/results/a3ed6917-…?profileDepthCm=20"
# → {"scenario":"managed","provenance":{…,"observationsThrough":"2026-02-21T00:00:00.000Z","managedRulesVersion":"managed/5"},"points":[{…,"managed":{…}}],…}
```

Observations sent after a refresh job was created don't reach it, and a retry with the same key returns the same job. Refresh with a new key to apply them (see [Idempotency](jobs.md#idempotency)).

### Adding a resort

A resort that isn't listed yet is added with [`POST /v1/resorts`](endpoints.md#post-v1resorts), using a key with the `can_add_resorts` permission. The body is the resort's config (location, elevations, season, weather model); the response is the resort as `GET /v1/resorts/:id` returns it, with its model points and `configVersion`. Adding runs nothing: initialize the resort's current season (step 2 of the [end-to-end example](#end-to-end-example)) before its first refresh. Resending the same config is a safe retry; a different config under the same id is refused with `409 resort_exists`.

## Data attribution

Weather data comes from [Open-Meteo](https://open-meteo.com/) under CC BY 4.0. **Attribution is required wherever the data is shown**, including values derived from it. Snow modelling uses [SNOWPACK](https://snowpack.slf.ch/) by the WSL Institute for Snow and Avalanche Research SLF.
