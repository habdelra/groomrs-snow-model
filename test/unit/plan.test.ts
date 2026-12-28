import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RefreshRequest, type Observation } from '../../src/contract/v1.ts';
import {
  appliesToPoint,
  baseDepthChange,
  baseEstablished,
  BASE_DEPTH_ESTABLISHED_CM,
  BASE_DEPTH_TOLERANCE_CM,
  nextBaseDepthReference,
  chainHash,
  chainSeed,
  chooseHoursToAdd,
  chooseHoursToRemove,
  defaultGroomingHourUtc,
  groomingForDay,
  MAX_TECH_HOURS_PER_DAY,
  observedTechHours,
  assumedTechHours,
  predictSnowmaking,
  latestSnowmakingSighting,
  SNOWMAKING_SIGHTING_UTILISATION,
  inSnowmakingSeason,
  snowmakingSeasonAt,
  baseDepthWeatherError,
  precipitationBefore,
  STORM_LOOKBACK_HOURS,
  STORM_PRECIPITATION_MM,
  STORM_SNOW_MAX_AIR_TEMP_C,
  SNOWMAKING_NIGHT_END_LOCAL_HOUR,
  DEFAULT_GROOMING_LOCAL_HOUR,
  precipitatingHours,
  snowmakingNight,
  SNOWMAKING_MAX_WET_BULB_C,
  snowmakingHours,
  techHoursForDay,
  utcOffsetHours,
  wetBulbC,
  type DayPlan,
} from '../../src/observations/plan.ts';
import type { StoredObservation } from '../../src/observations/store.ts';
import { parseResort } from '../../src/resorts/registry.ts';
import type { HourlyWeather } from '../../src/weather/open-meteo.ts';

// Two points: base 100 m and summit 500 m.
const resort = parseResort(`
id: test-resort
name: Test
location: { country: US, region: X, latitude: 40.5, longitude: -75.25, timezone: America/New_York }
hemisphere: north
elevationsM: { base: 100, summit: 500 }
season: { typicalOpening: '12-01', typicalClosing: '03-31', spinupDays: 60 }
weather: { provider: open-meteo, model: ecmwf_ifs025 }
`);
const base = resort.points[0]!;
const summit = resort.points[1]!;
const day = new Date('2026-01-16T00:00:00Z');

function stored(payload: Observation): StoredObservation {
  return {
    id: payload.key,
    resortId: resort.id,
    season: '2025/26',
    kind: payload.kind,
    key: payload.key,
    revision: 1,
    status: payload.status,
    skiDay: payload.skiDay,
    validFrom: new Date(payload.validFrom),
    validTo: new Date(payload.validTo ?? payload.validFrom),
    source: payload.source,
    payload,
    observedAt: new Date(payload.observedAt),
    receivedAt: new Date(payload.observedAt),
  };
}

function grooming(
  status: 'groomed' | 'not_groomed' | 'unknown',
  at: string,
  extra: Partial<Observation> = {},
): StoredObservation {
  return stored({
    kind: 'grooming',
    key: `grooming/${at}/${status}`,
    skiDay: at.slice(0, 10),
    status,
    validFrom: at,
    observedAt: at,
    source: 'webcam',
    ...extra,
  } as Observation);
}

function weatherHour(time: string, airTempC: number): HourlyWeather {
  return {
    time,
    airTempC,
    relativeHumidityPct: 60,
    windSpeedMs: 2,
    windDirectionDeg: 270,
    shortwaveWm2: 0,
    precipitationMm: 0,
    rainMm: 0,
    snowfallCm: 0,
    cloudCoverPct: 50,
    surfacePressureHpa: 1000,
  };
}

test('wet-bulb is below air temperature in dry air and close to it when saturated', () => {
  assert.ok(wetBulbC(-5, 40) < -7);
  assert.ok(Math.abs(wetBulbC(-5, 100) - -5) < 0.6);
  // The textbook check for the formula: 20 degC at 50% is about 13.7 degC.
  assert.ok(Math.abs(wetBulbC(20, 50) - 13.7) < 0.2);
});

test('only hours cold enough to make snow are snowmaking hours', () => {
  const cold = snowmakingHours([
    weatherHour('2026-01-16T00:00:00.000Z', -8),
    weatherHour('2026-01-16T01:00:00.000Z', 2),
    { ...weatherHour('2026-01-16T02:00:00.000Z', -8), airTempC: null },
  ]);
  assert.deepEqual([...cold.keys()], ['2026-01-16T00:00:00.000Z']);
  assert.ok(cold.get('2026-01-16T00:00:00.000Z')! <= SNOWMAKING_MAX_WET_BULB_C);
});

test('an observation applies to the nearest point, or to all when it names none', () => {
  assert.equal(appliesToPoint(resort, summit, { elevationM: 470 }), true);
  assert.equal(appliesToPoint(resort, base, { elevationM: 470 }), false);
  assert.equal(appliesToPoint(resort, base, { location: 'base' }), true);
  assert.equal(appliesToPoint(resort, summit, { location: 'base' }), false);
  assert.equal(appliesToPoint(resort, base, { location: 'resort' }), true);
  assert.equal(appliesToPoint(resort, summit, { location: 'resort' }), true);
  assert.equal(appliesToPoint(resort, base, {}), true);
  // A named location wins over an elevation sent with it.
  assert.equal(
    appliesToPoint(resort, base, { location: 'summit', elevationM: 100 }),
    false,
  );
});

test('a sighting grooms on the first whole hour after it', () => {
  const plan = groomingForDay(
    resort,
    summit,
    day,
    [grooming('groomed', '2026-01-16T10:20:00Z')],
    'none',
  );
  assert.deepEqual(plan, {
    hourUtc: 11,
    basis: 'observed',
    observationKey: 'grooming/2026-01-16T10:20:00Z/groomed',
    source: 'webcam',
  });
});

test('the grooming hour stays inside the hours SNOWPACK can fire on', () => {
  const early = groomingForDay(
    resort,
    summit,
    day,
    [grooming('groomed', '2026-01-16T00:00:00Z')],
    'none',
  );
  assert.equal(early?.hourUtc, 1);
  const late = groomingForDay(
    resort,
    summit,
    day,
    [grooming('groomed', '2026-01-16T23:40:00Z')],
    'none',
  );
  assert.equal(late?.hourUtc, 23);
});

test('a watched night with no groomer turns grooming off, even with a nightly default', () => {
  assert.equal(
    groomingForDay(
      resort,
      summit,
      day,
      [grooming('not_groomed', '2026-01-16T12:00:00Z')],
      'nightly',
    ),
    null,
  );
});

test('unknown is never read as not groomed: it falls back to the default', () => {
  const unknown = [grooming('unknown', '2026-01-16T12:00:00Z')];
  assert.equal(groomingForDay(resort, summit, day, unknown, 'none'), null);
  const nightly = groomingForDay(resort, summit, day, unknown, 'nightly');
  assert.equal(nightly?.basis, 'default');
  assert.equal(nightly?.observationKey, null);
});

test('grooming seen at another point or on another day does not apply', () => {
  const seen = [
    grooming('groomed', '2026-01-16T10:20:00Z', { elevationM: 470 }),
  ];
  assert.equal(groomingForDay(resort, base, day, seen, 'none'), null);
  assert.equal(
    groomingForDay(
      resort,
      summit,
      new Date('2026-01-17T00:00:00Z'),
      seen,
      'none',
    ),
    null,
  );
});

test('the default overnight pass is 04:00 resort time, in UTC', () => {
  assert.equal(utcOffsetHours('America/New_York', day), -5);
  assert.equal(defaultGroomingHourUtc(resort, day), 9);
  // Daylight time moves it an hour.
  assert.equal(
    defaultGroomingHourUtc(resort, new Date('2026-04-01T00:00:00Z')),
    8,
  );
});

test('a snowmaking sighting turns on one cold hour in four inside its window', () => {
  const hours = Array.from({ length: 12 }, (_, i) =>
    weatherHour(
      new Date(day.getTime() + i * 3_600_000).toISOString(),
      i === 2 ? 3 : -8,
    ),
  );
  const cold = snowmakingHours(hours);
  const seen = stored({
    kind: 'snowmaking',
    key: 'snowmaking/1',
    skiDay: '2026-01-16',
    status: 'observed',
    validFrom: '2026-01-16T00:30:00Z',
    validTo: '2026-01-16T09:10:00Z',
    observedAt: '2026-01-16T09:10:00Z',
    source: 'webcam',
  });
  // Cold hours in the window are 01, 03..09 (02 is too warm); every fourth.
  assert.deepEqual(
    [...observedTechHours(resort, summit, [seen], cold)],
    ['2026-01-16T01:00:00.000Z', '2026-01-16T06:00:00.000Z'],
  );
  const dark = stored({
    ...seen.payload,
    status: 'not_observed',
  } as Observation);
  assert.equal(observedTechHours(resort, summit, [dark], cold).size, 0);
});

test('added hours prefer sightings, then the coldest, and skip hours in use', () => {
  const cold = new Map([
    ['2026-01-16T01:00:00.000Z', -6],
    ['2026-01-16T02:00:00.000Z', -12],
    ['2026-01-16T03:00:00.000Z', -9],
    ['2026-01-16T04:00:00.000Z', -4],
    ['2026-01-18T04:00:00.000Z', -20],
  ]);
  const window = {
    from: new Date('2026-01-16T00:00:00Z'),
    to: new Date('2026-01-17T00:00:00Z'),
  };
  const chosen = chooseHoursToAdd(
    3,
    window,
    cold,
    new Set(['2026-01-16T04:00:00.000Z']),
    new Set(['2026-01-16T02:00:00.000Z']),
  );
  // 04:00 was sighted; 02:00 is taken; 18 Jan is outside the window.
  assert.deepEqual(chosen, [
    '2026-01-16T01:00:00.000Z',
    '2026-01-16T03:00:00.000Z',
    '2026-01-16T04:00:00.000Z',
  ]);
});

test('no day takes more machine-snow hours than its cap', () => {
  const cold = new Map<string, number>();
  for (let i = 0; i < 24; i++)
    cold.set(new Date(day.getTime() + i * 3_600_000).toISOString(), -10);
  const chosen = chooseHoursToAdd(
    30,
    { from: day, to: new Date('2026-01-17T00:00:00Z') },
    cold,
    new Set(),
    new Set(),
  );
  assert.equal(chosen.length, MAX_TECH_HOURS_PER_DAY);
});

test('hours are taken back most recent first, inside the window only', () => {
  const inUse = new Set([
    '2026-01-14T03:00:00.000Z',
    '2026-01-16T03:00:00.000Z',
    '2026-01-16T05:00:00.000Z',
    '2026-01-16T07:00:00.000Z',
  ]);
  assert.deepEqual(
    chooseHoursToRemove(
      2,
      { from: day, to: new Date('2026-01-17T00:00:00Z') },
      inUse,
    ),
    ['2026-01-16T05:00:00.000Z', '2026-01-16T07:00:00.000Z'],
  );
});

test("a day's run carries on-hours at both of its ends", () => {
  const all = new Set([
    '2026-01-16T00:00:00.000Z',
    '2026-01-16T05:00:00.000Z',
    '2026-01-17T00:00:00.000Z',
    '2026-01-17T01:00:00.000Z',
  ]);
  assert.deepEqual(techHoursForDay(day, all), [
    '2026-01-16T00:00:00.000Z',
    '2026-01-16T05:00:00.000Z',
    '2026-01-17T00:00:00.000Z',
  ]);
});

test('the chain hash changes with any managed input and with where it started', () => {
  const plan: DayPlan = {
    day: day.toISOString(),
    grooming: {
      hourUtc: 11,
      basis: 'observed',
      observationKey: 'k',
      source: 'webcam',
    },
    techHours: ['2026-01-16T05:00:00.000Z'],
  };
  const seed = chainSeed('checkpoint-a');
  const h = chainHash(seed, plan);
  assert.equal(chainHash(seed, { ...plan }), h);
  assert.notEqual(chainHash(seed, { ...plan, grooming: null }), h);
  assert.notEqual(
    chainHash(seed, {
      ...plan,
      grooming: { ...plan.grooming!, hourUtc: 12 },
    }),
    h,
  );
  assert.notEqual(chainHash(seed, { ...plan, techHours: [] }), h);
  assert.notEqual(chainHash(chainSeed('checkpoint-b'), plan), h);
  // Which observation asked for the pass does not change the snow.
  assert.equal(
    chainHash(seed, {
      ...plan,
      grooming: { ...plan.grooming!, observationKey: 'other' },
    }),
    h,
  );
});

function coldHours(
  fromIso: string,
  count: number,
  tw = -8,
): Map<string, number> {
  const out = new Map<string, number>();
  const start = Date.parse(fromIso);
  for (let i = 0; i < count; i++)
    out.set(new Date(start + i * 3_600_000).toISOString(), tw - (i % 5));
  return out;
}

// The night a predicted hour falls in, resort time (UTC in these tests).
const nightOf = (iso: string) => snowmakingNight(iso, 'UTC');

test('snowmaking ahead follows the share of recent cold the resort used', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  // 40 cold hours in the last days, snow made in 10 of them: a quarter.
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const pastMachineSnow = new Set([...pastCold.keys()].slice(0, 10));
  // The night of the 16th has 8 cold hours, the night of the 17th 4.
  const futureCold = new Map([
    ...coldHours('2026-01-16T18:00:00.000Z', 8),
    ...coldHours('2026-01-17T20:00:00.000Z', 4),
  ]);
  const p = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow,
    futureCold,
    timeZone: 'UTC',
  });
  assert.equal(p.reason, 'recent_production');
  assert.equal(p.utilisation, 0.25);
  assert.equal(p.recentColdHours, 40);
  assert.equal(p.recentMachineSnowHours, 10);
  // A quarter of 8 cold hours on the first night, a quarter of 4 on the next.
  assert.equal(p.hours.filter((h) => nightOf(h) === '2026-01-16').length, 2);
  assert.equal(p.hours.filter((h) => nightOf(h) === '2026-01-17').length, 1);
  // Every predicted hour is one of the cold hours ahead.
  assert.ok(p.hours.every((h) => futureCold.has(h)));
});

test('predicted hours are scaled by what a recent hour left on the ground', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const pastMachineSnow = new Set([...pastCold.keys()].slice(0, 20));
  // Half of each night's 10 hours (18:00-04:00) for four nights: 20 unscaled.
  const futureCold = new Map([
    ...coldHours('2026-01-16T18:00:00.000Z', 12),
    ...coldHours('2026-01-17T18:00:00.000Z', 12),
    ...coldHours('2026-01-18T18:00:00.000Z', 12),
    ...coldHours('2026-01-19T18:00:00.000Z', 12),
  ]);
  const opts = {
    target,
    pastCold,
    pastMachineSnow,
    futureCold,
    timeZone: 'UTC',
  };
  assert.equal(predictSnowmaking(opts).hours.length, 20);
  // 20 recent hours left 15 cm: 0.75 cm an hour, a quarter of what a cold
  // hour makes, so a quarter of the hours. Fractions carry between nights.
  const scaled = predictSnowmaking({ ...opts, machineSnowDepthCm: 15 });
  assert.equal(scaled.depthPerHourCm, 0.75);
  assert.equal(scaled.hours.length, 5);
  // Machine snow that melted away still leaves a little ahead, never none.
  const melted = predictSnowmaking({ ...opts, machineSnowDepthCm: -3 });
  assert.equal(melted.depthPerHourCm, 0);
  assert.equal(melted.hours.length, 2);
});

test('predicted snowmaking runs only at night, resort time', () => {
  const target = new Date('2026-12-05T00:00:00Z');
  const pastCold = coldHours('2026-12-01T00:00:00.000Z', 40);
  const pastMachineSnow = new Set(pastCold.keys());
  // Every hour of two days is cold, coldest in the morning and the day.
  const futureCold = new Map<string, number>();
  for (let i = 0; i < 48; i++) {
    const iso = new Date(target.getTime() + i * 3_600_000).toISOString();
    futureCold.set(iso, -20 + ((i + 7) % 24 >= 12 ? 0 : 10));
  }
  const p = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow,
    futureCold,
    timeZone: 'America/Denver',
  });
  assert.ok(p.hours.length > 0);
  for (const h of p.hours) {
    // Denver is UTC-7 in December: 18:00-04:00 local is 01:00-11:00 UTC.
    const local = (new Date(h).getUTCHours() + 24 - 7) % 24;
    assert.ok(local >= 18 || local < 4, `${h} is ${local}:00 in Denver`);
  }
});

test('predicted snowmaking stays off a storm and the hours after it', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const opts = {
    target,
    pastCold,
    pastMachineSnow: new Set(pastCold.keys()),
    futureCold: coldHours('2026-01-16T18:00:00.000Z', 10),
    timeZone: 'UTC',
  };
  // A storm over more than 12 hours before the night leaves it free: a 0.6
  // share of 10 hours.
  const early = predictSnowmaking({
    ...opts,
    precipitating: new Set(['2026-01-16T05:00:00.000Z']),
  });
  assert.equal(early.hours.length, 6);
  // A storm until 08:00 keeps the guns off until 20:00: 0.6 of 21:00-03:00.
  const late = predictSnowmaking({
    ...opts,
    precipitating: new Set([
      '2026-01-16T07:00:00.000Z',
      '2026-01-16T08:00:00.000Z',
    ]),
  });
  assert.equal(late.hours.length, 4);
  assert.ok(late.hours.every((h) => h >= '2026-01-16T21:00:00.000Z'));
  // Snow early in the night: nothing after it that night.
  const during = predictSnowmaking({
    ...opts,
    precipitating: new Set(['2026-01-16T19:00:00.000Z']),
  });
  assert.ok(during.hours.every((h) => h < '2026-01-16T19:00:00.000Z'));
});

test('the snowmaking night ends at the assumed grooming pass', () => {
  assert.equal(SNOWMAKING_NIGHT_END_LOCAL_HOUR, DEFAULT_GROOMING_LOCAL_HOUR);
});

test('a night belongs to its evening, resort time', () => {
  assert.equal(
    snowmakingNight('2026-12-06T02:00:00.000Z', 'UTC'),
    '2026-12-05',
  );
  assert.equal(
    snowmakingNight('2026-12-05T18:00:00.000Z', 'UTC'),
    '2026-12-05',
  );
  assert.equal(
    snowmakingNight('2026-12-05T03:00:00.000Z', 'UTC'),
    '2026-12-04',
  );
  assert.equal(snowmakingNight('2026-12-05T04:00:00.000Z', 'UTC'), null);
  assert.equal(snowmakingNight('2026-12-05T12:00:00.000Z', 'UTC'), null);
  // 03:00 in Denver (10:00 UTC) ends the night of the 4th; 04:00 is morning.
  assert.equal(
    snowmakingNight('2026-12-05T10:00:00.000Z', 'America/Denver'),
    '2026-12-04',
  );
  assert.equal(
    snowmakingNight('2026-12-05T11:00:00.000Z', 'America/Denver'),
    null,
  );
  assert.equal(
    snowmakingNight('2026-12-05T15:00:00.000Z', 'America/Denver'),
    null,
  );
});

test('precipitating hours are the forecast hours with rain or snow', () => {
  const hour = (time: string, precipitationMm: number, snowfallCm: number) =>
    ({ time, precipitationMm, snowfallCm }) as unknown as HourlyWeather;
  const wet = precipitatingHours([
    hour('2026-12-05T07:00:00.000Z', 0.3, 0.2),
    hour('2026-12-05T08:00:00.000Z', 0, 0),
    hour('2026-12-05T09:00:00.000Z', 0, 0.1),
  ]);
  assert.deepEqual(
    [...wet],
    ['2026-12-05T07:00:00.000Z', '2026-12-05T09:00:00.000Z'],
  );
});

test('a resort not seen making snow lately gets none ahead', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const futureCold = coldHours('2026-01-16T00:00:00.000Z', 12);
  const none = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow: new Set(),
    futureCold,
    timeZone: 'UTC',
  });
  assert.deepEqual(none.hours, []);
  assert.equal(none.reason, 'none_recently');
  // Snow made a month ago says nothing about this week.
  const old = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow: new Set(['2025-12-10T03:00:00.000Z']),
    futureCold,
    timeZone: 'UTC',
  });
  assert.equal(old.reason, 'none_recently');
});

test('too few cold hours behind it, and nothing is predicted', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-15T00:00:00.000Z', 5);
  const p = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow: new Set([...pastCold.keys()]),
    futureCold: coldHours('2026-01-16T00:00:00.000Z', 12),
    timeZone: 'UTC',
  });
  assert.deepEqual(p.hours, []);
  assert.equal(p.utilisation, null);
  assert.equal(p.reason, 'too_few_cold_hours');
});

test('predicted snowmaking never uses more than the share guns can run', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const p = predictSnowmaking({
    target,
    pastCold,
    pastMachineSnow: new Set(pastCold.keys()),
    // Two whole nights of cold hours: 10 each from 18:00 to 04:00.
    futureCold: new Map([
      ...coldHours('2026-01-16T18:00:00.000Z', 12),
      ...coldHours('2026-01-17T18:00:00.000Z', 12),
    ]),
    timeZone: 'UTC',
  });
  assert.equal(p.utilisation, 0.6);
  assert.equal(p.hours.length, 12);
});

test('the snowmaking season is resort-local and may wrap the new year', () => {
  const vail = { from: '10-15', to: '01-10' } as const;
  // 06:00 UTC on 1 November is still 31 October in Denver: in season.
  assert.equal(
    inSnowmakingSeason('2026-11-01T06:00:00.000Z', vail, 'America/Denver'),
    true,
  );
  assert.equal(
    inSnowmakingSeason('2027-01-10T23:00:00.000Z', vail, 'America/Denver'),
    true,
  );
  // 11 January in Denver, and February: out of season.
  assert.equal(
    inSnowmakingSeason('2027-01-11T08:00:00.000Z', vail, 'America/Denver'),
    false,
  );
  assert.equal(
    inSnowmakingSeason('2027-02-14T08:00:00.000Z', vail, 'America/Denver'),
    false,
  );
  // 00:30 UTC on 11 January is still the 10th in Denver.
  assert.equal(
    inSnowmakingSeason('2027-01-11T00:30:00.000Z', vail, 'America/Denver'),
    true,
  );
  const chile = { from: '06-01', to: '08-31' } as const;
  assert.equal(
    inSnowmakingSeason('2026-07-15T12:00:00.000Z', chile, 'America/Santiago'),
    true,
  );
  assert.equal(
    inSnowmakingSeason('2026-09-15T12:00:00.000Z', chile, 'America/Santiago'),
    false,
  );
  assert.equal(
    inSnowmakingSeason('2026-07-15T12:00:00.000Z', 'none', 'UTC'),
    false,
  );
  assert.equal(
    inSnowmakingSeason('2026-07-15T12:00:00.000Z', undefined, 'UTC'),
    true,
  );
});

test('precipitation before a reading sums the storm lookback only', () => {
  const at = new Date('2026-12-05T00:00:00Z');
  const hour = (time: string, precipitationMm: number | null) =>
    ({ time, precipitationMm }) as unknown as HourlyWeather;
  const mm = precipitationBefore(
    [
      hour('2026-12-01T23:00:00.000Z', 50), // more than 72 h before
      hour('2026-12-02T01:00:00.000Z', 4),
      hour('2026-12-04T12:00:00.000Z', 3.5),
      hour('2026-12-04T13:00:00.000Z', null),
      hour('2026-12-04T14:00:00.000Z', -0.2),
      hour('2026-12-05T01:00:00.000Z', 20), // after the reading
    ],
    at,
  );
  assert.equal(mm, 7.5);
  assert.ok(STORM_LOOKBACK_HOURS === 72 && STORM_PRECIPITATION_MM === 10);
});

test('only precipitation that could have been snow counts toward a storm', () => {
  const at = new Date('2026-12-06T00:00:00Z');
  const hour = (
    time: string,
    precipitationMm: number,
    airTempC: number | null,
    snowfallCm = 0,
  ) => ({ time, precipitationMm, airTempC, snowfallCm }) as HourlyWeather;
  // Phoenix Park, 5 Dec 2026: 40 mm of rain at +3 to +6 °C with no snowfall
  // hid a 17 cm machine-made base as an under-called storm.
  const warmRain = Array.from({ length: 10 }, (_, i) =>
    hour(`2026-12-05T${String(i + 4).padStart(2, '0')}:00:00.000Z`, 4, 5.5),
  );
  assert.equal(precipitationBefore(warmRain, at), 0, 'warm rain is no storm');
  assert.equal(
    precipitationBefore(
      [
        hour('2026-12-05T04:00:00.000Z', 4, 1.5), // cold enough to be snow
        hour('2026-12-05T05:00:00.000Z', 4, 2), // at the limit
        hour('2026-12-05T06:00:00.000Z', 4, 3, 0.4), // warm: only the snow's 0.4 mm
        hour('2026-12-05T07:00:00.000Z', 4, null), // no temperature
        hour('2026-12-05T08:00:00.000Z', 4, 2.1), // rain
      ],
      at,
    ),
    12.4,
  );
  // A warm storm with a trace of snowfall each hour stays under the limit:
  // the rain in those hours never counts.
  const warmWithTrace = Array.from({ length: 10 }, (_, i) =>
    hour(`2026-12-05T${String(i + 4).padStart(2, '0')}:00:00.000Z`, 6, 4, 0.1),
  );
  assert.equal(precipitationBefore(warmWithTrace, at), 1);
  assert.equal(STORM_SNOW_MAX_AIR_TEMP_C, 2);
  assert.equal(
    baseDepthWeatherError({
      readingAt: new Date('2026-12-05T00:00:00Z'),
      compareAt: at,
      season: { from: '10-15', to: '03-31' },
      timeZone: 'Asia/Seoul',
      weather: warmRain,
    }),
    null,
    'a gap after a rainstorm can be machine snow',
  );
});

test('a base-depth gap is weather error when the resort cannot have made the snow, judged on the reading’s own day', () => {
  const rain = (time: string, precipitationMm: number) =>
    ({ time, precipitationMm }) as unknown as HourlyWeather;
  const decide = (
    readingAt: string,
    compareAt: string,
    season: Parameters<typeof baseDepthWeatherError>[0]['season'],
    timeZone: string,
    weather: HourlyWeather[] = [],
  ) =>
    baseDepthWeatherError({
      readingAt: new Date(readingAt),
      compareAt: new Date(compareAt),
      season,
      timeZone,
      weather,
    });
  const denver = { from: '11-01', to: '01-10' };
  // A same-day refresh compares at window.from, the start of the reading's
  // UTC day: the evening before in Denver. The reading's own day decides.
  assert.equal(
    decide(
      '2026-11-01T14:00:00Z',
      '2026-11-01T00:00:00Z',
      denver,
      'America/Denver',
    ),
    null,
    'the first day of the season',
  );
  assert.equal(
    decide(
      '2027-01-11T14:00:00Z',
      '2027-01-11T00:00:00Z',
      denver,
      'America/Denver',
    ),
    'outside_snowmaking_season',
    'the day after the season',
  );
  // East of UTC, the end of the UTC day is already the next local day.
  const zurich = { from: '11-01', to: '12-31' };
  assert.equal(
    decide(
      '2026-12-31T08:00:00Z',
      '2027-01-01T00:00:00Z',
      zurich,
      'Europe/Zurich',
    ),
    null,
    'the last day of the season',
  );
  assert.equal(
    decide(
      '2026-10-31T08:00:00Z',
      '2026-11-01T00:00:00Z',
      zurich,
      'Europe/Zurich',
    ),
    'outside_snowmaking_season',
    'the day before the season',
  );
  assert.equal(
    decide(
      '2026-12-05T14:00:00Z',
      '2026-12-06T00:00:00Z',
      'none',
      'America/Denver',
    ),
    'no_snowmaking',
  );
  assert.equal(
    decide(
      '2026-12-05T14:00:00Z',
      '2026-12-06T00:00:00Z',
      undefined,
      'America/Denver',
    ),
    null,
    'no season sent: any day',
  );
  const storm = [
    rain('2026-12-04T03:00:00.000Z', 6),
    rain('2026-12-04T09:00:00.000Z', 4),
  ];
  assert.equal(
    decide(
      '2026-12-05T14:00:00Z',
      '2026-12-06T00:00:00Z',
      denver,
      'America/Denver',
      storm,
    ),
    'after_storm',
    '10 mm in the 72 hours before',
  );
  assert.equal(
    decide(
      '2026-12-05T14:00:00Z',
      '2026-12-06T00:00:00Z',
      denver,
      'America/Denver',
      storm.slice(1),
    ),
    null,
    'under 10 mm is no storm',
  );
  assert.equal(
    decide(
      '2027-02-05T14:00:00Z',
      '2027-02-06T00:00:00Z',
      denver,
      'America/Denver',
      [rain('2027-02-05T03:00:00.000Z', 30)],
    ),
    'outside_snowmaking_season',
    'out of season wins over a storm',
  );
});

test('predicted snowmaking stays inside the snowmaking season', () => {
  const target = new Date('2027-01-08T00:00:00Z');
  const pastCold = coldHours('2027-01-04T00:00:00.000Z', 40);
  const futureCold = new Map<string, number>();
  for (let d = 0; d < 6; d++)
    for (const [iso, tw] of coldHours(
      new Date(
        Date.parse('2027-01-08T18:00:00.000Z') + d * 86_400_000,
      ).toISOString(),
      10,
    ))
      futureCold.set(iso, tw);
  const opts = {
    target,
    pastCold,
    pastMachineSnow: new Set(pastCold.keys()),
    futureCold,
    timeZone: 'UTC',
  };
  const all = predictSnowmaking(opts);
  const season = predictSnowmaking({
    ...opts,
    season: { from: '10-15', to: '01-10' },
  });
  assert.ok(all.hours.some((h) => h >= '2027-01-11'));
  assert.ok(season.hours.length > 0);
  assert.ok(season.hours.every((h) => h < '2027-01-11'));
  assert.deepEqual(predictSnowmaking({ ...opts, season: 'none' }).hours, []);

  // A season naming the points it covers: the same season at a covered point,
  // none at a point left out (a summit too high to pipe water to).
  const lower = { from: '10-15', to: '01-10', points: ['base', 'mid'] };
  assert.deepEqual(
    predictSnowmaking({ ...opts, season: snowmakingSeasonAt(lower, 'mid') })
      .hours,
    season.hours,
  );
  const summit = predictSnowmaking({
    ...opts,
    season: snowmakingSeasonAt(lower, 'summit'),
  });
  assert.deepEqual(summit.hours, []);
  assert.equal(summit.reason, 'no_snowmaking');
  // Without `points`, every point is covered.
  assert.deepEqual(
    snowmakingSeasonAt({ from: '10-15', to: '01-10' }, 'summit'),
    { from: '10-15', to: '01-10' },
  );
});

test('the share of cold hours used counts only in-season cold', () => {
  const target = new Date('2027-01-08T00:00:00Z');
  const before = coldHours('2026-12-28T00:00:00.000Z', 40); // before the season opens
  const after = coldHours('2027-01-04T00:00:00.000Z', 20);
  const opts = {
    target,
    pastCold: new Map([...before, ...after]),
    pastMachineSnow: new Set(after.keys()),
    futureCold: new Map<string, number>(),
    timeZone: 'UTC',
  };
  const all = predictSnowmaking(opts);
  const season = predictSnowmaking({
    ...opts,
    season: { from: '01-01', to: '03-31' },
  });
  assert.equal(all.recentColdHours, 60);
  assert.equal(all.utilisation, 0.33);
  assert.equal(season.recentColdHours, 20);
  assert.equal(season.utilisation, 0.6, 'capped');
});

test('a snowmaking season names real days of the year', () => {
  const ok = (season: unknown) =>
    RefreshRequest.safeParse({ idempotencyKey: 'k', snowmakingSeason: season })
      .success;
  assert.equal(ok({ from: '11-01', to: '01-31' }), true);
  assert.equal(ok({ from: '02-29', to: '04-30' }), true);
  assert.equal(ok('none'), true);
  assert.equal(ok({ from: '02-30', to: '04-30' }), false);
  assert.equal(ok({ from: '11-01', to: '04-31' }), false);
  assert.equal(ok({ from: '13-01', to: '04-30' }), false);
  assert.equal(ok('always'), false);
  // `points` names model points, at least one.
  assert.equal(
    ok({ from: '11-01', to: '01-31', points: ['base', 'mid'] }),
    true,
  );
  assert.equal(ok({ from: '11-01', to: '01-31', points: [] }), false);
  assert.equal(ok({ from: '11-01', to: '01-31', points: ['top'] }), false);
});

function snowmakingSeen(
  status: 'observed' | 'not_observed' | 'unknown',
  at: string,
  extra: Partial<Observation> = {},
): StoredObservation {
  return stored({
    kind: 'snowmaking',
    key: `snowmaking/${at}/${status}`,
    skiDay: at.slice(0, 10),
    status,
    validFrom: at,
    observedAt: at,
    source: 'human',
    ...extra,
  } as Observation);
}

test('on a short record, the latest sighting decides snowmaking ahead', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  // The chain started yesterday: one day of its own record, none of it made.
  const historyFrom = new Date('2026-01-15T00:00:00Z');
  const pastCold = coldHours('2026-01-15T00:00:00.000Z', 10);
  const futureCold = coldHours('2026-01-16T00:00:00.000Z', 20);
  const opts = {
    target,
    pastCold,
    pastMachineSnow: new Set<string>(),
    futureCold,
    timeZone: 'UTC',
    historyFrom,
  };
  const seen = {
    observationKey: 'k',
    status: 'observed' as const,
    validFrom: '2026-01-15T13:00:00.000Z',
  };
  const yes = predictSnowmaking({ ...opts, sighting: seen });
  assert.equal(yes.reason, 'seen_recently');
  assert.equal(yes.utilisation, SNOWMAKING_SIGHTING_UTILISATION);
  assert.deepEqual(yes.sighting, seen);
  assert.ok(yes.hours.length > 0);

  const no = predictSnowmaking({
    ...opts,
    sighting: { ...seen, status: 'not_observed' },
  });
  assert.equal(no.reason, 'not_seen_recently');
  assert.deepEqual(no.hours, []);

  const unknown = predictSnowmaking({ ...opts, sighting: null });
  assert.equal(unknown.reason, 'short_history');
  assert.equal(unknown.utilisation, null);
  assert.deepEqual(unknown.hours, []);

  // A full record keeps its own answer, whatever was seen.
  const full = predictSnowmaking({
    ...opts,
    historyFrom: new Date('2025-12-01T00:00:00Z'),
    sighting: seen,
  });
  assert.equal(full.reason, 'none_recently');
  assert.equal(full.sighting, null);
});

test('on a short record, a sighting decides even when the record holds a few machine-snow hours, unscaled', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const historyFrom = new Date('2026-01-14T00:00:00Z');
  const pastCold = coldHours('2026-01-14T00:00:00.000Z', 20);
  // Two machine-snow hours: the record alone would say 0.1.
  const pastMachineSnow = new Set([
    '2026-01-14T02:00:00.000Z',
    '2026-01-14T03:00:00.000Z',
  ]);
  const opts = {
    target,
    pastCold,
    pastMachineSnow,
    futureCold: coldHours('2026-01-16T00:00:00.000Z', 40),
    timeZone: 'UTC',
    historyFrom,
    // A thin layer per hour, which would scale the record's hours down.
    machineSnowDepthCm: 0.4,
  };
  const seen = {
    observationKey: 'k',
    status: 'observed' as const,
    validFrom: '2026-01-15T13:00:00.000Z',
  };
  const record = predictSnowmaking({ ...opts, sighting: null });
  assert.equal(record.reason, 'recent_production');
  assert.equal(record.utilisation, 0.1);

  const yes = predictSnowmaking({ ...opts, sighting: seen });
  assert.equal(yes.reason, 'seen_recently');
  assert.equal(yes.utilisation, SNOWMAKING_SIGHTING_UTILISATION);
  assert.deepEqual(yes.sighting, seen);
  // Not scaled by the record's depth per hour.
  const unscaled = predictSnowmaking({
    ...opts,
    machineSnowDepthCm: undefined,
    sighting: seen,
  });
  assert.deepEqual(yes.hours, unscaled.hours);
  assert.ok(yes.hours.length > record.hours.length);

  const no = predictSnowmaking({
    ...opts,
    sighting: { ...seen, status: 'not_observed' },
  });
  assert.equal(no.reason, 'not_seen_recently');
  assert.deepEqual(no.hours, []);
});

test("assumed snowmaking takes three in five of a night's cold, dry hours, except where a person saw none", () => {
  const on = (
    observations: StoredObservation[] = [],
    opts: {
      cold?: Map<string, number>;
      wet?: string[];
      inUse?: string[];
      carry?: number;
      day?: Date;
    } = {},
  ) =>
    assumedTechHours({
      resort,
      point: base,
      day: opts.day ?? day,
      observations,
      cold: opts.cold ?? coldHours('2026-01-16T00:00:00.000Z', 24),
      precipitating: new Set(opts.wet ?? []),
      inUse: new Set(opts.inUse ?? []),
      carry: opts.carry ?? 0,
    }).hours;
  const at = (h: string) => `2026-01-16T${h}:00:00.000Z`;
  // New York's night (18:00 to 04:00) on this UTC day is 00:00-08:00 and
  // 23:00: 10 hours, so 6, the coldest. 00:00 is never one of them.
  assert.deepEqual(on(), ['02', '03', '04', '07', '08', '23'].map(at));
  assert.deepEqual(on([], { cold: new Map() }), []);
  // Daytime cold isn't used, as the forecast doesn't use it.
  assert.deepEqual(
    on([], { cold: coldHours('2026-01-16T10:00:00.000Z', 12) }),
    [],
  );
  // Rain at 10:00 rules out 22:00 and before; 23:00 is 13 hours later.
  assert.deepEqual(
    on([], {
      cold: coldHours('2026-01-16T10:00:00.000Z', 14),
      wet: [at('10')],
      carry: 0.4,
    }),
    [at('23')],
  );
  assert.deepEqual(
    on([], {
      cold: coldHours('2026-01-16T10:00:00.000Z', 14),
      wet: [at('11')],
      carry: 0.4,
    }),
    [],
  );
  // Hours a sighting already placed count toward the share.
  const seen = on([], { inUse: [at('01'), at('05')] });
  assert.equal(seen.length, 4);
  assert.ok(!seen.includes(at('01')) && !seen.includes(at('05')));
  // Never past the day's cap, whatever hours are in use.
  assert.equal(
    on([], {
      inUse: Array.from({ length: 13 }, (_, i) =>
        at(String(i + 9).padStart(2, '0')),
      ),
    }).length,
    1,
  );
  const notSeen = (from: string, extra: Partial<Observation> = {}) => [
    snowmakingSeen('not_observed', from, extra),
  ];
  assert.deepEqual(on(notSeen('2026-01-16T14:00:00Z')), []);
  // A window that began days earlier and reaches into this one.
  assert.deepEqual(
    on(
      notSeen('2026-01-13T22:00:00Z', {
        validTo: '2026-01-16T00:30:00Z',
      } as Partial<Observation>),
    ),
    [],
  );
  // Logged in the evening, it is that night's: the hours after midnight UTC go,
  // the night before keeps its share.
  const evening = notSeen('2026-01-15T23:30:00Z');
  assert.deepEqual(on(evening), []);
  assert.equal(
    on(evening, {
      day: new Date('2026-01-15T00:00:00Z'),
      cold: coldHours('2026-01-15T00:00:00.000Z', 24),
    }).length,
    5,
  );
  // The day before's, and a webcam's, say nothing about this day.
  assert.equal(on(notSeen('2026-01-15T14:00:00Z')).length, 6);
  assert.equal(
    on(
      notSeen('2026-01-16T14:00:00Z', {
        source: 'webcam',
      } as Partial<Observation>),
    ).length,
    6,
  );
});

test('past nights of assumed snowmaking add up to what the forecast gives them', () => {
  const start = Date.parse('2026-01-05T12:00:00Z');
  for (const perNight of [2, 6, 10]) {
    // New York nights: the last `perNight` hours before 04:00 (09:00Z).
    const cold = new Map<string, number>();
    for (let n = 0; n < 14; n++)
      for (let h = 0; h < perNight; h++)
        cold.set(
          new Date(start + (n * 24 + 20 - h) * 3_600_000).toISOString(),
          -8 - h / 10,
        );
    let carry = 0;
    let past = 0;
    for (let d = 0; d < 15; d++) {
      const got = assumedTechHours({
        resort,
        point: base,
        day: new Date(Date.parse('2026-01-05T00:00:00Z') + d * 86_400_000),
        observations: [],
        cold,
        precipitating: new Set(),
        inUse: new Set(),
        carry,
      });
      carry = got.carry;
      past += got.hours.length;
    }
    const forecast = predictSnowmaking({
      target: new Date('2026-01-05T00:00:00Z'),
      pastCold: new Map(),
      pastMachineSnow: new Set(),
      futureCold: cold,
      timeZone: 'America/New_York',
      season: { from: '11-01', to: '03-15', assumed: true },
    }).hours.length;
    assert.equal(past, forecast, `${perNight} cold hours a night`);
  }
});

test('an assumed season predicts snowmaking on any record, unless a person saw none or the base is established', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const season = { from: '11-01', to: '03-15', assumed: true };
  const opts = {
    target,
    pastCold: coldHours('2025-12-20T00:00:00.000Z', 200),
    pastMachineSnow: new Set<string>(),
    futureCold: coldHours('2026-01-16T00:00:00.000Z', 20),
    timeZone: 'UTC',
    season,
  };
  for (const historyFrom of ['2026-01-15T00:00:00Z', '2025-12-01T00:00:00Z']) {
    const p = predictSnowmaking({
      ...opts,
      historyFrom: new Date(historyFrom),
    });
    assert.equal(p.reason, 'assumed');
    assert.equal(p.utilisation, 0.6);
    assert.equal(p.sighting, null);
    assert.ok(p.hours.length > 0);
  }
  const without = predictSnowmaking({
    ...opts,
    season: { from: '11-01', to: '03-15' },
    historyFrom: new Date('2026-01-15T00:00:00Z'),
  });
  assert.equal(without.reason, 'short_history');
  const no = predictSnowmaking({
    ...opts,
    sighting: {
      observationKey: 'k',
      status: 'not_observed',
      validFrom: '2026-01-15T13:00:00.000Z',
    },
  });
  assert.equal(no.reason, 'not_seen_recently');
  assert.deepEqual(no.hours, []);
  assert.equal(
    predictSnowmaking({ ...opts, baseDepthCm: BASE_DEPTH_ESTABLISHED_CM })
      .reason,
    'base_established',
  );
});

test('in an assumed season, a sighting that began before the lookback counts while its window reaches into it', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const latest = (validTo: string, assumed = true) =>
    latestSnowmakingSighting(
      resort,
      base,
      [
        snowmakingSeen('not_observed', '2026-01-10T14:00:00Z', {
          validTo,
        } as Partial<Observation>),
      ],
      target,
      { from: '11-01', to: '03-15', assumed },
    );
  assert.equal(latest('2026-01-15T12:00:00Z')?.status, 'not_observed');
  assert.equal(latest('2026-01-13T12:00:00Z'), null);
  assert.equal(latest('2026-01-15T12:00:00Z', false), null);
});

test("a webcam's \"no snowmaking seen\" doesn't count as a sighting; a person's does", () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const latest = (obs: StoredObservation[]) =>
    latestSnowmakingSighting(resort, base, obs, target);
  const staffSeen = snowmakingSeen('observed', '2026-01-15T10:00:00Z');
  const webcamNotSeen = snowmakingSeen('not_observed', '2026-01-15T20:00:00Z', {
    source: 'webcam',
  } as Partial<Observation>);
  assert.equal(latest([staffSeen, webcamNotSeen])!.status, 'observed');
  assert.equal(latest([webcamNotSeen]), null);
  // A webcam seeing snowmaking still counts.
  const webcamSeen = snowmakingSeen('observed', '2026-01-15T21:00:00Z', {
    source: 'webcam',
  } as Partial<Observation>);
  assert.equal(
    latest([webcamNotSeen, webcamSeen])!.validFrom,
    '2026-01-15T21:00:00.000Z',
  );
  // A person's "not seen" later than the staff "seen" wins.
  const staffNotSeen = snowmakingSeen('not_observed', '2026-01-15T22:00:00Z');
  assert.equal(latest([staffSeen, staffNotSeen])!.status, 'not_observed');
});

test('the latest yes-or-no snowmaking sighting for the point counts, from 48 hours back to the end of the day', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const latest = (obs: StoredObservation[]) =>
    latestSnowmakingSighting(resort, base, obs, target);
  assert.equal(latest([]), null);
  // Too old, an 'unknown', and one for the summit only don't count.
  assert.equal(
    latest([
      snowmakingSeen('observed', '2026-01-13T23:00:00Z'),
      snowmakingSeen('unknown', '2026-01-15T10:00:00Z'),
      snowmakingSeen('observed', '2026-01-15T11:00:00Z', {
        location: 'summit',
      } as Partial<Observation>),
    ]),
    null,
  );
  // Later the same UTC day as the target counts; the latest wins.
  const got = latest([
    snowmakingSeen('not_observed', '2026-01-15T08:00:00Z'),
    snowmakingSeen('observed', '2026-01-16T13:00:00Z', {
      location: 'resort',
    } as Partial<Observation>),
  ]);
  assert.equal(got!.status, 'observed');
  assert.equal(got!.validFrom, '2026-01-16T13:00:00.000Z');
  // The next UTC day is too late.
  assert.equal(
    latest([snowmakingSeen('observed', '2026-01-17T00:00:00Z')]),
    null,
  );
});

test('base depth is read by how the report changed, not by its gap to the model', () => {
  const T = BASE_DEPTH_TOLERANCE_CM;
  // An unseeded chain's first reading only sets the gap: Mammoth reported
  // 91 cm against a modelled 28 cm on its first day, all of it natural snow
  // the weather under-called.
  assert.deepEqual(baseDepthChange(91, 28.4, null), {
    action: 'none',
    reason: 'no_earlier_reading',
    changeCm: null,
  });
  const close = baseDepthChange(91, 91 - T, null);
  assert.equal(close.action === 'none' && close.reason, 'within_tolerance');
  // The same figure again while the model settles: not machine snow, however
  // far the gap has grown.
  const prev = { reportedCm: 91, residualCm: 63 };
  const flat = baseDepthChange(91, 15, prev);
  assert.equal(flat.action === 'none' && flat.reason, 'report_did_not_rise');
  // A rise beyond the model's is machine snow, never more than the report
  // rose by.
  const rose = baseDepthChange(120, 28, prev);
  assert.equal(rose.action === 'add' && rose.wantCm, 29);
  const settled = baseDepthChange(105, 20, prev);
  assert.equal(settled.action === 'add' && settled.wantCm, 14);
  // A rise inside the tolerance is left alone.
  const small = baseDepthChange(91 + T, 28, prev);
  assert.equal(small.action === 'none' && small.reason, 'within_tolerance');
  // A fall beyond the model's takes machine snow back, never more than the
  // report fell by.
  const fell = baseDepthChange(60, 28, prev);
  assert.equal(fell.action === 'remove' && fell.wantCm, 31);
  // A model that rose (a storm the resort doesn't show) keeps its machine
  // snow.
  const stormy = baseDepthChange(91, 50, prev);
  assert.equal(
    stormy.action === 'none' && stormy.reason,
    'report_did_not_fall',
  );
  // A seed counts as a reading of the depth it was built to.
  const seeded = baseDepthChange(60, 38, { reportedCm: 40, residualCm: 1 });
  assert.equal(seeded.action, 'add');
});

test('a change within the tolerance keeps the reference, so small rises add up', () => {
  // Blue Mountain's February reports: 61, then 66, then 76.
  let ref = nextBaseDepthReference(null, {
    reportedCm: 61,
    residualCm: 38,
    readAs: 'within_tolerance',
  });
  // The first reading always becomes the reference, even within tolerance.
  assert.deepEqual(ref, { reportedCm: 61, residualCm: 38 });
  // +5 cm is within the tolerance: the reference stays at 61.
  const step = baseDepthChange(66, 27, ref);
  assert.equal(step.action === 'none' && step.reason, 'within_tolerance');
  ref = nextBaseDepthReference(ref, {
    reportedCm: 66,
    residualCm: 39,
    readAs: 'within_tolerance',
  });
  assert.deepEqual(ref, { reportedCm: 61, residualCm: 38 });
  // The next +10 cm is measured from 61: 15 cm, past the tolerance.
  const rose = baseDepthChange(76, 26, ref);
  assert.equal(rose.action === 'add' && rose.wantCm, 12);
  // Anything read moves the reference.
  for (const readAs of ['machine_snow', 'weather_error'])
    assert.deepEqual(
      nextBaseDepthReference(ref, { reportedCm: 76, residualCm: 40, readAs }),
      { reportedCm: 76, residualCm: 40 },
    );
});

test('a base is established from 90 cm, unless guns were seen in the window', () => {
  const window = {
    from: new Date('2026-01-10T00:00:00Z'),
    to: new Date('2026-01-11T00:00:00Z'),
  };
  const at = (cm: number) => ({ reportedCm: cm, residualCm: 0 });
  assert.equal(baseEstablished(null, [], window), false);
  assert.equal(
    baseEstablished(at(BASE_DEPTH_ESTABLISHED_CM - 1), [], window),
    false,
  );
  assert.equal(
    baseEstablished(at(BASE_DEPTH_ESTABLISHED_CM), [], window),
    true,
  );
  // A sighted hour just inside the window overrides it; one just outside
  // (the window's end is exclusive) doesn't.
  assert.equal(
    baseEstablished(at(120), ['2026-01-10T00:00:00.000Z'], window),
    false,
  );
  assert.equal(
    baseEstablished(at(120), ['2026-01-11T00:00:00.000Z'], window),
    true,
  );
  assert.equal(
    baseEstablished(at(120), ['2026-01-09T23:00:00.000Z'], window),
    true,
  );
});

test('an established base gets no snowmaking ahead unless guns were seen', () => {
  const target = new Date('2026-01-16T00:00:00Z');
  const pastCold = coldHours('2026-01-13T00:00:00.000Z', 40);
  const opts = {
    target,
    pastCold,
    pastMachineSnow: new Set([...pastCold.keys()].slice(0, 10)),
    futureCold: coldHours('2026-01-16T18:00:00.000Z', 8),
    timeZone: 'UTC',
  };
  assert.equal(
    predictSnowmaking({ ...opts, baseDepthCm: BASE_DEPTH_ESTABLISHED_CM - 1 })
      .reason,
    'recent_production',
  );
  const deep = predictSnowmaking({
    ...opts,
    baseDepthCm: BASE_DEPTH_ESTABLISHED_CM,
  });
  assert.equal(deep.reason, 'base_established');
  assert.deepEqual(deep.hours, []);
  assert.equal(deep.utilisation, 0);
  const seen = predictSnowmaking({
    ...opts,
    baseDepthCm: 150,
    sighting: {
      observationKey: 'k',
      status: 'observed',
      validFrom: '2026-01-15T22:00:00.000Z',
    },
  });
  assert.notEqual(seen.reason, 'base_established');
  assert.ok(seen.hours.length > 0);
});
