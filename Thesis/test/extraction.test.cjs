const assert = require('node:assert/strict');
const test = require('node:test');
const {FIELDS, parseConditions} = require('../chat/conditions');
const {supportedValue, isKnowledgeQuestion} = require('../chat/extraction');
const {createChatService} = require('../chat/service');
const json = value => new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json'}});

function setup(semantic, {offline = false} = {}) {
  const inputs = [], llm = [];
  const service = createChatService({fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body); 
    if (url.endsWith('/api/chat')) {
      llm.push(body);
      if (offline) throw Error('offline');
      if (body.format.properties.fields) {
        const fields = Object.fromEntries(FIELDS.map(key => [key, {value: null, evidence: ''}]));
        for (const [key, item] of Object.entries(semantic || {})) fields[key] = item;
        return json({message: {content: JSON.stringify({intent: 'assessment', fields, uncertain_fields: []})}});
      }
      return json({message: {content: JSON.stringify({answer: 'Kiến thức có nguồn.', source_ids: ['ped']})}});
    }
    if (url.endsWith('/predict')) {
      inputs.push(body);
      return json({prediction_kind: 'environmental_risk', clinical_diagnosis: false, model_name: 'XGBoost', percent_kind: 'model_warning_score',
        risks: ['app', 'ped', 'ecoli', 'heat_stress'].map(key => ({key, name: key, level: 0, level_name: 'Thấp',
          risk_percent: 2.1, percent_kind: 'model_warning_score', recommendations: []})),
        missing_context: [], alerts: []});
    }
    throw Error('Unexpected call');
  }});
  return {service, inputs, llm};
}

test('conversational descriptions and abbreviated units parse directly', () => {
  for (const text of ['chuồng 33 độ, ẩm 86%, CO2 3200, lợn 60kg',
    'nhiệt độ đang ở mức 33, độ ẩm là 86, CO2 khoảng 3.2 nghìn, lợn 60kg']) {
    const result = parseConditions(text);
    assert.deepEqual(result.values, {temperature_c: 33, humidity_pct: 86, co2_ppm: 3200, weight_kg: 60});
  }
});
test('natural conditions in chat alone call the actual prediction path', async () => {
  const {service, inputs, llm} = setup();
  const result = await service.chat({message: 'Chuồng 33 độ, ẩm 86%, CO2 3200, lợn 60kg thì nguy cơ gì?'});
  assert.equal(result.provider, 'trained_model'); assert.equal(inputs[0].weight_kg, 60);
  assert.equal(inputs[0].temperature_c, 33); assert.equal(llm.length, 0);
});
test('Ollama extracts free prose and written numbers with verified evidence', async () => {
  const message = 'Trong chuồng, nhiệt kế chỉ ba mươi ba, độ ẩm tám mươi sáu phần trăm, khí CO2 ba nghìn hai trăm. Nguy cơ bệnh gì?';
  const {service, inputs, llm} = setup({
    temperature_c: {value: 33, evidence: 'nhiệt kế chỉ ba mươi ba'},
    humidity_pct: {value: 86, evidence: 'độ ẩm tám mươi sáu phần trăm'},
    co2_ppm: {value: 3200, evidence: 'khí CO2 ba nghìn hai trăm'},
  });
  const result = await service.chat({message});
  assert.equal(result.extraction_method, 'ollama'); assert.equal(llm.length, 1);
  assert.equal(inputs[0].co2_ppm, 3200); assert.equal(inputs[0].temperature_c, 33);
  assert.equal(inputs[0].age_days, null);
});
test('invented LLM context is rejected even when other fields are usable', async () => {
  const {service, inputs} = setup({temperature_c: {value: 33, evidence: 'nhiệt kế chỉ 33'},
    age_days: {value: 100, evidence: 'lợn 100 ngày tuổi'}});
  const result = await service.chat({message: 'Chuồng nhiệt kế chỉ 33, độ ẩm 86%, CO2 3200; nguy cơ gì?'});
  assert.equal(result.kind, 'clarification'); assert.equal(inputs.length, 0);
  assert.match(result.reply, /tuổi lợn/); assert.equal(result.context.conditions.age_days, undefined);
});
test('only matching quoted values and explicit conversions are accepted', () => {
  assert.equal(supportedValue('age_days', 14, '2 tuần', 'lợn 2 tuần'), true);
  assert.equal(supportedValue('adverse_hours', 48, '2 ngày', 'nóng kéo dài 2 ngày'), true);
  assert.equal(supportedValue('co2_ppm', 3200, 'ba nghìn hai trăm', 'CO2 ba nghìn hai trăm'), true);
  assert.equal(supportedValue('temperature_c', 30, '33 độ', '33 độ'), false);
  assert.equal(supportedValue('age_days', 100, '100 ngày', 'lợn 60 kg'), false);
  assert.equal(supportedValue('age_days', 60, '60 kg', 'lợn 60 kg'), false);
  assert.equal(supportedValue('weight_kg', 100, '100 ngày tuổi', 'lợn 100 ngày tuổi'), false);
  assert.equal(supportedValue('floor_wet', true, 'không biết nền có ướt không', 'không biết nền có ướt không'), false);
  assert.equal(supportedValue('floor_wet', false, 'nền ướt', 'nền ướt'), false);
  assert.equal(supportedValue('floor_wet', true, 'nền không ướt', 'nền không ướt'), false);
});
test('ambiguous ranges keep clear measurements for a short follow-up answer', async () => {
  const {service, inputs} = setup();
  const first = await service.chat({message: 'chuồng 33 độ, ẩm 80-90%, CO2 3200'});
  assert.equal(first.kind, 'clarification'); assert.equal(first.context.conditions.temperature_c, 33);
  assert.deepEqual(first.context.requested_fields, ['humidity_pct']);
  const second = await service.chat({message: '86', context: first.context});
  assert.equal(second.provider, 'trained_model'); assert.equal(inputs[0].humidity_pct, 86);
});
test('a bare answer with more than one missing field is never assigned arbitrarily', async () => {
  const {service, inputs} = setup();
  const first = await service.chat({message: 'chuồng 33 độ nguy cơ gì?'});
  const second = await service.chat({message: '86', context: first.context});
  assert.equal(second.kind, 'clarification'); assert.equal(inputs.length, 0);
  assert.equal(second.context.conditions.humidity_pct, undefined);
});
test('short day answers respect the requested field instead of always changing pig age', async () => {
  const {service, inputs} = setup();
  const conditions = {temperature_c: 33, humidity_pct: 86, co2_ppm: 3200, age_days: 100};
  await service.chat({message: '2 ngày', context: {conditions, awaiting_conditions: true, requested_fields: ['adverse_hours']}});
  assert.equal(inputs[0].adverse_hours, 48); assert.equal(inputs[0].age_days, 100);
  const ambiguous = await service.chat({message: '2 ngày', context: {conditions, awaiting_conditions: true, requested_fields: ['age_days', 'adverse_hours']}});
  assert.equal(ambiguous.kind, 'clarification'); assert.equal(inputs.length, 1);
});
test('Ollama offline still allows direct measurements and asks for unknowns', async () => {
  const {service, inputs} = setup({}, {offline: true});
  const result = await service.chat({message: 'Chuồng nhiệt kế chỉ 33, ẩm 86%, CO2 3200 nguy cơ gì?'});
  assert.equal(result.kind, 'clarification'); assert.equal(inputs.length, 0);
  assert.match(result.reply, /nhiệt độ/);
});
test('theoretical disease thresholds are not treated as measurements', async () => {
  const {service, inputs} = setup();
  assert.equal(isKnowledgeQuestion('Ngưỡng nhiệt độ 33C có nghĩa là gì trong PED?'), true);
  const result = await service.chat({message: 'Ngưỡng nhiệt độ 33C có nghĩa là gì trong PED?'});
  assert.equal(result.kind, 'knowledge'); assert.equal(inputs.length, 0);
});
test('open inequalities are not silently turned into exact conditions', () => {
  assert.ok(parseConditions('chuồng trên 32 độ C, 80%, CO2 3200').ambiguous.includes('temperature_c'));
});
