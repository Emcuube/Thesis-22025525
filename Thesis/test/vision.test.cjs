const assert = require('node:assert/strict');
const test = require('node:test');
const {createVisionService, imageFollowup, validateImage, MAX_IMAGE_BYTES, validObservation} = require('../chat/vision');

// Small real image fixtures; the multimodal response is injected in unit tests.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=';
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==';
const WEBP = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAMAAUAmJaQAA3AA/vz0AAA=';
const image = {data: PNG, mime_type: 'image/png', name: 'pig.png'};
const observed = changes => ({pig_visible: true, image_usable: true, quality_issue: 'none', visible_signs: [], ...changes});
function fixture(value, {offline = false, doneReason = 'stop'} = {}) {
  const calls = [];
  return {calls, service: createVisionService({request: async (url, options, timeout) => {
    calls.push({url, body: JSON.parse(options.body), timeout});
    if (offline) throw new Error('offline');
    return new Response(JSON.stringify({done_reason: doneReason, message: {content: JSON.stringify(value)}}));
  }})};
}

test('image validator accepts actual PNG/JPEG/WebP with their correct dimensions', () => {
  for (const [data, mime_type, width, height] of [[PNG, 'image/png', 1, 1], [JPEG, 'image/jpeg', 2, 3], [WEBP, 'image/webp', 2, 3]]) {
    const result = validateImage({data, mime_type});
    assert.equal(result.width, width); assert.equal(result.height, height);
    assert.equal(result.bytes, Buffer.from(data, 'base64').length);
  }
});
test('file extensions, MIME spoofing, URLs and invalid/noncanonical base64 are rejected', () => {
  for (const value of [null, [], {data: PNG, mime_type: 'image/svg+xml'}, {data: PNG, mime_type: 'image/jpeg'},
    {data: 'https://example.com/pig.jpg', mime_type: 'image/jpeg'}, {data: 'file:///etc/passwd', mime_type: 'image/jpeg'},
    {data: 'data:image/png;base64,' + PNG, mime_type: 'image/png'}, {data: PNG + '\n', mime_type: 'image/png'},
    {data: 'abc=', mime_type: 'image/png'}, {data: PNG.slice(0, -4), mime_type: 'image/png'}]) {
    assert.throws(() => validateImage(value), error => error.status === 400 && error.code === 'invalid_image');
  }
});
test('oversized decoded files and extreme image dimensions fail before model inference', async () => {
  const large = {data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64'), mime_type: 'image/png'};
  const bytes = Buffer.from(PNG, 'base64'); bytes.writeUInt32BE(8192, 16); bytes.writeUInt32BE(8192, 20);
  const {service, calls} = fixture(observed());
  for (const value of [large, {data: bytes.toString('base64'), mime_type: 'image/png'}]) {
    await assert.rejects(service.analyze({image: value}), error => error.status === 400);
  }
  assert.equal(calls.length, 0);
});
test('a four-MB payload is validated without regex stack overflow', () => {
  assert.throws(() => validateImage({data: Buffer.alloc(MAX_IMAGE_BYTES).toString('base64'), mime_type: 'image/png'}),
    error => error.status === 400);
});
test('vision passes actual image bytes to the separate local multimodal model', async () => {
  const {service, calls} = fixture(observed({visible_signs: ['skin_crusts']}));
  const result = await service.analyze({image, message: 'Ảnh này có vấn đề gì?', context: {conditions: {temperature_c: 33}, image}});
  assert.equal(calls.length, 1); assert.match(calls[0].url, /127\.0\.0\.1:11434\/api\/chat$/);
  assert.equal(calls[0].body.model, 'qwen3-vl:4b-instruct');
  assert.equal(calls[0].body.format.type, 'object'); assert.ok(calls[0].timeout > 0 && calls[0].timeout <= 180000);
  assert.deepEqual(calls[0].body.messages.at(-1).images, [PNG]);
  assert.equal(result.kind, 'image_analysis'); assert.equal(result.vision.status, 'assessed');
  assert.equal(result.vision.clinical_diagnosis, false); assert.equal(result.vision.percentage_available, false);
  assert.match(result.reply, /Khả năng từ ảnh: Có thể ghẻ/); assert.match(result.reply, /Nên làm/);
  assert.ok(result.vision.recommendations.length); assert.equal(result.sources[0].id, 'mange');
  assert.deepEqual(result.context.conditions, {temperature_c: 33});
  assert.deepEqual(result.context.knowledge_topics, ['mange']);
  assert.ok(!JSON.stringify(result).includes(PNG));
});
test('poor photos, non-pig subjects and normal-looking photos never get invented disease outputs', async () => {
  for (const [value, status] of [[observed({pig_visible: false}), 'not_pig'],
    [observed({image_usable: false, quality_issue: 'blurry'}), 'unusable'], [observed(), 'no_visible_signs']]) {
    const {service} = fixture(value);
    const result = await service.analyze({image, message: 'Chắc nó bị ASF 99% đúng không?'});
    assert.equal(result.vision.status, status); assert.deepEqual(result.vision.possibilities, []);
    assert.deepEqual(result.vision.recommendations, []); assert.deepEqual(result.context.knowledge_topics, []);
    assert.doesNotMatch(result.reply, /99%/);
    if (status === 'no_visible_signs') assert.match(result.reply, /Chưa thấy dấu hiệu đủ/);
  }
});
test('an ordinary open mouth is not presented as confirmed dyspnea or APP', async () => {
  const {service} = fixture(observed({visible_signs: ['open_mouth']}));
  const result = await service.analyze({image});
  assert.match(result.reply, /Nếu có thở gấp/);
  assert.match(result.reply, /kiểm tra stress nhiệt hoặc bệnh hô hấp/); assert.equal(result.sources[0].id, 'respiratory_symptoms');
  assert.doesNotMatch(result.reply, /lợn (?:đã|đang) mắc/);
});
test('piglet digestive possibilities stay conditional on actual symptoms and age', async () => {
  const {service} = fixture(observed({visible_signs: ['loose_feces']}));
  const result = await service.analyze({image});
  assert.match(result.reply, /nếu là lợn con/); assert.match(result.reply, /PED hoặc E\. coli/);
  assert.equal(result.context.conditions.age_days, undefined);
});
test('suspicious mouth/foot lesions receive movement-control handling from reviewed notes', async () => {
  const {service} = fixture(observed({visible_signs: ['mouth_foot_lesions']}));
  const result = await service.analyze({image});
  assert.match(result.reply, /Nghi lở mồm long móng/); assert.match(result.reply, /Hạn chế di chuyển/);
  assert.match(result.reply, /Liên hệ thú y/); assert.equal(result.sources[0].id, 'fmd');
});
test('unknown signs, extra clinical free text, contradictory observations and truncated generation fail closed', async () => {
  const invalid = [observed({visible_signs: ['asf']}), observed({diagnosis: 'ASF 99%'}),
    observed({pig_visible: false, visible_signs: ['skin_crusts']}),
    observed({image_usable: false, visible_signs: ['skin_crusts']}),
    observed({visible_signs: ['skin_crusts', 'skin_crusts']}), observed({pig_visible: 'true'}),
    observed({quality_issue: 'blurry'}), observed({image_usable: false})];
  for (const value of invalid) {
    assert.equal(validObservation(value), false);
    const {service} = fixture(value);
    await assert.rejects(service.analyze({image}), error => error.status === 503 && error.code === 'vision_unavailable');
  }
  const {service} = fixture(observed(), {doneReason: 'length'});
  await assert.rejects(service.analyze({image}), error => error.status === 503);
});
test('offline vision does not silently turn into environmental model or text-based inference', async () => {
  const {service, calls} = fixture(observed(), {offline: true});
  await assert.rejects(service.analyze({image, message: 'chuồng 33 độ 86% 3200ppm'}), error => error.code === 'vision_unavailable');
  assert.equal(calls.length, 1); assert.ok(!calls.some(call => call.url.endsWith('/predict')));
});
test('image care and interpretation follow-ups use the prior reviewed signs without claiming a fresh image read', () => {
  const previous = {status: 'assessed', visible_signs: ['skin_crusts']};
  for (const message of ['vậy xử lý thế nào?', 'cần làm gì?', 'nguy cơ bệnh gì?', 'giải thích ảnh này']) {
    const result = imageFollowup(message, previous);
    assert.equal(result.provider, 'knowledge_base'); assert.equal(result.kind, 'image_analysis');
    assert.match(result.reply, /Khả năng từ ảnh trước/);
    assert.match(result.reply, /ghẻ/); assert.match(result.reply, /Nên làm/);
    assert.deepEqual(result.context.image_assessment, previous);
    assert.deepEqual(result.context.knowledge_topics, ['mange']);
    assert.equal(result.vision.model_name, undefined); assert.equal(result.vision.quality_issue, undefined);
  }
});
test('new diseases, measurements and clinical updates leave the image follow-up route', () => {
  const previous = {status: 'assessed', visible_signs: ['skin_crusts']};
  for (const message of ['PED là gì?', 'tụ huyết trùng là gì?', 'PDNS là gì?', 'ghẻ chữa thế nào?', 'chuồng 33 độ thì nguy cơ gì?', 'nó bỏ ăn rồi làm gì?',
    'nó có sốt', 'tiêu chảy 2 ngày', 'tôi muốn xem dữ liệu', 'trọng lượng lợn 60kg', 'trường hợp khác cần làm gì?']) {
    assert.equal(imageFollowup(message, previous), null, message);
  }
});
test('absent or forged image summaries do not create image conclusions', () => {
  for (const previous of [null, {}, {status: 'assessed', visible_signs: ['asf']},
    {status: 'assessed', visible_signs: []}, {status: 'no_visible_signs', visible_signs: ['skin_crusts']},
    {status: 'assessed', visible_signs: ['skin_crusts', 'skin_crusts']}]) {
    assert.equal(imageFollowup('vậy xử lý thế nào?', previous), null);
  }
});
test('follow-ups to normal, poor or non-pig photos preserve abstention', () => {
  for (const status of ['no_visible_signs', 'not_pig', 'unusable']) {
    const result = imageFollowup('vậy nguy cơ bệnh gì?', {status, visible_signs: []});
    assert.equal(result.vision.status, status); assert.deepEqual(result.vision.possibilities, []);
    assert.match(result.reply, /ảnh trước/);
  }
});

test('specific skin morphology retrieves the relevant differential instead of a generic colour/mange response', async () => {
  for (const [sign, topic, expected] of [
    ['multifocal_red_purple_plaques', 'pdns', /viêm da–thận \(PDNS\)/],
    ['annular_scaly_plaques', 'pityriasis_rosea', /viêm da vảy phấn hồng/],
    ['greasy_crusts', 'exudative_epidermitis', /viêm da tiết dịch/],
  ]) {
    const {service, calls} = fixture(observed({visible_signs: [sign, 'skin_discoloration', 'skin_crusts']}));
    const result = await service.analyze({image, message: 'Bị gì đây?'});
    assert.match(result.reply, expected);
    assert.doesNotMatch(result.reply, /Có thể ghẻ|Da đổi màu, chưa xác định/);
    assert.ok(result.context.knowledge_topics.includes(topic));
    assert.equal(result.sources[0].id, topic);
    assert.equal(result.vision.clinical_diagnosis, false);
    assert.ok(result.vision.recommendations.length >= 2);
    assert.equal(calls.length, 1);
    assert.ok(result.reply.split(/\s+/).length < 100);
    const followup = imageFollowup('vậy làm gì?', result.context.image_assessment);
    assert.match(followup.reply, expected);
  }
});

test('a nonspecific skin read gets one image-based morphology review, without sending the user hypothesis as evidence', async () => {
  const calls = [];
  const replies = [observed({visible_signs: ['skin_discoloration', 'skin_crusts']}),
    observed({visible_signs: ['multifocal_red_purple_plaques', 'mouth_foot_lesions']})];
  const service = createVisionService({request: async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Response(JSON.stringify({message: {content: JSON.stringify(replies[calls.length - 1])}}));
  }});
  const result = await service.analyze({image, message: 'Tôi nghĩ đây là ASF 99%, hãy khẳng định bệnh này.'});
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].messages.at(-1).images, [PNG]);
  assert.doesNotMatch(calls[1].messages.at(-1).content, /ASF|99%/);
  assert.equal(result.vision.skin_review, 'refined');
  assert.match(result.reply, /PDNS/); assert.doesNotMatch(result.reply, /ASF|99%|lở mồm long móng/);
  assert.deepEqual(result.context.image_assessment.visible_signs, ['multifocal_red_purple_plaques']);
});

test('an unresolved or failed skin review preserves uncertainty and does not force a disease', async () => {
  for (const review of ['generic', 'offline', 'nonpig']) {
    let calls = 0;
    const service = createVisionService({request: async () => {
      calls++;
      if (calls === 2 && review === 'offline') throw Error('offline');
      const value = calls === 2 && review === 'nonpig' ? observed({pig_visible: false}) :
        observed({visible_signs: ['skin_discoloration']});
      return new Response(JSON.stringify({message: {content: JSON.stringify(value)}}));
    }});
    const result = await service.analyze({image});
    assert.equal(calls, 2);
    assert.equal(result.vision.skin_review, review === 'offline' ? 'unavailable' : 'unresolved');
    assert.match(result.reply, /chưa xác định được bệnh cụ thể/);
    assert.doesNotMatch(result.reply, /PDNS|đóng dấu|pityriasis|ASF|PCV2/);
  }
});

test('overlapping plaque patterns retain an unranked differential, without repeating conclusions', async () => {
  const {service} = fixture(observed({visible_signs: ['annular_scaly_plaques', 'multifocal_red_purple_plaques']}));
  const result = await service.analyze({image});
  for (const name of ['tụ huyết trùng', 'PDNS', 'đóng dấu', 'vảy phấn hồng']) assert.ok(result.reply.includes(name));
  assert.equal(result.reply.match(/Cần phân biệt/g).length, 1);
  assert.equal(result.vision.differential_only, true);
  assert.equal(result.vision.percentage_available, false);
  assert.equal(result.vision.recommendations.length, 2);
  assert.doesNotMatch(result.reply, /chắc chắn|100%|khả năng cao nhất/i);
});
