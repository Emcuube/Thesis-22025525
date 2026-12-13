const {createReadStream} = require('node:fs');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');

const MEASUREMENTS = ['temperature_c', 'humidity_pct', 'co2_ppm', 'aqi', 'tvoc'];

// Caps follow the normal ranges of the fixed replay dataset. The chosen node
// keeps the original readings, so a replay event is visible on just that node.
const NODE_CHANNELS = [
  ['temp', 'temperature_c', 23.4, 0.08, 2],
  ['humi', 'humidity_pct', 69, 0.45, 2],
  ['co2', 'co2_ppm', 790, 9, 0],
  ['aqi', 'aqi', 52, 2, 0],
  ['tvoc', 'tvoc', 0.75, 0.04, 3],
];

// Move the first model and AQI excursions into the opening minute of the demo.
const EARLY_ALERTS = [
  {start: 6, originalStart: 13, key: 'temp-1', baselineKey: 'temp-2', values: [25.8, 26.1, 25.8]},
  {start: 10, originalStart: 88, key: 'aqi-1', originalKey: 'aqi-4', baselineKey: 'aqi-5', values: [115, 125, 115]},
];

function toFiveNodePacket(sample) {
  const slot = Math.floor((sample.sequence - 1) / 25); // Replay events use 25 rows per slot.
  const eventNode = (slot + Math.floor(slot / 5)) % 5 + 1;
  const packet = {};
  for (let node = 1; node <= 5; node++) {
    for (const [prefix, field, normalMax, offset, decimals] of NODE_CHANNELS) {
      const reading = node === eventNode ? sample[field] :
        Number((Math.min(sample[field], normalMax) + (node - eventNode) * offset).toFixed(decimals));
      packet[`${prefix}-${node}`] = [[sample.ts, reading]];
    }
  }
  return packet;
}

function toDemoPacket(sample) {
  const packet = toFiveNodePacket(sample);
  for (const {start, originalStart, key, originalKey = key, baselineKey, values} of EARLY_ALERTS) {
    const offset = sample.sequence - start;
    if (offset >= 0 && offset < values.length) {
      packet[key] = [[sample.ts, values[offset]]];
    } else if (sample.sequence >= originalStart && sample.sequence < originalStart + values.length) {
      packet[originalKey] = packet[baselineKey];
    }
  }
  return packet;
}

// ponytail: replay the JSON layout written by generate-telemetry.cjs, one
// object per line. Use a streaming JSON parser if arbitrary layouts are needed.
async function* replayTelemetry(filePath, {intervalMs = 5000, initialSamples = 0, signal} = {}) {
  if (signal?.aborted) return;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) {
    throw new RangeError('intervalMs must be an integer from 1 to 2147483647.');
  }
  if (!Number.isSafeInteger(initialSamples) || initialSamples < 0) {
    throw new RangeError('initialSamples must be a non-negative integer.');
  }

  const input = createReadStream(filePath, {signal});
  const lines = createInterface({input, crlfDelay: Infinity});
  let started = false;
  let expectsSample = true;
  let sequence = 1;
  let startupTimestamp;

  try {
    for await (const rawLine of lines) {
      if (signal?.aborted) return;
      const line = rawLine.trim();
      if (!line) continue;

      if (!started) {
        if (line !== '[') throw new Error('Dữ liệu giả lập cần bắt đầu bằng [ trên một dòng riêng.');
        started = true;
        continue;
      }
      if (line === ']' && (!expectsSample || sequence === 1)) return;

      const isInitial = sequence <= initialSamples;
      if (!isInitial) await delay(intervalMs, undefined, {signal});
      if (signal?.aborted) return;
      const hasComma = line.endsWith(',');
      const sample = JSON.parse(hasComma ? line.slice(0, -1) : line);
      if (!expectsSample || !sample || sample.sequence !== sequence ||
          !MEASUREMENTS.every(key => Number.isFinite(sample[key]))) {
        throw new Error(`Mẫu giả lập số ${sequence} không hợp lệ.`);
      }

      let ts = Date.now();
      if (isInitial) {
        startupTimestamp ??= ts;
        ts = startupTimestamp - (initialSamples - sequence) * intervalMs;
      }
      sequence++;
      expectsSample = hasComma;
      yield {...sample, ts};
    }
    if (!signal?.aborted) throw new Error('File dữ liệu giả lập kết thúc trước dấu ].');
  } catch (error) {
    if (!(signal?.aborted && error.code === 'ABORT_ERR')) throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

module.exports = {replayTelemetry, toFiveNodePacket, toDemoPacket};
