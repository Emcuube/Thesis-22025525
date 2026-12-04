const assert = require('node:assert/strict');
const {mkdtemp, rm, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const test = require('node:test');
const {replayTelemetry} = require('../telemetry/replay');

test('replays generated JSON in order, waits between samples, and closes on EOF or cancellation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-replay-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'telemetry.json');
  const readings = {temperature_c: 26, humidity_pct: 75, co2_ppm: 620, aqi: 43, tvoc: 100};
  const records = [1, 2].map(sequence => ({sequence, ...readings}));
  await writeFile(path, '[\r\n' + records.map(JSON.stringify).join(',\r\n') + '\r\n]\r\n');

  const started = Date.now();
  const samples = [];
  for await (const sample of replayTelemetry(path, {intervalMs: 25})) samples.push(sample);
  assert.deepEqual(samples.map(({ts, ...row}) => row), records);
  assert.ok(samples[0].ts - started >= 23);
  assert.ok(samples[1].ts - samples[0].ts >= 23);

  const controller = new AbortController();
  const reader = replayTelemetry(path, {intervalMs: 5000, signal: controller.signal});
  const next = reader.next();
  const cancel = setTimeout(() => controller.abort(), 20);
  t.after(() => clearTimeout(cancel));
  assert.equal((await next).done, true);

  await assert.rejects(replayTelemetry(join(dir, 'missing.json')).next(), {code: 'ENOENT'});
  await writeFile(path, '[\n{"sequence":1,"temperature_c":"26"}\n]\n');
  await assert.rejects(replayTelemetry(path, {intervalMs: 1}).next(), /Mẫu giả lập số 1 không hợp lệ/);
});
