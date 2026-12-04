const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

function createContext(devices = [{id: {id: 'device-1'}, name: 'P1'}, {id: {id: 'device-2'}, name: 'P2'}]) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      listeners: {}, children: [], innerHTML: '', value: '', textContent: '',
      addEventListener(type, callback) {(this.listeners[type] ||= []).push(callback);},
      dispatchEvent(event) {for (const callback of this.listeners[event.type] || []) callback({target: this});},
      appendChild(child) {this.children.push(child);},
    });
    return elements.get(id);
  }
  const context = vm.createContext({
    console: {log() {}, error() {}, warn() {}},
    document: {addEventListener() {}, getElementById: element,
               createElement: () => ({value: '', textContent: ''})},
    sessionStorage: {getItem() {return null;}},
    Event: class {constructor(type) {this.type = type;}},
    fetch: async () => ({ok: true, status: 200, json: async () => ({data: devices})}),
  });
  vm.runInContext(source, context);
  vm.runInContext('globalThis.loadedDevices = []; onDeviceSelected = async (id) => {loadedDevices.push(id);};', context);
  return context;
}

test('dashboard starts simulation automatically and also lists the real devices', async () => {
  const context = createContext();
  await vm.runInContext('loadDevices()', context);
  assert.deepEqual(Array.from(context.loadedDevices), ['simulation']);
  assert.deepEqual(context.document.getElementById('device-select').children.map(option => option.value), ['device-1', 'device-2']);
});

test('reloading the list does not multiply user selection handlers', async () => {
  const context = createContext();
  vm.runInContext('setupForms()', context);
  await vm.runInContext('loadDevices()', context);
  await vm.runInContext('loadDevices()', context);
  const select = context.document.getElementById('device-select');
  assert.equal(select.listeners.change.length, 1);
  select.value = 'device-2';
  select.dispatchEvent({type: 'change'});
  assert.deepEqual(Array.from(context.loadedDevices), ['simulation', 'simulation', 'device-2']);
});

test('dashboard can show simulated telemetry with an empty ThingsBoard device list', async () => {
  const context = createContext([]);
  await vm.runInContext('loadDevices()', context);
  assert.deepEqual(Array.from(context.loadedDevices), ['simulation']);
  assert.match(context.document.getElementById('device-select').innerHTML, /Chuồng 1/);
});
