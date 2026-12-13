// ==========================================================================
// STATE MANAGEMENT & CONFIGURATION
// ==========================================================================
const state = {
  token: sessionStorage.getItem('tb_token') || null,
  refreshToken: sessionStorage.getItem('tb_refresh_token') || null,
  devices: [],
  selectedDeviceId: null,
  selectedDeviceName: '',
  alertHistory: [],
  deviceFeeds: new Map(),
  sampleStream: null,
  timelineEnd: null,
  replayedKeys: new Set(),
  emailAlertAttempts: new Set(),
  deviceSelection: 0,
  
  // Dynamic nodes detected on the device
  nodes: {}, // { nodeId: { id, name, keys: { ... } } }
  selectedNodeId: null,

  // Historical data cache per node
  telemetryHistory: {
    // nodeId: { temperature: [], ... }
  },
  
  // Active alarm states per node to prevent duplicate buzzer/log firing
  activeAlarms: {
    // nodeId: { temperature: false, ... }
  },

  // Latest telemetry values per node for the overview cards
  latestNodeValues: {
    // nodeId: { temperature, humidity, co2, aqi, tvoc }
  },
  latestNodeTimestamps: {} // Last processed live sample per node/metric.
};

const barnNames = ['P1', 'P2'];
const alertHistoryKey = 'ecosense.alertHistory';
const alertHistoryLimit = 200;
const emailSettingsKey = 'ecosense.emailAlerts';
const liveReadingMaxAgeMs = 60 * 1000;
let emailSettings = {enabled: false, to: ''};

// Alarm Threshold Limits (Default values)
const thresholds = {
  temperature: { min: 15.0, max: 35.0 },
  humidity: { min: 30, max: 80 },
  co2: { max: 1000 },
  aqi: { max: 100 },
  tvoc: { max: 3.0 },
  soundEnabled: true
};

// ==========================================================================
// INITIALIZATION & EVENT LISTENERS
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

function initApp() {
  setupTabs();
  setupChartControls();
  setupClock();
  setupForms();
  setupSettingsUI();
  setupThemeToggle();
  
  // Check if already authenticated
  if (state.token) {
    restoreAlertHistory();
    showPage('dashboard-container');
    renderChart();
    loadDevices();
  } else {
    showPage('login-container');
  }
}

// Sidebar and page routing
function showPage(pageId) {
  document.querySelectorAll('.page-container').forEach(p => p.classList.remove('active'));
  document.getElementById(pageId).classList.add('active');
  document.dispatchEvent(new CustomEvent('ecosense:session', {
    detail: {authenticated: pageId === 'dashboard-container' && Boolean(state.token)}
  }));
}

function setupTabs() {
  document.querySelectorAll('.menu-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const tabId = item.getAttribute('data-tab');
      
      document.querySelectorAll('.menu-item').forEach(i => i.classList.remove('active'));
      item.classList.add('active');
      
      document.querySelectorAll('.tab-content').forEach(tab => tab.classList.remove('active'));
      document.getElementById(`tab-${tabId}`).classList.add('active');
    });
  });
}

function setupClock() {
  const clockEl = document.getElementById('time-display');
  setInterval(() => {
    const now = new Date();
    clockEl.textContent = now.toTimeString().split(' ')[0];
  }, 1000);
}

// ==========================================================================
// LOGIN & LOGOUT FLOWS
// ==========================================================================
function setupForms() {
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const loginBtn = document.getElementById('login-submit-btn');

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.textContent = '';
    loginBtn.disabled = true;
    loginBtn.querySelector('span').textContent = 'Connecting...';

    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;

    try {
      const response = await fetch('/proxy/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Login failed. Please check credentials.');
      }

      // Save token in memory & session storage
      state.token = data.token;
      state.refreshToken = data.refreshToken;
      sessionStorage.setItem('tb_token', data.token);
      sessionStorage.setItem('tb_refresh_token', data.refreshToken);

      document.getElementById('user-display').textContent = username.split('@')[0];

      // Switch to dashboard
      showPage('dashboard-container');
      renderChart();
      loadDevices();

    } catch (err) {
      console.error(err);
      loginError.textContent = err.message;
    } finally {
      loginBtn.disabled = false;
      loginBtn.querySelector('span').textContent = 'Sign In to Dashboard';
    }
  });

  // Logout Trigger
  document.getElementById('logout-btn').addEventListener('click', () => {
    logout();
  });

  // Bind once, before either login or a restored session loads the devices.
  document.getElementById('device-select').addEventListener('change', (e) => {
    if (e.target.value) onDeviceSelected(e.target.value);
  });

  // Node Selection Triggers
  const sidebarNodeSelect = document.getElementById('node-select');
  if (sidebarNodeSelect) {
    sidebarNodeSelect.addEventListener('change', (e) => {
      selectNode(e.target.value);
    });
  }

  const headerNodeSelect = document.getElementById('header-node-select');
  if (headerNodeSelect) {
    headerNodeSelect.addEventListener('change', (e) => {
      selectNode(e.target.value);
    });
  }
}

function logout() {
  // Clear local memory
  state.token = null;
  state.refreshToken = null;
  state.devices = [];
  state.selectedDeviceId = null;
  state.deviceSelection++;
  sessionStorage.removeItem('tb_token');
  sessionStorage.removeItem('tb_refresh_token');
  sessionStorage.removeItem(alertHistoryKey);
  state.alertHistory = [];
  renderAlertHistory();
  clearDashboardLog();
  
  // Close active connections
  disconnectTelemetry();
  
  // Clean UI
  const select = document.getElementById('device-select');
  select.innerHTML = '<option value="" disabled selected>Select a device</option>';
  resetDashboardData();

  showPage('login-container');
  document.dispatchEvent(new Event('ecosense:logout'));
}

// ==========================================================================
// THRESHOLDS & ALARM SETTINGS
// ==========================================================================
function setupSettingsUI() {
  const form = document.getElementById('settings-form');
  const resetBtn = document.getElementById('reset-settings-btn');
  const emailEnabled = document.getElementById('settings-email-enabled');
  const emailTo = document.getElementById('settings-email-to');
  const emailTest = document.getElementById('settings-email-test');
  const emailStatus = document.getElementById('settings-email-status');

  try {
    const saved = JSON.parse(localStorage.getItem(emailSettingsKey));
    if (typeof saved?.to === 'string') {
      emailTo.value = saved.to;
      emailSettings = {enabled: saved.enabled === true && !!emailTo.value && emailTo.validity.valid, to: emailTo.value};
    }
  } catch {
    // Keep the defaults if browser storage is unavailable or invalid.
  }
  emailEnabled.checked = emailSettings.enabled;
  emailTo.required = emailEnabled.checked;

  emailEnabled.addEventListener('change', () => {
    emailTo.required = emailEnabled.checked;
  });
  emailTest.addEventListener('click', async () => {
    const to = emailTo.value.trim();
    if (!to || !emailTo.reportValidity()) {
      emailStatus.textContent = 'Nhập địa chỉ email nhận hợp lệ.';
      emailTo.focus();
      return;
    }

    emailTest.disabled = true;
    emailStatus.textContent = 'Đang gửi email thử…';
    try {
      await sendNotificationEmail(to);
      emailStatus.textContent = emailSettings.enabled && emailSettings.to === to
        ? 'Đã gửi email thử.'
        : 'Đã gửi email thử. Bật gửi email cảnh báo rồi lưu cài đặt.';
    } catch (error) {
      emailStatus.textContent = error.message;
    } finally {
      emailTest.disabled = false;
    }
  });
  
  // Load current thresholds into inputs
  document.getElementById('threshold-temp-min').value = thresholds.temperature.min;
  document.getElementById('threshold-temp-max').value = thresholds.temperature.max;
  document.getElementById('threshold-humi-min').value = thresholds.humidity.min;
  document.getElementById('threshold-humi-max').value = thresholds.humidity.max;
  document.getElementById('threshold-co2-max').value = thresholds.co2.max;
  document.getElementById('threshold-aqi-max').value = thresholds.aqi.max;
  document.getElementById('threshold-tvoc-max').value = thresholds.tvoc.max;
  document.getElementById('settings-sound-alarm').checked = thresholds.soundEnabled;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    
    thresholds.temperature.min = parseFloat(document.getElementById('threshold-temp-min').value);
    thresholds.temperature.max = parseFloat(document.getElementById('threshold-temp-max').value);
    thresholds.humidity.min = parseInt(document.getElementById('threshold-humi-min').value);
    thresholds.humidity.max = parseInt(document.getElementById('threshold-humi-max').value);
    thresholds.co2.max = parseInt(document.getElementById('threshold-co2-max').value);
    thresholds.aqi.max = parseInt(document.getElementById('threshold-aqi-max').value);
    thresholds.tvoc.max = parseFloat(document.getElementById('threshold-tvoc-max').value);
    thresholds.soundEnabled = document.getElementById('settings-sound-alarm').checked;
    emailSettings = {enabled: emailEnabled.checked, to: emailTo.value.trim()};
    try {
      localStorage.setItem(emailSettingsKey, JSON.stringify(emailSettings));
    } catch {
      // The settings still apply while this page is open.
    }

    // Update UI hints
    updateThresholdHints();
    
    // Rerun validation on current values
    revalidateAllMetrics();

    addLogEntry('System Settings', 'Safety thresholds updated successfully.', 'info');
    
    // Switch back to dashboard view
    document.querySelector('.menu-item[data-tab="dashboard"]').click();
  });

  resetBtn.addEventListener('click', () => {
    document.getElementById('threshold-temp-min').value = 15.0;
    document.getElementById('threshold-temp-max').value = 35.0;
    document.getElementById('threshold-humi-min').value = 30;
    document.getElementById('threshold-humi-max').value = 80;
    document.getElementById('threshold-co2-max').value = 1000;
    document.getElementById('threshold-aqi-max').value = 100;
    document.getElementById('threshold-tvoc-max').value = 3.0;
    document.getElementById('settings-sound-alarm').checked = true;
    emailEnabled.checked = false;
    emailTo.required = false;
    emailTo.value = '';
    emailStatus.textContent = '';
  });

  updateThresholdHints();
}

async function sendNotificationEmail(to, alert) {
  const response = await fetch('/api/notifications/email', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Authorization': `Bearer ${state.token}`},
    body: JSON.stringify({to, alert}),
  }).catch(() => { throw new Error('Không kết nối được máy chủ gửi email.'); });

  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.message || 'Chưa gửi được email.');
  }
}

function notifyAlertEmail(emailAlertKey, alert) {
  if (!emailSettings.enabled || !emailSettings.to || !state.token || state.emailAlertAttempts.has(emailAlertKey)) return;
  if (!Number.isFinite(alert.timestamp) || Math.abs(Date.now() - alert.timestamp) > liveReadingMaxAgeMs) return;

  state.emailAlertAttempts.add(emailAlertKey);
  const token = state.token;
  const alertLabel = alert.kind === 'model' ? 'Mô hình' : chartMetrics[alert.metric]?.label;
  const location = `${alert.device} · ${alert.node} · ${alertLabel}`;
  void sendNotificationEmail(emailSettings.to, alert).then(() => {
    if (state.token === token) addLogEntry('Đã gửi email cảnh báo', location, 'success');
  }).catch(error => {
    if (state.token === token) addLogEntry('Lỗi gửi email cảnh báo', `${location} · ${error.message}`, 'warning');
  });
}

function updateThresholdHints() {
  document.getElementById('threshold-hint-temp').textContent = `Limit: ${thresholds.temperature.min}-${thresholds.temperature.max}°C`;
  document.getElementById('threshold-hint-humi').textContent = `Limit: ${thresholds.humidity.min}-${thresholds.humidity.max}%`;
  document.getElementById('threshold-hint-co2').textContent = `Limit: ${thresholds.co2.max} ppm`;
  document.getElementById('threshold-hint-aqi').textContent = `Limit: ${thresholds.aqi.max} AQI`;
  document.getElementById('threshold-hint-tvoc').textContent = `Limit: ${thresholds.tvoc.max} mg/m³`;
}

// ==========================================================================
// DEVICES LOADING
// ==========================================================================
function isAlertDemo() {
  return Boolean(globalThis.location && new URLSearchParams(globalThis.location.search).get('demo') === 'alerts');
}

async function loadDevices() {
  const select = document.getElementById('device-select');
  const token = state.token;
  let realDevices = [];

  try {
    const response = isAlertDemo() ? null : await fetch('/proxy/api/tenant/devices?pageSize=100&page=0', {
      headers: {
        'X-Authorization': `Bearer ${token}`
      },
      signal: AbortSignal.timeout(6000),
    });

    if (state.token !== token) return;
    if (response?.status === 401) {
      // Token expired
      logout();
      return;
    }

    if (response) {
      const data = await response.json();
      if (state.token !== token) return;
      if (!response.ok) throw new Error(data.message || 'Failed to retrieve devices.');
      if (Array.isArray(data.data)) realDevices = data.data;
    }
  } catch (err) {
    console.warn('ThingsBoard device list unavailable:', err);
  }

  if (state.token !== token) return;
  state.devices = barnNames.map(name => {
    const realId = realDevices.find(device =>
      device.name?.replace(/[\s_-]/g, '').toUpperCase().replace(/^PI/, 'P') === name)?.id?.id;
    return {name, id: {id: realId || `sample-${name}`}, realId};
  });
  select.innerHTML = '';
  for (const device of state.devices) {
    const option = document.createElement('option');
    option.value = device.id.id;
    option.textContent = device.name;
    select.appendChild(option);
  }
  select.value = state.devices[0].id.id;
  await onDeviceSelected(select.value);
}

function onDeviceSelected(deviceId) {
  if (state.selectedDeviceId === deviceId || !state.devices.some(device => device.id.id === deviceId)) return;
  const starting = state.deviceFeeds.size === 0;
  if (starting) {
    for (const device of state.devices) {
      const telemetry = {};
      initializeTelemetryNodes(buildDeviceNodes([]), telemetry);
      state.deviceFeeds.set(device.id.id, {id: device.id.id, device, telemetry});
    }
  }
  const feed = state.deviceFeeds.get(deviceId);
  if (!feed) return;
  state.deviceSelection++;
  state.selectedDeviceId = deviceId;
  state.selectedDeviceName = feed.device.name;
  Object.assign(state, feed.telemetry);
  
  document.getElementById('current-device-display').textContent = isAlertDemo()
    ? `Demo email · ${state.selectedDeviceName}`
    : `Monitoring: ${state.selectedDeviceName}`;
  addLogEntry('System Connection', `Switched monitoring to device: ${state.selectedDeviceName}`, 'info');

  renderNodeOverviewCards();
  selectNode(state.selectedNodeId);
  revalidateAllMetrics();
  renderChart();
  updateConnectionStatus();

  if (starting) {
    connectSampleTelemetry();
    for (const deviceFeed of state.deviceFeeds.values()) {
      if (deviceFeed.device.realId) void connectTelemetry(deviceFeed);
    }
  }
}

function initializeTelemetryNodes(nodes, telemetry = state) {
  Object.assign(telemetry, {
    nodes,
    selectedNodeId: Object.keys(nodes)[0],
    telemetryHistory: {},
    activeAlarms: {},
    latestNodeValues: {},
    latestNodeTimestamps: {},
    replayedKeys: new Set(),
    emailAlertAttempts: new Set(),
  });
  for (const [nodeId, node] of Object.entries(nodes)) {
    const metrics = Object.keys(node.keys);
    telemetry.telemetryHistory[nodeId] = Object.fromEntries(metrics.map(metric => [metric, []]));
    telemetry.activeAlarms[nodeId] = Object.fromEntries(metrics.map(metric => [metric, false]));
    telemetry.latestNodeValues[nodeId] = Object.fromEntries(metrics.map(metric => [metric, null]));
  }
}

function nodeMetricKeys(number) {
  return {temperature: `temp-${number}`, humidity: `humi-${number}`, co2: `co2-${number}`, aqi: `aqi-${number}`, tvoc: `tvoc-${number}`};
}

function buildDeviceNodes(keys) {
  const nodes = {};
  for (let number = 1; number <= 5; number++) {
    const id = `node${number}`;
    const sampleKeys = nodeMetricKeys(number);
    nodes[id] = {id, name: `Node ${number}`, sampleKeys, keys: {...sampleKeys}};
  }
  const aliases = {temperature: 'temperature', temp: 'temperature', t: 'temperature',
    humidity: 'humidity', humi: 'humidity', h: 'humidity', co2: 'co2', aqi: 'aqi', tvoc: 'tvoc'};
  const metric = Object.keys(aliases).join('|');
  const prefix = new RegExp(`^(?:node_?|n|pi?)([1-5])[_-]?(${metric})$`, 'i');
  const suffix = new RegExp(`^(${metric})[_-]?(?:node_?|n|pi?)?([1-5])$`, 'i');
  for (const key of keys) {
    const prefixed = key.match(prefix);
    const suffixed = key.match(suffix);
    if (prefixed) nodes[`node${prefixed[1]}`].keys[aliases[prefixed[2].toLowerCase()]] = key;
    else if (suffixed) nodes[`node${suffixed[2]}`].keys[aliases[suffixed[1].toLowerCase()]] = key;
    else {
      const standard = aliases[key.toLowerCase()];
      if (Object.hasOwn(aliases, key.toLowerCase()) && !keys.includes(nodes.node1.keys[standard])) {
        nodes.node1.keys[standard] = key;
      }
    }
  }
  return nodes;
}

function connectSampleTelemetry() {
  const stream = new EventSource('/api/telemetry/simulated');
  state.sampleStream = stream;

  stream.onmessage = event => {
    if (state.sampleStream !== stream) return;
    const packet = JSON.parse(event.data);
    const ts = packet['temp-1']?.[0]?.[0];
    const timelineChanged = Number.isFinite(ts) && ts > (state.timelineEnd ?? 0);
    if (timelineChanged) state.timelineEnd = ts;
    for (const feed of state.deviceFeeds.values()) {
      processRealtimeData(packet, true, false, feed.telemetry, timelineChanged);
    }
    updateConnectionStatus();
  };

  function finish() {
    if (state.sampleStream !== stream) return;
    stream.close();
    state.sampleStream = null;
    updateConnectionStatus();
  }
  stream.addEventListener('replay-end', finish);
  stream.addEventListener('replay-error', finish);
  stream.onerror = () => {
    if (state.sampleStream === stream) updateConnectionStatus();
  };
}

async function detectDeviceKeys(deviceId) {
  try {
    const response = await fetch(`/proxy/api/plugins/telemetry/DEVICE/${deviceId}/keys/timeseries`, {
      headers: {'X-Authorization': `Bearer ${state.token}`},
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('Failed to fetch keys');
    const keys = await response.json();
    return Array.isArray(keys) ? keys : [];
  } catch (err) {
    console.warn('ThingsBoard keys unavailable:', err);
    return [];
  }
}

function selectNode(nodeId) {
  if (!state.nodes[nodeId]) return;
  state.selectedNodeId = nodeId;
  const feed = state.deviceFeeds.get(state.selectedDeviceId);
  if (feed) feed.telemetry.selectedNodeId = nodeId;

  // Update node dropdown selections
  const sidebarNodeSelect = document.getElementById('node-select');
  const headerNodeSelect = document.getElementById('header-node-select');
  if (sidebarNodeSelect && sidebarNodeSelect.value !== nodeId) sidebarNodeSelect.value = nodeId;
  if (headerNodeSelect && headerNodeSelect.value !== nodeId) headerNodeSelect.value = nodeId;
  
  // Update overview cards active class
  document.querySelectorAll('.node-overview-card').forEach(card => {
    card.classList.remove('active');
    if (card.getAttribute('data-node-id') === nodeId) {
      card.classList.add('active');
    }
  });
  
  // Update detailed metrics cards with current node values
  const values = state.latestNodeValues[nodeId] || {};
  ['temperature', 'humidity', 'co2', 'aqi', 'tvoc'].forEach(metric => {
    const val = values[metric];
    const shortKey = metric === 'temperature' ? 'temp' : metric === 'humidity' ? 'humi' : metric;
    
    if (val !== undefined && val !== null) {
      updateUICard(metric, val);
      
      // Validate limits for warning class
      const card = document.getElementById(`card-${metric}`);
      const statusEl = document.getElementById(`status-${shortKey}`);
      const limits = thresholds[metric];
      let breached = false;
      if (limits.max !== undefined && val > limits.max) breached = true;
      if (limits.min !== undefined && val < limits.min) breached = true;
      
      if (breached) {
        if (card) card.classList.add('warning-state');
        if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Warning`;
      } else {
        if (card) card.classList.remove('warning-state');
        if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> Within limit`;
      }
    } else {
      // Reset values if no telemetry received yet
      const valEl = document.getElementById(`val-${shortKey}`);
      const gaugeEl = document.getElementById(`gauge-${shortKey}`);
      
      if (valEl) valEl.textContent = '--';
      if (gaugeEl) gaugeEl.style.width = '0%';
      
      const card = document.getElementById(`card-${metric}`);
      const statusEl = document.getElementById(`status-${shortKey}`);
      if (card) {
        card.classList.remove('warning-state');
        card.title = '';
      }
      if (statusEl) {
        statusEl.innerHTML = '<i class="fa-solid fa-clock"></i> Waiting for data';
        statusEl.className = 'status-badge-inline';
      }
    }
  });

  globalThis.EcoSenseLiveRisk?.refresh();
}

function renderNodeOverviewCards() {
  const container = document.getElementById('nodes-overview-container');
  if (!container) return;
  
  container.innerHTML = '';
  
  // Sort node IDs numerically so Node 1, Node 2, ... are in order
  const nodeIds = Object.keys(state.nodes).sort((a, b) => {
    const numA = parseInt(a.replace(/[^0-9]/g, '')) || 0;
    const numB = parseInt(b.replace(/[^0-9]/g, '')) || 0;
    return numA - numB;
  });

  nodeIds.forEach(nodeId => {
    const node = state.nodes[nodeId];
    const card = document.createElement('div');
    card.className = `node-overview-card ${nodeId === state.selectedNodeId ? 'active' : ''}`;
    card.setAttribute('data-node-id', nodeId);
    
    card.addEventListener('click', () => {
      selectNode(nodeId);
    });
    
    container.appendChild(card);
    updateNodeOverviewCardUI(nodeId);
  });

  updateNodeSelectDropdown();
}

function updateNodeSelectDropdown() {
  const sidebarSelect = document.getElementById('node-select');
  const headerSelect = document.getElementById('header-node-select');
  const selects = [sidebarSelect, headerSelect].filter(Boolean);

  if (selects.length === 0) return;

  const nodeIds = Object.keys(state.nodes).sort((a, b) => {
    const numA = parseInt(a.replace(/[^0-9]/g, '')) || 0;
    const numB = parseInt(b.replace(/[^0-9]/g, '')) || 0;
    return numA - numB;
  });

  selects.forEach(select => {
    select.innerHTML = '';
    nodeIds.forEach(nodeId => {
      const node = state.nodes[nodeId];
      const option = document.createElement('option');
      option.value = nodeId;
      option.textContent = node.name;
      if (nodeId === state.selectedNodeId) {
        option.selected = true;
      }
      select.appendChild(option);
    });
    if (state.selectedNodeId) {
      select.value = state.selectedNodeId;
    }
  });
}

function updateNodeOverviewCardUI(nodeId) {
  const card = document.querySelector(`.node-overview-card[data-node-id="${nodeId}"]`);
  if (!card) return;
  
  const node = state.nodes[nodeId];
  const values = state.latestNodeValues[nodeId] || {};
  
  const tempVal = values.temperature !== undefined && values.temperature !== null ? `${formatValue('temperature', values.temperature)}°C` : '--';
  const humiVal = values.humidity !== undefined && values.humidity !== null ? `${formatValue('humidity', values.humidity)}%` : '--';
  
  // Check if any metric of this node is in warning state
  let isWarning = false;
  if (state.activeAlarms[nodeId]) {
    isWarning = Object.values(state.activeAlarms[nodeId]).some(alarm => alarm === true);
  }

  const signature = JSON.stringify([node.name, tempVal, humiVal, isWarning]);
  if (card.dataset.renderSignature === signature) return;
  card.dataset.renderSignature = signature;
  
  card.innerHTML = `
    <div class="node-card-header">
      <span class="node-card-name">${node.name}</span>
      <span class="node-card-status ${isWarning ? 'warning' : ''}"></span>
    </div>
    <div class="node-card-body">
      <span class="node-card-metric temp"><i class="fa-solid fa-temperature-half"></i> ${tempVal}</span>
      <span class="node-card-metric humi"><i class="fa-solid fa-droplet"></i> ${humiVal}</span>
    </div>
  `;
}

function validateThresholdForNode(nodeId, key, val) {
  const shortKey = key === 'temperature' ? 'temp' : key === 'humidity' ? 'humi' : key;
  const selected = nodeId === state.selectedNodeId;
  const card = selected && document.getElementById(`card-${key}`);
  const statusEl = selected && document.getElementById(`status-${shortKey}`);
  
  let violation;
  let breachMsg = '';
  
  const limits = thresholds[key];
  const nodeLabel = `${state.selectedDeviceName} · ${state.nodes[nodeId]?.name || nodeId}`;
  const emailAlertKey = `${nodeId}:${key}`;
  
  if (limits.max !== undefined && val > limits.max) {
    violation = {direction: 'above', limit: limits.max};
    breachMsg = `exceeded maximum safety limit of ${limits.max} (Current: ${formatValue(key, val)})`;
  } else if (limits.min !== undefined && val < limits.min) {
    violation = {direction: 'below', limit: limits.min};
    breachMsg = `dropped below minimum safety limit of ${limits.min} (Current: ${formatValue(key, val)})`;
  }

  if (violation) {
    if (card) card.classList.add('warning-state');
    if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Warning`;
    
    // Log and play sound if this is a newly triggered state for this node
    if (!state.activeAlarms[nodeId][key]) {
      state.activeAlarms[nodeId][key] = true;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      addLogEntry(`${nodeLabel} - ${displayKeyName} Alert`, `${displayKeyName} ${breachMsg}`, 'danger');
      playBuzzer();
      
      // Update node overview card to show warning dot immediately
      updateNodeOverviewCardUI(nodeId);
    }

    notifyAlertEmail(emailAlertKey, {
      device: state.selectedDeviceName,
      node: state.nodes[nodeId]?.name || nodeId,
      metric: key,
      value: val,
      ...violation,
      timestamp: state.latestNodeTimestamps[nodeId]?.[key],
      replayed: isReplayMetric(nodeId, key),
    });
  } else {
    state.emailAlertAttempts.delete(emailAlertKey);
    if (card) card.classList.remove('warning-state');
    if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> Within limit`;
    
    if (state.activeAlarms[nodeId][key]) {
      state.activeAlarms[nodeId][key] = false;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      addLogEntry(`${nodeLabel} - ${displayKeyName} Restored`, `${displayKeyName} has returned within safe limits.`, 'success');
      
      // Update node overview card to remove warning dot immediately
      updateNodeOverviewCardUI(nodeId);
    }
  }
}

function resetDashboardData() {
  state.activeAlarms = {};
  state.telemetryHistory = {};
  state.latestNodeValues = {};
  state.latestNodeTimestamps = {};
  state.replayedKeys.clear();
  state.emailAlertAttempts.clear();
  state.nodes = {};
  state.selectedNodeId = null;

  // Reset UI Cards values
  document.querySelectorAll('.metric-card').forEach(card => {
    card.classList.remove('warning-state');
    card.title = '';
  });
  
  ['temp', 'humi', 'co2', 'aqi', 'tvoc'].forEach(k => {
    const valEl = document.getElementById(`val-${k}`);
    const gaugeEl = document.getElementById(`gauge-${k}`);
    
    if (valEl) valEl.textContent = '--';
    if (gaugeEl) gaugeEl.style.width = '0%';
    
    const statusEl = document.getElementById(`status-${k}`);
    if (statusEl) {
      statusEl.innerHTML = '<i class="fa-solid fa-clock"></i> Waiting for data';
      statusEl.className = 'status-badge-inline';
    }
  });

  const overviewContainer = document.getElementById('nodes-overview-container');
  if (overviewContainer) overviewContainer.innerHTML = '';
  if (chartInstance) renderChart();
  globalThis.EcoSenseLiveRisk?.refresh();
}

// ==========================================================================
// TELEMETRY REAL-TIME CONNECTIONS (WEBSOCKET + POLLING FALLBACK)
// ==========================================================================
function isTrackedFeed(feed) {
  return state.deviceFeeds.get(feed.id) === feed;
}

async function connectTelemetry(feed) {
  const keys = await detectDeviceKeys(feed.device.realId);
  if (!isTrackedFeed(feed)) return;
  for (const [nodeId, node] of Object.entries(buildDeviceNodes(keys))) {
    feed.telemetry.nodes[nodeId].keys = node.keys;
  }

  await pollTelemetry(feed, true);
  if (!isTrackedFeed(feed)) return;
  feed.pollInterval = setInterval(() => void pollTelemetry(feed), 5000);
  connectWebSocket(feed);
}

function disconnectTelemetry() {
  const feeds = [...state.deviceFeeds.values()];
  state.deviceFeeds.clear();
  state.timelineEnd = null;
  state.sampleStream?.close();
  state.sampleStream = null;
  for (const feed of feeds) {
    clearInterval(feed.pollInterval);
    feed.webSocket?.close();
  }
  updateConnectionStatus();
}

function updateConnectionStatus() {
  const statusEl = document.getElementById('connection-status');
  if (!statusEl) return;
  const feed = state.deviceFeeds.get(state.selectedDeviceId);
  const connected = feed?.pollConnected || feed?.socketConnected || state.sampleStream?.readyState === EventSource.OPEN;
  const className = connected ? 'status-badge connected' : 'status-badge disconnected';
  if (statusEl.className !== className) {
    statusEl.className = className;
    statusEl.querySelector('.status-text').textContent = connected ? 'Auto Sync (5s)' : 'Disconnected';
  }
}

function connectWebSocket(feed) {
  try {
    const ws = new WebSocket('wss://thingsboard.cloud/api/ws');
    feed.webSocket = ws;
    ws.onopen = () => {
      if (!isTrackedFeed(feed)) return;
      ws.send(JSON.stringify({authCmd: {cmdId: 0, token: state.token}}));
    };
    ws.onmessage = event => {
      if (!isTrackedFeed(feed)) return;
      const msg = JSON.parse(event.data);
      if (msg.subscriptionId === undefined && msg.errorCode === 0) {
        ws.send(JSON.stringify({tsSubCmds: [{
          entityType: 'DEVICE',
          entityId: feed.device.realId,
          cmdId: 1,
          scope: 'LATEST_TELEMETRY',
        }]}));
        feed.socketConnected = true;
        updateConnectionStatus();
      } else if (msg.data) {
        processRealtimeData(msg.data, false, false, feed.telemetry);
      }
    };
    ws.onclose = ws.onerror = () => {
      if (!isTrackedFeed(feed)) return;
      feed.socketConnected = false;
      updateConnectionStatus();
    };
  } catch (error) {
    console.warn('Using ThingsBoard HTTP polling:', error);
  }
}

async function pollTelemetry(feed, includeHistory = false) {
  const keys = Object.values(feed.telemetry.nodes).flatMap(node => Object.values(node.keys));
  const query = new URLSearchParams({keys: keys.join(','), limit: includeHistory ? 200 : 1});
  if (includeHistory) {
    const now = Date.now();
    query.set('startTs', now - 2 * 60 * 60 * 1000);
    query.set('endTs', now);
    query.set('agg', 'NONE');
    query.set('orderBy', 'DESC');
  }

  try {
    const response = await fetch(`/proxy/api/plugins/telemetry/DEVICE/${feed.device.realId}/values/timeseries?${query}`, {
      headers: {'X-Authorization': `Bearer ${state.token}`},
      signal: AbortSignal.timeout(4500),
    });
    if (!isTrackedFeed(feed)) return;
    if (response.status === 401) {
      logout();
      return;
    }
    if (!response.ok) throw new Error('Failed to load ThingsBoard telemetry');
    const data = await response.json();
    if (!isTrackedFeed(feed)) return;

    feed.pollConnected = true;
    processRealtimeData(data, false, includeHistory, feed.telemetry);
    updateConnectionStatus();
  } catch (error) {
    if (!isTrackedFeed(feed)) return;
    feed.pollConnected = false;
    console.warn('Telemetry polling error:', error);
    updateConnectionStatus();
  }
}

// ==========================================================================
// DATA PROCESSOR & VALIDATORS
// ==========================================================================
function replayMetricKey(nodeId, metric, telemetry = state) {
  const node = telemetry.nodes[nodeId];
  return node?.sampleKeys?.[metric] ?? node?.keys[metric];
}

function isReplayMetric(nodeId, metric, telemetry = state) {
  return telemetry.replayedKeys.has(replayMetricKey(nodeId, metric, telemetry));
}

function parseReading(point) {
  const [timestamp, value] = Array.isArray(point) ? point : [point?.ts, point?.value];
  const x = parseInt(timestamp, 10);
  const y = parseFloat(value);
  return Number.isFinite(x) && Number.isFinite(y) ? {x, y} : null;
}

function processRealtimeData(data, fromSample = false, includeHistory = false, telemetry = state, timelineChanged = false) {
  const now = Date.now();
  const visible = telemetry === state || telemetry === state.deviceFeeds?.get(state.selectedDeviceId)?.telemetry;
  let chartUpdateRequired = timelineChanged;
  let environmentUpdated = false;

  Object.keys(telemetry.nodes).forEach(nodeId => {
    const node = telemetry.nodes[nodeId];
    const keys = fromSample ? node.sampleKeys : node.keys;
    const timestamps = telemetry.latestNodeTimestamps[nodeId] ||= {};
    let nodeCardUpdated = false;

    Object.keys(node.keys).forEach(standardMetric => {
      const points = data?.[keys?.[standardMetric]];
      if (!Array.isArray(points) || !points.length) return;
      const readings = includeHistory
        ? points.map(parseReading).filter(Boolean).sort((a, b) => a.x - b.x)
        : [parseReading(points.at(-1))];
      const latest = readings.at(-1);
      if (!latest) return;

      const lastTimestamp = timestamps[standardMetric];
      const wasReplay = isReplayMetric(nodeId, standardMetric, telemetry);
      if (fromSample && !wasReplay && now - lastTimestamp <= liveReadingMaxAgeMs) return;
      if (!fromSample && Math.abs(now - latest.x) > liveReadingMaxAgeMs) return;

      const history = telemetry.telemetryHistory[nodeId][standardMetric];
      const sourceChanged = Number.isFinite(lastTimestamp) && fromSample !== wasReplay;
      if (sourceChanged) {
        history.length = 0;
        telemetry.activeAlarms[nodeId][standardMetric] = false;
        telemetry.emailAlertAttempts.delete(`${nodeId}:${standardMetric}`);
      } else {
        // Polls and WebSocket messages can repeat, correct, or arrive out of order.
        if (latest.x < lastTimestamp) return;
        if (latest.x === lastTimestamp && latest.y === telemetry.latestNodeValues[nodeId][standardMetric]) return;
      }

      const replayKey = replayMetricKey(nodeId, standardMetric, telemetry);
      if (fromSample) telemetry.replayedKeys.add(replayKey);
      else telemetry.replayedKeys.delete(replayKey);

      for (const point of readings) {
        const previous = history.at(-1);
        if (!previous || point.x > previous.x) history.push(point);
        else if (point.x === previous.x) previous.y = point.y;
      }
      if (history.length > 200) history.splice(0, history.length - 200);
      timestamps[standardMetric] = latest.x;
      telemetry.latestNodeValues[nodeId][standardMetric] = latest.y;
      if (!fromSample && telemetry !== state) {
        const nextTimelineEnd = Math.max(state.timelineEnd ?? 0, Math.min(now, latest.x));
        if (nextTimelineEnd !== state.timelineEnd) chartUpdateRequired = true;
        state.timelineEnd = nextTimelineEnd;
      }
      nodeCardUpdated = true;
      environmentUpdated = true;
      if (standardMetric === chartMetric) chartUpdateRequired = true;

      if (visible) {
        if (nodeId === state.selectedNodeId) updateUICard(standardMetric, latest.y);
        validateThresholdForNode(nodeId, standardMetric, latest.y);
      }
    });

    if (visible && nodeCardUpdated) {
      updateNodeOverviewCardUI(nodeId);
    }
  });

  if (visible && chartInstance && chartUpdateRequired) renderChart();
  if (visible && environmentUpdated) globalThis.EcoSenseLiveRisk?.refresh();
}

function formatValue(key, val) {
  if (key === 'temperature' || key === 'tvoc') {
    return val.toFixed(1);
  }
  return Math.round(val);
}

function updateUICard(key, val) {
  const shortKey = key === 'temperature' ? 'temp' : key === 'humidity' ? 'humi' : key;
  const valEl = document.getElementById(`val-${shortKey}`);
  const gaugeEl = document.getElementById(`gauge-${shortKey}`);
  const card = document.getElementById(`card-${key}`);
  if (card) {
    card.title = isReplayMetric(state.selectedNodeId, key) ? 'Nguồn: dữ liệu mẫu' : 'Nguồn: ThingsBoard';
  }
  
  if (valEl) {
    const newValStr = formatValue(key, val);
    if (valEl.textContent !== newValStr) {
      valEl.textContent = newValStr;
    }
  }

  // Update visual progress/gauge bar
  if (gaugeEl) {
    let percent = 0;
    if (key === 'temperature') {
      percent = Math.min(100, Math.max(0, ((val - 0) / 50) * 100)); // 0-50 deg scale
    } else if (key === 'humidity') {
      percent = val; // 0-100% scale
    } else if (key === 'co2') {
      percent = Math.min(100, (val / 2000) * 100); // 0-2000 ppm scale
    } else if (key === 'aqi') {
      percent = Math.min(100, (val / 300) * 100); // 0-300 AQI scale
    } else if (key === 'tvoc') {
      percent = Math.min(100, (val / 10) * 100); // 0-10 mg scale
    }
    gaugeEl.style.width = `${percent}%`;
  }
}

// Check threshold limitations & raise warnings
function validateThreshold(key, val) {
  const shortKey = key === 'temperature' ? 'temp' : key === 'humidity' ? 'humi' : key;
  const card = document.getElementById(`card-${shortKey}`);
  const statusEl = document.getElementById(`status-${shortKey}`);
  
  let hasBreached = false;
  let breachMsg = '';
  
  const limits = thresholds[key];
  
  if (limits.max !== undefined && val > limits.max) {
    hasBreached = true;
    breachMsg = `exceeded maximum safety limit of ${limits.max} (Current: ${formatValue(key, val)})`;
  } else if (limits.min !== undefined && val < limits.min) {
    hasBreached = true;
    breachMsg = `dropped below minimum safety limit of ${limits.min} (Current: ${formatValue(key, val)})`;
  }

  if (hasBreached) {
    card.classList.add('warning-state');
    statusEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Warning`;
    
    // Log and play sound if this is a newly triggered state
    if (!state.activeAlarms[key]) {
      state.activeAlarms[key] = true;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      addLogEntry(`${displayKeyName} Alert`, `${displayKeyName} ${breachMsg}`, 'danger');
      playBuzzer();
    }
  } else {
    card.classList.remove('warning-state');
    statusEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> Within limit`;
    
    if (state.activeAlarms[key]) {
      state.activeAlarms[key] = false;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      addLogEntry(`${displayKeyName} Restored`, `${displayKeyName} has returned within safe limits.`, 'success');
    }
  }
}

function revalidateAllMetrics() {
  if (!state.selectedNodeId) return;
  for (const id of Object.keys(state.nodes)) {
    for (const [key, value] of Object.entries(state.latestNodeValues[id] || {})) {
      if (Number.isFinite(value)) validateThresholdForNode(id, key, value);
    }
  }
  globalThis.EcoSenseLiveRisk?.refresh();
}

// Web Audio API Synth buzzer for alarms
function playBuzzer() {
  if (!thresholds.soundEnabled) return;
  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    
    // Create alarm sequence (two short higher frequency beeps)
    const playBeep = (time, freq) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, time);
      
      gain.gain.setValueAtTime(0.12, time);
      gain.gain.exponentialRampToValueAtTime(0.01, time + 0.15); // quick fade out
      
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      
      osc.start(time);
      osc.stop(time + 0.18);
    };

    const now = audioCtx.currentTime;
    playBeep(now, 880); // A5 note
    playBeep(now + 0.2, 880); // Double beep alert
    
  } catch (e) {
    console.error('Audio synthesizer beep failed:', e);
  }
}

// ==========================================================================
// ALERT LOG ENGINE
// ==========================================================================
const alertIcons = {
  info: 'fa-circle-info',
  danger: 'fa-circle-exclamation',
  warning: 'fa-triangle-exclamation',
  success: 'fa-circle-check',
};

function createAlertItem({title, message, type, timestamp}, includeDate = false) {
  const li = document.createElement('li');
  li.className = `alert-${type}`;
  li.innerHTML = `
    <div class="alert-icon" aria-hidden="true"><i class="fa-solid ${alertIcons[type]}"></i></div>
    <div class="alert-message-content">
      <strong></strong>
      <span class="alert-detail"></span>
      <time class="alert-time"></time>
    </div>
  `;
  li.querySelector('strong').textContent = title;
  li.querySelector('.alert-detail').textContent = message;
  const date = new Date(timestamp);
  const time = li.querySelector('time');
  time.dateTime = date.toISOString();
  time.textContent = includeDate ? date.toLocaleString('vi-VN') : date.toLocaleTimeString();
  return li;
}

function renderAlertHistory() {
  const historyList = document.getElementById('alert-history-list');
  historyList.replaceChildren(...state.alertHistory.map(entry => createAlertItem(entry, true)));
  document.getElementById('alert-history-empty').hidden = state.alertHistory.length > 0;
}

function restoreAlertHistory() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(alertHistoryKey));
    if (Array.isArray(saved)) {
      state.alertHistory = saved.filter(entry => entry &&
        entry.type !== 'info' && Object.hasOwn(alertIcons, entry.type) &&
        typeof entry.title === 'string' && typeof entry.message === 'string' &&
        Number.isFinite(entry.timestamp) && Number.isFinite(new Date(entry.timestamp).getTime()))
        .slice(0, alertHistoryLimit);
    }
  } catch {
    state.alertHistory = [];
  }
  renderAlertHistory();
}

function addLogEntry(title, message, type = 'info') {
  const entry = {title, message, type, timestamp: Date.now()};
  const alertsList = document.getElementById('alerts-list');
  alertsList.querySelector('.alert-empty-state')?.remove();
  alertsList.prepend(createAlertItem(entry));
  if (alertsList.children.length > 30) alertsList.lastElementChild.remove();

  if (type === 'info') return;
  state.alertHistory.unshift(entry);
  if (state.alertHistory.length > alertHistoryLimit) state.alertHistory.pop();
  try {
    sessionStorage.setItem(alertHistoryKey, JSON.stringify(state.alertHistory));
  } catch {
    // Keep the history available in memory if the browser blocks storage.
  }
  const historyList = document.getElementById('alert-history-list');
  historyList.prepend(createAlertItem(entry, true));
  if (historyList.children.length > alertHistoryLimit) historyList.lastElementChild.remove();
  document.getElementById('alert-history-empty').hidden = true;
}

function clearDashboardLog() {
  const alertsList = document.getElementById('alerts-list');
  alertsList.innerHTML = `
    <li class="alert-empty-state">
      <i class="fa-regular fa-bell-slash"></i>
      <p>No alerts triggered. System operating normally.</p>
    </li>
  `;
}

document.getElementById('clear-alerts-btn').addEventListener('click', clearDashboardLog);

// ==========================================================================
// TELEMETRY HISTORY CHART
// ==========================================================================
let chartInstance = null;
let chartMetric = 'temperature';
const chartMetrics = {
  temperature: {label: 'Nhiệt độ', unit: '°C'},
  humidity: {label: 'Độ ẩm', unit: '%RH'},
  co2: {label: 'CO₂', unit: 'ppm'},
  aqi: {label: 'AQI', unit: ''},
  tvoc: {label: 'TVOC', unit: 'mg/m³'},
};
const chartColors = ['#6366f1', '#059669', '#e8790c', '#db2777', '#0284c7'];
const chartClock = new Intl.DateTimeFormat('vi-VN', {timeStyle: 'medium'});
const chartNumber = new Intl.NumberFormat('vi-VN', {maximumFractionDigits: 3});

function setupChartControls() {
  const metric = document.getElementById('chart-metric');
  metric.addEventListener('change', () => {
    chartMetric = metric.value;
    renderChart();
  });
}

function renderChart() {
  const canvas = document.getElementById('main-timeseries-chart');
  if (!canvas || !globalThis.EcoSenseTelemetryChart) return;
  chartInstance ||= new globalThis.EcoSenseTelemetryChart(canvas, document.getElementById('chart-details'));

  const name = state.selectedDeviceId ? state.selectedDeviceName : '';
  const series = Object.values(state.nodes).map((node, index) => ({
    name: node.name,
    color: chartColors[index],
    data: state.telemetryHistory[node.id]?.[chartMetric] || [],
    sample: isReplayMetric(node.id, chartMetric),
  }));

  const context = document.getElementById('chart-context');
  const empty = document.getElementById('chart-empty');
  const available = series.filter(item => item.data.length > 0);
  const last = Math.max(...available.map(item => item.data.at(-1).x));
  const caption = available.length ? `${name} · ${chartClock.format(last)}` : name;
  if (context.textContent !== caption) context.textContent = caption;
  empty.hidden = available.length > 0;
  updateChartLegend(series);
  const {label, unit} = chartMetrics[chartMetric];
  canvas.setAttribute('aria-label', `${label} theo thời gian của các node ${name}`.trim());
  chartInstance.draw({
    series, label, unit, gapMs: 30000,
    viewKey: `${state.selectedDeviceId}:${chartMetric}`,
    timelineEnd: state.timelineEnd,
  });
}

function updateChartLegend(series) {
  const legend = document.getElementById('chart-legend');
  const labels = series.map(({name, color, data, sample}) => ({
    name, color, latest: data.at(-1)?.y ?? null, status: data.length === 0 ? 'empty' : sample ? 'sample' : 'measured',
  }));
  const signature = JSON.stringify(labels);
  if (legend.dataset.signature === signature) return;
  legend.dataset.signature = signature;
  legend.replaceChildren(...labels.map(({name, color, latest, status}) => {
    const item = document.createElement('li');
    item.dataset.status = status;
    item.style.setProperty('--series-color', color);
    item.textContent = latest === null ? name : `${name} · ${chartNumber.format(latest)}`;
    item.title = status === 'sample' ? 'Nguồn: dữ liệu mẫu' : status === 'measured' ? 'Nguồn: ThingsBoard' : 'Chưa có số đo';
    return item;
  }));
}

// ==========================================================================
// LIGHT / DARK THEME TOGGLE SYSTEM
// ==========================================================================
function setupThemeToggle() {
  const toggleBtn = document.getElementById('theme-toggle-btn');
  if (!toggleBtn) return;

  const savedTheme = localStorage.getItem('app_theme') || 'dark';
  applyTheme(savedTheme);

  toggleBtn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    const nextTheme = current === 'light' ? 'dark' : 'light';
    applyTheme(nextTheme);
    localStorage.setItem('app_theme', nextTheme);
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const toggleBtn = document.getElementById('theme-toggle-btn');
  if (!toggleBtn) return;
  
  const icon = toggleBtn.querySelector('i');
  const text = toggleBtn.querySelector('.theme-btn-text');

  if (theme === 'light') {
    if (icon) icon.className = 'fa-solid fa-sun';
    if (text) text.textContent = 'Light';
  } else {
    if (icon) icon.className = 'fa-solid fa-moon';
    if (text) text.textContent = 'Dark';
  }

  if (chartInstance) renderChart();
}

function readEnvironment(nodeId) {
  const values = state.latestNodeValues[nodeId] || {};
  const keys = ['temperature', 'humidity', 'co2'];
  const timestamps = keys.map(key => state.latestNodeTimestamps[nodeId]?.[key] ?? state.telemetryHistory[nodeId]?.[key]?.at(-1)?.x);
  const replayed = keys.every(key => isReplayMetric(nodeId, key));
  return {conditions: {temperature_c: values.temperature ?? null, humidity_pct: values.humidity ?? null, co2_ppm: values.co2 ?? null}, timestamps, replayed};
}

globalThis.EcoSenseDashboard = Object.freeze({
  getSnapshot() {
    const node = state.selectedNodeId;
    if (!node || !state.selectedDeviceId) return null;
    const {conditions, timestamps} = readEnvironment(node);
    return {conditions,
      telemetry: {timestamp: timestamps.every(Number.isFinite) ? Math.min(...timestamps) : null,
        device: state.selectedDeviceName, node: state.nodes[node]?.name || node}};
  },
  getRiskView() {
    return {revision: state.deviceSelection, deviceId: state.selectedDeviceId, deviceName: state.selectedDeviceName,
      selectedNodeId: state.selectedNodeId,
      nodes: Object.entries(state.nodes).map(([id, node]) => ({id, name: node.name, ...readEnvironment(id),
        limitWarnings: Object.entries(state.activeAlarms[id] || {}).filter(([, active]) => active).map(([key]) => ({
          key, timestamp: state.latestNodeTimestamps[id]?.[key] ?? state.telemetryHistory[id]?.[key]?.at(-1)?.x,
        })),
      }))};
  },
  logRisk(title, message, level) {
    addLogEntry(title, message, level === 2 ? 'danger' : 'warning');
  },
  syncRiskEmails(nodeId, alerts, timestamp, replayed) {
    const node = state.nodes[nodeId];
    if (!node) return;
    const prefix = `model:${nodeId}:`;
    const active = new Set(alerts.map(alert => prefix + alert.key));
    for (const key of state.emailAlertAttempts) {
      if (key.startsWith(prefix) && !active.has(key)) state.emailAlertAttempts.delete(key);
    }

    for (const alert of alerts) {
      if (alert.coveredByThreshold) continue;
      notifyAlertEmail(prefix + alert.key, {
        kind: 'model', device: state.selectedDeviceName, node: node.name,
        risk: alert.key, level: alert.level, risk_percent: alert.risk_percent,
        timestamp, replayed,
      });
    }
  },
});
