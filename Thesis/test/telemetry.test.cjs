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
      const item = {dataset: {}, writes: 0, handlers: {},
        addEventListener(type, callback) {(this.handlers[type] ||= []).push(callback);}};
      Object.defineProperty(item, 'innerHTML', {
        get() {return this.html || '';}, set(value) {this.html = value; this.writes++;},
      });
      elements.set(id, item);
    }
    return elements.get(id);
  }
  const chartTabs = [element('tab1'), element('tab2'), element('tab3')];
  const context = vm.createContext({
    console, sessionStorage: {getItem() {return null;}},
    document: {addEventListener() {}, getElementById: element,
      querySelector: () => element('overview'), querySelectorAll: () => chartTabs,
      documentElement: {getAttribute: () => 'dark'}},
    getComputedStyle: () => ({getPropertyValue: () => '#888'}),
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    state.nodes = {node1: {name: 'Node 1', keys: {temperature: 'temp-1'}},
                   node2: {name: 'Node 2', keys: {temperature: 'temp-2'}}};
    state.selectedNodeId = 'node1';
    state.telemetryHistory = {node1: {temperature: []}, node2: {temperature: []}};
    state.latestNodeValues = {node1: {}, node2: {}};
    state.activeAlarms = {node1: {}, node2: {}};
    globalThis.updates = {cards: 0, alarms: 0, overview: 0, charts: 0};
    updateUICard = () => updates.cards++;
    validateThresholdForNode = () => updates.alarms++;
    updateExtremesForNode = () => {};
    chartInstance = {};
    updateChartData = () => updates.charts++;
    globalThis.realOverview = updateNodeOverviewCardUI;
    updateNodeOverviewCardUI = () => updates.overview++;
  `, context);
  context.element = element;
  context.chartTabs = chartTabs;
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

test('corrected values update the existing timestamp instead of duplicating it', () => {
  const context = createContext();
  processPoint(context, 100, 25);
  processPoint(context, 100, 26);
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature.length', context), 1);
  assert.equal(vm.runInContext('state.telemetryHistory.node1.temperature[0].y', context), 26);
  assert.equal(context.updates.charts, 2);
});

test('background node data does not redraw the selected node chart', () => {
  const context = createContext();
  processPoint(context, 100, 25, 'temp-2');
  assert.equal(vm.runInContext('state.latestNodeValues.node2.temperature', context), 25);
  assert.equal(context.updates.overview, 1);
  assert.equal(context.updates.cards, 0);
  assert.equal(context.updates.charts, 0);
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

test('replacing charts destroys the old instance without adding tab listeners', () => {
  const context = createContext();
  vm.runInContext(`
    chartInstance = null;
    globalThis.charts = [];
    globalThis.ApexCharts = class {
      constructor(element, options) {this.options = options; this.destroyed = 0; charts.push(this);}
      render() {}
      destroy() {this.destroyed++;}
    };
    setupChartTabs();
    renderChart();
    renderChart();
  `, context);
  assert.equal(context.charts.length, 2);
  assert.equal(context.charts[0].destroyed, 1);
  assert.equal(context.charts[1].options.chart.animations.enabled, false);
  for (const tab of context.chartTabs) assert.equal(tab.handlers.click.length, 1);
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
