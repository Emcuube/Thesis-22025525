const assert = require('node:assert/strict');
const {mkdtemp, rm, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const test = require('node:test');
const {replayTelemetry, toFiveNodePacket, toDemoPacket} = require('../telemetry/replay');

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

test('three initial samples are available at startup before paced updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-replay-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'telemetry.json');
  const readings = {temperature_c: 22, humidity_pct: 62, co2_ppm: 620, aqi: 40, tvoc: 0.6};
  const records = [1, 2, 3, 4].map(sequence => ({sequence, ...readings}));
  await writeFile(path, '[\n' + records.map(JSON.stringify).join(',\n') + '\n]\n');
  const samples = [];
  const started = Date.now();
  for await (const sample of replayTelemetry(path, {intervalMs: 40, initialSamples: 3})) samples.push(sample);

  assert.deepEqual(samples.map(({ts, ...row}) => row), records);
  assert.ok(samples[0].ts < started);
  assert.equal(samples[1].ts - samples[0].ts, 40);
  assert.equal(samples[2].ts - samples[1].ts, 40);
  assert.ok(samples[3].ts - samples[2].ts >= 38);
});

test('a replay frame updates all five nodes and each metric alert rotates through every node', () => {
  const normal = {temperature_c: 22, humidity_pct: 62, co2_ppm: 620, aqi: 40, tvoc: 0.6};
  const ts = 100000;
  const metrics = [['temp', 'temperature_c', 24, 25.8], ['humi', 'humidity_pct', 75, 78],
    ['co2', 'co2_ppm', 3000, 3300], ['aqi', 'aqi', 100, 115], ['tvoc', 'tvoc', 3, 3.5]];
  const alertedNodes = metrics.map(() => new Set());

  for (let event = 0; event < 25; event++) {
    const metric = event % 5;
    const [, field, , high] = metrics[metric];
    const packet = toFiveNodePacket({...normal, [field]: high, sequence: 13 + event * 25, ts});
    const alerts = [];
    assert.equal(Object.keys(packet).length, 25);
    for (let node = 1; node <= 5; node++) {
      for (const [prefix, , limit] of metrics) {
        const [[stamp, value]] = packet[`${prefix}-${node}`];
        assert.equal(stamp, ts);
        assert.ok(Number.isFinite(value));
        if (value > limit) alerts.push({prefix, node, value});
      }
    }
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].prefix, metrics[metric][0]);
    assert.equal(alerts[0].value, high);
    alertedNodes[metric].add(alerts[0].node);
  }
  for (const nodes of alertedNodes) assert.equal(nodes.size, 5);
});

test('demo shifts the first model and AQI cases into the opening minute without replaying them later', () => {
  const warm = [25.8, 26.1, 25.8];
  const highAqi = [115, 125, 115];
  const changes = [];

  for (let sequence = 1; sequence <= 90; sequence++) {
    const sample = {
      sequence, ts: sequence * 5000,
      temperature_c: warm[sequence - 13] ?? 22,
      humidity_pct: 62, co2_ppm: 620,
      aqi: highAqi[sequence - 88] ?? 40, tvoc: 0.6,
    };
    const original = toFiveNodePacket(sample);
    const demo = toDemoPacket(sample);
    for (const [key, [[timestamp, value]]] of Object.entries(demo)) {
      assert.equal(timestamp, sample.ts);
      if (value !== original[key][0][1]) changes.push([sequence, key, value]);
    }
    if (sequence >= 13 && sequence <= 15) assert.deepEqual(demo['temp-1'], demo['temp-2']);
    if (sequence >= 88 && sequence <= 90) assert.deepEqual(demo['aqi-4'], demo['aqi-5']);
  }

  assert.deepEqual(changes.map(([sequence, key]) => [sequence, key]), [
    [6, 'temp-1'], [7, 'temp-1'], [8, 'temp-1'],
    [10, 'aqi-1'], [11, 'aqi-1'], [12, 'aqi-1'],
    [13, 'temp-1'], [14, 'temp-1'], [15, 'temp-1'],
    [88, 'aqi-4'], [89, 'aqi-4'], [90, 'aqi-4'],
  ]);
  assert.deepEqual(changes.slice(0, 6).map(([row, , value]) => [(row - 3) * 5, value]), [
    [15, 25.8], [20, 26.1], [25, 25.8],
    [35, 115], [40, 125], [45, 115],
  ]);
});
