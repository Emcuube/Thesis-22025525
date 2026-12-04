const fs = require('node:fs');
const path = require('node:path');

const ROW_COUNT = 1_000_000;
const SAMPLES_PER_DAY = 17_280; // One sample every five seconds.
const SAMPLES_PER_SLOT = 25; // One alert window every 125 seconds.
const WARNING_FIELDS = ['temperature_c', 'humidity_pct', 'co2_ppm', 'aqi', 'tvoc'];
const OUTPUT = path.join(__dirname, '../data/telemetry-simulated.json');

// Reproducible sensor noise from a fixed seed.
let seed = 0x7f4a7c15;
function noise() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x100000000 - 0.5;
}

function sample(sequence) {
  const day = Math.sin(2 * Math.PI * sequence / SAMPLES_PER_DAY);
  const ventilation = Math.sin(sequence / 140);
  const row = {
    sequence,
    temperature_c: Number((22.2 + 0.9 * day + 0.3 * ventilation + 0.2 * noise()).toFixed(2)),
    humidity_pct: Number((62 - 4 * day + 1.5 * ventilation + 1.2 * noise()).toFixed(2)),
    co2_ppm: Math.round(620 + 90 * day + 65 * ventilation + 30 * noise()),
    aqi: Math.round(40 + 10 * ventilation + 4 * noise()),
    tvoc: Number((0.6 + 0.12 * ventilation + 0.06 * noise()).toFixed(3)),
  };

  // Keep the other four readings at baseline during each three-sample event.
  const phase = (sequence - 1) % SAMPLES_PER_SLOT;
  if (phase >= 12 && phase < 15) {
    const field = WARNING_FIELDS[Math.floor((sequence - 1) / SAMPLES_PER_SLOT) % WARNING_FIELDS.length];
    const peak = phase === 13 ? 1 : 0;
    const warning = {temperature_c: 25.8 + 0.3 * peak, humidity_pct: 78 + peak,
      co2_ppm: 3300 + 300 * peak, aqi: 115 + 10 * peak, tvoc: 3.5 + 0.4 * peak};
    row[field] = warning[field];
  }
  return row;
}

fs.mkdirSync(path.dirname(OUTPUT), {recursive: true});
const temporary = `${OUTPUT}.${process.pid}.tmp`;
try {
  const file = fs.openSync(temporary, 'wx');
  try {
    let batch = '[\n';
    for (let sequence = 1; sequence <= ROW_COUNT; sequence++) {
      batch += JSON.stringify(sample(sequence)) + (sequence < ROW_COUNT ? ',\n' : '\n');
      if (sequence % 4096 === 0) {
        fs.writeFileSync(file, batch);
        batch = '';
      }
    }
    fs.writeFileSync(file, `${batch}]\n`);
  } finally {
    fs.closeSync(file);
  }
  fs.renameSync(temporary, OUTPUT);
} catch (error) {
  if (error.code !== 'EEXIST') fs.rmSync(temporary, {force: true});
  throw error;
}
console.log(`Đã tạo ${ROW_COUNT.toLocaleString('vi-VN')} mẫu tại ${OUTPUT}`);
