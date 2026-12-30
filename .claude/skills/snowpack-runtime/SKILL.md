---
name: snowpack-runtime
description: How this service drives the SLF SNOWPACK model (3.7.0, with MeteoIO 2.11) — the ini template and the keys it relies on, the SMET forcing we write and its native SI units, how .smet/.pro outputs map to the metric contract (units_offset/units_multiplier traps included), grooming and technical snow (PSUM_TECH) as measured on 3.7.0, checkpoint/resume semantics, lineages and the managed chain, and how to run SNOWPACK by hand inside the container. Use when changing config/snowpack/base.ini.tmpl, src/weather/smet.ts, src/snowpack/*, checkpoint logic in src/jobs/model.ts, or when a run fails or produces odd output.
---

# SNOWPACK runtime

SNOWPACK is a native C++ CLI: `snowpack -c io.ini -e YYYY-MM-DDTHH:MM`. It reads SMET forcing plus an initial `.sno` snow file and writes an hourly `.smet` time series, a `.pro` profile file and a final `.sno` state. We install SLF's prebuilt `Snowpack-3.7.0-x86_64.deb`, which bundles MeteoIO 2.11.0.

## Install facts

- The `.deb` needs `GLIBCXX_3.4.32`, so Debian bookworm (and `node:*-bookworm`) can't run it: `version 'GLIBCXX_3.4.32' not found`. The image is `ubuntu:24.04`, with Node copied from the official image.
- Ubuntu's Docker image excludes `/usr/share/doc` from dpkg installs, so the SLF examples aren't in the container. Extract them on the host with `dpkg-deb -x Snowpack-3.7.0-x86_64.deb x` and look under `x/usr/share/doc/snowpack/examples`.
- The MeteoIO headers in the `.deb` (`x/usr/include/meteoio/...`) are the best documentation for generator and filter syntax.
- The bare `snowpack` invocation prints `Snowpack version 3.7.0 …`. `snowpackVersion()` parses that.

## The run directory

Each execution gets `DATA_DIR/runs/<runId>/`:

```text
io.ini                      rendered from config/snowpack/base.ini.tmpl
input/<POINT>.smet          forcing (station id = point id upper-cased: BASE, MID, SUMMIT)
input/<POINT>.sno           initial state (bare ground, or a copied checkpoint)
output/<POINT>_run.smet     hourly time series (EXPERIMENT = run)
output/<POINT>_run.pro      profiles (forecast runs only)
output/<POINT>_run.sno      final state → becomes a checkpoint for past-weather runs
snowpack.stdout.log / .stderr.log, weather-sources.json
```

Re-run any run by hand (paths in `io.ini` are absolute inside the container):

```sh
docker compose exec snow-model bash -c 'cd /data/runs/<runId> && snowpack -c io.ini -e 2026-02-05T00:00'
```

## Forcing (src/weather/smet.ts)

Fields are `timestamp TA RH VW DW ISWR PSUM PSUM_PH CLD`, `tz = 0` (UTC), in native SI:

| Field   | Unit            | From Open-Meteo                                                                          |
| ------- | --------------- | ---------------------------------------------------------------------------------------- |
| TA      | K               | `temperature_2m` + 273.15                                                                |
| RH      | 0–1             | `relative_humidity_2m` / 100                                                             |
| VW / DW | m/s / °         | `wind_speed_10m` (requested in m/s), `wind_direction_10m`                                |
| ISWR    | W/m²            | `shortwave_radiation`                                                                    |
| PSUM    | mm per hour     | `precipitation`                                                                          |
| PSUM_PH | 0 snow … 1 rain | `rain / (rain + snowfall_cm × ρ_new/100)`, ρ_new = 100 kg/m³; nodata when dry or unknown |
| CLD     | oktas 0–8       | `cloud_cover` % × 8 / 100                                                                |

- **ILWR** isn't provided. `ALLSKY_LW` (Unsworth) generates it from TA, RH and CLD. MeteoIO's TauCLD reads a field named `CLD` as cloud cover in oktas, and without it estimates clearness from ISWR.
- **PSUM_PH** gaps are filled by `PRECSPLITTING` (THRESH, 274.35 K). Generators only fill nodata, so our computed phase wins whenever it exists.
- **TSG** is a constant 273.15 K (snow on unfrozen ground). There is no soil model (`SNP_SOIL = false`).
- Heights: wind at 10 m, temperature and humidity at 2 m (`HEIGHT_OF_WIND_VALUE`, `HEIGHT_OF_METEO_VALUES`).

**The forcing must start before the `.sno` ProfileDate.** With data starting exactly at the ProfileDate, the first precipitation accumulation step fails and SNOWPACK logs `missing { precipitation }` / `No valid data for station`. It then **exits 0 having simulated nothing**. `runPoint` therefore fetches from one day before the start, and `runSnowpack` judges success by the output `.smet` reaching the requested end time, not by the exit code.

## Numerical stability: `ATMOSPHERIC_STABILITY`

Use `MO_MICHLMAYR`, not `MO_HOLTSLAG`. SLF's research examples use `MO_HOLTSLAG`, but they also have measured surface temperatures (`MEAS_TSS = true`). Without them, a ~1 cm early-season snowpack under very dry air diverges:

- Latent cooling pins at −250 W/m² and the modelled surface runs to −87 °C.
- SNOWPACK logs `Temperature out of bound at beginning of iteration!` / `Snowpack computation not completed` and stops partway.

The reproducer is Blue Mountain summit, initialized with `asOf 2026-02-01` and `spinupDays 5` (failed on 2025-12-01T21:00). It's now the integration test "a thin early-season snowpack under dry air runs to completion".

On that case, `MO_MICHLMAYR`, `NEUTRAL` (used in SLF's operational example) and `MO_LOG_LINEAR` all completed; Holtslag didn't.

To debug any failing run, copy its run directory, sed the paths in `io.ini` to the copy, vary one key, and rerun SNOWPACK in the image. Runs are fully reproducible from their directory.

## Melted-out columns and failed computations (src/snowpack/column.ts, runPointResilient)

`MO_MICHLMAYR` made the divergence rarer, not impossible. El Colorado's base once diverged in CI while a 5 cm pack melted to 1.4 cm, two months after closing, and completed locally on the same weather: such a run sits on a numerical edge. So no job fails because of it:

- **What a failure looks like (measured, 3.7.0).** Exit code 1. stdout has `[E] [<model time>] [Snowpack.cc:998] Temperature out of bound at beginning of iteration!` then `[Snowpack.cc:2170] Snowpack computation not completed`. The output `.smet` is written up to the failing step, and its last row is already garbage (surface −87 °C, depth jumping). No output `.sno`. `runSnowpack` turns this into `SnowpackComputationError` (`computationFailure()` reads the first timed `[E]` line); `runPoint` wraps it in `ModelDivergedError` carrying the partial output and the full forcing.
- **`runPointResilient`** runs every spin-up, advance, managed day and forecast, and recovers in this order (at most 6 recoveries per run: both fallbacks and four restarts):
  1. Under `COLUMN_THRESHOLD_CM` (5 cm) at the last output hour before the failing step's hour: restart from `bareGroundSno` at that hour and join the hours. Measured on the Holtslag reproducer: restarting at 20:00 from bare ground with the same diverging settings completed through 1 Feb with 31 cm at the summit.
  2. Deeper, and no machine snow in the hours being repeated: repeat the same span from the same state with `CALCULATION_STEP_LENGTH = 5.0` (`renderIni`'s `stepMinutes`; the precipitation period changes with it). Measured on Mammoth's summit (forecasts of 30 Dec 2026): at 15 minutes `MO_MICHLMAYR` failed on 1 Jan at 12:30, 167 cm deep in near-calm air (0.5 m/s). At 10, 5 and 1 minutes it completed. Over the 40 forecast runs of that day without machine snow that finish at both steps, a 5-minute step moved the final depth by at most 1.4 cm. Hours with machine snow skip this: `PSUM_TECH` is per step, and a 10-minute step took Blue Mountain's summit from 142 to 215 cm, a 5-minute step to 425 cm.
  3. Still failing: repeat the same span from the same state with `ATMOSPHERIC_STABILITY = NEUTRAL` (`renderIni`'s `stability`, set per run in code, never in the template, so `configVersion` is unchanged), keeping the shorter step if it was tried. `NEUTRAL` completed on the reproducer where Holtslag diverged. On Mammoth's summit at 15 minutes it reached a −61 °C surface and failed on 9 Jan as snowfall began; at 5 minutes it completed, with −26 °C at the coldest.
  4. Still failing: a run that saves state (`onDeepFailure: 'bare_ground'`) restarts from bare ground at that hour anyway. Without this a lineage is stuck: runs are reproducible, so every later refresh would re-run the same hours from the same checkpoint and fail the same way. A forecast (`'throw'`) throws, and the refresh reports the point `column.state: 'not_modelled'` with its forcing and empty `met`/`profiles`.

  Every failed run is recorded in `model_runs`; restarts and fallbacks go to `provenance.bareGroundRestarts` / `stepFallbacks` / `stabilityFallbacks`. A thrown `ModelDivergedError` carries what was tried (`startedAt`, `restarts`, `stepFallbacks`, `fallbacks`, `failedRuns`).

- **Melt-through at a saved state.** `#saveCheckpoint` saves a run as bare ground when `meltedThrough()`: it reached ≥ 5 cm, ends below it (above 0), **and** lost ≥ 25 % of its SWE since the last hour at or above 5 cm (`MELT_SWE_LOSS_FRACTION`). Depth alone is wrong: settling and grooming shrink fresh or machine snow below 5 cm at the same SWE, and dropping that would erase every small early-season storm overnight, and the managed chain's machine snow. Snow that never reached 5 cm is kept. `MANAGED_RULES_VERSION` is `managed/2` for this.
- **`state_checkpoints.melted_out_at`** carries when the depth last fell below 5 cm, from state to state while it stays below (null while present, never present, or saved before the column existed). It is `column.meltedOutAt` when the window has no column.
- `test/fixtures/diverged` is the real Holtslag failure. `test/helpers/fake-snowpack.ts` replays it, and in plan mode fakes whole jobs (`test/integration/model-recovery.test.ts`).
- A managed refresh also runs a natural forecast per point, for `points[].column` (the natural column). It is recorded in `model_runs` but not listed in `files.runs`.

## Outputs → contract (src/snowpack/parse.ts)

Adding or changing a `met` or layer field changes the contract clients read. Document it in `docs/api/result-document.md`, with its unit, a plain-language meaning and a source link. The same applies to changes in how refresh picks and advances checkpoints (`jobs.md`, `endpoints.md`) and to the `weather_coverage` rules in `point-run.ts` (`jobs.md`, `result-document.md`). See the `api-docs` skill.

**SMET output values are not SI as written.** The header's `units_offset` and `units_multiplier` convert them: TA and TSS are written in °C with offset 273.15; HS, HN* and SWE-like depths in cm with multiplier 0.01; `PSUM24` in mm with multiplier 0.001; `hoar_size` in mm with 0.001. `parseSmet` applies offset and multiplier to get SI, and `MET_FIELDS` then converts SI to contract metric. When adding a field, check its multiplier in a real output header first: `PSUM24` was once mapped as mm and came out 1000× too small.

`plot_unit` in the header is misaligned with `fields`, so don't trust it. Use the multipliers.

**`.pro` profiles** are blocks starting `0500,DD.MM.YYYY HH:MM:SS`. Each following line is `code,nElems,v1..vn`, bottom to top:

| Code        | Meaning                                                          |
| ----------- | ---------------------------------------------------------------- |
| 0501        | element top height (cm)                                          |
| 0502        | density                                                          |
| 0503        | temperature (°C)                                                 |
| 0505        | age                                                              |
| 0506        | LWC %                                                            |
| 0508 / 0509 | dendricity / sphericity                                          |
| 0510        | coordination number                                              |
| 0511 / 0512 | bond / grain size (mm)                                           |
| 0513        | grain type, Swiss F1F2F3 code; this line has **nElems+1** values |
| 0515 / 0516 | ice / air volume %                                               |
| 0534        | hand hardness, written **negated**; we take the absolute value   |

We return layers surface-first with `depthCm` from the surface. Grain digits map to IACS classes, or subclasses for PPgp and FCxr: 0 PPgp (graupel), 1 PP, 2 DF, 3 RG, 4 FC, 5 DH, 6 SH, 7 MF, 8 IF, 9 FCxr (rounding faceted particles). SNOWPACK builds the code as F1·100 + F2·10 + F3 in `ElementData::snowType` (`snowpack/DataClasses.cc`).

- **9 is common.** Dry non-dendritic snow with grains of 0.7 mm or more gets `490`, `491` or `591` at sphericity 0.2–0.4, and `990` or `951` at 0.4 or above (`snowType`). Wet snow can give `791`. The mapping once had 9 as `PPgp`, which labelled most mid-winter layers as graupel. Ignore the comment in `StabilityAlgorithms.cc` saying "F1=9 does not occur in SNOWPACK"; it's out of date.
- **Graupel (`000`) never occurs in 3.7.0.** `Snowpack.cc` sets the graupel marker only when a logistic value exceeds 1, which it can't. The only other route is an input `.sno` with marker 4, and this service spins up from bare ground. Water layers are marker 19 and go through the melt-forms branch, so they aren't `000` either.
- **F3 (the last digit):** `2` is a melt-freeze crust (`772` is MFcr) and `6` is dry technical snow (`006`), which we report as the ICSSG machine-made class `MM`. On first wetting, SNOWPACK moves technical snow's marker from 6 to 16 (`Metamorphism.cc`), and the layer then gets ordinary melt-form codes. A wetted machine-made layer is therefore indistinguishable from natural snow in the grain code. SLF's docs don't define `1`, so don't describe it.
- **The 0513 line carries one value per element plus one more:** `660` when there's surface hoar on the surface, `0` when there isn't. The parser reads only the per-element values.

## Grooming and technical snow (managed runs)

Natural runs use the template as it is. A managed run gets extra ini lines from `managedIni()` in `src/snowpack/config.ts` and a `PSUM_TECH` column from `toSmet()`. `docs/observations.md` explains what decides them; `src/observations/plan.ts` holds the rules and constants.

**Grooming** (`[TechSnow]`: `SNOW_GROOMING`, `GROOMING_HOUR`, `GROOMING_WEEK_START`/`END`, `GROOMING_DEPTH_START`, `GROOMING_DEPTH_IMPACT`).

- It is a fixed daily schedule, never a per-day input. To groom on chosen nights, the managed chain runs one day per execution and adds the section only on groomed days.
- It fires once, on the step that lands exactly on `GROOMING_HOUR`:00. With `TIME_ZONE = 0` that hour is UTC. Measured: `GROOMING_HOUR = 12` compacted the pack between the 12:00 and 13:00 outputs.
- A run started at 00:00 skips its first step, so hour 0 is never used: hours are clamped to 1–23.
- The week range assumes start after end (a northern season). `1` to `53` grooms all year and works for both hemispheres; that is what we write.
- `GROOMING_DEPTH_START` defaults to 0.4 m, which skips a thin base. We write 0.1.
- A pass only compacts. Measured on a 74 cm, 307 kg/m³ machine-snow pack: one pass took it to 63 cm at the same SWE. Nothing is mixed or moved.

**Technical snow** (`PSUM_TECH` in the SMET forcing).

- SNOWPACK has no snowmaking switch and no rule for when guns run. It makes snow on any step where `PSUM_TECH` is positive, at any temperature: 1 mm per step made snow at +0.5 °C. Gate warm hours yourself (`SNOWMAKING_MAX_WET_BULB_C`).
- **The value is per calculation step, and is not a water amount in practice.** Measured at a wet-bulb near −10 °C: 80 mm supplied over 40 steps added 228 mm of SWE and 74 cm of snow, a factor of about 2.8. The code adds `PSUM_TECH × 0.85 × 1000 / ρ`, where ρ is the technical-snow density, so the factor falls as it gets warmer (about 1.7 near 0 °C).
- **Too little per step is dropped, not carried over.** At −10 °C, 0.5 mm per step added almost nothing and 0.6 mm worked. Near 0 °C the threshold is above 1 mm. We write 1 mm per step on cold hours only.
- **Give it a resampling rule.** With none, MeteoIO interpolates linearly between hours, which happens to put the hourly value on every step but smears the edges. `accumulate` divides the hourly value across steps and drops it below the threshold. We write `PSUM_TECH::resample = nearest`.
- One on-hour (four steps of 1 mm) adds about 3.4 cm and 10 mm SWE at −10 °C. That is the smallest unit, so amounts are controlled in whole hours.
- 3.7.0 makes technical snow about 100 kg/m³ too light (307 kg/m³ at −10 °C). The fix is in development builds only.
- Technical-snow layers are written to `.pro` as grain code `006`, and keep it through grooming. `parse.ts` returns them as IACS class `MM`.
- It works on bare ground: Blue Mountain's summit was bare in mid-January 2026 in the natural run.

**Don't drive the model with a resort's base depth.** `ENFORCE_MEASURED_SNOW_HEIGHTS` only ever adds snow, treats it as natural snowfall, and is skipped on steps with technical snow; grooming then causes false snowfall. Inflate/deflate does not conserve mass. Base depth corrects the machine-snow hours instead.

## State, checkpoints and lineages (src/jobs/model.ts)

- **Spin-up** (`initialize`): starts from bare ground (`bareGroundSno`, zero layers) at typical opening minus `spinupDays`, and runs through 00:00 UTC of `asOf`'s day. It saves the output `.sno` as a checkpoint whose **lineage id is the initialize job id**.
- **Advance** (`refresh`): starts from the latest checkpoint at or before the target, in the lineage of the most recent completed initialize for that season and `configVersion`, and runs past weather to the target. Its checkpoint inherits the lineage.
- **Forecast**: runs from a copy of the target checkpoint and **never** saves state. Only past weather advances state, so forecast error never accumulates.
- `configVersion` hashes the resort YAML together with the ini template. Changing either orphans existing checkpoints: refresh reports `not_initialized` until the season is initialized again. That is intended, so results always match the configuration that produced them.
- A retried initialize skips points that already have a checkpoint from the same job.
- **Managed states** (`scenario = 'managed'`) are a second chain in the same lineage, one per UTC day from the spin-up state, written by `src/jobs/managed.ts`. Each has an `inputs_hash`: every day's grooming hour and machine-snow hours, chained from the spin-up checkpoint id and `MANAGED_RULES_VERSION`. The chain reuses the newest state whose hash matches today's inputs, so an amended observation re-runs from its day with no explicit invalidation. Bump `MANAGED_RULES_VERSION` when a rule changes what the same observations produce.
- **A base-depth reading on the spin-up's own UTC day waits a day.** The managed chain starts at the lineage's first checkpoint (`t0`, the spin-up end). A refresh on that day has `target == t0`, the reading's `compareAt` is clamped to the target, and there is no day before it to place machine snow on. `unappliedReason` in `src/jobs/managed.ts` lists it in `managed.unappliedBaseDepth` as `no_days_before`; the first refresh on a later UTC day answers it. A reading at `t0` exactly is `at_chain_start` on every refresh. Every in-range reading is either answered or listed, never dropped. Don't start the chain before the spin-up end to make room: that applies pre-`asOf` observations on every re-initialize and moves existing base-depth answers (Blue Mountain base's correction fell from more than +5 cm to +2.2 cm).
- **Seed states** (`scenario = 'seed'`, `src/snowpack/seed.ts`): an initialize with `baseDepthCm` saves a second checkpoint at the spin-up end in the same lineage for each point the reading applies to (`baseDepthLocation`/`baseDepthElevationM`, via `appliesToPoint`), the resort makes snow at (`snowmakingSeasonAt` not `'none'`) and whose natural depth is more than `SEED_TOLERANCE_CM` short. `buildSeed` runs SNOWPACK from the natural spin-up `.sno` (`under`, moved back to the window's start by `shiftSno`, so its layers stay natural snow a day or two older and a little settled; a reset seed still starts from bare ground) over synthetic forcing (−8 °C, RH 80, wind 1 m/s, overcast, no sun or precipitation; its weather model reads `seed`) with PSUM_TECH on the first k hours and `SEED_SETTLE_HOURS` (24) after, and searches k until the depth is within `SEED_TOLERANCE_CM` (1.5) of the report. The machine-snow hours end exactly `SEED_SETTLE_HOURS` before the seed time (a SMET row's PSUM_TECH falls in the hour ending at its time), so every trial settles alike. `managedHost.startCheckpoint` starts the managed chain from the seed when one exists at the natural start's time in the lineage, and `managed.seed` (`seedReport` in `managed.ts`) reports it, on the not-modelled branch too. An initialize with `baseDepthCm` makes a refresh with no `scenario` default to managed (`hasSeededLineage` reads the job's request, not the seed rows, since a point may need no seed). Jobs without `seedOnNatural` (queued before seeds went on natural snow) still build from bare ground and report `naturalCm: 0`. A seed that diverges in both stabilities is recorded in `model_runs` and skipped: that point's managed chain starts natural, and the initialize still completes, since synthetic forcing would fail identically on retry. Real weather before `asOf` never reaches the seed: that is the point. Initializing further back to let a reading "take" instead melts or buries it in two weeks of weather, which is why this exists.
- **Reset seeds** (a `base_depth` observation with `reset: true`): `advanceManaged` picks the latest reset reading that applies to the point (validFrom from the lineage start to the end of the target's UTC day), asks `host.resetCheckpoint` for a seed at its `compareAtFor` time, and runs the chain from it (`t0` moves there; earlier readings, grooming and machine snow drop out; `managed.reset` reports it). Reset seeds are `scenario = 'seed'` rows with `inputs_hash = 'reset:<observation id>:<depthCm>'`, saved once per reading revision and compare time (a same-day reset gets one at the refresh's target, then one at the end of its UTC day); the initialize seed is the one with `inputs_hash IS NULL`, and `startCheckpoint` must keep filtering on that, or a reset at `t0` would pose as the lineage seed. A reset seed that diverges is recorded and listed `reset_not_modelled`, and the next older reset is tried. Ordinary readings before the reset are dropped unlisted; those after it but on its UTC day (compared at or before `t0`) are listed `superseded_by_reset` on every refresh, so none is answered once and then silently dropped.
- **Short records and snowmaking ahead.** `predictSnowmaking` looks 14 days back in the managed chain. A seeded or reset chain is younger than that, so a sighting from `latestSnowmakingSighting` (48 h back to the end of the target's UTC day; a "not seen" only from `source: 'human'`) decides, even if the young record has machine-snow hours: seen → max(`SNOWMAKING_SIGHTING_UTILISATION` 0.3, record share), unscaled by depth per hour (the seed inflates it); not seen → none. With no sighting, a usable record decides, else `short_history`. `snowmakingSeason.assumed` skips the record altogether (0.6, reason `assumed`), and `advanceManaged` adds the matching past hours (`assumedTechHours`, the forecast's night and dry-hour rule) a stretch at a time between readings (`assumeUpTo`), so the 90 cm stop sees each correction. A reading the model has outgrown takes assumed hours back without having to fall. They are ordinary machine-snow hours in `inputs_hash`, so turning the flag on or off re-runs the chain with no `MANAGED_RULES_VERSION` bump. Never report a young chain as `none_recently`: that read as "no snowmaking in two weeks" at Killington and Stratton the day they were onboarded.
- Natural lookups filter `scenario = 'natural'`. Forgetting that filter would start a natural advance from a managed state.

## Performance (measured)

- About 2–3 s per point for a 3.5-month spin-up, and 8–16 s for 6 months at El Colorado.
- About 0.1–2 s for a 72–168 h forecast with 3-hourly profiles; a 336 h, three-point refresh took about 14 s end to end (Dec 2026).
- A 7-day, 3-point result with full profiles is about 7 MB of JSON. `?profileDepthCm=` trims it.
