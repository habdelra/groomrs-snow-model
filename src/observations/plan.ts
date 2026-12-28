import { createHash } from 'node:crypto';
import type { ModelPoint, Resort } from '../resorts/registry.ts';
import { snowfallCmToMmWe } from '../units.ts';
import type { HourlyWeather } from '../weather/open-meteo.ts';
import { NEW_SNOW_DENSITY_KG_M3 } from '../weather/smet.ts';
import type { StoredObservation } from './store.ts';

// Turns stored observations into what SNOWPACK is given for each UTC day at
// one model point: whether to groom and at what hour, and which hours get
// machine snow. Pure functions; the managed chain (src/jobs/managed.ts) runs
// them.

// Changes whenever a rule below changes what a given set of observations
// produces, so states built under older rules are not reused.
// managed/2: a day that melts the column through COLUMN_THRESHOLD_CM is saved
// as bare ground, and a day that fails on thin snow restarts from bare ground.
// managed/4: only precipitation that could have been snow counts toward the
// storm that reads a base-depth gap as weather error.
// managed/5: base depth adds or takes back machine snow by how the report
// changed since the previous reading, not by its gap to the model.
export const MANAGED_RULES_VERSION = 'managed/5';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// --- Machine snow -----------------------------------------------------------
//
// SNOWPACK makes technical snow on any step where the forcing column
// PSUM_TECH is positive. Measured on 3.7.0 (see the snowpack-runtime skill):
// an "on" hour is four 15-minute steps of TECH_MM_PER_STEP, and adds roughly
// 3 cm of snow at a wet-bulb of -10 degC. Amounts under about 0.6 mm per step
// are dropped by SNOWPACK, so the unit of control here is whole hours, not
// millimetres.
export const TECH_MM_PER_STEP = 1.0;
// Rough depth one on-hour adds, used only for the first guess of how many
// hours close a gap. The chain measures the real effect and adjusts.
export const TECH_CM_PER_HOUR_GUESS = 3.0;
// Guns need a cold wet-bulb. SNOWPACK itself has no such limit, so hours
// warmer than this never get machine snow.
export const SNOWMAKING_MAX_WET_BULB_C = -2.5;
// Of the cold hours inside an observed snowmaking window, one in this many is
// on. An observation says guns ran, never how much they made; base depth is
// what corrects the amount.
export const OBSERVED_SNOWMAKING_EVERY_NTH_HOUR = 4;

// --- Base depth -------------------------------------------------------------
//
// Machine snow is read from how the resort's figure changes, never from how
// far it sits from the model. A resort measures its base where it chooses and
// often leaves the figure unchanged for days, while the modelled pack settles;
// and an unseeded chain starts from the weather alone, which can miss a
// season's storms. Neither is snowmaking. So each reading is compared with
// the one before it: machine snow is what the report rose by beyond what the
// model rose by, and it is taken back when the report fell by more than the
// model did.
//
// Changes up to this are left alone. A report in whole inches is no finer
// than about 2.5 cm, and resorts round and update their figure loosely; a
// night of guns on the measured run moves it by well over this.
export const BASE_DEPTH_TOLERANCE_CM = 10;
// A base this deep is established: resorts make snow to build a base, mostly
// early in the season, and stop once it is there. From this depth a rise in
// the report is not read as machine snow, and none is predicted ahead,
// unless guns were seen. About three feet, the figure resorts call a solid
// base; it is an assumption, not a fit.
export const BASE_DEPTH_ESTABLISHED_CM = 90;
// How far back machine snow may be placed to explain a reading.
export const BASE_DEPTH_WINDOW_DAYS = 14;
// A gap found within this many hours after this much precipitation (mm of
// water) is read as snow the weather under-called, not as machine snow.
export const STORM_LOOKBACK_HOURS = 72;
export const STORM_PRECIPITATION_MM = 10;
// Only precipitation that could have fallen as snow counts toward a storm: all
// of an hour's water at or below this air temperature (°C), and above it only
// the water in its forecast snowfall. Rain at +5 °C can't be under-called
// snow, so a rainstorm never hides machine snow.
export const STORM_SNOW_MAX_AIR_TEMP_C = 2;
// Machine-snow hours a single day may carry.
export const MAX_TECH_HOURS_PER_DAY = 14;
// The least a predicted hour count is scaled down to.
export const SNOWMAKING_MIN_HOUR_SCALE = 0.1;

// --- Predicted snowmaking ---------------------------------------------------
//
// Nobody has observed the nights ahead. What the resort has been doing is the
// evidence for what it will do: of the hours cold enough to make snow over
// the last weeks, the share it used. That share is applied to the cold hours
// the forecast holds. A resort that has stopped making snow drops to zero by
// itself, and a resort never seen to make any gets none.
export const SNOWMAKING_LOOKBACK_DAYS = 14;
// Guns never run every cold hour: wind, water and crews limit it.
export const SNOWMAKING_MAX_UTILISATION = 0.6;
// With fewer cold hours than this behind it, a share says too little.
export const SNOWMAKING_MIN_COLD_HOURS = 12;
// Predicted guns run at night, resort time: from this hour in the evening to
// this hour in the morning (exclusive), so assumed machine snow never lands in
// lift hours. The night ends at the assumed grooming pass
// (DEFAULT_GROOMING_LOCAL_HOUR, below), so the cats work the night's machine
// snow in rather than leave it on top of the groomed surface.
export const SNOWMAKING_NIGHT_START_LOCAL_HOUR = 18;
export const SNOWMAKING_NIGHT_END_LOCAL_HOUR = 4;
// An hour counts as precipitating above this much water (mm in the hour).
export const SNOWMAKING_MAX_PRECIPITATION_MM = 0.05;
// No predicted machine snow in a precipitating hour or in this many hours
// after one: the guns are a guess and the storm is forecast, so a storm's
// snow stays on top. (Open-Meteo's precipitation covers the hour before its
// timestamp.)
export const SNOWMAKING_DRY_HOURS_AFTER_PRECIPITATION = 12;

// When a resort makes snow (the refresh's snowmakingSeason): resort-local
// 'MM-DD' to 'MM-DD' inclusive, or 'none'. Undefined means any day.
// `points` names the model points it makes snow at; left out, every point.
// `assumed` says to take it that the guns run whenever the weather allows,
// at SNOWMAKING_MAX_UTILISATION, on nights nobody logged a sighting too.
export type SnowmakingSeason =
  { from: string; to: string; points?: string[]; assumed?: boolean } | 'none';

// The season as it applies at one model point: 'none' at a point the resort
// makes no snow at (a summit above the treeline, say), so every snowmaking
// rule treats that point like a resort without snowmaking.
export function snowmakingSeasonAt(
  season: SnowmakingSeason | undefined,
  pointId: string,
): SnowmakingSeason | undefined {
  if (season === undefined || season === 'none' || !season.points)
    return season;
  return season.points.includes(pointId) ? season : 'none';
}

// Whether an hour falls in the resort's snowmaking season, resort time.
export function inSnowmakingSeason(
  iso: string,
  season: SnowmakingSeason | undefined,
  timeZone: string,
): boolean {
  if (season === undefined) return true;
  if (season === 'none') return false;
  const at = new Date(iso);
  const md = new Date(at.getTime() + utcOffsetHours(timeZone, at) * HOUR_MS)
    .toISOString()
    .slice(5, 10);
  const { from, to } = season;
  return from <= to ? md >= from && md <= to : md >= from || md <= to;
}

// Why a base-depth gap above the model can't be machine snow, or null when it
// can: the resort makes no snow, the reading's own resort-local day is outside
// its season, or a storm the weather may have under-called came just before
// the comparison. A gap below the model is answered by taking machine snow
// back whatever this says.
export type WeatherErrorReason =
  'no_snowmaking' | 'outside_snowmaking_season' | 'after_storm';
export function baseDepthWeatherError(args: {
  readingAt: Date;
  compareAt: Date;
  season: SnowmakingSeason | undefined;
  timeZone: string;
  weather: HourlyWeather[];
}): WeatherErrorReason | null {
  if (args.season === 'none') return 'no_snowmaking';
  if (
    !inSnowmakingSeason(
      args.readingAt.toISOString(),
      args.season,
      args.timeZone,
    )
  )
    return 'outside_snowmaking_season';
  if (
    precipitationBefore(args.weather, args.compareAt) >= STORM_PRECIPITATION_MM
  )
    return 'after_storm';
  return null;
}

// What one base-depth reading asks of the managed chain, measured against the
// reading before it (`previous`: the figure it reported and the gap it left,
// reported less modelled, once answered). A seed or reset counts as a reading
// of the depth it was built to. With nothing before it, a reading only sets
// the gap later readings are measured from.
//
// `changeCm` is the report's change less the model's since then (the growth
// of the gap). Machine snow is added for it only when the report itself rose,
// and never more than it rose by; it is taken back only when the report fell,
// and never more than it fell by.
export type BaseDepthChange =
  | { action: 'none'; reason: 'within_tolerance'; changeCm: number | null }
  | {
      action: 'none';
      reason:
        'no_earlier_reading' | 'report_did_not_rise' | 'report_did_not_fall';
      changeCm: number | null;
    }
  | { action: 'add' | 'remove'; wantCm: number; changeCm: number };
export function baseDepthChange(
  reportedCm: number,
  modelledCm: number,
  previous: { reportedCm: number; residualCm: number } | null,
): BaseDepthChange {
  const gap = reportedCm - modelledCm;
  if (!previous)
    return {
      action: 'none',
      reason:
        Math.abs(gap) <= BASE_DEPTH_TOLERANCE_CM
          ? 'within_tolerance'
          : 'no_earlier_reading',
      changeCm: null,
    };
  const changeCm = gap - previous.residualCm;
  if (Math.abs(changeCm) <= BASE_DEPTH_TOLERANCE_CM)
    return { action: 'none', reason: 'within_tolerance', changeCm };
  const reportChange = reportedCm - previous.reportedCm;
  if (changeCm > 0) {
    const wantCm = Math.min(changeCm, reportChange);
    return wantCm > BASE_DEPTH_TOLERANCE_CM
      ? { action: 'add', wantCm, changeCm }
      : { action: 'none', reason: 'report_did_not_rise', changeCm };
  }
  const wantCm = Math.min(-changeCm, -reportChange);
  return wantCm > BASE_DEPTH_TOLERANCE_CM
    ? { action: 'remove', wantCm, changeCm }
    : { action: 'none', reason: 'report_did_not_fall', changeCm };
}

// The reading the next one is measured from, once `answered` (its figure and
// the gap it left) has been read. A change within the tolerance keeps the
// earlier reference, so a base built a few centimetres at a time adds up
// until it passes the tolerance instead of slipping under it at every step.
// Anything else moves the reference to this reading.
export interface BaseDepthReference {
  reportedCm: number;
  residualCm: number;
}
export function nextBaseDepthReference(
  previous: BaseDepthReference | null,
  answered: BaseDepthReference & { readAs: string | undefined },
): BaseDepthReference {
  if (previous && answered.readAs === 'within_tolerance') return previous;
  return { reportedCm: answered.reportedCm, residualCm: answered.residualCm };
}

// Whether a base is established when a reading is read: the reference it is
// measured from reported at least BASE_DEPTH_ESTABLISHED_CM, and no guns were
// seen (a sighted hour) in its window [from, to). A rise is then not read as
// machine snow.
export function baseEstablished(
  previous: BaseDepthReference | null,
  sighted: Iterable<string>,
  window: { from: Date; to: Date },
): boolean {
  if (!previous || previous.reportedCm < BASE_DEPTH_ESTABLISHED_CM)
    return false;
  for (const h of sighted) {
    const t = Date.parse(h);
    if (t >= window.from.getTime() && t < window.to.getTime()) return false;
  }
  return true;
}

// Water (mm) that could have fallen as snow (see STORM_SNOW_MAX_AIR_TEMP_C)
// in the STORM_LOOKBACK_HOURS before an instant. An hour with no temperature
// counts in full.
export function precipitationBefore(
  weather: HourlyWeather[],
  at: Date,
): number {
  const from = at.getTime() - STORM_LOOKBACK_HOURS * HOUR_MS;
  let mm = 0;
  for (const h of weather) {
    const t = Date.parse(h.time);
    if (t <= from || t > at.getTime()) continue;
    // Open-Meteo scales temperature to the point but not its rain/snow split,
    // so in a warm hour only the snowfall's own water counts, as in the
    // forcing (precipitationPhase in src/weather/smet.ts).
    const warm = h.airTempC != null && h.airTempC > STORM_SNOW_MAX_AIR_TEMP_C;
    mm += warm
      ? snowfallCmToMmWe(Math.max(0, h.snowfallCm ?? 0), NEW_SNOW_DENSITY_KG_M3)
      : Math.max(0, h.precipitationMm ?? 0);
  }
  return Math.round(mm * 10) / 10;
}

// The resort-local evening a night belongs to (yyyy-mm-dd), or null for an
// hour outside the night. 02:00 on the 6th belongs to the night of the 5th.
export function snowmakingNight(iso: string, timeZone: string): string | null {
  const at = new Date(iso);
  const local = new Date(at.getTime() + utcOffsetHours(timeZone, at) * HOUR_MS);
  const hour = local.getUTCHours();
  const start = SNOWMAKING_NIGHT_START_LOCAL_HOUR;
  const end = SNOWMAKING_NIGHT_END_LOCAL_HOUR;
  if (hour < start && hour >= end) return null;
  const evening = hour >= start ? local : new Date(local.getTime() - DAY_MS);
  return evening.toISOString().slice(0, 10);
}

// The evening of the night nearest an instant: from local noon to noon is one
// night's watch, so 09:00 on the 6th means the night of the 5th and 15:00 the
// night of the 6th. Agrees with snowmakingNight on every night hour.
function nearestNight(at: Date, timeZone: string): string {
  return new Date(
    at.getTime() + utcOffsetHours(timeZone, at) * HOUR_MS - DAY_MS / 2,
  )
    .toISOString()
    .slice(0, 10);
}

// Whether an hour is a precipitating hour or falls within
// SNOWMAKING_DRY_HOURS_AFTER_PRECIPITATION after one. `wet` is sorted.
function afterPrecipitation(iso: string, wet: number[]): boolean {
  const t = Date.parse(iso);
  const from = t - SNOWMAKING_DRY_HOURS_AFTER_PRECIPITATION * HOUR_MS;
  return wet.some((w) => w >= from && w <= t);
}

// Hours with precipitation in the forecast; predicted snowmaking skips them
// and the hours after them.
export function precipitatingHours(weather: HourlyWeather[]): Set<string> {
  return new Set(
    weather
      .filter(
        (h) =>
          (h.precipitationMm ?? 0) > SNOWMAKING_MAX_PRECIPITATION_MM ||
          (h.snowfallCm ?? 0) > 0,
      )
      .map((h) => h.time),
  );
}

// --- Grooming ---------------------------------------------------------------
//
// SNOWPACK grooms on the step that lands exactly on GROOMING_HOUR:00, and a
// run started at 00:00 skips its first step, so hour 0 is never used.
export const MIN_GROOMING_HOUR = 1;
export const MAX_GROOMING_HOUR = 23;
// The hour (resort-local) a usual overnight pass is assumed to finish.
export const DEFAULT_GROOMING_LOCAL_HOUR = 4;

export function hourIso(d: Date | number): string {
  const t = typeof d === 'number' ? d : d.getTime();
  return new Date(Math.floor(t / HOUR_MS) * HOUR_MS).toISOString();
}

export function dayIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Wet-bulb temperature from air temperature and relative humidity (Stull
// 2011), good to a few tenths of a degree in the range guns operate in.
export function wetBulbC(
  airTempC: number,
  relativeHumidityPct: number,
): number {
  const rh = Math.min(100, Math.max(1, relativeHumidityPct));
  return (
    airTempC * Math.atan(0.151977 * Math.sqrt(rh + 8.313659)) +
    Math.atan(airTempC + rh) -
    Math.atan(rh - 1.676331) +
    0.00391838 * rh ** 1.5 * Math.atan(0.023101 * rh) -
    4.686035
  );
}

// Hours cold enough to make snow, with their wet-bulb temperature.
export function snowmakingHours(weather: HourlyWeather[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const h of weather) {
    if (h.airTempC === null || h.relativeHumidityPct === null) continue;
    const tw = wetBulbC(h.airTempC, h.relativeHumidityPct);
    if (tw <= SNOWMAKING_MAX_WET_BULB_C) out.set(h.time, tw);
  }
  return out;
}

// Whether an observation says something about this model point. A named
// location or an elevation picks the nearest point; an observation with
// neither, or one for the resort as a whole, applies to every point.
export function appliesToPoint(
  resort: Resort,
  point: ModelPoint,
  obs: { location?: string | undefined; elevationM?: number | undefined },
): boolean {
  let elevation: number | undefined = obs.elevationM;
  if (obs.location && obs.location !== 'resort') {
    const named = resort.points.find((p) => p.id === obs.location);
    if (named) return named.id === point.id;
    const { base, summit } = resort.elevationsM;
    elevation =
      obs.location === 'base'
        ? base
        : obs.location === 'summit'
          ? summit
          : (base + summit) / 2;
  }
  if (elevation === undefined) return true;
  const nearest = resort.points.reduce((best, p) =>
    Math.abs(p.elevationM - elevation) < Math.abs(best.elevationM - elevation)
      ? p
      : best,
  );
  return nearest.id === point.id;
}

// The UTC offset of a time zone at an instant, in hours.
export function utcOffsetHours(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
  );
  return Math.round((asUtc - at.getTime()) / 60_000) / 60;
}

function clampGroomingHour(hour: number): number {
  return Math.min(MAX_GROOMING_HOUR, Math.max(MIN_GROOMING_HOUR, hour));
}

// The UTC hour a usual overnight pass falls on for a given UTC day.
export function defaultGroomingHourUtc(resort: Resort, day: Date): number {
  const offset = utcOffsetHours(resort.location.timezone, day);
  const hour = (((DEFAULT_GROOMING_LOCAL_HOUR - offset) % 24) + 24) % 24;
  return clampGroomingHour(Math.round(hour));
}

export interface GroomingPlan {
  hourUtc: number;
  basis: 'observed' | 'default';
  observationKey: string | null;
  // Who saw it: a webcam or a person. Null for an assumed pass.
  source: string | null;
}

export interface DayPlan {
  // 00:00 UTC of the day this plan covers.
  day: string;
  grooming: GroomingPlan | null;
  // Hours (ISO, on the hour) with machine snow, from this day's 00:00 through
  // the next day's 00:00 inclusive: a run reads forcing at both ends.
  techHours: string[];
}

// Grooming for one UTC day. A sighting sets the hour; a watched night with no
// groomer turns it off; anything else falls back to the caller's default.
export function groomingForDay(
  resort: Resort,
  point: ModelPoint,
  day: Date,
  observations: StoredObservation[],
  groomingDefault: 'none' | 'nightly',
): GroomingPlan | null {
  const start = day.getTime();
  const end = start + DAY_MS;
  const today = observations.filter(
    (o) =>
      o.kind === 'grooming' &&
      o.validFrom.getTime() >= start &&
      o.validFrom.getTime() < end &&
      appliesToPoint(resort, point, o.payload),
  );
  const groomed = today.filter((o) => o.status === 'groomed');
  if (groomed.length) {
    // The pass is applied on the first whole hour after the last sighting.
    const last = groomed.reduce((a, b) => (b.validFrom > a.validFrom ? b : a));
    const hour = Math.ceil((last.validFrom.getTime() - start) / HOUR_MS);
    return {
      hourUtc: clampGroomingHour(hour),
      basis: 'observed',
      observationKey: last.key,
      source: last.source,
    };
  }
  if (today.some((o) => o.status === 'not_groomed')) return null;
  if (groomingDefault === 'nightly') {
    return {
      hourUtc: defaultGroomingHourUtc(resort, day),
      basis: 'default',
      observationKey: null,
      source: null,
    };
  }
  return null;
}

// Whether someone watched this point on this UTC day and saw no groomer.
export function sawNoGroomer(
  resort: Resort,
  point: ModelPoint,
  day: Date,
  observations: StoredObservation[],
): boolean {
  const start = day.getTime();
  return observations.some(
    (o) =>
      o.kind === 'grooming' &&
      o.status === 'not_groomed' &&
      o.validFrom.getTime() >= start &&
      o.validFrom.getTime() < start + DAY_MS &&
      appliesToPoint(resort, point, o.payload),
  );
}

// Machine-snow hours implied by snowmaking sightings alone: one cold hour in
// every few inside each window where guns were seen.
export function observedTechHours(
  resort: Resort,
  point: ModelPoint,
  observations: StoredObservation[],
  cold: Map<string, number>,
): Set<string> {
  const out = new Set<string>();
  for (const o of observations) {
    if (o.kind !== 'snowmaking' || o.status !== 'observed') continue;
    if (!appliesToPoint(resort, point, o.payload)) continue;
    let n = 0;
    for (
      let t = Math.ceil(o.validFrom.getTime() / HOUR_MS) * HOUR_MS;
      t <= o.validTo.getTime();
      t += HOUR_MS
    ) {
      const iso = new Date(t).toISOString();
      if (!cold.has(iso)) continue;
      if (n % OBSERVED_SNOWMAKING_EVERY_NTH_HOUR === 0) out.add(iso);
      n++;
    }
  }
  return out;
}

// Machine-snow hours to assume on one UTC day of a season with `assumed` set.
// The rule is predictSnowmaking's: SNOWMAKING_MAX_UTILISATION of the night's
// cold hours clear of precipitation, coldest first, with the fraction of an
// hour left over carried to the next day (`carry`). It is taken per UTC day,
// because the chain runs in UTC days, so a night's hours can fall differently
// than forecast while the total stays the same (short by the 00:00 hours on
// nights cold only around then). Hours already in use there (a
// sighting's) count toward that share, and a night a person logged as "not
// seen" gets none. 00:00 counts toward the share but is never chosen: it also
// ends the day before (techHoursForDay), so choosing it would change a day
// already run.
export function assumedTechHours(a: {
  resort: Resort;
  point: ModelPoint;
  day: Date;
  observations: StoredObservation[];
  cold: Map<string, number>;
  precipitating: ReadonlySet<string>;
  inUse: ReadonlySet<string>;
  carry: number;
}): { hours: string[]; carry: number } {
  const start = a.day.getTime();
  const end = start + DAY_MS;
  const tz = a.resort.location.timezone;
  const notSeen = a.observations
    .filter(
      (o) =>
        o.kind === 'snowmaking' &&
        o.status === 'not_observed' &&
        o.source === 'human' &&
        appliesToPoint(a.resort, a.point, o.payload),
    )
    .map((o) => [nearestNight(o.validFrom, tz), nearestNight(o.validTo, tz)]);
  const wet = [...a.precipitating].map(Date.parse).sort((x, y) => x - y);
  const night = [...a.cold].filter(([iso]) => {
    const t = Date.parse(iso);
    if (t < start || t >= end || afterPrecipitation(iso, wet)) return false;
    const evening = snowmakingNight(iso, tz);
    return (
      evening !== null &&
      !notSeen.some(([from, to]) => from! <= evening && evening <= to!)
    );
  });
  const used = night.filter(([iso]) => a.inUse.has(iso)).length;
  const want = night.length * SNOWMAKING_MAX_UTILISATION + a.carry;
  const share = Math.floor(want + 1e-9);
  const inDay = [...a.inUse].filter((iso) => {
    const t = Date.parse(iso);
    return t >= start && t < end;
  }).length;
  const count = Math.min(share - used, MAX_TECH_HOURS_PER_DAY - inDay);
  return {
    hours: night
      .filter(([iso]) => Date.parse(iso) > start && !a.inUse.has(iso))
      .sort(([x, twX], [y, twY]) => twX - twY || (x < y ? -1 : 1))
      .slice(0, Math.max(0, count))
      .map(([iso]) => iso)
      .sort(),
    carry: want - share,
  };
}

// Cold hours inside any window where guns were seen, used to prefer those
// hours when base depth asks for more machine snow.
export function sightedHours(
  resort: Resort,
  point: ModelPoint,
  observations: StoredObservation[],
): Set<string> {
  const out = new Set<string>();
  for (const o of observations) {
    if (o.kind !== 'snowmaking' || o.status !== 'observed') continue;
    if (!appliesToPoint(resort, point, o.payload)) continue;
    for (
      let t = Math.ceil(o.validFrom.getTime() / HOUR_MS) * HOUR_MS;
      t <= o.validTo.getTime();
      t += HOUR_MS
    )
      out.add(new Date(t).toISOString());
  }
  return out;
}

// Picks the hours to add machine snow in, to explain a base-depth reading:
// hours where guns were seen first, then the coldest, never more than a
// day's cap on any one day and never an hour already in use.
export function chooseHoursToAdd(
  count: number,
  window: { from: Date; to: Date },
  cold: Map<string, number>,
  sighted: Set<string>,
  inUse: Set<string>,
): string[] {
  const perDay = new Map<string, number>();
  for (const h of inUse) {
    const d = h.slice(0, 10);
    perDay.set(d, (perDay.get(d) ?? 0) + 1);
  }
  const candidates = [...cold.entries()]
    .filter(([iso]) => {
      const t = Date.parse(iso);
      return (
        t >= window.from.getTime() && t < window.to.getTime() && !inUse.has(iso)
      );
    })
    .sort(([a, twA], [b, twB]) => {
      const sa = sighted.has(a) ? 0 : 1;
      const sb = sighted.has(b) ? 0 : 1;
      return sa - sb || twA - twB || (a < b ? -1 : 1);
    });
  const chosen: string[] = [];
  for (const [iso] of candidates) {
    if (chosen.length >= count) break;
    const d = iso.slice(0, 10);
    const used = perDay.get(d) ?? 0;
    if (used >= MAX_TECH_HOURS_PER_DAY) continue;
    perDay.set(d, used + 1);
    chosen.push(iso);
  }
  return chosen.sort();
}

// Picks machine-snow hours to take back when the model is deeper than the
// resort reports: the most recent in the window first.
export function chooseHoursToRemove(
  count: number,
  window: { from: Date; to: Date },
  inUse: Set<string>,
): string[] {
  return [...inUse]
    .filter((iso) => {
      const t = Date.parse(iso);
      return t >= window.from.getTime() && t < window.to.getTime();
    })
    .sort()
    .reverse()
    .slice(0, count)
    .sort();
}

// While the managed chain is younger than SNOWMAKING_LOOKBACK_DAYS (just
// onboarded, or restarted by a reset), its own record can't say how much
// snow the resort makes. Then a recent sighting decides: snowmaking seen
// assumes this share of the cold, dry night hours ahead (or the record's own
// share, if higher); not seen assumes none. Sightings count from this long
// before the target to the end of its UTC day.
//
// 0.3 is an assumption, not a fit: half of SNOWMAKING_MAX_UTILISATION, for a
// resort known to be making snow but not how hard. It is not scaled by depth
// per hour (see predictSnowmaking).
export const SNOWMAKING_SIGHTING_UTILISATION = 0.3;
export const SNOWMAKING_SIGHTING_LOOKBACK_HOURS = 48;

export interface SnowmakingSighting {
  observationKey: string;
  status: 'observed' | 'not_observed';
  validFrom: string;
}

// The latest snowmaking observation that says yes or no for this point,
// from SNOWMAKING_SIGHTING_LOOKBACK_HOURS before `target` to the end of its
// UTC day. In a season with `assumed` set, one that began earlier counts too
// while its window reaches into that time: there only a person's "not seen"
// stops the assumption, so it holds for as long as they watched. A "not seen" counts only when a person logged it: a webcam's
// routine daily "nothing seen" says little (guns can sit out of frame or run
// at night), and must not outweigh staff who saw snow being made.
export function latestSnowmakingSighting(
  resort: Resort,
  point: ModelPoint,
  observations: StoredObservation[],
  target: Date,
  season?: SnowmakingSeason,
): SnowmakingSighting | null {
  const from = target.getTime() - SNOWMAKING_SIGHTING_LOOKBACK_HOURS * HOUR_MS;
  const to = target.getTime() + DAY_MS;
  const byWindow = season !== undefined && season !== 'none' && season.assumed;
  let best: StoredObservation | null = null;
  for (const o of observations) {
    if (o.kind !== 'snowmaking') continue;
    if (o.status !== 'observed' && o.status !== 'not_observed') continue;
    if (o.status === 'not_observed' && o.source !== 'human') continue;
    const t = o.validFrom.getTime();
    if ((byWindow ? o.validTo.getTime() : t) < from || t >= to) continue;
    if (!appliesToPoint(resort, point, o.payload)) continue;
    if (
      !best ||
      t > best.validFrom.getTime() ||
      (t === best.validFrom.getTime() && o.observedAt > best.observedAt)
    )
      best = o;
  }
  return best
    ? {
        observationKey: best.key,
        status: best.status as SnowmakingSighting['status'],
        validFrom: best.validFrom.toISOString(),
      }
    : null;
}

export interface SnowmakingPrediction {
  hours: string[];
  // Share of recent cold hours the resort made snow in; null when there is
  // too little to go on.
  utilisation: number | null;
  recentColdHours: number;
  recentMachineSnowHours: number;
  // Depth one recent machine-snow hour left on the ground; null when unknown.
  depthPerHourCm: number | null;
  reason:
    | 'no_snowmaking'
    | 'recent_production'
    | 'none_recently'
    | 'too_few_cold_hours'
    | 'seen_recently'
    | 'not_seen_recently'
    | 'short_history'
    | 'base_established'
    | 'assumed';
  // The sighting that decided it, on a short history only.
  sighting: SnowmakingSighting | null;
}

// Machine-snow hours to expect over the forecast, from how much of the recent
// cold the resort used: on each night ahead (resort time, see
// SNOWMAKING_NIGHT_START_LOCAL_HOUR), that share of the night's cold hours
// clear of precipitation, coldest first.
//
// The coldest hours make far more snow than the hours the past was fitted
// with, so the count is scaled by what a recent hour actually left on the
// ground (`machineSnowDepthCm` over the recent hours) against what a cold
// hour makes. Without that the forecast outgrows the resort's own record
// several times over.
export function predictSnowmaking(opts: {
  target: Date;
  pastCold: Map<string, number>;
  pastMachineSnow: ReadonlySet<string>;
  futureCold: Map<string, number>;
  // The resort's time zone, which sets the nights.
  timeZone: string;
  // Nights outside the resort's snowmaking season get none.
  season?: SnowmakingSeason;
  // Forecast hours with precipitation: they and the hours after them get no
  // machine snow.
  precipitating?: ReadonlySet<string>;
  // Managed depth less natural depth at the start of the forecast.
  machineSnowDepthCm?: number;
  // Where the managed chain starts; later than the lookback start means its
  // own record is short.
  historyFrom?: Date;
  // The latest sighting (latestSnowmakingSighting), used on a short record,
  // and to override an established base when guns were seen.
  sighting?: SnowmakingSighting | null;
  // How deep the base is at the start of the forecast: the deeper of the
  // managed depth and the latest reported base depth. From
  // BASE_DEPTH_ESTABLISHED_CM none is predicted unless guns were seen.
  baseDepthCm?: number;
}): SnowmakingPrediction {
  const from = opts.target.getTime() - SNOWMAKING_LOOKBACK_DAYS * DAY_MS;
  const recent = (iso: string) => {
    const t = Date.parse(iso);
    return t >= from && t < opts.target.getTime();
  };
  // The share of cold hours used counts only in-season cold: before the
  // season opens the resort was not trying to make snow.
  const recentColdHours = [...opts.pastCold.keys()].filter(
    (iso) => recent(iso) && inSnowmakingSeason(iso, opts.season, opts.timeZone),
  ).length;
  const recentMachineSnowHours = [...opts.pastMachineSnow].filter(
    recent,
  ).length;
  const depthPerHourCm =
    opts.machineSnowDepthCm == null || recentMachineSnowHours === 0
      ? null
      : Math.round(
          (Math.max(0, opts.machineSnowDepthCm) / recentMachineSnowHours) * 100,
        ) / 100;
  const base = {
    hours: [],
    recentColdHours,
    recentMachineSnowHours,
    depthPerHourCm,
    sighting: null,
  };
  // No snowmaking at all here: the resort makes none, or none at this point.
  if (opts.season === 'none')
    return { ...base, utilisation: 0, reason: 'no_snowmaking' };
  // An established base needs no more machine snow, unless someone saw the
  // guns running anyway.
  if (
    opts.baseDepthCm !== undefined &&
    opts.baseDepthCm >= BASE_DEPTH_ESTABLISHED_CM &&
    opts.sighting?.status !== 'observed'
  )
    return { ...base, utilisation: 0, reason: 'base_established' };
  const shortHistory =
    opts.historyFrom !== undefined && opts.historyFrom.getTime() > from;
  let utilisation: number;
  let reason: SnowmakingPrediction['reason'] = 'recent_production';
  let sighting: SnowmakingSighting | null = null;
  // The record's own share of cold hours used, when it has enough to say.
  const recordUtilisation =
    recentMachineSnowHours > 0 && recentColdHours >= SNOWMAKING_MIN_COLD_HOURS
      ? Math.min(
          SNOWMAKING_MAX_UTILISATION,
          recentMachineSnowHours / recentColdHours,
        )
      : null;
  // A sighting's hours aren't scaled by the record: on a young chain the
  // machine snow the record carries is mostly the seed's (or the reset's),
  // which inflates depth per hour.
  let scaleByRecord = true;
  const assumed = opts.season?.assumed === true;
  if (shortHistory && opts.sighting && !assumed) {
    // Too little of its own record to trust: what someone has seen decides,
    // even when the young record holds a few machine-snow hours.
    sighting = opts.sighting;
    if (sighting.status === 'not_observed')
      return {
        ...base,
        utilisation: 0,
        reason: 'not_seen_recently',
        sighting,
      };
    utilisation = Math.max(
      SNOWMAKING_SIGHTING_UTILISATION,
      recordUtilisation ?? 0,
    );
    reason = 'seen_recently';
    scaleByRecord = false;
  } else if (assumed) {
    // The caller says the guns run as hard as they can. The record can't
    // confirm or deny it (it holds the same assumption), so only a person's
    // "not seen" outweighs it.
    if (opts.sighting?.status === 'not_observed')
      return {
        ...base,
        utilisation: 0,
        reason: 'not_seen_recently',
        sighting: opts.sighting,
      };
    utilisation = SNOWMAKING_MAX_UTILISATION;
    reason = 'assumed';
    scaleByRecord = false;
  } else if (recordUtilisation != null) {
    utilisation = recordUtilisation;
  } else if (shortHistory) {
    return { ...base, utilisation: null, reason: 'short_history' };
  } else if (recentMachineSnowHours === 0) {
    return { ...base, utilisation: 0, reason: 'none_recently' };
  } else {
    return { ...base, utilisation: null, reason: 'too_few_cold_hours' };
  }
  const wet = [...(opts.precipitating ?? [])]
    .map(Date.parse)
    .sort((a, b) => a - b);
  const byDay = new Map<string, Array<[string, number]>>();
  for (const [iso, tw] of opts.futureCold) {
    if (Date.parse(iso) < opts.target.getTime()) continue;
    if (afterPrecipitation(iso, wet)) continue;
    if (!inSnowmakingSeason(iso, opts.season, opts.timeZone)) continue;
    const night = snowmakingNight(iso, opts.timeZone);
    if (!night) continue;
    byDay.set(night, [...(byDay.get(night) ?? []), [iso, tw]]);
  }
  const scale =
    !scaleByRecord || depthPerHourCm == null
      ? 1
      : Math.min(
          1,
          Math.max(
            SNOWMAKING_MIN_HOUR_SCALE,
            depthPerHourCm / TECH_CM_PER_HOUR_GUESS,
          ),
        );
  const hours: string[] = [];
  // Fractions of an hour carry to the next night, so a small nightly share
  // still adds up over the week.
  let carry = 0;
  for (const day of [...byDay.keys()].sort()) {
    const cold = byDay.get(day)!;
    const want = utilisation * cold.length * scale + carry;
    const count = Math.min(MAX_TECH_HOURS_PER_DAY, Math.floor(want + 1e-9));
    carry = want - count;
    cold
      .sort(([a, twA], [b, twB]) => twA - twB || (a < b ? -1 : 1))
      .slice(0, count)
      .forEach(([iso]) => hours.push(iso));
  }
  return {
    ...base,
    hours: hours.sort(),
    utilisation: Math.round(utilisation * 100) / 100,
    reason,
    sighting,
  };
}

// The machine-snow hours a day's run needs: every on-hour from its 00:00
// through the next 00:00 inclusive.
export function techHoursForDay(day: Date, all: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i <= 24; i++) {
    const iso = new Date(day.getTime() + i * HOUR_MS).toISOString();
    if (all.has(iso)) out.push(iso);
  }
  return out;
}

// Chains a day's plan onto the hash of everything before it. Two states with
// the same hash were built from the same managed inputs.
export function chainHash(previous: string, plan: DayPlan): string {
  return createHash('sha256')
    .update(previous)
    .update(
      JSON.stringify([
        plan.day,
        plan.grooming ? [plan.grooming.hourUtc, plan.grooming.basis] : null,
        plan.techHours,
      ]),
    )
    .digest('hex')
    .slice(0, 24);
}

export function chainSeed(startCheckpointId: string): string {
  return `${MANAGED_RULES_VERSION}:${startCheckpointId}`;
}
