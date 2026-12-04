const {createReadStream} = require('node:fs');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');

const MEASUREMENTS = ['temperature_c', 'humidity_pct', 'co2_ppm', 'aqi', 'tvoc'];

// ponytail: replay the JSON layout written by generate-telemetry.cjs, one
// object per line. Use a streaming JSON parser if arbitrary layouts are needed.
async function* replayTelemetry(filePath, {intervalMs = 5000, signal} = {}) {
  if (signal?.aborted) return;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) {
    throw new RangeError('intervalMs must be an integer from 1 to 2147483647.');
  }

  const input = createReadStream(filePath, {signal});
  const lines = createInterface({input, crlfDelay: Infinity});
  let started = false;
  let expectsSample = true;
  let sequence = 1;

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

      await delay(intervalMs, undefined, {signal});
      if (signal?.aborted) return;
      const hasComma = line.endsWith(',');
      const sample = JSON.parse(hasComma ? line.slice(0, -1) : line);
      if (!expectsSample || !sample || sample.sequence !== sequence ||
          !MEASUREMENTS.every(key => Number.isFinite(sample[key]))) {
        throw new Error(`Mẫu giả lập số ${sequence} không hợp lệ.`);
      }

      sequence++;
      expectsSample = hasComma;
      yield {...sample, ts: Date.now()};
    }
    if (!signal?.aborted) throw new Error('File dữ liệu giả lập kết thúc trước dấu ].');
  } catch (error) {
    if (!(signal?.aborted && error.code === 'ABORT_ERR')) throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

module.exports = {replayTelemetry};
