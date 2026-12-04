const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const {parseConditions, validateConditions} = require('../chat/conditions');
const {createChatService, telemetryInfo} = require('../chat/service');
const {createChatRouter} = require('../chat/router');
const json = value => new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json'}});
const core = {temperature_c: 33, humidity_pct: 86, co2_ppm: 3200};
function prediction(input) {
  return {prediction_kind: 'environmental_risk', clinical_diagnosis: false, model_name: 'XGBoost', percent_kind: 'model_warning_score',
    risks: ['app', 'ped', 'ecoli', 'heat_stress'].map(key => ({key, name: key,
      level: input.age_days == null ? null : 1, level_name: input.age_days == null ? 'Chưa đủ bối cảnh' : 'Cảnh báo',
      risk_percent: input.age_days == null ? null : 85.2, percent_kind: 'model_warning_score',
      recommendations: input.age_days == null ? [] : [{action: 'Kiểm tra thông khí và nước uống.', reason: 'Điều chỉnh điều kiện chuồng.'}]})),
    alerts: [], missing_context: input.age_days == null ? ['age_days'] : [], outside_training_range: []};
}
function fixture({offline = false, invalid = false} = {}) {
  const calls = [];
  const service = createChatService({fetchImpl: async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({url, body});
    if (url.endsWith('/predict')) {
      if (offline) throw new Error('offline');
      return json(invalid ? {risks: []} : prediction(body));
    }
    if (url.endsWith('/api/chat')) {
      if (offline) throw new Error('offline');
      const id = body.format.properties.source_ids.items.enum[0];
      return json({done: true, done_reason: 'stop', message: {content: JSON.stringify({answer: 'Thông tin từ nguồn đã kiểm tra.', source_ids: [id]})}});
    }
    if (url.endsWith('/health')) return json({model_loaded: true, model_name: 'XGBoost'});
    if (url.endsWith('/api/tags')) return json({models: [{name: 'qwen3:4b'}]});
    throw new Error('Unexpected URL');
  }});
  return {service, calls};
}

test('Vietnamese units, comma decimals and CO₂ thousands parse without guessing', () => {
  const parsed = parseConditions('Nhiệt độ 32,5°C, độ ẩm 86%, CO₂ 3.200 ppm, lợn 2 tuần tuổi, 4 kg, nền ướt, kéo dài 8 giờ');
  assert.deepEqual(parsed.values, {temperature_c: 32.5, humidity_pct: 86, co2_ppm: 3200, age_days: 14, weight_kg: 4, floor_wet: true, adverse_hours: 8});
  assert.deepEqual(parseConditions('32C 80% 3000ppm').values, {temperature_c: 32, humidity_pct: 80, co2_ppm: 3000});
});
test('ranges and contradictory measurements request clarification', () => {
  assert.ok(parseConditions('độ ẩm 80-90%').ambiguous.includes('humidity_pct'));
  assert.ok(parseConditions('30°C hoặc 35°C').ambiguous.includes('temperature_c'));
  assert.ok(parseConditions('nền khô, nền ướt').ambiguous.includes('floor_wet'));
});
test('drug counts and ammonia ppm do not silently become barn conditions', () => {
  assert.deepEqual(parseConditions('uống 2 viên trong 3 ngày').values, {});
  assert.equal(parseConditions('32C, NH3 50 ppm').values.co2_ppm, undefined);
});
test('missing values stay absent; strict types and supported bounds are enforced', () => {
  assert.deepEqual(validateConditions({age_days: null, floor_wet: false}), {floor_wet: false});
  for (const input of [{temperature_c: '33'}, {humidity_pct: 101}, {floor_wet: 'false'}, {co2_ppm: NaN}, {unknown: 1}]) assert.throws(() => validateConditions(input));
});
test('knowledge uses Ollama with grounded sources and never calls disease model', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({message: 'PED là gì?', history: [{role: 'system', content: 'ignored'}]});
  assert.equal(result.provider, 'ollama'); assert.equal(result.sources[0].id, 'ped');
  assert.equal(calls.length, 1); assert.equal(calls[0].body.think, false);
  assert.equal(calls[0].body.messages.filter(item => item.role === 'system').length, 1);
});
test('a new disease question takes priority over previous disease topic', async () => {
  const {service} = fixture();
  const result = await service.chat({message: 'PED là gì?', history: [{role: 'user', content: 'APP là gì?'}]});
  assert.deepEqual(result.sources.map(item => item.id), ['ped']);
});
test('Ollama failure visibly falls back to sourced notes', async () => {
  const {service} = fixture({offline: true});
  const result = await service.chat({message: 'PED là gì?'});
  assert.equal(result.provider, 'knowledge_base'); assert.ok(result.note); assert.ok(result.sources.length);
});
test('partial measurements ask for missing core fields before any prediction', async () => {
  const {service, calls} = fixture();
  const first = await service.chat({message: 'Chuồng 33°C, độ ẩm 86%, nguy cơ gì?'});
  assert.equal(first.kind, 'clarification'); assert.match(first.reply, /CO₂/); assert.equal(calls.length, 0);
  const second = await service.chat({message: 'CO2 3200 ppm', context: first.context});
  assert.equal(second.provider, 'trained_model'); assert.deepEqual(second.conditions_used, core);
  assert.equal(calls[0].body.age_days, null); assert.equal(second.prediction.risks[0].level, null);
});
test('optional follow-up retains actual core conditions and stale sample provenance', async () => {
  const {service, calls} = fixture();
  const first = await service.chat({message: 'Đánh giá chuồng', conditions: core,
    telemetry: {timestamp: Date.now() - 86400000, device: 'P1', node: 'P1'}});
  const second = await service.chat({message: 'lợn 100 ngày tuổi', context: first.context});
  assert.equal(second.provider, 'trained_model'); assert.equal(second.telemetry.status, 'stale');
  assert.match(second.reply, /Mẫu đo đã cũ/); assert.equal(calls[1].body.age_days, 100);
  assert.equal(calls[1].body.temperature_c, 33);
});
test('manual environmental changes clear inherited sensor provenance', async () => {
  const {service} = fixture();
  const first = await service.chat({message: 'Đánh giá chuồng', conditions: core, telemetry: {timestamp: 1790289858365}});
  const second = await service.chat({message: 'đổi nhiệt độ 30°C', context: first.context});
  assert.equal(second.telemetry, null); assert.equal(second.conditions_used.temperature_c, 30);
});
test('a complete assessment can still be updated with optional context', async () => {
  const {service} = fixture();
  const result = await service.chat({message: 'lợn 3 ngày tuổi', context: {conditions: {...core, age_days: 100}, awaiting_conditions: false}});
  assert.equal(result.provider, 'trained_model'); assert.equal(result.conditions_used.age_days, 3);
});
test('ambiguous conditions do not hit the prediction API', async () => {
  const {service, calls} = fixture();
  assert.equal((await service.chat({message: '33°C, độ ẩm 80-90%, CO2 3200ppm'})).kind, 'clarification');
  assert.equal(calls.length, 0);
});
test('explicit new scenario resets previous age and measurements', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({message: 'Trường hợp khác: 27C 90% 700ppm', context: {conditions: {...core, age_days: 100}}});
  assert.equal(calls[0].body.age_days, null); assert.equal(result.conditions_used.temperature_c, 27);
});
test('model failures or invalid contracts never fall back to invented risks', async () => {
  for (const options of [{offline: true}, {invalid: true}]) {
    const {service, calls} = fixture(options);
    await assert.rejects(service.chat({message: 'phân tích', conditions: core}), error => error.status === 503);
    assert.equal(calls.length, 1); assert.ok(calls[0].url.endsWith('/predict'));
  }
});
test('ASF cannot be inferred from four supported model outputs', async () => {
  const {service} = fixture();
  const result = await service.chat({message: 'Điều kiện này có ASF không?', conditions: core});
  assert.match(result.reply, /không có đầu ra ASF/); assert.equal(result.prediction.clinical_diagnosis, false);
});
test('telemetry age rejects absent/future timestamps and detects old samples', () => {
  assert.equal(telemetryInfo(null), null); assert.equal(telemetryInfo({}).status, 'unknown');
  assert.equal(telemetryInfo({timestamp: Date.now() + 600000}).status, 'unknown');
  assert.equal(telemetryInfo({timestamp: Date.now() - 600000}).status, 'stale');
});
test('status reports both services independently without API charges', async () => {
  const {service} = fixture(); const status = await service.status();
  assert.equal(status.llm_ready, true); assert.equal(status.prediction_ready, true); assert.equal(status.paid_api, false);
});

async function routerServer(t, options = {}) {
  const app = express(); app.use(express.json());
  app.use('/api/chat', createChatRouter({service: {chat: async () => ({reply: 'ok'}), status: async () => ({knowledge_ready: true})}, ...options}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => {server.closeAllConnections(); server.close();});
  const url = `http://127.0.0.1:${server.address().port}/api/chat`;
  return {url, send: headers => fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify({message: 'test'})})};
}
test('chat router rejects cross-origin requests before processing', async t => {
  const {send} = await routerServer(t, {authorize: () => true});
  assert.equal((await send({Origin: 'https://example.com'})).status, 403);
  assert.equal((await send({})).status, 200);
});
test('production requires a validated ThingsBoard token even if auth env says false', async t => {
  const {send} = await routerServer(t, {env: {NODE_ENV: 'production', CHAT_REQUIRE_AUTH: 'false'}, fetchImpl: async () => new Response('', {status: 401})});
  assert.equal((await send({})).status, 401);
  assert.equal((await send({'X-Authorization': 'Bearer invalid.token'})).status, 401);
});
test('chat router rate limits repeated requests', async t => {
  const {send} = await routerServer(t, {authorize: () => true});
  for (let i = 0; i < 20; i++) assert.equal((await send({})).status, 200);
  assert.equal((await send({})).status, 429);
});
