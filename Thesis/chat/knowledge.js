const knowledge = require('./knowledge.json');
const {normalize} = require('./conditions');
const byId = id => knowledge.find(article => article.id === id);
const plain = value => normalize(value).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const symptomNames = new Set(['ho', 'kho tho', 'tho kho', 'tho gap', 'tieu chay', 'non', 'nong', 'nhiet do cao', 'ho kho', 'ho khan', 'ho keo dai', 'ho khan keo dai']);
function matchesAlias(text, alias) {
  const position = text.indexOf(` ${alias} `);
  return position >= 0 && (!symptomNames.has(alias) || !/\b(?:khong|chua|het)\s*$/.test(text.slice(Math.max(0, position - 16), position)));
}

function symptomTopics(query) {
  const text = ` ${plain(query)} `;
  return knowledge.filter(item => item.kind === 'symptom' && item.aliases.some(alias => {
    const position = text.indexOf(` ${alias} `);
    if (position < 0) return false;
    // "Không ăn" is itself a symptom; "không ho" is a negative finding.
    return alias === 'khong an' || !/\b(?:khong|chua|het)\s*$/.test(text.slice(Math.max(0, position - 16), position));
  }));
}

function searchKnowledge(query) {
  const text = ` ${plain(query)} `;
  const symptoms = symptomTopics(query);
  const named = knowledge.filter(item => !item.kind && !['general', 'overview', 'nutrition', 'biosecurity', 'heat_stress', 'model_limits'].includes(item.id))
    .filter(item => item.aliases.some(alias => !symptomNames.has(alias) && text.includes(` ${alias} `)));
  if (symptoms.length && !named.length) return symptoms.slice(0, 3);
  const ranked = knowledge.filter(item => !['general', 'overview'].includes(item.id) && item.kind !== 'symptom').map(item => ({item,
    score: item.aliases.reduce((sum, alias) => sum + (matchesAlias(text, alias) ? (alias.split(' ').length > 1 ? alias.length + 10 : 5) : 0), 0)}))
    .filter(item => item.score).sort((a, b) => b.score - a.score);
  // A question about diseases in general needs an actual disease overview.
  const overview = /\b(?:nhung|cac|may|loai|thuong gap|pho bien)\b.{0,35}\bbenh\b|\b(?:lon|heo)\b.{0,20}\b(?:mac|co|bi)\b.{0,10}\bbenh\s+(?:gi|nao)\b|^ benh\s+(?:gi|nao)\b|\bbenh\s+(?:thuong gap|pho bien)\b/.test(text);
  if (overview && !ranked.some(({item}) => !['nutrition', 'biosecurity', 'heat_stress'].includes(item.id))) return [byId('overview')];
  if (/dich ta/.test(text) && !/chau phi|co dien|\basf\b|\bcsf\b/.test(text)) return [byId('asf'), byId('csf')];
  if (ranked.length) return ranked.slice(0, 3).map(item => item.item);
  // Secondary retrieval checks the actual notes, so wording outside the alias
  // list can still find relevant information instead of the technical fallback.
  const terms = plain(query).split(' ').filter(word => word.length > 2 && !['neu', 'lon', 'heo', 'thi', 'the', 'nao', 'cua', 'cho', 'nhung', 'nguyen', 'nhan', 'khi', 'nay', 'khong', 'ngay', 'gio', 'con', 'mot', 'hai', 'roi', 'chi', 'voi', 'them', 'lam', 'nen', 'truoc', 'kiem', 'tra'].includes(word));
  const contents = knowledge.filter(item => !['general', 'overview', 'model_limits'].includes(item.id)).map(item => ({item,
    score: terms.filter(term => ` ${plain(item.title + ' ' + item.summary)} `.includes(` ${term} `)).length}))
    .filter(match => match.score >= 2).sort((a, b) => b.score - a.score);
  return contents.length ? contents.slice(0, 3).map(match => ({...match.item, retrieval: 'content'})) : [byId('general')];
}

function selectKnowledge(message, history, topicIds = []) {
  const current = searchKnowledge(message);
  if (current[0].id !== 'general' && current[0].id !== 'biosecurity' && current[0].retrieval !== 'content') return current;
  const text = plain(message);
  const followup = /benh (nay|do)|no |cach (phong|chua)|phong (benh|ngua)|trieu chung|dau hieu|dieu tri|lay (khong|nhu the nao)|lam (gi|sao)|xu (ly|tri)|kiem tra (gi|the nao)|\d+\s*(ngay|gio|con|kg)|khong (sot|ho|tieu chay)/.test(text);
  if (!followup) return current;
  const tracked = topicIds.map(byId).filter(article => article && !['general', 'overview', 'model_limits'].includes(article.id));
  if (tracked.length) return tracked.slice(0, 3);
  for (const prior of history.filter(item => item.role === 'user').slice(-3).reverse()) {
    const previous = searchKnowledge(prior.content);
    if (previous[0].retrieval === 'content') continue;
    if (previous[0].id === 'overview') return current;
    if (previous[0].id !== 'general' && previous[0].id !== 'biosecurity') return previous;
  }
  return current;
}

function knowledgeFallback(articles, message) {
  const text = plain(message);
  if (articles[0].id === 'overview') return articles[0].summary + '\n\n' + articles[0].care;
  if (articles[0].kind === 'symptom' && /lam (gi|sao)|xu (ly|tri)|kiem tra|cham soc|truoc mat/.test(text)) {
    return articles.map(item => item.checks || item.care).join('\n\n');
  }
  if (articles[0].kind === 'symptom' && /^(?:\d+\s*(?:ngay|gio|con|kg)|khong (?:sot|ho)|chi |mot con|ca dan)/.test(text)) {
    return `Mình đã ghi nhận: ${message.trim()}.\n${articles[0].checks || articles[0].care}`;
  }
  if (articles[0].id === 'general') return articles[0].care;
  const prevention = /phong|ngua|ve sinh|khu trung|sat trung/.test(text);
  return articles.slice(0, 2).map(item => `${item.title}\n${prevention ? item.care : item.summary + '\n' + item.care}`).join('\n\n');
}

function symptomAnswer(articles, message, history) {
  const first = articles[0], text = plain(message);
  const steps = first.checks || first.care;
  if (/thuoc|khang sinh|\btiem\b|lieu/.test(text)) {
    return 'Cần xác định nguyên nhân trước khi chọn thuốc hoặc liều. ' + steps;
  }
  if (/lam (gi|sao)|xu (ly|tri)|kiem tra|cham soc|truoc mat/.test(text)) {
    return 'Bạn có thể kiểm tra theo thứ tự:\n' + steps.split(/(?<=[.!?])\s+/).filter(Boolean).map((step, index) => `${index + 1}. ${step}`).join('\n');
  }
  if (/^(?:\d+\s*(?:ngay|gio|con|kg)|khong (?:sot|ho)|chi |mot con|ca dan|no |van )/.test(text)) {
    let reply = `Mình ghi nhận: ${message.trim()}.`;
    if (/khong sot/.test(text)) reply += ' Không sốt chưa đủ để xác định hoặc loại trừ một bệnh.';
    return `${reply}\n\n${steps}`;
  }
  const alreadyDiscussed = history.some(item => item.role === 'user' && symptomTopics(item.content).some(article => article.id === first.id));
  return articles.map(article => article.summary).join('\n\n') + '\n\n' + (alreadyDiscussed ? steps : first.care);
}

function validKnowledgeAnswer(answer, message, articles, history = []) {
  if (typeof answer !== 'string' || answer.trim().length < 25) return false;
  const reply = plain(answer), question = plain(message);
  if (!reply || reply === question || (question.includes(reply) && reply.length < question.length)) return false;
  if (reply.startsWith(question) && reply.length < question.length + 35) return false;
  const lastAnswer = history.filter(item => item.role === 'assistant').at(-1)?.content;
  if (lastAnswer && plain(lastAnswer) === reply && !/nhac lai|noi lai|lap lai/.test(question)) return false;
  if (/https?:\/\/|www\./i.test(answer)) return false;
  if (/(?:nen|co the) loai tru|chac chan (?:bi|mac|khong)|xac dinh chinh xac/.test(reply)) return false;
  if (articles.some(article => article.kind === 'symptom')) {
    if (/nhan rule|model cua project|du lieu cam bien|pham vi train|du lieu train/.test(reply)) return false;
    if (articles[0].id === 'appetite' && !/an|cam|thuc an|nuoc|stress/.test(reply)) return false;
    const evidence = plain([message, ...history.map(item => item.content), ...articles.map(item => item.summary + ' ' + item.care + ' ' + (item.checks || ''))].join(' '));
    for (const match of reply.matchAll(/\b\d+\s*(?:gio|ngay|mg|ml|phan tram)\b/g)) {
      if (!evidence.includes(match[0])) return false;
    }
  }
  if (/dich ta[^.\n]{0,35}\(ped\)|tieu chay dich te[^.\n]{0,20}\((?:asf|csf|prrs)\)/.test(normalize(answer))) return false;
  if (articles[0].id === 'overview') {
    const diseases = ['app', 'ped', 'e coli', 'prrs', 'tai xanh', 'cum', 'suyen', 'ghe', 'dich ta', 'hong ly', 'cau trung'];
    if (diseases.filter(name => ` ${reply} `.includes(` ${name} `)).length < 3) return false;
  }
  return true;
}

module.exports = {searchKnowledge, selectKnowledge, knowledgeFallback, validKnowledgeAnswer, symptomTopics, symptomAnswer};
