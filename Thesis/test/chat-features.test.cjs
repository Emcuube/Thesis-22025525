const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const {createChatService} = require('../chat/service');
const {createChatRouter} = require('../chat/router');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=';
const image = {data: PNG, mime_type: 'image/png', name: 'pig.png'};
const core = {temperature_c: 33, humidity_pct: 86, co2_ppm: 3200};
const json = value => new Response(JSON.stringify(value));
function fixture({outdated = false} = {}) {
  const calls = [];
  const service = createChatService({fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body); calls.push({url, body});
    if (url.endsWith('/predict')) return json({prediction_kind: 'environmental_risk', clinical_diagnosis: false,
      percent_kind: outdated ? undefined : 'model_warning_score',
      risks: ['app', 'ped', 'ecoli', 'heat_stress'].map(key => ({key, name: key, level: 1,
        level_name: 'Cảnh báo', risk_percent: 83.2, percent_kind: 'model_warning_score',
        context_status: 'assessed', rule_reference: {level: 1, metric_fields: ['temperature_c']},
        recommendations: [{action: 'Kiểm tra thông khí và nước uống.', reason: 'Giảm yếu tố bất lợi.'}]})),
      missing_context: [], outside_training_range: []});
    assert.equal(body.model, 'qwen3-vl:4b-instruct');
    return json({message: {content: JSON.stringify({pig_visible: true, image_usable: true,
      quality_issue: 'none', visible_signs: ['skin_crusts']})}});
  }});
  return {service, calls};
}

test('chat forwards percentage and handling unchanged, and remembers warned topics', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({message: 'Phân tích chuồng', conditions: {...core, age_days: 100}});
  assert.equal(result.prediction.risks[0].risk_percent, 83.2);
  assert.match(result.prediction.risks[0].recommendations[0].action, /thông khí/);
  assert.deepEqual(result.context.knowledge_topics, ['app', 'ped', 'ecoli', 'heat_stress']);
  assert.doesNotMatch(result.reply, /: Cảnh báo/); assert.equal(calls.length, 1);
});
test('an old running predictor is detected instead of promising unavailable percentages', async () => {
  const {service} = fixture({outdated: true});
  await assert.rejects(service.chat({message: 'Phân tích', conditions: core}), error => error.code === 'prediction_outdated');
});
test('live assessment forwards sensor values straight to the predictor with structured reference fields', async () => {
  const {service, calls} = fixture();
  await assert.rejects(service.liveRisk({temperature_c: 33}), {status: 400});
  const result = await service.liveRisk({...core, age_days: 100, floor_wet: false});
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/predict$/);
  assert.deepEqual(calls[0].body, {...core, age_days: 100, weight_kg: null, floor_wet: false, adverse_hours: null});
  assert.deepEqual(result.risks[0].rule_reference.metric_fields, ['temperature_c']);
});
test('image-only requests call vision, never environmental predictor, and retain no raw image', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({image, context: {conditions: {...core, age_days: 100}}});
  assert.equal(result.kind, 'image_analysis'); assert.deepEqual(result.context.conditions, {});
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].body.messages.at(-1).images, [PNG]);
  assert.ok(!JSON.stringify(result).includes(PNG));
});
test('a new image retains explicit animal context without inheriting previous barn conditions', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({image, message: 'Lợn 3 ngày tuổi, 2kg, nền ướt; ảnh này có vấn đề gì?',
    context: {conditions: {...core, age_days: 100, floor_wet: false}}});
  assert.deepEqual(result.context.conditions, {age_days: 3, weight_kg: 2, floor_wet: true});
  assert.equal(calls.length, 1);
  const next = await service.chat({message: 'Vậy cần xử lý thế nào?', context: result.context});
  assert.equal(next.kind, 'image_analysis'); assert.match(next.reply, /ghẻ|vảy/);
  assert.deepEqual(next.context.conditions, result.context.conditions);
  assert.deepEqual(next.context.image_assessment.visible_signs, ['skin_crusts']);
  assert.equal(calls.length, 1);
});
test('image plus explicit measurements uses distinct vision and environmental models', async () => {
  const {service, calls} = fixture();
  const result = await service.chat({image, message: 'Chuồng 33°C, độ ẩm 86%, CO2 3200ppm, lợn 100 ngày tuổi, 60kg.'});
  assert.equal(result.vision.status, 'assessed'); assert.equal(result.prediction.risks[0].risk_percent, 83.2);
  assert.equal(calls.length, 2); assert.ok(calls[1].url.endsWith('/predict'));
  assert.ok(!JSON.stringify(calls[1].body).includes(PNG));
  assert.deepEqual(result.context.image_assessment.visible_signs, ['skin_crusts']);
  const next = await service.chat({message: 'Vậy làm gì với dấu hiệu trong ảnh?', context: result.context});
  assert.match(next.reply, /ghẻ|vảy/); assert.equal(calls.length, 2);
});
test('invalid image and invalid explicit caption conditions fail before any model call', async () => {
  const {service, calls} = fixture();
  await assert.rejects(service.chat({message: 'Ảnh này', image: {data: PNG, mime_type: 'image/svg+xml'}}), error => error.status === 400);
  await assert.rejects(service.chat({message: 'Ảnh này', image, conditions: {temperature_c: 100}}), error => error.status === 400);
  assert.equal(calls.length, 0);
});
test('chat route accepts image JSON over the generic 100KB limit and bounds oversized JSON', async t => {
  let calls = 0;
  const app = express();
  app.use('/api/chat', createChatRouter({authorize: () => true, service: {
    chat: async body => {calls++; return {received: body.image.data.length};}, status: async () => ({}),
  }}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => {server.closeAllConnections(); server.close();});
  const url = `http://127.0.0.1:${server.address().port}/api/chat`;
  const send = data => fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({message: 'ảnh', image: {data, mime_type: 'image/jpeg'}})});
  const accepted = await send('a'.repeat(200000));
  assert.equal(accepted.status, 200); assert.equal((await accepted.json()).received, 200000);
  const tooLarge = await send('a'.repeat(7 * 1024 * 1024));
  assert.equal(tooLarge.status, 413); assert.match((await tooLarge.json()).message, /Ảnh quá lớn/);
  assert.equal(calls, 1);
});
