// ==========================================================================
// STATE MANAGEMENT & CONFIGURATION
// ==========================================================================
const state = {
  token: sessionStorage.getItem('tb_token') || null,
  refreshToken: sessionStorage.getItem('tb_refresh_token') || null,
  devices: [],
  selectedDeviceId: null,
  selectedDeviceName: '',
  webSocket: null,
  simulationStream: null,
  deviceSelection: 0,
  pollInterval: null,
  connectionMode: 'disconnected', // 'websocket', 'polling', 'disconnected'
  
  // Dynamic nodes detected on the device
  nodes: {}, // { nodeId: { id, name, keys: { ... } } }
  selectedNodeId: null,

  // Mappings from standard indices to database telemetry keys (for selected node)
  activeKeys: {
    temperature: 'temperature',
    humidity: 'humidity',
    co2: 'co2',
    aqi: 'aqi',
    tvoc: 'tvoc'
  },

  // Historical data cache per node
  telemetryHistory: {
    // nodeId: { temperature: [], ... }
  },
  
  // Min/Max extremes per node
  extremes: {
    // nodeId: { temperature: { min, max }, ... }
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

const simulatedDevice = {id: {id: 'simulation'}, name: 'Chuồng 1'};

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
  setupChartTabs();
  setupClock();
  setupForms();
  setupSettingsUI();
  setupThemeToggle();
  
  // Check if already authenticated
  if (state.token) {
    showPage('dashboard-container');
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
  });

  updateThresholdHints();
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
async function loadDevices() {
  const select = document.getElementById('device-select');
  const token = state.token;
  state.devices = [simulatedDevice];
  select.innerHTML = `<option value="${simulatedDevice.id.id}">${simulatedDevice.name}</option>`;
  await onDeviceSelected(simulatedDevice.id.id);

  try {
    const response = await fetch('/proxy/api/tenant/devices?pageSize=100&page=0', {
      headers: {
        'X-Authorization': `Bearer ${token}`
      }
    });

    if (state.token !== token) return;
    if (response.status === 401) {
      // Token expired
      logout();
      return;
    }

    const data = await response.json();
    if (state.token !== token) return;
    
    if (!response.ok) {
      throw new Error(data.message || 'Failed to retrieve devices.');
    }

    // Filter to keep devices whose names match "P1", "P2", "Pi1", or "Pi2"
    const rawDevices = data.data || [];
    let filteredDevices = rawDevices.filter(device => {
      const normalized = device.name.replace(/[\s-_]/g, '').toLowerCase();
      return normalized === 'pi1' || normalized === 'pi2' || normalized === 'p1' || normalized === 'p2' ||
             normalized.includes('pi1') || normalized.includes('pi2') || normalized.includes('p1') || normalized.includes('p2');
    });

    // If P1/P2/Pi1/Pi2 devices are found, use them; otherwise fallback to showing all available devices
    const realDevices = filteredDevices.length > 0 ? filteredDevices : rawDevices;
    state.devices = [simulatedDevice, ...realDevices];
    realDevices.forEach(device => {
      const option = document.createElement('option');
      option.value = device.id.id;
      option.textContent = device.name;
      select.appendChild(option);
    });

  } catch (err) {
    console.error(err);
  }
}

async function onDeviceSelected(deviceId) {
  const selection = ++state.deviceSelection;
  disconnectTelemetry();
  state.selectedDeviceId = deviceId;
  const dev = state.devices.find(d => d.id.id === deviceId);
  state.selectedDeviceName = dev ? dev.name : 'Unknown Device';
  
  document.getElementById('current-device-display').textContent = `Monitoring: ${state.selectedDeviceName}`;
  addLogEntry('System Connection', `Switched monitoring to device: ${state.selectedDeviceName}`, 'info');

  // Reset local state metrics
  resetDashboardData();

  if (deviceId === simulatedDevice.id.id) {
    connectSimulatedTelemetry();
    return;
  }

  // 1. Detect keys on this device
  await detectDeviceKeys(deviceId, selection);
  if (selection !== state.deviceSelection) return;

  // 2. Load historical timeseries values first
  await loadHistoricalData(deviceId, selection);
  if (selection !== state.deviceSelection) return;

  // 3. Subscribe to real-time telemetry (WebSocket + HTTP Polling fallback)
  connectTelemetry(deviceId);
}

function initializeTelemetryNodes(nodes) {
  state.nodes = nodes;
  state.selectedNodeId = Object.keys(nodes)[0];
  for (const [nodeId, node] of Object.entries(nodes)) {
    const metrics = Object.keys(node.keys);
    state.telemetryHistory[nodeId] = Object.fromEntries(metrics.map(metric => [metric, []]));
    state.extremes[nodeId] = Object.fromEntries(metrics.map(metric => [metric, {min: null, max: null}]));
    state.activeAlarms[nodeId] = Object.fromEntries(metrics.map(metric => [metric, false]));
    state.latestNodeValues[nodeId] = Object.fromEntries(metrics.map(metric => [metric, null]));
  }
}

function connectSimulatedTelemetry() {
  const keys = {temperature: 'temperature_c', humidity: 'humidity_pct', co2: 'co2_ppm', aqi: 'aqi', tvoc: 'tvoc'};
  initializeTelemetryNodes({simulation: {id: 'simulation', name: 'Node 1', keys}});
  renderNodeOverviewCards();
  selectNode('simulation');
  renderChart();

  const display = document.getElementById('current-device-display');
  const stream = new EventSource('/api/telemetry/simulated');
  state.simulationStream = stream;

  stream.onmessage = event => {
    if (state.simulationStream !== stream) return;
    const sample = JSON.parse(event.data);
    processRealtimeData(Object.fromEntries(Object.values(keys).map(key => [key, [[sample.ts, sample[key]]]])));
    if (state.connectionMode !== 'simulation') updateConnectionStatus('simulation');
  };

  function finish(message) {
    if (state.simulationStream !== stream) return;
    disconnectTelemetry();
    display.textContent = message;
  }

  stream.addEventListener('replay-end', () => finish('Telemetry stream ended.'));
  stream.addEventListener('replay-error', () => finish('Unable to load telemetry.'));
  stream.onerror = () => finish('Telemetry connection lost.');
}

async function detectDeviceKeys(deviceId, selection = state.deviceSelection) {
  try {
    const response = await fetch(`/proxy/api/plugins/telemetry/DEVICE/${deviceId}/keys/timeseries`, {
      headers: {
        'X-Authorization': `Bearer ${state.token}`
      }
    });
    if (!response.ok) throw new Error('Failed to fetch keys');
    const keys = await response.json();
    if (selection !== state.deviceSelection) return;
    console.log('Detected device timeseries keys:', keys);
    
    // Group keys by node (supports node1_temp, n1_temp, p1_temp, pi1_temp, temp-1, temp_1, temp1)
    const nodes = {};
    const prefixRegex = /^(node_?[0-9]+|n[0-9]+|p[0-9]+|pi[0-9]+)[_-]?(temperature|humidity|co2|aqi|tvoc|temp|humi|t|h)$/i;
    const suffixRegex = /^(temperature|humidity|co2|aqi|tvoc|temp|humi|t|h)[_-]?(node_?[0-9]+|n[0-9]+|p[0-9]+|pi[0-9]+|[0-9]+)$/i;
    
    // Standard metric mapping helper
    const getStandardMetricKey = (keyPart) => {
      const k = keyPart.toLowerCase();
      if (k === 'temperature' || k === 'temp' || k === 't') return 'temperature';
      if (k === 'humidity' || k === 'humi' || k === 'h') return 'humidity';
      if (k === 'co2') return 'co2';
      if (k === 'aqi') return 'aqi';
      if (k === 'tvoc') return 'tvoc';
      return null;
    };

    keys.forEach(key => {
      let rawNode = null;
      let rawMetric = null;
      
      const pMatch = key.match(prefixRegex);
      if (pMatch) {
        rawNode = pMatch[1];
        rawMetric = pMatch[2];
      } else {
        const sMatch = key.match(suffixRegex);
        if (sMatch) {
          rawMetric = sMatch[1];
          rawNode = sMatch[2];
        }
      }
      
      if (rawNode && rawMetric) {
        const standardMetric = getStandardMetricKey(rawMetric);
        if (standardMetric) {
          // Extract node number
          const nodeNumMatch = rawNode.match(/[0-9]+/);
          if (nodeNumMatch) {
            let nodeNum = nodeNumMatch[0];
            let nodeId = `node${nodeNum}`;
            let nodeName = `Node ${nodeNum}`;
            
            if (!nodes[nodeId]) {
              nodes[nodeId] = {
                id: nodeId,
                name: nodeName,
                keys: {}
              };
            }
            nodes[nodeId].keys[standardMetric] = key;
          }
        }
      }
    });

    // Ensure Node 1 through Node 5 exist for the device and have complete key mappings
    const metricsList = ['temperature', 'humidity', 'co2', 'aqi', 'tvoc'];
    for (let i = 1; i <= 5; i++) {
      const nodeId = `node${i}`;
      if (!nodes[nodeId]) {
        nodes[nodeId] = {
          id: nodeId,
          name: `Node ${i}`,
          keys: {}
        };
      }
      
      metricsList.forEach(m => {
        if (!nodes[nodeId].keys[m]) {
          const mNames = m === 'temperature' ? ['temp', 'temperature', 't'] : m === 'humidity' ? ['humi', 'humidity', 'h'] : [m];
          let matchedKey = null;
          
          // Try finding exact keys like temp-1, temp_1, temp1, node1_temp
          for (let mn of mNames) {
            const candidateList = [
              `${mn}-${i}`, `${mn}_${i}`, `${mn}${i}`,
              `node${i}_${mn}`, `node${i}-${mn}`, `n${i}_${mn}`, `n${i}-${mn}`,
              `p${i}_${mn}`, `p${i}-${mn}`, `pi${i}_${mn}`, `pi${i}-${mn}`
            ];
            for (let cand of candidateList) {
              const found = keys.find(k => k.toLowerCase() === cand);
              if (found) { matchedKey = found; break; }
            }
            if (matchedKey) break;
          }
          
          nodes[nodeId].keys[m] = matchedKey || `${m === 'temperature' ? 'temp' : m === 'humidity' ? 'humi' : m}-${i}`;
        }
      });
    }

    initializeTelemetryNodes(nodes);
    console.log('Processed Nodes & Keys:', nodes);
    
  } catch (err) {
    if (selection !== state.deviceSelection) return;
    console.error('Failed to detect keys:', err);
    // Fall back to default
    initializeTelemetryNodes({
      'default': {
        id: 'default',
        name: 'Device Telemetry',
        keys: {
          temperature: 'temperature',
          humidity: 'humidity',
          co2: 'co2',
          aqi: 'aqi',
          tvoc: 'tvoc'
        }
      }
    });
  }
}

function selectNode(nodeId) {
  if (!state.nodes[nodeId]) return;
  state.selectedNodeId = nodeId;
  
  // Set active keys to the keys of the selected node
  state.activeKeys = state.nodes[nodeId].keys;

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
      
      // Update min/max extremes in UI
      const ext = state.extremes[nodeId] && state.extremes[nodeId][metric];
      const minEl = document.getElementById(`min-${shortKey}`);
      const maxEl = document.getElementById(`max-${shortKey}`);
      if (minEl && ext && ext.min !== null) minEl.textContent = formatValue(metric, ext.min);
      if (maxEl && ext && ext.max !== null) maxEl.textContent = formatValue(metric, ext.max);
      
      // Validate limits for warning class
      const card = document.getElementById(`card-${shortKey}`);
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
      const minEl = document.getElementById(`min-${shortKey}`);
      const maxEl = document.getElementById(`max-${shortKey}`);
      
      if (valEl) valEl.textContent = '--';
      if (gaugeEl) gaugeEl.style.width = '0%';
      if (minEl) minEl.textContent = '--';
      if (maxEl) maxEl.textContent = '--';
      
      const card = document.getElementById(`card-${shortKey}`);
      const statusEl = document.getElementById(`status-${shortKey}`);
      if (card) card.classList.remove('warning-state');
      if (statusEl) {
        statusEl.innerHTML = '<i class="fa-solid fa-clock"></i> Waiting for data';
        statusEl.className = 'status-badge-inline';
      }
    }
  });

  // Re-render/update charts with the historical data of the selected node
  if (chartInstance) {
    updateChartData();
  }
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

function updateExtremesForNode(nodeId, key, val) {
  if (!state.extremes[nodeId]) return;
  const ext = state.extremes[nodeId][key];
  const shortKey = key === 'temperature' ? 'temp' : key === 'humidity' ? 'humi' : key;
  if (ext.min === null || val < ext.min) {
    ext.min = val;
    const minEl = nodeId === state.selectedNodeId && document.getElementById(`min-${shortKey}`);
    if (minEl) minEl.textContent = formatValue(key, val);
  }
  if (ext.max === null || val > ext.max) {
    ext.max = val;
    const maxEl = nodeId === state.selectedNodeId && document.getElementById(`max-${shortKey}`);
    if (maxEl) maxEl.textContent = formatValue(key, val);
  }
}

function validateThresholdForNode(nodeId, key, val) {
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
    if (card) card.classList.add('warning-state');
    if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Warning`;
    
    // Log and play sound if this is a newly triggered state for this node
    if (!state.activeAlarms[nodeId][key]) {
      state.activeAlarms[nodeId][key] = true;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      const nodeName = state.nodes[nodeId] ? state.nodes[nodeId].name : nodeId;
      addLogEntry(`${nodeName} - ${displayKeyName} Alert`, `${displayKeyName} ${breachMsg}`, 'danger');
      playBuzzer();
      
      // Update node overview card to show warning dot immediately
      updateNodeOverviewCardUI(nodeId);
    }
  } else {
    if (card) card.classList.remove('warning-state');
    if (statusEl) statusEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> Within limit`;
    
    if (state.activeAlarms[nodeId][key]) {
      state.activeAlarms[nodeId][key] = false;
      const displayKeyName = key.charAt(0).toUpperCase() + key.slice(1);
      const nodeName = state.nodes[nodeId] ? state.nodes[nodeId].name : nodeId;
      addLogEntry(`${nodeName} - ${displayKeyName} Restored`, `${displayKeyName} has returned within safe limits.`, 'success');
      
      // Update node overview card to remove warning dot immediately
      updateNodeOverviewCardUI(nodeId);
    }
  }
}

function resetDashboardData() {
  state.extremes = {};
  state.activeAlarms = {};
  state.telemetryHistory = {};
  state.latestNodeValues = {};
  state.latestNodeTimestamps = {};
  state.nodes = {};
  state.selectedNodeId = null;

  // Reset UI Cards values
  document.querySelectorAll('.metric-card').forEach(card => {
    card.classList.remove('warning-state');
  });
  
  ['temp', 'humi', 'co2', 'aqi', 'tvoc'].forEach(k => {
    const valEl = document.getElementById(`val-${k}`);
    const gaugeEl = document.getElementById(`gauge-${k}`);
    const minEl = document.getElementById(`min-${k}`);
    const maxEl = document.getElementById(`max-${k}`);
    
    if (valEl) valEl.textContent = '--';
    if (gaugeEl) gaugeEl.style.width = '0%';
    if (minEl) minEl.textContent = '--';
    if (maxEl) maxEl.textContent = '--';
    
    const statusEl = document.getElementById(`status-${k}`);
    if (statusEl) {
      statusEl.innerHTML = '<i class="fa-solid fa-clock"></i> Waiting for data';
      statusEl.className = 'status-badge-inline';
    }
  });

  const overviewContainer = document.getElementById('nodes-overview-container');
  if (overviewContainer) overviewContainer.innerHTML = '';
  globalThis.EcoSenseLiveRisk?.refresh();
}

// ==========================================================================
// TELEMETRY REAL-TIME CONNECTIONS (WEBSOCKET + POLLING FALLBACK)
// ==========================================================================
function connectTelemetry(deviceId) {
  disconnectTelemetry(); // Close any old sessions & clear intervals
  
  updateConnectionStatus('polling');
  
  // Immediately poll once right away
  pollTelemetry(deviceId);
  
  // Setup automatic polling every 5 seconds (5000ms)
  state.pollInterval = setInterval(() => {
    if (state.selectedDeviceId === deviceId) {
      pollTelemetry(deviceId);
    }
  }, 5000);

  // Also try WebSocket connection for instant push events if available
  connectWebSocket(deviceId);
}

function disconnectTelemetry() {
  if (state.simulationStream) {
    state.simulationStream.close();
    state.simulationStream = null;
  }
  if (state.webSocket) {
    try {
      state.webSocket.close();
    } catch(e) {}
    state.webSocket = null;
  }
  if (state.pollInterval) {
    clearInterval(state.pollInterval);
    state.pollInterval = null;
  }
  updateConnectionStatus('disconnected');
}

function updateConnectionStatus(mode) {
  state.connectionMode = mode;
  const statusEl = document.getElementById('connection-status');
  if (!statusEl) return;
  const textEl = statusEl.querySelector('.status-text');
  
  if (mode === 'polling' || mode === 'websocket' || mode === 'simulation') {
    statusEl.className = 'status-badge connected';
    textEl.textContent = 'Auto Sync (5s)';
  } else {
    statusEl.className = 'status-badge disconnected';
    textEl.textContent = 'Disconnected';
  }
}

// 1. WebSocket Handler
function connectWebSocket(deviceId) {
  const wsUrl = `wss://thingsboard.cloud/api/ws`;
  
  console.log(`Connecting WebSocket to ${wsUrl}`);
  
  try {
    const ws = new WebSocket(wsUrl);
    state.webSocket = ws;
    
    ws.onopen = () => {
      if (state.webSocket !== ws) return;
      console.log('WebSocket connection opened');
      
      // 1. Authenticate WebSocket
      const authCmd = {
        authCmd: {
          cmdId: 0,
          token: state.token
        }
      };
      ws.send(JSON.stringify(authCmd));
    };

    ws.onmessage = (event) => {
      if (state.webSocket !== ws) return;
      const msg = JSON.parse(event.data);

      // Handle successful authentication or telemetry updates
      if (msg.subscriptionId === undefined && msg.errorCode === 0) {
        // Successful WebSocket Auth -> send subscription cmd
        const subCmd = {
          tsSubCmds: [
            {
              entityType: "DEVICE",
              entityId: deviceId,
              cmdId: 1,
              scope: "LATEST_TELEMETRY"
            }
          ]
        };
        ws.send(JSON.stringify(subCmd));
        updateConnectionStatus('websocket');
      } else if (msg.data) {
        // Telemetry update arrived
        processRealtimeData(msg.data);
      }
    };

    ws.onerror = (error) => {
      if (state.webSocket !== ws) return;
      console.warn('WebSocket error occurred, using HTTP Polling', error);
      startPollingFallback(deviceId);
    };

    ws.onclose = (event) => {
      console.log('WebSocket closed:', event.code, event.reason);
      if (state.webSocket === ws) {
        startPollingFallback(deviceId);
      }
    };

  } catch(err) {
    console.warn('WebSocket init exception, using HTTP Polling', err);
    startPollingFallback(deviceId);
  }
}

// 2. HTTP Polling Fallback / Periodic Sync
function startPollingFallback(deviceId) {
  updateConnectionStatus('polling');
  if (!state.pollInterval) {
    pollTelemetry(deviceId);
    state.pollInterval = setInterval(() => {
      if (state.selectedDeviceId === deviceId) {
        pollTelemetry(deviceId);
      }
    }, 5000);
  }
}

async function pollTelemetry(deviceId) {
  const selection = state.deviceSelection;
  try {
    if (!state.nodes || Object.keys(state.nodes).length === 0) return;
    
    const allKeys = [];
    Object.keys(state.nodes).forEach(nodeId => {
      Object.values(state.nodes[nodeId].keys).forEach(key => {
        allKeys.push(key);
      });
    });
    
    if (allKeys.length === 0) return;
    const keysParam = allKeys.join(',');
    
    const response = await fetch(`/proxy/api/plugins/telemetry/DEVICE/${deviceId}/values/timeseries?keys=${keysParam}&limit=1`, {
      headers: {
        'X-Authorization': `Bearer ${state.token}`
      }
    });
    
    if (selection !== state.deviceSelection) return;
    if (response.status === 401) {
      logout();
      return;
    }

    const data = await response.json();
    if (selection !== state.deviceSelection) return;
    
    if (!response.ok) {
      throw new Error('Failed to poll telemetry');
    }

    processRealtimeData(data);

  } catch (err) {
    if (selection !== state.deviceSelection) return;
    console.error('Telemetry polling error:', err);
    updateConnectionStatus('disconnected');
  }
}

// ==========================================================================
// HISTORICAL DATA LOADER (POPULATE CHARTS)
// ==========================================================================
async function loadHistoricalData(deviceId, selection = state.deviceSelection) {
  try {
    const endTs = Date.now();
    const startTs = endTs - (2 * 60 * 60 * 1000); // 2 hours ago
    
    // We collect all keys for all detected nodes to fetch in a single request
    const allKeys = [];
    Object.keys(state.nodes).forEach(nodeId => {
      Object.values(state.nodes[nodeId].keys).forEach(key => {
        allKeys.push(key);
      });
    });
    
    if (allKeys.length === 0) return;
    const keysParam = allKeys.join(',');
    
    const response = await fetch(`/proxy/api/plugins/telemetry/DEVICE/${deviceId}/values/timeseries?keys=${keysParam}&startTs=${startTs}&endTs=${endTs}&limit=200&agg=NONE&orderBy=ASC`, {
      headers: {
        'X-Authorization': `Bearer ${state.token}`
      }
    });

    if (!response.ok) throw new Error('Historical data load failed');

    const data = await response.json();
    if (selection !== state.deviceSelection) return;
    
    // Reset historical cache for detected nodes
    Object.keys(state.nodes).forEach(nodeId => {
      state.telemetryHistory[nodeId] = {
        temperature: [], humidity: [], co2: [], aqi: [], tvoc: []
      };
    });

    // Populate history cache for each node
    Object.keys(state.nodes).forEach(nodeId => {
      const node = state.nodes[nodeId];
      Object.keys(node.keys).forEach(standardKey => {
        const dbKey = node.keys[standardKey];
        if (data[dbKey]) {
          data[dbKey].forEach(point => {
            const val = parseFloat(point.value);
            const ts = parseInt(point.ts);
            
            if (!isNaN(val) && val !== null) {
              const history = state.telemetryHistory[nodeId][standardKey];
              if (history.length === 0 || ts > history[history.length - 1].x) {
                history.push({ x: ts, y: val });
                updateExtremesForNode(nodeId, standardKey, val);
              }
            }
          });
        }
      });
    });

    // Populate initial latest values from historical data
    Object.keys(state.nodes).forEach(nodeId => {
      Object.keys(state.telemetryHistory[nodeId]).forEach(key => {
        const arr = state.telemetryHistory[nodeId][key];
        if (arr.length > 0) {
          const latestPoint = arr[arr.length - 1];
          state.latestNodeValues[nodeId][key] = latestPoint.y;
        }
      });
    });

    // Render overview cards and select the active node
    renderNodeOverviewCards();
    selectNode(state.selectedNodeId);

    // Initialize/Render the Chart
    renderChart();

  } catch (err) {
    if (selection !== state.deviceSelection) return;
    console.error('Failed to load historical values:', err);
    renderChart();
  }
}

// ==========================================================================
// DATA PROCESSOR & VALIDATORS
// ==========================================================================
function processRealtimeData(data) {
  let chartUpdateRequired = false;
  let environmentUpdated = false;

  Object.keys(state.nodes).forEach(nodeId => {
    const node = state.nodes[nodeId];
    let nodeCardUpdated = false;

    Object.keys(node.keys).forEach(standardMetric => {
      const dbKey = node.keys[standardMetric];
      
      let points = null;
      if (data[dbKey] && data[dbKey].length > 0) {
        points = data[dbKey];
      } else if (data[standardMetric] && data[standardMetric].length > 0 && nodeId === 'default') {
        points = data[standardMetric];
      }

      if (points && points.length > 0) {
        // Take the latest (newest) data point in array
        const point = points[points.length - 1];
        let ts, val;
        if (Array.isArray(point)) {
          ts = parseInt(point[0]);
          val = parseFloat(point[1]);
        } else if (point && point.ts !== undefined) {
          ts = parseInt(point.ts);
          val = parseFloat(point.value);
        } else {
          return;
        }

        if (!Number.isFinite(val) || !Number.isFinite(ts)) {
          return;
        }

        const history = state.telemetryHistory[nodeId][standardMetric];
        const previousPoint = history[history.length - 1];
        const timestamps = state.latestNodeTimestamps[nodeId] ||= {};
        const lastTimestamp = timestamps[standardMetric];
        // HTTP polling and WebSocket can repeat the same point or arrive out of
        // order. Neither should repaint the dashboard or rewind its values.
        if ((previousPoint && ts < previousPoint.x) || (lastTimestamp !== undefined && ts < lastTimestamp)) return;
        if (ts === lastTimestamp && val === state.latestNodeValues[nodeId][standardMetric]) return;
        timestamps[standardMetric] = ts;

        // Update cached latest value
        state.latestNodeValues[nodeId][standardMetric] = val;
        nodeCardUpdated = true;
        environmentUpdated = true;

        // Add to history cache if it is a new timestamp
        if (history.length === 0 || ts > history[history.length - 1].x) {
          history.push({ x: ts, y: val });
          
          if (history.length > 200) {
            history.shift();
          }
          if (nodeId === state.selectedNodeId) {
            chartUpdateRequired = true;
          }
        } else if (previousPoint.y !== val) {
          // Preserve corrections to a measurement without duplicating its time.
          previousPoint.y = val;
          if (nodeId === state.selectedNodeId) chartUpdateRequired = true;
        }

        // Update extremes
        updateExtremesForNode(nodeId, standardMetric, val);

        // If currently selected, update detailed UI cards and validate thresholds
        if (nodeId === state.selectedNodeId) {
          updateUICard(standardMetric, val);
          validateThresholdForNode(nodeId, standardMetric, val);
        }
      }
    });

    if (nodeCardUpdated) {
      updateNodeOverviewCardUI(nodeId);
    }
  });

  if (chartInstance && chartUpdateRequired) {
    updateChartData();
  }
  if (environmentUpdated) globalThis.EcoSenseLiveRisk?.refresh();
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
  const history = state.telemetryHistory[state.selectedNodeId];
  if (!history) return;

  // Re-runs evaluation loop on the last values of the series for the selected node
  Object.keys(history).forEach(key => {
    const list = history[key];
    if (list.length > 0) {
      const latest = list[list.length - 1].y;
      validateThresholdForNode(state.selectedNodeId, key, latest);
    }
  });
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
function addLogEntry(title, message, type = 'info') {
  const alertsList = document.getElementById('alerts-list');
  
  // Remove empty placeholder
  const emptyState = alertsList.querySelector('.alert-empty-state');
  if (emptyState) {
    alertsList.removeChild(emptyState);
  }

  const li = document.createElement('li');
  li.className = `alert-${type}`;
  
  // Map icons
  let iconClass = 'fa-solid fa-circle-info';
  if (type === 'danger') iconClass = 'fa-solid fa-circle-exclamation';
  if (type === 'warning') iconClass = 'fa-solid fa-triangle-exclamation';
  if (type === 'success') iconClass = 'fa-solid fa-circle-check';

  const timeStr = new Date().toLocaleTimeString();

  li.innerHTML = `
    <div class="alert-icon"><i class="${iconClass}"></i></div>
    <div class="alert-message-content">
      <strong></strong>
      <span class="alert-detail"></span>
      <span class="alert-time">${timeStr}</span>
    </div>
  `;
  li.querySelector('strong').textContent = title;
  li.querySelector('.alert-detail').textContent = message;

  alertsList.insertBefore(li, alertsList.firstChild);

  // Cap items to last 30
  if (alertsList.children.length > 30) {
    alertsList.removeChild(alertsList.lastChild);
  }
}

document.getElementById('clear-alerts-btn').addEventListener('click', () => {
  const alertsList = document.getElementById('alerts-list');
  alertsList.innerHTML = `
    <li class="alert-empty-state">
      <i class="fa-regular fa-bell-slash"></i>
      <p>No alerts triggered. System operating normally.</p>
    </li>
  `;
});

// ==========================================================================
// APEXCHARTS TIME SERIES INTEGRATION
// ==========================================================================
let chartInstance = null;
let activeChartGroup = 'allmetrics'; // 'allmetrics', 'temphumi', or 'airquality'

function renderChart() {
  const chartEl = document.getElementById('main-timeseries-chart');
  if (!chartEl || typeof ApexCharts === 'undefined') return;
  if (chartInstance) {
    chartInstance.destroy();
    chartInstance = null;
  }
  chartEl.innerHTML = '';

  // Define chart configurations based on the active tab
  let options = getChartOptions();

  chartInstance = new ApexCharts(chartEl, options);
  chartInstance.render();

}

function setupChartTabs() {
  document.querySelectorAll('.chart-tab-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      document.querySelectorAll('.chart-tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      
      activeChartGroup = btn.getAttribute('data-chart-group');
      
      // Update chart options dynamically
      if (chartInstance) {
        chartInstance.updateOptions(getChartOptions(), true, false);
      }
    });
  });
}

function getChartOptions() {
  let series = [];
  let yaxis = [];
  let colors = [];

  const nodeHistory = (state.selectedNodeId && state.telemetryHistory[state.selectedNodeId]) || {
    temperature: [], humidity: [], co2: [], aqi: [], tvoc: []
  };

  if (activeChartGroup === 'allmetrics') {
    // 5-Metric Combined Chart (All 5 metrics)
    series = [
      {
        name: 'Temperature (°C)',
        data: nodeHistory.temperature || []
      },
      {
        name: 'Humidity (%)',
        data: nodeHistory.humidity || []
      },
      {
        name: 'CO₂ Level (ppm)',
        data: nodeHistory.co2 || []
      },
      {
        name: 'AQI Index',
        data: nodeHistory.aqi || []
      },
      {
        name: 'TVOC (mg/m³)',
        data: nodeHistory.tvoc || []
      }
    ];
    colors = ['#ef4444', '#3b82f6', '#a855f7', '#06b6d4', '#ec4899']; // Red, Blue, Purple, Cyan, Pink
    
    yaxis = [
      {
        seriesName: 'Temperature (°C)',
        title: { text: 'Temp (°C) / Humi (%)', style: { color: '#ef4444' } },
        labels: { style: { colors: '#ef4444' } },
        min: 0,
        max: 100
      },
      {
        seriesName: 'Humidity (%)',
        show: false,
        min: 0,
        max: 100
      },
      {
        opposite: true,
        seriesName: 'CO₂ Level (ppm)',
        title: { text: 'CO₂ / AQI / TVOC', style: { color: '#a855f7' } },
        labels: { style: { colors: '#a855f7' } }
      },
      {
        opposite: true,
        seriesName: 'AQI Index',
        show: false
      },
      {
        opposite: true,
        seriesName: 'TVOC (mg/m³)',
        show: false
      }
    ];
  } else if (activeChartGroup === 'temphumi') {
    series = [
      {
        name: 'Temperature (°C)',
        data: nodeHistory.temperature || []
      },
      {
        name: 'Humidity (%)',
        data: nodeHistory.humidity || []
      }
    ];
    colors = ['#ef4444', '#3b82f6']; // Red and Blue
    
    yaxis = [
      {
        title: { text: 'Temperature (°C)', style: { color: '#ef4444' } },
        labels: { style: { colors: '#ef4444' } },
        min: 0,
        max: 50
      },
      {
        opposite: true,
        title: { text: 'Humidity (%)', style: { color: '#3b82f6' } },
        labels: { style: { colors: '#3b82f6' } },
        min: 0,
        max: 100
      }
    ];
  } else {
    // Air Quality: CO2, AQI, TVOC
    series = [
      {
        name: 'CO₂ Level (ppm)',
        data: nodeHistory.co2 || []
      },
      {
        name: 'AQI Index',
        data: nodeHistory.aqi || []
      },
      {
        name: 'TVOC (mg/m³)',
        data: nodeHistory.tvoc || []
      }
    ];
    colors = ['#a855f7', '#06b6d4', '#ec4899']; // Purple, Cyan, Pink
    
    yaxis = [
      {
        title: { text: 'CO₂ / AQI / TVOC Values', style: { color: varColor('--text-main') } },
        labels: {
          style: { colors: varColor('--text-muted') },
          formatter: function (val) {
            return val.toFixed(0);
          }
        }
      }
    ];
  }

  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  const textColor = isLight ? '#475569' : '#8d8da0';
  const gridColor = isLight ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.04)';
  const tooltipTheme = isLight ? 'light' : 'dark';
  const legendTextColor = isLight ? '#0f172a' : '#f0f0f6';

  return {
    series: series,
    chart: {
      type: 'area',
      height: 350,
      background: 'transparent',
      foreColor: textColor,
      fontFamily: varColor('--font-primary'),
      toolbar: { show: false },
      animations: {
        enabled: false
      }
    },
    colors: colors,
    stroke: {
      curve: 'smooth',
      width: 3
    },
    fill: {
      type: 'gradient',
      gradient: {
        shadeIntensity: 1,
        opacityFrom: 0.35,
        opacityTo: 0.05,
        stops: [0, 90, 100]
      }
    },
    dataLabels: {
      enabled: false
    },
    grid: {
      borderColor: gridColor,
      strokeDashArray: 4,
      xaxis: { lines: { show: true } },
      yaxis: { lines: { show: true } }
    },
    xaxis: {
      type: 'datetime',
      labels: {
        style: { colors: textColor },
        datetimeUTC: false
      },
      axisBorder: { show: false },
      axisTicks: { show: false }
    },
    yaxis: yaxis,
    tooltip: {
      theme: tooltipTheme,
      x: { format: 'HH:mm:ss' }
    },
    legend: {
      position: 'top',
      horizontalAlign: 'right',
      offsetY: -10,
      labels: { colors: legendTextColor }
    }
  };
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

  // Update chart colors if chart exists
  if (chartInstance) {
    chartInstance.updateOptions(getChartOptions(), true, false);
  }
}

// Utility to get custom CSS variables
function varColor(varName) {
  return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
}

function updateChartData() {
  if (!chartInstance) return;
  const options = getChartOptions();
  const now = Date.now();
  const minTs = now - (2 * 60 * 60 * 1000); // 2 hours sliding window

  chartInstance.updateOptions({
    xaxis: {
      min: minTs,
      max: now
    },
    series: options.series.map(series => ({...series, data: [...series.data]}))
  }, false, false);
}

function readEnvironment(nodeId) {
  const values = state.latestNodeValues[nodeId] || {};
  const keys = ['temperature', 'humidity', 'co2'];
  const timestamps = keys.map(key => state.latestNodeTimestamps[nodeId]?.[key] ?? state.telemetryHistory[nodeId]?.[key]?.at(-1)?.x);
  return {conditions: {temperature_c: values.temperature ?? null, humidity_pct: values.humidity ?? null, co2_ppm: values.co2 ?? null}, timestamps};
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
});
