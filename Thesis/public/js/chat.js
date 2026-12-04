(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const panel = byId('pig-chat-panel'), launcher = byId('pig-chat-launcher');
  const messages = byId('pig-chat-messages'), input = byId('pig-chat-input');
  const imageInput = byId('pig-chat-image'), attachmentBox = byId('pig-chat-attachment');
  const uploadStatus = byId('pig-chat-upload-status');
  const history = [];
  let context = {}, controller = null, generation = 0, authenticated = false;
  let attachment = null, preparingImage = false, imageGeneration = 0;
  const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
  const imageQuestion = 'Bạn xem ảnh này giúp mình: có dấu hiệu bất thường nào và cần xử lý ra sao?';
  const fieldNames = {temperature_c: '°C', humidity_pct: '%RH', co2_ppm: 'ppm CO₂',
    age_days: 'ngày tuổi', weight_kg: 'kg', floor_wet: 'nền ướt', adverse_hours: 'giờ bất lợi'};
  const riskNames = {app: 'APP', ped: 'PED', ecoli: 'E. coli', heat_stress: 'Stress nhiệt'};
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function appendMessage(role, text, result = {}) {
    const card = element('article', `pig-chat-message ${role}`);
    card.append(element('small', 'pig-chat-tag', role === 'user' ? 'Bạn' : 'Trợ lý chuồng nuôi'));
    if (result.image) {
      const photo = element('img', 'pig-chat-sent-image');
      photo.src = `data:${result.image.mime_type};base64,${result.image.data}`;
      photo.alt = 'Ảnh lợn được gửi kèm câu hỏi';
      card.append(photo);
    }
    card.append(element('div', 'pig-chat-text', text));
    if (result.conditions_used) {
      const values = Object.entries(result.conditions_used).map(([key, value]) =>
        key === 'floor_wet' ? `Nền ${value ? 'ướt' : 'khô'}` : `${Number(value).toLocaleString('vi-VN', {maximumFractionDigits: 2})} ${fieldNames[key] || key}`);
      if (values.length) card.append(element('div', 'pig-chat-inputs', 'Thông số đã nhận: ' + values.join(' · ')));
    }
    if (result.telemetry?.timestamp) {
      card.append(element('div', 'pig-chat-note', 'Mẫu từ ' +
        [result.telemetry.device, result.telemetry.node].filter(Boolean).join(' / ') + ': ' + new Date(result.telemetry.timestamp).toLocaleString('vi-VN') +
        (result.telemetry.status === 'stale' ? ' — DỮ LIỆU CŨ' : '')));
    }
    if (result.prediction?.risks) {
      const grid = element('div', 'pig-chat-risk-grid');
      for (const risk of result.prediction.risks) {
        const box = element('div', `pig-chat-risk level-${[0, 1, 2].includes(risk.level) ? risk.level : 'unknown'}`);
        box.append(element('strong', '', riskNames[risk.key] || risk.key));
        const percent = risk.level !== null && typeof risk.risk_percent === 'number' &&
          Number.isFinite(risk.risk_percent) && risk.risk_percent >= 0 && risk.risk_percent <= 100 ? risk.risk_percent : null;
        if (percent !== null) {
          box.append(element('span', 'pig-chat-risk-label', 'Điểm nguy cơ môi trường'));
          box.append(element('span', 'pig-chat-risk-percent', `${percent.toLocaleString('vi-VN', {maximumFractionDigits: 1})}%`));
          const meter = element('meter', 'pig-chat-risk-meter');
          meter.min = 0; meter.max = 100; meter.value = percent;
          meter.setAttribute('aria-label', `${riskNames[risk.key] || risk.key}: ${percent}% điểm nguy cơ môi trường`);
          box.append(meter);
        } else box.append(element('span', '', risk.context_status === 'not_applicable' ? 'Không áp dụng cho nhóm lợn này' : 'Chưa đủ thông tin để tính %'));
        if (risk.recommendations?.length) {
          const care = element('div', 'pig-chat-care');
          care.append(element('b', '', 'Nên làm'));
          const steps = element('ul');
          for (const item of risk.recommendations) {
            if (item && typeof item.action === 'string') steps.append(element('li', '', item.action));
          }
          care.append(steps); box.append(care);
        }
        if (risk.rule_reference?.reasons?.length) {
          const details = element('details');
          details.append(element('summary', '', 'Cơ sở đánh giá'));
          details.append(element('p', '', risk.rule_reference.reasons.join(' ')));
          if (risk.model_rule_disagreement) details.append(element('p', '', 'Kết quả dự đoán khác ngưỡng tham chiếu.'));
          box.append(details);
        }
        grid.append(box);
      }
      card.append(grid);
      card.append(element('div', 'pig-chat-inputs', '% là tổng điểm mô hình cho các nhãn cảnh báo môi trường, chưa được hiệu chuẩn thành xác suất mắc bệnh.'));
    }
    messages.append(card);
    while (messages.children.length > 40) messages.firstElementChild.remove();
    messages.scrollTop = messages.scrollHeight;
    return card;
  }

  function welcome() {
    appendMessage('assistant', 'Bạn cứ hỏi tự nhiên, mình sẽ tự lấy thông số từ câu hỏi rồi phân tích nguy cơ.\nVí dụ: “Chuồng 33 độ, ẩm 86%, CO2 3200, lợn 60kg, nền khô, nóng 3 tiếng thì nguy cơ gì?”\nThiếu thông tin nào mình sẽ hỏi tiếp. Bạn cũng có thể hỏi kiến thức về bệnh hoặc bấm nút ảnh để gửi ảnh lợn và xem các dấu hiệu cần lưu ý.');
  }
  function clear() {
    generation++; controller?.abort(); controller = null; history.length = 0; context = {};
    input.value = '';
    imageGeneration++; preparingImage = false; setAttachment(null); setUploadStatus('');
    messages.replaceChildren(); setBusy(); welcome();
  }
  function setBusy() {
    const value = Boolean(controller) || preparingImage;
    byId('pig-chat-send').disabled = value;
    byId('pig-chat-attach').disabled = value;
    byId('pig-chat-attachment-remove').disabled = value;
    imageInput.disabled = value;
    panel.querySelectorAll('.pig-chat-actions button').forEach(button => {button.disabled = value;});
    byId('pig-chat-form').setAttribute('aria-busy', String(value));
  }
  function open() {
    if (!authenticated) return;
    panel.hidden = false; launcher.setAttribute('aria-expanded', 'true'); input.focus();
  }
  function close() {panel.hidden = true; launcher.setAttribute('aria-expanded', 'false'); launcher.focus();}

  function setUploadStatus(text, isError = false) {
    uploadStatus.textContent = text;
    uploadStatus.hidden = !text;
    uploadStatus.classList.toggle('error', isError);
  }
  function setAttachment(value) {
    attachment = value;
    const preview = byId('pig-chat-attachment-preview');
    attachmentBox.hidden = !value;
    imageInput.value = '';
    if (value) {
      preview.src = `data:${value.mime_type};base64,${value.data}`;
      byId('pig-chat-attachment-name').textContent = value.name;
    } else {
      preview.removeAttribute('src');
      byId('pig-chat-attachment-name').textContent = '';
    }
  }
  async function prepareImage(file) {
    if (!authenticated || controller || !file) return;
    const ticket = ++imageGeneration;
    const currentGeneration = generation;
    preparingImage = true; setBusy(); setUploadStatus('Đang chuẩn bị ảnh…');
    try {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Chọn ảnh JPG, PNG hoặc WebP nhé.');
      if (!file.size || file.size > 12 * 1024 * 1024) throw new Error('Ảnh gốc cần nhỏ hơn 12 MB. Bạn chọn ảnh nhẹ hơn nhé.');
      const objectURL = URL.createObjectURL(file);
      const photo = new Image();
      try {
        await new Promise((resolve, reject) => {
          photo.onload = resolve;
          photo.onerror = () => reject(new Error('Không đọc được ảnh. Bạn thử một ảnh khác nhé.'));
          photo.src = objectURL;
        });
        if (!photo.naturalWidth || !photo.naturalHeight || photo.naturalWidth * photo.naturalHeight > 40000000) {
          throw new Error('Ảnh quá lớn hoặc không đọc được kích thước. Bạn thu nhỏ ảnh rồi thử lại nhé.');
        }
        const scale = Math.min(1, 1600 / Math.max(photo.naturalWidth, photo.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(photo.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(photo.naturalHeight * scale));
        const drawing = canvas.getContext('2d');
        if (!drawing) throw new Error('Trình duyệt chưa xử lý được ảnh. Bạn thử tải lại trang nhé.');
        drawing.fillStyle = '#fff'; drawing.fillRect(0, 0, canvas.width, canvas.height);
        drawing.drawImage(photo, 0, 0, canvas.width, canvas.height);
        // Re-encode resized pixels rather than forwarding the original file/EXIF.
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .87));
        if (!blob || blob.size > MAX_UPLOAD_BYTES) throw new Error('Ảnh sau xử lý cần nhỏ hơn 4 MB. Bạn thu nhỏ ảnh rồi thử lại nhé.');
        const dataURL = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Chưa đọc được ảnh đã xử lý. Bạn thử lại nhé.'));
          reader.readAsDataURL(blob);
        });
        if (generation !== currentGeneration || ticket !== imageGeneration || !authenticated) return;
        const name = (file.name.replace(/\.[^.]+$/, '') || 'anh-lon').slice(0, 100) + '.jpg';
        setAttachment({data: dataURL.split(',')[1], mime_type: 'image/jpeg', name});
        setUploadStatus('Ảnh đã sẵn sàng. Bạn có thể mô tả thêm triệu chứng rồi nhấn Gửi.');
      } finally {photo.src = ''; URL.revokeObjectURL(objectURL);}
    } catch (error) {
      if (generation === currentGeneration && ticket === imageGeneration) setUploadStatus(error.message, true);
    } finally {
      if (generation === currentGeneration && ticket === imageGeneration) {preparingImage = false; setBusy();}
    }
  }

  async function send(message, options = {}) {
    const image = options.useAttachment === false ? null : attachment;
    if (!authenticated || controller || preparingImage || (!message.trim() && !image)) return;
    const currentGeneration = generation;
    message = message.trim() || imageQuestion;
    appendMessage('user', message, image ? {image} : {});
    input.value = '';
    if (image) {setAttachment(null); setUploadStatus('');}
    const pending = appendMessage('assistant', image ? 'Đang xem ảnh và các dấu hiệu quan sát được…' : 'Đang xử lý…');
    controller = new AbortController(); setBusy();
    try {
      const token = sessionStorage.getItem('tb_token');
      const response = await fetch('/api/chat', {method: 'POST', signal: controller.signal,
        headers: {'Content-Type': 'application/json', ...(token ? {'X-Authorization': `Bearer ${token}`} : {})},
        body: JSON.stringify({message, history: history.slice(-8), context: options.reset ? {} : context,
          ...(image ? {image} : {}),
          ...(options.conditions ? {conditions: options.conditions} : {}),
          ...(options.telemetry ? {telemetry: options.telemetry} : {})})});
      let result;
      try {result = await response.json();}
      catch {throw new Error(response.status === 413 ? 'Ảnh hoặc câu hỏi quá lớn. Bạn chọn ảnh nhỏ hơn nhé.' : 'Máy chủ chưa trả lời được; bạn thử lại nhé.');}
      if (generation !== currentGeneration) return;
      pending.remove();
      if (!response.ok) throw new Error(result.message || 'Chưa gửi được câu hỏi.');
      appendMessage('assistant', result.reply, result);
      context = result.context || {};
      // Only text enters history. Images remain in the visible, in-memory bubbles.
      history.push({role: 'user', content: message}, {role: 'assistant', content: result.reply});
      if (history.length > 8) history.splice(0, history.length - 8);
    } catch (error) {
      if (generation !== currentGeneration || error.name === 'AbortError') return;
      pending.remove(); appendMessage('error', error.message || 'Không kết nối được trợ lý.');
      if (image && !attachment) {setAttachment(image); setUploadStatus('Ảnh được giữ lại để bạn gửi lại.');}
      if (!input.value) input.value = message === imageQuestion ? '' : message;
    } finally {
      if (generation === currentGeneration) {controller = null; setBusy(); input.focus();}
    }
  }

  launcher.addEventListener('click', () => panel.hidden ? open() : close());
  byId('pig-chat-close').addEventListener('click', close);
  byId('pig-chat-clear').addEventListener('click', clear);
  byId('pig-chat-attach').addEventListener('click', () => imageInput.click());
  imageInput.addEventListener('change', () => {const file = imageInput.files[0]; imageInput.value = ''; prepareImage(file);});
  byId('pig-chat-attachment-remove').addEventListener('click', () => {imageGeneration++; setAttachment(null); setUploadStatus('');});
  panel.addEventListener('keydown', event => {if (event.key === 'Escape') close();});
  byId('pig-chat-form').addEventListener('submit', event => {event.preventDefault(); send(input.value.trim());});
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {event.preventDefault(); send(input.value.trim());}
  });
  panel.querySelectorAll('[data-chat-example]').forEach(button => button.addEventListener('click', () => {
    send(button.dataset.chatExample === 'knowledge' ? 'PED là gì và phòng bệnh như thế nào?' :
      'Ví dụ giả định: nhiệt độ 33°C, độ ẩm 86%, CO₂ 3200 ppm, lợn 100 ngày, nặng 60 kg, nền khô, kéo dài 3 giờ. Nguy cơ gì?', {reset: true, useAttachment: false});
  }));
  byId('pig-chat-snapshot').addEventListener('click', () => {
    const snapshot = globalThis.EcoSenseDashboard?.getSnapshot();
    if (!snapshot || ['temperature_c', 'humidity_pct', 'co2_ppm'].some(key => !Number.isFinite(snapshot.conditions[key]))) {
      appendMessage('assistant', 'Chưa đủ ba số đo của node đang xem. Bạn chọn thiết bị/node có dữ liệu hoặc nhập điều kiện thủ công nhé.'); return;
    }
    send('Phân tích nguy cơ theo số đo cảm biến mình đang xem.', {conditions: snapshot.conditions, telemetry: snapshot.telemetry, reset: true, useAttachment: false});
  });
  document.addEventListener('ecosense:session', event => {
    authenticated = event.detail?.authenticated === true;
    launcher.hidden = !authenticated;
    if (!authenticated) {
      panel.hidden = true; launcher.setAttribute('aria-expanded', 'false'); clear();
    }
  });
  welcome();
})();
