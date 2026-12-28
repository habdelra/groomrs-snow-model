# Observations: grooming, snowmaking and base depth

Boxel gathers three kinds of observation per resort: grooming and snowmaking seen on webcams, and the base depth the resort publishes. GROOMRS staff can also log any of the three by hand, for any day. This document covers how the service receives them, keeps them, and uses them in the snow column it returns.

The Boxel side of the same design is in `groomrs-design/groomrs-system-architecture.md`, section _Observations into the snow model_.

## What the service does

1. **Keeps the observations.** Boxel sends only what the service has not seen. The service stores them per resort, so the history never has to be sent again.
2. **Says what it has.** Boxel asks for the last observation received per kind, and sends everything newer.
3. **Accepts amendments.** An observation for a past day can arrive late, or replace an earlier one. A manual entry is the usual case.
4. **Uses them.** A _managed_ refresh applies them to the snowpack it saves and the forecast it runs from it.

"Nothing seen" is an observation too. A camera that could not tell, or a snow report with no depth on it, is sent and stored like any other record. It is never read as "not groomed" or "zero snow".

## Two snowpacks per point

| Chain   | What it is                                                                                |
| ------- | ----------------------------------------------------------------------------------------- |
| Natural | Weather only. Unchanged from before observations existed.                                 |
| Managed | Weather, plus observed grooming and machine snow. Starts from the season's spin-up state. |

A refresh is managed when the resort has observations for the season, or the season was initialized with a reported base depth (`baseDepthCm`), unless the request says `"scenario": "natural"`. A managed result still reports the natural depth beside the managed one, so the caller can say how much of the pack is made.

**Managed snow outlasts natural snow.** Machine snow is laid deep and dense on the runs that open first, so at the end of a season (or after a warm spell early on) the managed column can still be there when the natural one has melted out. A result therefore reports two snow columns per point: `points[].column` for the natural snowpack and `points[].managed.column` for the managed one (see [`column`](api/result-document.md#column)). Each says `present`, `melted_out` or `not_modelled` on its own, against the same 5 cm threshold, and a column that melts through it is dropped to bare ground in that chain only. Whether open runs mean the season goes on is the caller's call.

The managed chain starts at the spin-up state. Observations dated before it are stored but not applied. To apply a longer history, initialize the season with an earlier `asOf`. A resort onboarded in season should instead be initialized on the onboarding day with `baseDepthCm`, the base depth it reports: the managed chain then starts, at the points the reading applies to and the resort makes snow at, from the natural spin-up with machine snow on top up to that depth (see [Seeding the managed snowpack](api/endpoints.md#seeding-the-managed-snowpack)). A base-depth reading on the spin-up's own UTC day waits: a refresh on that same day has no earlier day to place machine snow on and lists it in `managed.unappliedBaseDepth` with reason `no_days_before`, and the first refresh on a later UTC day answers it. A reading at the spin-up time exactly is listed as `at_chain_start` on every refresh; initialize with an earlier `asOf` to apply it.

## How each observation is used

### Grooming

SNOWPACK can only groom on a fixed schedule: every night at one hour, on or off for a whole run. It cannot be told "groomed Tuesday, not Wednesday".

So the managed chain runs the past **one UTC day per SNOWPACK run**, and sets the switch for each day. An observation belongs to the UTC day its `validFrom` falls in (not its `skiDay`):

| Observations for that UTC day | That day's run                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Any `groomed`                 | Grooming on, at the first whole hour at or after the last sighting (kept within 01:00–23:00 UTC). |
| `not_groomed`, no `groomed`   | Grooming off.                                                                                     |
| Only `unknown`, or none       | The request's `groomingDefault`: `none` or `nightly`.                                             |

Each day's run starts from the state the previous day ended in, so the snowpack carries through.

A pass compacts the top of the pack (layers lighter than 450 kg/m³ get denser, mass is kept) and resets the grains to small rounded ones. It does not mix or move snow.

`groomingDefault: "nightly"` is how the caller passes a resort's usual habit. It grooms at 04:00 resort time on days with no `groomed` or `not_groomed` observation, and on every night of the forecast after the first day. With `"none"` (the default), nights nobody observed stay ungroomed in the data, and the caller keeps its own rule for them; the GROOMRS forecast pipeline uses `"none"`.

**Last night's grooming.** A result's window starts at 00:00 UTC, so in most time zones the grooming seen "last night" falls a few hours inside it. The forecast's first UTC day therefore runs on its own, with whatever was observed for that day, and the rest of the forecast runs on from where it ended. The two are returned as one series.

### Snowmaking

A webcam rarely sees snowmaking: most of it happens in the dark. So the evidence is ranked:

1. **Base depth says how much.** A reported depth the weather does not explain is machine snow.
2. **Weather says when.** Guns only run when the wet-bulb temperature is low enough. Machine snow is only ever placed on hours at or below −2.5 °C wet-bulb.
3. **Sightings sharpen the timing.** Where guns were seen, those hours are used first.

A `snowmaking` observation with status `observed` turns on one cold hour in four inside its window. That is a modest guess: an observation never says how much was made, and base depth corrects it. `unknown` changes nothing. `not_observed` says nothing about what happened in the dark and places no snow, but one a person logged stops [assumed snowmaking](#assumed-snowmaking) that day, and can decide the [snowmaking ahead](#snowmaking-over-the-forecast).

### Base depth

Unless a reading is marked `reset` (below), the service never overwrites the snowpack with the resort's figure. It reads machine snow from how the figure **changes**, not from how far it sits from the model.

The distance alone says little. A resort measures its base where it chooses and often leaves the figure unchanged for days while the real pack settles. A chain that wasn't seeded starts from the weather alone, which can miss a season's storms. Mammoth reported 91 cm on its first day against a modelled 28 cm: natural snow the weather under-called, not snowmaking. Read as machine snow, that gap would put 19 hours of it on four days and predict nightly snowmaking at a resort making none. So each reading is measured against an earlier one.

For each reading, at each model point it applies to:

1. **Compare.** The modelled depth at the end of the UTC day the reading was reported in, against the reported depth. Their difference is the reading's gap.
2. **Measure the change.** `changeCm` is this gap less the gap the reference reading left once answered: what the report changed by since then, less what the model changed by. The reference is the last reading that was not within the tolerance (step 3). A seed or a reset counts as a reading of the depth it was built to. On a chain that wasn't seeded, the first reading has nothing before it: it becomes the reference, sets the gap later readings are measured from, and adds nothing (`no_earlier_reading`).
3. **Ignore small changes.** A change within 10 cm is left alone, and the reference stays where it was. A figure in whole inches is no finer than about 2.5 cm, and resorts round and update their figure loosely; a night of guns on the measured run moves it by more. Because the reference stays, a base built a few centimetres at a time adds up: Blue Mountain's 61, 66, 76 cm reads the 76 against the 61.
4. **Add machine snow** when the report rose. The aim is the change, but never more than the report itself rose by: a flat or falling report never adds machine snow, however far the model has settled below it (`report_did_not_rise`). Whole hours of machine snow go on cold hours between the reference reading and this one, at most 14 days back: sighted hours first, then the coldest. The days are run again, the result is measured, and the hour count is adjusted until the depth lands within 2 cm of the aim.
5. **Or take it back** when the report fell by more than the model did, never more than the report fell by. Machine-snow hours are removed, most recent first, from any machine snow in the 14 days, whichever reading or sighting placed it. Only machine snow can be removed. An ungroomed pack never goes below what the weather left; a groomed one can, because grooming compacts the managed pack only. A model that rose while the report didn't fall (a storm the resort doesn't show) keeps its machine snow (`report_did_not_fall`), unless some of it was only [assumed](#assumed-snowmaking).
6. **Report what is left.** The remaining gap comes back with the result. It is never forced in. A reading that was acted on becomes the reference, so what is left is never read again as a change.

A rise the resort can't have made is not machine snow. The refresh's `snowmakingSeason` says when the resort makes snow; a rise is put down to the weather model instead, and adds nothing, when:

- the resort makes no snow (`snowmakingSeason: "none"`), or none at this point (its `points` leave the point out, as for a summit the resort pipes no water to);
- the reading's day, in resort time, is outside the season;
- 10 mm or more of precipitation that could have been snow fell in the 72 hours before the comparison: the model more likely under-called the storm. An hour at or below +2 °C counts in full; a warmer hour counts only the water in its forecast snowfall. Warm rain doesn't count, so a rainstorm never hides machine snow;
- the base was already **established**: the reference reading was 90 cm or more, and no hour between the two readings had guns seen (`base_established`). Resorts make snow to build a base, mostly early in the season, and stop once it is there. 90 cm, about three feet, is the figure resorts call a solid base; it is an assumption, not a fit.

Inside the season only in-season cold hours take machine snow. A fall is still answered by taking machine snow back, whatever the season. Each reading's result says how it was read and why ([`readAs`, `readAsReason`, `changeCm`](api/result-document.md#basedepth)). With no `snowmakingSeason` the service assumes snow can be made on any cold hour. The season is how a caller says snowmaking belongs to the start of the season: set it to the weeks the resort builds its base, not the whole winter.

### Assumed snowmaking

Some resorts are known to run their guns whenever the weather allows, but nobody can watch them do it. `assumed: true` in the refresh's `snowmakingSeason` says so: `{"from": "11-01", "to": "03-15", "assumed": true}`. Every past night the season covers then gets machine snow by the rule the forecast uses (below): 0.6 of the hours between 18:00 and 04:00 resort time that are cold enough and clear of precipitation, coldest first, with no sighting needed. The share is taken per UTC day, and the fraction of an hour left over carries to the next one, so past nights add up to what they were forecast even where single nights differ. 0.6 is the forecast's cap. It is an assumption, not a fit, and an aggressive one.

- A night a person logged as "not seen" gets none, nor does any night their window touches. An entry made before noon resort time is about the night before, a later one about the night ahead. While such a window reaches into the 48 hours before the forecast's start, the forecast assumes none either. A webcam's "not seen" doesn't count.
- Hours a sighting placed count toward the share, so a night someone saw never gets less than one nobody did.
- A night adds none when the base is established: the managed depth, or the latest answered reading of the last 14 days, is 90 cm or more. Only hours the guns were seen in are added then. The forecast differs here: with guns seen in its lookback it goes on assuming its full share.
- Readings correct it. Assumed snow is only a guess, so a report the model has outgrown by more than 10 cm since the reading it is measured from takes assumed hours back, even when the report itself didn't fall. Machine snow someone saw, or an earlier reading asked for, is taken back only as far as the report fell. The nights after it are assumed again. On a chain that wasn't seeded the first reading still only sets the reference; mark a reading `reset` to start from it.
- A refresh that assumes snowmaking is `managed` unless it says otherwise.

`managed.technicalSnow` marks these hours `assumed`, so a caller can tell them from machine snow someone saw. Leave `assumed` out wherever sightings or regular base-depth reports exist: they are better than an assumption.

A resort onboarded in season should be [seeded](api/endpoints.md#seeding-the-managed-snowpack) with its reported depth, and one whose model has drifted far from its figure [reset](#resetting-to-a-reported-depth). Readings only move the pack by what changes.

The correction goes into SNOWPACK's own machine-snow input, so SNOWPACK builds the layers with the density and wetness it gives machine snow.

Limits:

- **A resort's base depth is its own measure**, taken where it chooses. No per-resort bias is learned yet.
- **The correction is in depth, not mass.** SNOWPACK 3.7.0 makes machine snow about 100 kg/m³ too light, so a matched depth holds less water than the real pack.

#### Resetting to a reported depth

Readings follow changes in the figure, so they never close a standing gap: they can't bring back a pack the model has melted out, catch up with weeks of snowmaking it never saw, or bring an unseeded chain up to the resort's figure. For that, send a `reported` base-depth reading with `"reset": true` and a `depthCm` above 0 and at most 1000. At each point it applies to, the managed snowpack starts again at the reading's compare time (the end of its UTC day, or the refresh's target when that day isn't over) from a **seed** of its depth: machine snow built over synthetic steady cold, exactly as an [initialize with `baseDepthCm`](api/endpoints.md#seeding-the-managed-snowpack) builds one, within about 1.5 cm of the figure. Real weather before the reset doesn't reach it.

- **Only the latest reset counts.** Everything before it, including earlier readings, grooming and machine snow, no longer reaches the target, so it is not applied or listed. `managed.appliedFrom` moves to the reset's time and [`managed.reset`](api/result-document.md#managed) says which reading it was.
- **Readings after it are answered as usual**, measured from the reset's depth, except those later on the reset's own UTC day: the reset wins its day, and they are listed in `unappliedBaseDepth` as `superseded_by_reset`.
- **A reset on the refresh's own UTC day applies at once**, at the target, unlike an ordinary reading, which waits for a day to place machine snow on.
- **Amending** a reset reading (a new depth, or `reset` turned off) builds a new seed or drops it, and the days after it run again.
- If SNOWPACK can't model the seed, the reading is listed in `unappliedBaseDepth` as `reset_not_modelled` and the next older reset, if any, applies instead.

Reset only on a figure you trust: a staff measurement or the resort's own report after the model has clearly drifted. It replaces the modelled layering with uniform machine snow.

### Snowmaking over the forecast

With `snowmakingForecast: "predicted"` on a managed refresh, the forecast carries machine snow the resort is expected to make. It is a guess from the resort's own recent record, not an observation:

1. Over the 14 days before the forecast, count the hours cold enough to make snow (wet-bulb at or below −2.5 °C) and the hours the managed chain holds machine snow. Those hours came from observations: guns seen, or a base-depth reading the natural snowpack could not explain.
2. Their ratio is the share of cold hours the resort used, capped at 0.6. With a `snowmakingSeason`, only in-season cold hours count.
3. On each night of the forecast, from 18:00 to the 04:00 grooming pass resort time, that share of the night's cold hours gets machine snow, coldest hours first. The night ends at the grooming pass so the cats work the machine snow in. Hours the forecast has rain or snow in, and the 12 hours after them, are left out: the guns are a guess and the storm is forecast, so a storm's snow stays on top. Daytime hours are never used, so assumed machine snow never lands in lift hours.
4. The count is scaled down by what a recent machine-snow hour actually left on the ground (managed depth less natural depth, over the recent hours) against the 3 cm a cold hour makes. The past hours were fitted to the resort's reported depth and many were barely cold enough; the coldest hours ahead make several times more. Unscaled, Blue Mountain's summit grew from 50 cm to 117 cm in a week against a resort report of 66 cm.

With `assumed: true` in the `snowmakingSeason` ([Assumed snowmaking](#assumed-snowmaking)) the record isn't consulted, because it holds the same assumption: steps 1, 2 and 4 are skipped, the share is 0.6, and `reason` is `assumed`. Only a person's latest "not seen", counted as for a short record (below), or an established base predicts none.

Without it, nothing is predicted when the resort made no snow in those 14 days (`none_recently`) or when there were fewer than 12 cold hours to judge by (`too_few_cold_hours`). Nor once the base is **established** (`base_established`): the deeper of the managed depth at the forecast's start and the latest reported base depth in the 14 days is 90 cm or more, unless the latest snowmaking sighting for the point, counted as for a short record (below), saw guns running. Once the managed chain has 14 days of its own record, a resort whose recent record holds no machine snow, from sightings or from base-depth readings, gets no predicted machine snow. Base depth alone is enough: Blue Mountain's base had no sightings, only machine snow added for a base-depth rise (61 to 76 cm), and its forecast still predicts from that record (`recent_production`). The saved state is not touched: only the forecast copy holds the predicted snow, so the next refresh starts from observations again.

**A short record defers to what was seen.** Right after onboarding with a [seed](api/endpoints.md#seeding-the-managed-snowpack), or after a [reset](#resetting-to-a-reported-depth), the managed chain is younger than the 14 days, and a few days of its own record can't say how hard the resort makes snow. The latest snowmaking observation that says yes or no for the point decides instead, even when the young record holds some machine snow. It counts from 48 hours before the forecast's start to the end of its UTC day. `unknown` doesn't count, and neither does a "not seen" from a webcam: guns can sit out of frame or run at night, so only a person's "not seen" outweighs a "seen".

- **Seen** (`seen_recently`): 0.3 of each night's cold, dry hours, or the record's own share if that is higher, chosen as in step 3 but not scaled as in step 4. On a young chain the record's machine snow is mostly the seed's or the reset's, which would make the depth per hour meaningless. 0.3 is an assumption, half the 0.6 cap, for a resort known to be making snow but not how hard. A forecast with no in-season nights still reports `seen_recently`, with no hours.
- **Not seen** (`not_seen_recently`): none.
- **Nothing logged** (`short_history`): the record's own share when it has machine snow and at least 12 cold hours; otherwise none, and `utilisation` is `null`: too little to say, not "no snowmaking".

`managed.forecast.snowmaking.sighting` names the observation. Staff log one with a base-depth entry ("Snowmaking right now") or on its own. Once the chain is 14 days old, the record decides again, and sightings no longer count.

The result says what was assumed, per point, in [`managed.forecast.snowmaking`](api/result-document.md#forecast). A caller must present these as expected, never as seen.

### Which model point

| The observation carries        | It applies to                                |
| ------------------------------ | -------------------------------------------- |
| `location`: base, mid, summit  | That point, or the nearest one by elevation. |
| `location`: resort, or nothing | Every point, unless `elevationM` is given.   |
| `elevationM` only              | The nearest point.                           |

A webcam sees part of the mountain, so its observation speaks for that point's terrain, not for every run.

## Amendments

Each saved managed state carries a hash of every managed input up to its time: each day's grooming hour and machine-snow hours, chained from the spin-up state.

To reach a day, the chain reuses the newest saved state whose hash matches the inputs as they stand now, and runs forward from there. An amended observation changes the hash from the first day whose inputs it changes, so those days and the ones after run again. For a base-depth reading that can be up to 14 days before it, since that is where its machine snow goes. Nothing is invalidated by hand, and older states stay on disk.

A base-depth correction is saved with the hash of the inputs it was worked out against. If earlier inputs change, it is worked out again; otherwise it is reused, so a refresh with nothing new runs no past managed days at all.

## Storage

Postgres, because observations are small, structured and queried by day. Model data stays in files.

| Table                    | Holds                                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `observations`           | Every observation received, append-only. An amendment is a new `revision` of the same `key`; the highest is in force. |
| `observation_batches`    | Each request: its idempotency key, the `through` time it stated, and the answer it got.                               |
| `base_depth_resolutions` | What the model did about one reading at one point: hours added or removed, and the gap left.                          |
| `state_checkpoints`      | Gains `scenario` (natural or managed) and `inputs_hash` for managed states.                                           |

## API

The HTTP reference is in [`docs/api/`](api/): request and response fields, status codes, errors and live examples. This document doesn't repeat it.

| Call                                                                                            | What it does                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [`POST /v1/resorts/:id/observations`](api/endpoints.md#post-v1resortsidobservations)            | Stores a batch, with a `through` time. Each record comes back `accepted`, `amended` or `unchanged`. `201` new, `200` retry, `409` key reused. |
| [`GET /v1/resorts/:id/observations/latest`](api/endpoints.md#get-v1resortsidobservationslatest) | The newest record per kind, the latest `through` and `lastChangedAt`, so Boxel sends only what is new.                                        |
| [`GET /v1/resorts/:id/observations`](api/endpoints.md#get-v1resortsidobservations)              | Lists what is stored; `revisions=all` includes superseded revisions.                                                                          |
| [`POST /v1/resorts/:id/refresh`](api/endpoints.md#post-v1resortsidrefresh)                      | Gains `scenario`, `groomingDefault`, `snowmakingForecast` and `snowmakingSeason`.                                                             |
| [Result document](api/result-document.md#managed)                                               | A managed result has `scenario: "managed"`, `provenance.observationsThrough` and `managedRulesVersion`, and a `managed` block per point.      |

Metric only, like the rest of the contract: Boxel converts a resort's inches before sending. Boxel decides which status a record has. In particular, only a person or a camera that watched the whole night should send `not_groomed`; a camera that saw nothing sends `unknown`.

On a managed result, each point's `state`, `met` and `profiles` are the managed snowpack. Dry machine-snow layers have `grainTypeCode` 6 and `grainTypePrimary` `MM`; once wetted, SNOWPACK gives them melt-form codes like natural snow, so `managed.technicalSnow`, not the grain code, says machine snow was added. The service still returns raw physical data only: whether a surface is "firm" or a window is "best" stays in Boxel.

## What SNOWPACK can and cannot take

Measured on the installed 3.7.0, on Blue Mountain's summit in January 2026. The `snowpack-runtime` skill has the detail.

- **Grooming** is the `[TechSnow]` keys `SNOW_GROOMING`, `GROOMING_HOUR` and friends. It fires once a day on the step that lands on the hour, in UTC here. The week range is set to the whole year and each day's run decides. The minimum depth is lowered from 0.4 m to 0.1 m so a thin base is still groomed.
- **Machine snow** is a forcing column, `PSUM_TECH`. SNOWPACK makes snow on any step where it is positive, at any temperature.
- **It is not a water amount in practice.** One millimetre per step added about 2.8 mm of water equivalent at a wet-bulb of −10 °C. So the service controls whole hours and measures the depth they give.
- **Small amounts vanish.** Under about 0.6 mm per step nothing is added. An on-hour is four steps of 1 mm, roughly 3 cm of snow when cold.
- **Depth-driven mode is not used.** `ENFORCE_MEASURED_SNOW_HEIGHTS` only adds snow, as natural snowfall, and conflicts with machine snow and grooming.

## Not built yet

- A learned production rate and base-depth bias per resort.
- A flag for resorts that make no snow.
- A snowmaking forecast that knows the resort's plans. The prediction only extends recent behaviour: it does not know a resort has stopped for the season, opened new terrain or run out of water.
- Observations dated before the spin-up state.
