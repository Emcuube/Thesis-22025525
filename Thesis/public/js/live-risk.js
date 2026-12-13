(() => {
  'use strict';

  const dashboard = globalThis.EcoSenseDashboard;
  const panel = document.getElementById('live-risk');
  const status = document.getElementById('live-risk-status');
  const time = document.getElementById('live-risk-time');
  const list = document.getElementById('live-risk-alerts');
  const note = document.getElementById('live-risk-note');
  const replayProfile = {age_days: 100, weight_kg: 60, floor_wet: false, adverse_hours: 0};
  const metrics = {
    temperature_c: {card: 'card-temperature', label: 'Nhiệt độ', limits: [-10, 60]},
    humidity_pct: {card: 'card-humidity', label: 'Độ ẩm', limits: [0, 100]},
    co2_ppm: {card: 'card-co2', label: 'CO₂', limits: [250, 10000]},
  };
  const labels = {app: 'Viêm phổi – màng phổi (APP)', ped: 'Tiêu chảy PED', ecoli: 'Tiêu chảy do E. coli', heat_stress: 'Stress nhiệt'};
  const contextLabels = {age_days: 'tuổi', weight_kg: 'khối lượng', floor_wet: 'tình trạng nền', adverse_hours: 'số giờ bất lợi'};
  const limitLabels = {aqi: 'AQI', tvoc: 'TVOC'};
  const sensorKeys = {temperature_c: 'temperature', humidity_pct: 'humidity', co2_ppm: 'co2'};
  const results = new Map();
  const scanInterval = 5000;
  const maxSampleAge = 300000;
  const maxSampleSkew = 30000;
  let enabled = false;
  let timer = null;
  let revision = null;
  let controller = null;
  let nextScan = 0;
  let listSignature = '';

  function inputFor(node, now) {
    const {conditions, timestamps} = node;
    if (!Object.values(conditions).every(Number.isFinite) || !timestamps.every(ts => Number.isFinite(ts) && ts > 0)) {
      return {issue: 'Đang chờ đủ nhiệt độ, độ ẩm và CO₂.'};
    }
    const timestamp = Math.min(...timestamps);
    const latest = Math.max(...timestamps);
    if (now - timestamp > maxSampleAge) return {issue: 'Số đo đã cũ. Đang chờ dữ liệu mới.'};
    if (latest > now + 60000 || latest - timestamp > maxSampleSkew) return {issue: 'Đang chờ các số đo cùng thời điểm.'};
    for (const [field, {label, limits: [low, high]}] of Object.entries(metrics)) {
      if (conditions[field] < low || conditions[field] > high) return {issue: `Kiểm tra lại giá trị ${label}.`};
    }
    // The fixed herd profile applies when all three model inputs come from replay.
    if (!node.replayed) return {issue: 'Thiếu thông tin đàn để đánh giá nguy cơ theo mô hình.'};
    const inputs = {...conditions, ...replayProfile};
    return {inputs, timestamp, signature: JSON.stringify([timestamps, inputs])};
  }

  function alertText(alert) {
    const level = alert.level === 2 ? 'Cảnh báo cao' : 'Cảnh báo';
    return `${labels[alert.key]} · ${level} · ${alert.risk_percent.toLocaleString('vi-VN')}% điểm cảnh báo`;
  }

  function coveredByThreshold(factors, node) {
    return factors.length > 0 && factors.every(field => node.limitWarnings.some(warning => warning.key === sensorKeys[field]));
  }

  function visibleResult(nodeId, samples, now) {
    const sample = samples.get(nodeId);
    const result = results.get(nodeId);
    if (!sample?.inputs || !result) return null;
    if (result.timestamp && now - result.timestamp > maxSampleAge) return null;
    return result;
  }

  function visibleLimitAlerts(node, now) {
    return (node?.limitWarnings || []).filter(({key, timestamp}) =>
      Object.hasOwn(limitLabels, key) && Number.isFinite(timestamp) && timestamp > 0 && now - timestamp <= maxSampleAge && timestamp <= now + 60000);
  }

  function paint(view, samples, now) {
    const nodeId = view.selectedNodeId;
    const input = samples.get(nodeId);
    const result = visibleResult(nodeId, samples, now);
    const alerts = result?.alerts || [];
    const limitAlertsByNode = new Map(view.nodes.map(node => [node.id, visibleLimitAlerts(node, now)]));
    const limitAlerts = limitAlertsByNode.get(nodeId) || [];
    const rows = [...alerts.map(alert => ({level: alert.level, text: alertText(alert)})),
      ...limitAlerts.map(({key}) => ({level: 1, text: `${limitLabels[key]} · Vượt ngưỡng cảm biến`}))];
    const level = Math.max(0, ...rows.map(item => item.level));
    const highlights = new Map();
    for (const alert of alerts) {
      for (const field of alert.rule_reference.metric_fields) {
        highlights.set(field, Math.max(highlights.get(field) || 0, alert.level));
      }
    }
    for (const [field, {card: id}] of Object.entries(metrics)) {
      const card = document.getElementById(id);
      const severity = highlights.get(field);
      if (severity) card.dataset.modelRisk = severity;
      else delete card.dataset.modelRisk;
      card.querySelector('.model-risk-tag').hidden = !severity;
    }
    for (const card of document.querySelectorAll('.node-overview-card')) {
      const id = card.dataset.nodeId;
      const nodeAlerts = visibleResult(id, samples, now)?.alerts || [];
      const severity = Math.max(limitAlertsByNode.get(id)?.length ? 1 : 0, ...nodeAlerts.map(item => item.level));
      if (severity) card.dataset.modelRisk = severity;
      else delete card.dataset.modelRisk;
    }
    if (level) panel.dataset.modelRisk = level;
    else delete panel.dataset.modelRisk;
    const otherAlerts = view.nodes.filter(({id}) => id !== nodeId &&
      (limitAlertsByNode.get(id)?.length || visibleResult(id, samples, now)?.alerts.length)).length;
    let message = input?.issue || result?.issue || 'Đang chờ số đo để đánh giá.';
    if (rows.length) message = `${rows.length} cảnh báo đang hoạt động.`;
    else if (result?.prediction) {
      if (result.prediction.risks.some(risk => risk.level !== null)) message = 'Chưa có cảnh báo trong các nhóm đã đánh giá.';
      else message = 'Chưa có nhóm nguy cơ đánh giá được với bối cảnh này.';
    } else if (input?.inputs && !result?.issue) message = 'Đang đánh giá số đo…';
    if (otherAlerts) message += ` ${otherAlerts} node khác đang có cảnh báo.`;
    if (status.textContent !== message) status.textContent = message;

    const notes = [];
    if (alerts.length && !highlights.size) notes.push('Cảnh báo từ tổ hợp điều kiện chuồng. Chưa xác định được chỉ số riêng để tô nổi.');
    const missing = (result?.prediction?.missing_context || []).map(field => contextLabels[field]).filter(Boolean);
    if (missing.length) notes.push(`Để đánh giá thêm, bổ sung ${missing.join(', ')}.`);
    const outside = (result?.prediction?.outside_training_range || []).map(field => metrics[field]?.label || contextLabels[field]).filter(Boolean);
    if (outside.length) notes.push(`Ngoài phạm vi huấn luyện: ${outside.join(', ')}.`);
    const noteText = notes.join(' ');
    if (note.textContent !== noteText) note.textContent = noteText;
    note.hidden = !noteText;
    const timestamp = limitAlerts.length && !alerts.length ? Math.min(...limitAlerts.map(item => item.timestamp)) : result?.timestamp;
    time.hidden = !timestamp;
    if (timestamp) {
      time.dateTime = new Date(timestamp).toISOString();
      time.textContent = `Số đo lúc ${new Date(timestamp).toLocaleTimeString('vi-VN')}`;
    }
    const signature = JSON.stringify(rows);
    if (signature !== listSignature) {
      listSignature = signature;
      list.replaceChildren(...rows.map(alert => {
        const row = document.createElement('li');
        row.dataset.modelRisk = alert.level;
        row.textContent = alert.text;
        return row;
      }));
    }
    list.hidden = !rows.length;
  }

  function clearAssessment() {
    controller?.abort();
    controller = null;
    results.clear();
    nextScan = 0;
  }

  function refresh() {
    if (!enabled) return;
    const view = dashboard.getRiskView();
    if (revision !== view.revision) {
      revision = view.revision;
      clearAssessment();
    }
    const now = Date.now();
    const samples = new Map(view.nodes.map(node => [node.id, inputFor(node, now)]));
    paint(view, samples, now);
    for (const node of view.nodes) {
      const result = visibleResult(node.id, samples, now);
      const assessed = result?.prediction?.risks.filter(risk => risk.context_status === 'assessed');
      if (!assessed?.length || assessed.some(({key, level, risk_percent}) =>
        !Object.hasOwn(labels, key) || ![0, 1, 2].includes(level) ||
        !Number.isFinite(risk_percent) || risk_percent < 0 || risk_percent > 100)) continue;
      const alerts = result.alerts.map(({key, level, risk_percent, rule_reference}) => ({
        key, level, risk_percent, coveredByThreshold: coveredByThreshold(rule_reference.metric_fields, node),
      }));
      dashboard.syncRiskEmails?.(node.id, alerts, result.timestamp, node.replayed);
    }
    if (controller || now < nextScan) return;
    const pending = view.nodes.filter(({id}) => {
      const sample = samples.get(id);
      return sample.inputs && sample.signature !== results.get(id)?.signature;
    });
    if (!pending.length) return;
    pending.sort((a, b) => Number(b.id === view.selectedNodeId) - Number(a.id === view.selectedNodeId));
    nextScan = now + scanInterval;
    const scan = new AbortController();
    controller = scan;
    void assess(view, samples, pending, scan);
  }

  async function assess(view, samples, pending, scan) {
    try {
      const token = sessionStorage.getItem('tb_token');
      for (const node of pending) {
        if (scan.signal.aborted) return;
        const sample = samples.get(node.id);
        try {
          const response = await fetch('/api/chat/risk', {method: 'POST', signal: scan.signal,
            headers: {'Content-Type': 'application/json', ...(token ? {'X-Authorization': `Bearer ${token}`} : {})},
            body: JSON.stringify(sample.inputs)});
          const prediction = await response.json();
          if (scan.signal.aborted) return;
          if (!dashboard.getRiskView().nodes.find(({id}) => id === node.id)?.replayed) continue;
          if (!response.ok) {
            if (response.status === 400) {
              results.set(node.id, {signature: sample.signature, issue: 'Kiểm tra lại giá trị số đo.', alerts: []});
              continue;
            }
            throw new Error(response.status === 401 ? 'Cần đăng nhập lại để đánh giá.' :
              response.status === 429 ? 'Đang chờ dịch vụ đánh giá.' : 'Chưa kết nối được dịch vụ đánh giá.');
          }
          const alerts = prediction.risks.filter(risk => risk.context_status === 'assessed' && risk.level > 0);
          const previous = results.get(node.id)?.alerts || [];
          results.set(node.id, {signature: sample.signature, timestamp: sample.timestamp, prediction, alerts});
          for (const alert of alerts) {
            // The threshold handler already logged a notification for this reading.
            if (coveredByThreshold(alert.rule_reference.metric_fields, node)) continue;
            if (!previous.some(item => item.key === alert.key && item.level >= alert.level)) {
              dashboard.logRisk(`${view.deviceName} · ${node.name}`, alertText(alert), alert.level);
            }
          }
        } catch (error) {
          if (scan.signal.aborted) return;
          for (const {id} of pending) {
            results.set(id, {issue: error.message || 'Chưa đánh giá được số đo.', alerts: []});
          }
          nextScan = Date.now() + 15000;
          break;
        }
      }
    } finally {
      if (controller === scan) {
        controller = null;
        refresh();
      }
    }
  }

  document.addEventListener('ecosense:session', event => {
    enabled = event.detail?.authenticated === true;
    clearInterval(timer);
    if (enabled) {
      timer = setInterval(refresh, scanInterval);
      refresh();
    } else {
      clearAssessment();
    }
  });
  globalThis.EcoSenseLiveRisk = Object.freeze({refresh});
})();
