const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

function createContext() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const item = {dataset: {}, writes: 0, handlers: {}, style: {setProperty() {}},
        addEventListener(type, callback) {(this.handlers[type] ||= []).push(callback);},
        setAttribute() {},
        replaceChildren() {}};
      Object.defineProperty(item, 'innerHTML', {
        get() {return this.html || '';}, set(value) {this.html = value; this.writes++;},
      });
      elements.set(id, item);
    }
    return elements.get(id);
  }
  const context = vm.createContext({
    console, sessionStorage: {getItem() {return null;}},
    document: {addEventListener() {}, getElementById: element, createElement: () => ({dataset: {}, style: {setProperty() {}}}),
      querySelector: () => element('overview'), querySelectorAll: () => [],
      documentElement: {getAttribute: () => 'dark'}},
    getComputedStyle: () => ({getPropertyValue: () => '#888'}),
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    Date.now = () => 300;
    state.nodes = {node1: {name: 'Node 1', keys: {temperature: 'temp-1'}},
                   node2: {name: 'Node 2', keys: {temperature: 'temp-2'}}};
    state.selectedNodeId = 'node1';
    state.telemetryHistory = {node1: {temperature: []}, node2: {temperature: []}};
    state.latestNodeValues = {node1: {}, node2: {}};
    state.activeAlarms = {node1: {}, node2: {}};
    globalThis.updates = {cards: 0, alarms: 0, overview: 0, charts: 0};
    updateUICard = () => updates.cards++;
    globalThis.realValidateThresholdForNode = validateThresholdForNode;
    validateThresholdForNode = () => updates.alarms++;
    chartInstance = {};
    globalThis.realRenderChart = renderChart;
    renderChart = () => updates.charts++;
    globalThis.realOverview = updateNodeOverviewCardUI;
    updateNodeOverviewCardUI = () => updates.overview++;
  `, context);
  context.element = element;
  return context;
}

function processPoint(context, timestamp, value, key = 'temp-1') {
  context.packet = {[key]: [{ts: timestamp, value: String(value)}]};
  vm.runInContext('processRealtimeData(packet)', context);
}

test('repeated HTTP/WebSocket samples do not repaint cards, alarms or chart', () => {
  const context = createContext();
  processPoint(context, 100, 25);
  for (let i = 0; i < 10; i++) processPoint(context, 100, 25);
  assert.deepEqual({...context.updates}, {cards: 1, alarms: 1, overview: 1, charts: 1});
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature.length', context), 1);
});

test('late responses cannot rewind the current value', () => {
  const context = createContext();
  processPoint(context, 100, 25);
  processPoint(context, 99, 40);
  assert.equal(vm.runInContext('state.latestNodeValues.node1.temperature', context), 25);
  assert.equal(context.updates.cards, 1);
  assert.equal(context.updates.alarms, 1);
});

test('a newer sample still extends history when its value is unchanged', () => {
  const context = createContext();
  processPoint(context, 100, 25);
  processPoint(context, 101, 25);
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature.length', context), 2);
  assert.equal(context.updates.charts, 2);
});

test('email opt-in catches an active breach once and re-arms after recovery', () => {
  const context = createContext();
  const requests = [];
  context.fetch = async (url, options) => {
    requests.push({url, authorization: options.headers['X-Authorization'], body: JSON.parse(options.body)});
    return {ok: true};
  };
  vm.runInContext(`
    validateThresholdForNode = realValidateThresholdForNode;
    addLogEntry = playBuzzer = () => {};
    state.token = 'demo-token';
    state.selectedNodeId = null;
    state.selectedDeviceName = 'P1';

    validateThresholdForNode('node1', 'temperature', 38);
    emailSettings = {enabled: true, to: 'recipient@example.test'};
    state.latestNodeTimestamps.node1 = {temperature: 110};
    state.replayedKeys.add('temp-1');
    validateThresholdForNode('node1', 'temperature', 38);
    validateThresholdForNode('node1', 'temperature', 39);
    validateThresholdForNode('node1', 'temperature', 25);
    state.latestNodeTimestamps.node1.temperature = 120;
    validateThresholdForNode('node1', 'temperature', 14);
  `, context);
  assert.deepEqual(requests.map(({url, authorization, body}) => [url, authorization, body.to]), [
    ['/api/notifications/email', 'Bearer demo-token', 'recipient@example.test'],
    ['/api/notifications/email', 'Bearer demo-token', 'recipient@example.test'],
  ]);
  assert.deepEqual(requests.map(({body}) => body.alert), [
    {device: 'P1', node: 'Node 1', metric: 'temperature', value: 38, direction: 'above', limit: 35, timestamp: 110, replayed: true},
    {device: 'P1', node: 'Node 1', metric: 'temperature', value: 14, direction: 'below', limit: 15, timestamp: 120, replayed: true},
  ]);
});

test('corrected values update the existing timestamp instead of duplicating it', () => {
  const context = createContext();
  processPoint(context, 100, 25);
  processPoint(context, 100, 26);
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature.length', context), 1);
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature[0].y', context), 26);
  assert.equal(context.updates.charts, 2);
});

test('model email opt-in sends an active APP warning once and re-arms after recovery', () => {
  const context = createContext();
  const requests = [];
  context.fetch = async (url, options) => {
    requests.push({url, body: JSON.parse(options.body)});
    return {ok: true};
  };
  vm.runInContext(`
    addLogEntry = () => {};
    state.token = 'demo-token';
    state.selectedDeviceName = 'P1';
    const appAlert = {key: 'app', level: 1, risk_percent: 99.1, coveredByThreshold: false};
    EcoSenseDashboard.syncRiskEmails('node1', [appAlert], 110, true);
    emailSettings = {enabled: true, to: 'recipient@example.test'};
    EcoSenseDashboard.syncRiskEmails('node1', [appAlert], 110, true);
    EcoSenseDashboard.syncRiskEmails('node1', [appAlert], 120, true);
    EcoSenseDashboard.syncRiskEmails('node1', [], 130, true);
    EcoSenseDashboard.syncRiskEmails('node1', [{...appAlert, coveredByThreshold: true}], 140, true);
    EcoSenseDashboard.syncRiskEmails('node1', [appAlert], 150, true);
  `, context);
  assert.deepEqual(requests.map(({url}) => url), ['/api/notifications/email', '/api/notifications/email']);
  const expected = {kind: 'model', device: 'P1', node: 'Node 1', risk: 'app', level: 1, risk_percent: 99.1, replayed: true};
  assert.deepEqual(requests.map(({body}) => body), [110, 150].map(timestamp => ({
    to: 'recipient@example.test', alert: {...expected, timestamp},
  })));
});

test('sample data fills missing channels without replacing ThingsBoard values', () => {
  const context = createContext();
  vm.runInContext(`
    initializeTelemetryNodes(buildDeviceNodes(['temp_1', 'node5_temperature']));
    processRealtimeData({'temp_1': [[100, 25]]});
    processRealtimeData({'temp-1': [[200, 21]], 'temp-5': [[200, 22]]}, true);
  `, context);
  assert.equal(vm.runInContext('state.latestNodeValues.node1.temperature', context), 25);
  assert.equal(vm.runInContext('state.latestNodeValues.node5.temperature', context), 22);
  assert.equal(vm.runInContext("isReplayMetric('node5', 'temperature')", context), true);

  vm.runInContext(`
    processRealtimeData({'node5_temperature': [[150, 26]]});
    processRealtimeData({'temp-5': [[300, 22]]}, true);
  `, context);
  assert.equal(vm.runInContext('JSON.stringify(state.telemetryHistory.node5.temperature)', context), '[{"x":150,"y":26}]');
  assert.equal(vm.runInContext("isReplayMetric('node5', 'temperature')", context), false);
  assert.equal(vm.runInContext('state.latestNodeValues.node5.temperature', context), 26);
});

test('stale measurements yield to replay and fresh history can recover through remapped keys', () => {
  const context = createContext();
  vm.runInContext(`
    initializeTelemetryNodes(buildDeviceNodes([]));
    processRealtimeData({'temp-1': [[100, 25]]});
    Date.now = () => 70000;
    processRealtimeData({'temp-1': [[70000, 21]], 'temp-5': [[70000, 22]]}, true);
    state.nodes = buildDeviceNodes(['temp_1', 'node5_temperature']);
    processRealtimeData({'temp_1': [[200, 30]]});
  `, context);
  assert.equal(vm.runInContext('state.latestNodeValues.node1.temperature', context), 21);
  assert.equal(vm.runInContext("isReplayMetric('node1', 'temperature')", context), true);
  assert.equal(vm.runInContext("isReplayMetric('node5', 'temperature')", context), true);

  vm.runInContext(`
    processRealtimeData({'temp_1': [{ts: 69900, value: '26'}, {ts: 68000, value: '25'}]}, false, true);
    processRealtimeData({'temp-1': [[71000, 19]]}, true);
  `, context);
  assert.equal(vm.runInContext('JSON.stringify(state.telemetryHistory.node1.temperature)', context), '[{"x":68000,"y":25},{"x":69900,"y":26}]');
  assert.equal(vm.runInContext("isReplayMetric('node1', 'temperature')", context), false);
  assert.equal(vm.runInContext("isReplayMetric('node5', 'temperature')", context), true);
});

test('background node updates redraw the comparison only for the chart metric', () => {
  const context = createContext();
  vm.runInContext('initializeTelemetryNodes(buildDeviceNodes([]))', context);
  processPoint(context, 100, 25, 'temp-2');
  processPoint(context, 100, 800, 'co2-2');
  assert.equal(vm.runInContext('state.latestNodeValues.node2.temperature', context), 25);
  assert.equal(vm.runInContext('state.latestNodeValues.node2.co2', context), 800);
  assert.equal(context.updates.overview, 2);
  assert.equal(context.updates.cards, 0);
  assert.equal(context.updates.charts, 1);
});

test('switching barns keeps the original sample stream and each timeline', () => {
  const context = createContext();
  vm.runInContext(`
    globalThis.EventSource = class {
      addEventListener() {}
      close() {this.closed = true;}
    };
    addLogEntry = renderNodeOverviewCards = selectNode = updateConnectionStatus = () => {};
    state.devices = ['P1', 'P2'].map(name => ({name, id: {id: name}}));
    onDeviceSelected('P1');
    const stream = state.sampleStream;
    stream.onmessage({data: '{"temp-1":[[100,21]]}'});
    const firstHistory = state.telemetryHistory.node1.temperature;
    onDeviceSelected('P2');
    const secondHistory = state.telemetryHistory.node1.temperature;
    stream.onmessage({data: '{"temp-1":[[200,22]]}'});
    onDeviceSelected('P1');
    globalThis.sameStream = stream === state.sampleStream && !stream.closed;
    globalThis.restoredHistory = state.telemetryHistory.node1.temperature === firstHistory;
    globalThis.distinctHistories = firstHistory !== secondHistory;
    globalThis.histories = JSON.stringify([firstHistory, secondHistory]);
  `, context);
  assert.equal(context.sameStream, true);
  assert.equal(context.restoredHistory, true);
  assert.equal(context.distinctHistories, true);
  const [p1, p2] = JSON.parse(context.histories);
  assert.deepEqual(p1.map(point => point.x), [100, 200]);
  assert.deepEqual(p2.map(point => point.x), [100, 200]);
  assert.equal(vm.runInContext('state.timelineEnd', context), 200);
});

test('invalid numbers and timestamps do not enter history', () => {
  const context = createContext();
  processPoint(context, 'invalid', 25);
  processPoint(context, 100, 'Infinity');
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature.length', context), 0);
  assert.equal(context.updates.cards, 0);
});

test('unchanged overview content keeps its DOM instead of replacing it', () => {
  const context = createContext();
  vm.runInContext(`
    state.latestNodeValues.node1 = {temperature: 25, humidity: 60};
    realOverview('node1');
    realOverview('node1');
  `, context);
  assert.equal(context.element('overview').writes, 1);
  vm.runInContext(`state.latestNodeValues.node1.temperature = 26; realOverview('node1');`, context);
  assert.equal(context.element('overview').writes, 2);
});

test('chart controls compare the same metric across five nodes in one chart', () => {
  const context = createContext();
  vm.runInContext(`
    renderChart = realRenderChart;
    chartInstance = null;
    globalThis.charts = [];
    globalThis.EcoSenseTelemetryChart = class {
      constructor() {charts.push(this);}
      draw(options) {this.options = options;}
    };
    initializeTelemetryNodes(buildDeviceNodes([]));
    const now = Date.now();
    state.telemetryHistory.node1.temperature = [{x: now, y: 24}];
    state.telemetryHistory.node1.co2 = [{x: now - 5000, y: 820}, {x: now, y: 825}];
    processRealtimeData({'co2-2': [[now, 850]]}, true);
    setupChartControls();
    renderChart();
    renderChart();
  `, context);
  assert.equal(context.charts.length, 1);
  assert.equal(context.charts[0].options.unit, '°C');
  const metric = context.element('chart-metric');
  assert.equal(metric.handlers.change.length, 1);
  metric.value = 'co2';
  metric.handlers.change[0]();
  assert.equal(context.charts.length, 1);
  const {series, unit, viewKey} = context.charts[0].options;
  assert.equal(unit, 'ppm');
  assert.match(viewKey, /:co2$/);
  assert.deepEqual(Array.from(series, node => node.name), ['Node 1', 'Node 2', 'Node 3', 'Node 4', 'Node 5']);
  assert.deepEqual(Array.from(series[0].data, point => point.y), [820, 825]);
  assert.equal(series[1].data[0].y, 850);
  assert.equal(series[1].sample, true);
});

test('chat snapshot uses only the selected node and the oldest required metric timestamp', () => {
  const context = createContext();
  vm.runInContext(`
    state.selectedDeviceId = 'device-1'; state.selectedDeviceName = 'P1';
    state.latestNodeValues.node1 = {temperature: 27, humidity: 90, co2: 700};
    state.latestNodeValues.node2 = {temperature: 33, humidity: 86, co2: 3200};
    state.latestNodeTimestamps.node1 = {temperature: 100, humidity: 200, co2: 300};
  `, context);
  const snapshot = vm.runInContext('EcoSenseDashboard.getSnapshot()', context);
  assert.deepEqual({...snapshot.conditions}, {temperature_c: 27, humidity_pct: 90, co2_ppm: 700});
  assert.equal(snapshot.telemetry.timestamp, 100);
  vm.runInContext('delete state.latestNodeTimestamps.node1.co2', context);
  assert.equal(vm.runInContext('EcoSenseDashboard.getSnapshot().telemetry.timestamp', context), null);
});
