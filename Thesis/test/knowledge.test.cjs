const assert = require('node:assert/strict');
const test = require('node:test');
const {searchKnowledge, selectKnowledge, validKnowledgeAnswer} = require('../chat/knowledge');
const {createChatService} = require('../chat/service');

test('the reported general question retrieves disease names instead of generic diagnosis notes', () => {
  for (const query of ['lợn có những bệnh gì', 'heo hay mắc các loại bệnh nào', 'các bệnh thường gặp ở lợn']) {
    const articles = searchKnowledge(query);
    assert.equal(articles[0].id, 'overview'); assert.match(articles[0].summary, /APP/); assert.match(articles[0].summary, /PRRS/);
  }
});
test('specific diseases and husbandry topics have relevant supporting notes', () => {
  for (const [query, topic] of [['tai xanh là bệnh gì', 'prrs'], ['lợn bị ghẻ có dấu hiệu gì', 'mange'],
    ['lợn ho khan kéo dài', 'respiratory_symptoms'], ['bệnh suyễn lợn', 'mycoplasma'], ['lợn bị lở mồm long móng', 'fmd'],
    ['tụ huyết trùng là gì?', 'pasteurellosis'], ['hội chứng PDNS là gì?', 'pdns'], ['lợn nên ăn gì', 'nutrition']]) {
    assert.equal(searchKnowledge(query)[0].id, topic);
  }
});
test('classic and African swine fever are distinct knowledge topics', () => {
  assert.equal(searchKnowledge('dịch tả lợn cổ điển')[0].id, 'csf');
  assert.equal(searchKnowledge('dịch tả lợn châu Phi')[0].id, 'asf');
  assert.deepEqual(searchKnowledge('dịch tả lợn là gì').map(a => a.id), ['asf', 'csf']);
});
test('short prevention follow-ups retain their disease while explicit new topics take priority', () => {
  const history = [{role: 'user', content: 'tai xanh là gì'}];
  assert.equal(selectKnowledge('bệnh này phòng thế nào', history)[0].id, 'prrs');
  assert.equal(selectKnowledge('PED là gì', history)[0].id, 'ped');
  assert.equal(selectKnowledge('cách phòng bệnh', [{role:'user',content:'lợn có những bệnh gì'}])[0].id, 'biosecurity');
});
test('echoed questions and non-answers are rejected before display', () => {
  const question = 'lợn có những bệnh gì', articles = searchKnowledge(question);
  assert.equal(validKnowledgeAnswer(question, question, articles), false);
  assert.equal(validKnowledgeAnswer('Bạn đang hỏi lợn có những bệnh gì?', question, articles), false);
  assert.equal(validKnowledgeAnswer('Lợn có nhiều bệnh. Bạn muốn hỏi bệnh nào?', question, articles), false);
  assert.equal(validKnowledgeAnswer('Lợn có thể mắc APP, PED, PRRS, cúm lợn và ghẻ; mỗi nhóm có biểu hiện khác nhau.', question, articles), true);
});
test('an echo from Ollama falls back to relevant disease information without another LLM call', async () => {
  let calls = 0;
  const service = createChatService({fetchImpl: async (_url, options) => {
    calls++; const input = JSON.parse(options.body);
    return new Response(JSON.stringify({message: {content: JSON.stringify({answer: input.messages.at(-1).content, source_ids: ['ped']})}}), {status:200});
  }});
  const result = await service.chat({message: 'PED là gì?'});
  assert.equal(result.provider, 'knowledge_base'); assert.match(result.reply, /virus/);
  assert.notEqual(result.reply, 'PED là gì?'); assert.equal(calls, 1);
});
test('the general disease overview is available immediately even without Ollama', async () => {
  const service = createChatService({fetchImpl: async () => {throw Error('should not request LLM');}});
  const result = await service.chat({message: 'lợn có những bệnh gì'});
  assert.match(result.reply, /APP/); assert.match(result.reply, /E\. coli/); assert.match(result.reply, /PRRS/);
  assert.equal(result.kind, 'knowledge');
});
test('generated disease acronym substitutions are rejected', () => {
  assert.equal(validKnowledgeAnswer('Bệnh dịch tả lợn châu Phi (PED) gây tiêu chảy ở lợn con.', 'PED là gì?', searchKnowledge('PED')), false);
});

test('appetite questions and common paraphrases retrieve cause information', () => {
  for (const question of ['nếu lợn bỏ ăn thì có thể là nguyên nhân nào', 'heo biếng ăn do đâu',
    'lợn chán ăn', 'lợn ăn giảm', 'lợn không ăn', 'ăn ít mà không sốt']) {
    assert.equal(searchKnowledge(question)[0].id, 'appetite');
  }
});
test('negative findings and short updates do not change a symptom discussion to another disease', () => {
  const history = [{role:'user',content:'nếu lợn bỏ ăn thì có thể là nguyên nhân nào'},
    {role:'user',content:'2 ngày rồi, không sốt, chỉ một con'}];
  assert.equal(searchKnowledge('lợn không ho')[0].id, 'general');
  assert.equal(selectKnowledge('thế giờ nên làm gì?', history)[0].id, 'appetite');
  assert.equal(selectKnowledge('không sốt', history)[0].id, 'appetite');
  assert.equal(selectKnowledge('PED là gì?', history)[0].id, 'ped');
  assert.equal(selectKnowledge('thế giờ nên làm gì?', [], ['appetite'])[0].id, 'appetite');
  assert.equal(selectKnowledge('PED là gì?', [], ['appetite'])[0].id, 'ped');
});
test('the reported two-turn conversation answers causes, even if the LLM returns technical filler', async () => {
  let predictions = 0;
  const service = createChatService({fetchImpl: async (url, options) => {
    if (url.endsWith('/predict')) predictions++;
    const input = JSON.parse(options.body);
    return new Response(JSON.stringify({message:{content:JSON.stringify({
      answer:'Dữ liệu cảm biến hỗ trợ theo dõi môi trường; model của project học nhãn rule.',
      source_ids: input.format.properties.source_ids.items.enum,
    })}}));
  }});
  const history = []; let context = {};
  for (const message of ['lợn có những bệnh gì','nếu lợn bỏ ăn thì có thể là nguyên nhân nào',
    '2 ngày rồi, không sốt, chỉ một con','thế giờ nên làm gì?']) {
    const result = await service.chat({message, history, context});
    assert.equal(result.kind, 'knowledge'); assert.doesNotMatch(result.reply, /model của project|nhãn rule|Dữ liệu cảm biến/);
    if (message.includes('nguyên nhân')) {
      assert.match(result.reply, /Thức ăn\/nước/); assert.match(result.reply, /Stress/);
    }
    if (message.includes('làm gì')) assert.match(result.reply, /kiểm tra cám|vòi uống/);
    assert.equal(result.context.conditions.age_days, undefined);
    context = result.context; history.push({role:'user',content:message},{role:'assistant',content:result.reply});
  }
  assert.equal(predictions, 0);
});
test('clinical durations do not become age or environmental exposure after a previous model prediction', async () => {
  const service = createChatService({fetchImpl: async url => {assert.ok(!url.endsWith('/predict')); throw Error('offline');}});
  const conditions = {temperature_c:33,humidity_pct:86,co2_ppm:3200,age_days:100};
  const result = await service.chat({message:'nó bỏ ăn 2 ngày rồi, nặng 60kg',context:{conditions,awaiting_conditions:true,requested_fields:['weight_kg']}});
  assert.equal(result.kind, 'knowledge'); assert.deepEqual(result.context.conditions, conditions);
});
test('symptom answers cannot introduce an unsupported waiting period', () => {
  const articles = searchKnowledge('lợn bỏ ăn');
  assert.equal(validKnowledgeAnswer('Bạn chờ thêm 24 giờ rồi hãy liên hệ thú y nếu lợn còn bỏ ăn.', 'lợn bỏ ăn', articles), false);
});
test('new clinical information cannot be answered by repeating the preceding response', () => {
  const articles = searchKnowledge('lợn bỏ ăn');
  const answer = 'Lợn bỏ ăn có thể do thức ăn, nước uống, stress, nhiệt độ chuồng hoặc vấn đề sức khỏe.';
  assert.equal(validKnowledgeAnswer(answer, '2 ngày rồi, không sốt, chỉ một con', articles, [{role:'assistant',content:answer}]), false);
});
test('absence of fever cannot exclude ASF or CSF in a generated answer', () => {
  const reply = 'Không sốt nên loại trừ bệnh virus toàn thân như ASF/CSF.';
  assert.equal(validKnowledgeAnswer(reply, 'lợn bỏ ăn, không sốt', searchKnowledge('lợn bỏ ăn')), false);
});
test('symptom follow-ups use reviewed advice and acknowledge the supplied details', async () => {
  const service = createChatService({fetchImpl: async () => {throw Error('unreviewed symptom generation should not run');}});
  const first = await service.chat({message:'nếu lợn bỏ ăn thì có thể là nguyên nhân nào'});
  const next = await service.chat({message:'2 ngày rồi, không sốt, chỉ một con',context:first.context,history:[{role:'user',content:'lợn bỏ ăn'},{role:'assistant',content:first.reply}]});
  assert.match(next.reply,/2 ngày/); assert.match(next.reply,/chỉ một con/); assert.match(next.reply,/chưa đủ/);
  assert.doesNotMatch(next.reply,/nên loại trừ/);
  const action = await service.chat({message:'thế giờ nên làm gì?',context:next.context,history:[]});
  assert.match(action.reply,/1\. /); assert.match(action.reply,/vòi uống/);
});
