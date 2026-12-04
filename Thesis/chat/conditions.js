const FIELDS = ['temperature_c', 'humidity_pct', 'co2_ppm', 'age_days', 'weight_kg', 'floor_wet', 'adverse_hours'];
const LABELS = {temperature_c: 'nhiệt độ (°C)', humidity_pct: 'độ ẩm (%RH)', co2_ppm: 'CO₂ (ppm)',
  age_days: 'tuổi lợn (ngày)', weight_kg: 'khối lượng (kg)', floor_wet: 'nền ướt hay khô', adverse_hours: 'thời gian bất lợi (giờ)'};
const BOUNDS = {temperature_c: [-10, 60], humidity_pct: [0, 100], co2_ppm: [250, 10000],
  age_days: [0, 3650], weight_kg: [0.01, 500], adverse_hours: [0, 8760]};
const normalize = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').replace(/₂/g, '2').toLowerCase();

function validateConditions(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Điều kiện phải là một object.');
  if (Object.keys(value).some(key => !FIELDS.includes(key))) throw new Error('Có trường điều kiện không được hỗ trợ.');
  const result = {};
  for (const key of FIELDS) {
    if (value[key] === undefined || value[key] === null) continue;
    if (key === 'floor_wet') {
      if (typeof value[key] !== 'boolean') throw new Error('Nền ướt cần true/false hoặc để trống.');
    } else {
      const [min, max] = BOUNDS[key];
      if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < min || value[key] > max) {
        throw new Error(`${LABELS[key]} cần là số trong khoảng ${min}–${max}.`);
      }
    }
    result[key] = value[key];
  }
  return result;
}

function parseConditions(message) {
  const text = normalize(message);
  const n = '([+-]?\\d+(?:[.,]\\d+)?)';
  const link = '\\s*(?:(?:dang|o|muc|la|khoang|tam|bang|do duoc|chi|hien tai|hien|:|=)\\s*)*';
  const co2Number = (value, unit) => (/^\d{1,3}([.,]\d{3})+$/.test(value) ? Number(value.replace(/[.,]/g, '')) : Number(value.replace(',', '.'))) * (unit ? 1000 : 1);
  const values = {}, ambiguous = [];
  const collect = (field, patterns, convert = value => Number(value.replace(',', '.'))) => {
    const found = patterns.flatMap(pattern => [...text.matchAll(new RegExp(pattern, 'g'))].map(match => convert(match[1], match[2])));
    const unique = [...new Set(found)];
    if (unique.length > 1) ambiguous.push(field);
    else if (unique.length) values[field] = unique[0];
  };
  collect('temperature_c', [`\\b(?:nhiet do|temperature|temp)${link}${n}`, `${n}\\s*(?:°\\s*c\\b|c\\b|do\\s*c\\b|do\\b)`]);
  collect('co2_ppm', [`\\bco2${link}${n}\\s*(nghin|ngan|k\\b)?`, `^\\s*${n}\\s*(nghin|ngan|k\\b)?\\s*ppm\\s*$`], co2Number);
  collect('humidity_pct', [`\\b(?:do am|am|humidity|rh)${link}${n}\\s*%?`, `^\\s*${n}\\s*%\\s*$`]);
  if (values.humidity_pct === undefined && (values.temperature_c !== undefined || values.co2_ppm !== undefined)) collect('humidity_pct', [`${n}\\s*%`]);
  if (values.co2_ppm === undefined && !/\b(?:nh3|h2s)\b/.test(text) && (values.temperature_c !== undefined || values.humidity_pct !== undefined)) {
    collect('co2_ppm', [`${n}\\s*(nghin|ngan|k\\b)?\\s*ppm\\b`], co2Number);
  }
  const age = (value, unit) => Number(value.replace(',', '.')) * (unit === 'tuan' ? 7 : unit === 'thang' ? 30 : 1);
  collect('age_days', [`\\b(?:lon|heo)\\s*(?:con\\s*)?${n}\\s*(ngay|tuan|thang)\\b`, `${n}\\s*(ngay|tuan|thang)\\s*tuoi\\b`, `\\btuoi\\s*[:=]?\\s*${n}\\s*(ngay|tuan|thang)\\b`, `^\\s*${n}\\s*(ngay|tuan|thang)\\s*$`], age);
  collect('weight_kg', [`${n}\\s*kg\\b`]);
  collect('adverse_hours', [`\\b(?:keo dai|bat loi|duy tri|trong|da)\\s*${n}\\s*(?:gio|tieng|h)\\b`, `${n}\\s*(?:gio|tieng)\\b`]);
  const dry = /\b(?:nen|san)\s*(?:chuong\s*)?(?:kho|khong\s+uot)\b/.test(text);
  const wet = /\b(?:nen|san)\s*(?:chuong\s*)?(?:bi\s*)?uot\b/.test(text);
  if (dry && wet) ambiguous.push('floor_wet'); else if (dry || wet) values.floor_wet = wet;
  const range = /\d+(?:[.,]\d+)?\s*(?:-|–|den)\s*\d+(?:[.,]\d+)?\s*(%|°?c\b|do\b|ppm\b|kg\b)/g;
  for (const match of text.matchAll(range)) ambiguous.push(match[1] === '%' ? 'humidity_pct' : match[1] === 'ppm' ? 'co2_ppm' : match[1] === 'kg' ? 'weight_kg' : 'temperature_c');
  const inequality = /(?:tren|duoi|hon|it nhat|toi da|[<>]=?)\s*\d+(?:[.,]\d+)?\s*(%|°?c\b|do\b|ppm\b|kg\b)/g;
  for (const match of text.matchAll(inequality)) ambiguous.push(match[1] === '%' ? 'humidity_pct' : match[1] === 'ppm' ? 'co2_ppm' : match[1] === 'kg' ? 'weight_kg' : 'temperature_c');
  return {values, ambiguous: [...new Set(ambiguous)], environmentMentioned: /nhiet|do am|\bco2\b|ppm|°c|dieu kien|chuong|nguy co|du doan|phan tich/.test(text)};
}

module.exports = {FIELDS, LABELS, normalize, parseConditions, validateConditions};
