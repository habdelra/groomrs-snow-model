import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastCompleteHour } from '../../src/snowpack/point-run.ts';
import type { HourlyWeather } from '../../src/weather/open-meteo.ts';

function hour(
  h: number,
  overrides: Partial<HourlyWeather> = {},
): HourlyWeather {
  return {
    time: `2026-12-18T${String(h).padStart(2, '0')}:00:00.000Z`,
    airTempC: -5,
    relativeHumidityPct: 85,
    windSpeedMs: 2.5,
    windDirectionDeg: 270,
    shortwaveWm2: 0,
    precipitationMm: 0,
    rainMm: 0,
    snowfallCm: 0,
    cloudCoverPct: 50,
    surfacePressureHpa: null,
    ...overrides,
  };
}

test('lastCompleteHour is the final hour when the window is complete', () => {
  // An optional variable missing at the end doesn't count.
  const hours = [hour(0), hour(1), hour(2, { cloudCoverPct: null })];
  assert.equal(lastCompleteHour(hours), hours[2]!.time);
});

test('lastCompleteHour stops where the forecast runs out', () => {
  // Past the newest run: precipitation runs out first, then everything.
  const hours = [
    hour(0),
    hour(1),
    hour(2, { precipitationMm: null }),
    hour(3, { airTempC: null, precipitationMm: null }),
  ];
  assert.equal(lastCompleteHour(hours), hours[1]!.time);
  assert.equal(lastCompleteHour([hour(0, { airTempC: null })]), null);
});
