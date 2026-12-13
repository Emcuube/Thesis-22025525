const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');

function device(id, name) {
  return {id: {id}, name};
}

function createContext(devices = [device('device-1', 'P1'), device('device-2', 'P2')], status = 200) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      listeners: {}, children: [], value: '', textContent: '',
      set innerHTML(_) {this.children.length = 0;},
      addEventListener(type, callback) {(this.listeners[type] ||= []).push(callback);},
      dispatchEvent(event) {for (const callback of this.listeners[event.type] || []) callback({target: this});},
      appendChild(child) {this.children.push(child);},
    });
    return elements.get(id);
  }
  const context = vm.createContext({
    AbortSignal,
    console: {log() {}, error() {}, warn() {}},
    document: {addEventListener() {}, getElementById: element,
               createElement: () => ({value: '', textContent: ''})},
    sessionStorage: {getItem() {return null;}},
    Event: class {constructor(type) {this.type = type;}},
    fetch: async () => ({ok: status === 200, status, json: async () => ({data: devices})}),
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    globalThis.loadedDevices = [];
    globalThis.loggedOut = false;
    onDeviceSelected = async id => {loadedDevices.push(id);};
    logout = () => {loggedOut = true;};
  `, context);
  return context;
}

function options(context) {
  return context.document.getElementById('device-select').children.map(({value, textContent}) => [value, textContent]);
}

test('dashboard selects P1 and lists only P1/P2 under their canonical labels', async () => {
  const context = createContext([
    device('unrelated', 'Chuồng 1'),
    device('p10', 'P10'),
    device('device-2', 'Pi_2'),
    device('unrelated-p2', 'P2 spare'),
    device('device-1', ' p-1 '),
  ]);
  await vm.runInContext('loadDevices()', context);
  assert.deepEqual(Array.from(context.loadedDevices), ['device-1']);
  assert.deepEqual(options(context), [['device-1', 'P1'], ['device-2', 'P2']]);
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
  assert.deepEqual(Array.from(context.loadedDevices), ['device-1', 'device-1', 'device-2']);
});

test('the device list keeps both barns when ThingsBoard reports just one', async () => {
  const context = createContext([device('device-2', 'P2')]);
  await vm.runInContext('loadDevices()', context);
  assert.deepEqual(Array.from(context.loadedDevices), ['sample-P1']);
  assert.deepEqual(options(context), [['sample-P1', 'P1'], ['device-2', 'P2']]);
});

test('the device list keeps both barns when ThingsBoard denies access to the list', async () => {
  const context = createContext([], 403);
  await vm.runInContext('loadDevices()', context);
  assert.deepEqual(Array.from(context.loadedDevices), ['sample-P1']);
  assert.deepEqual(options(context), [['sample-P1', 'P1'], ['sample-P2', 'P2']]);
});

test('dashboard logs out when ThingsBoard rejects the session', async () => {
  const context = createContext([], 401);
  await vm.runInContext('loadDevices()', context);
  assert.ok(context.loggedOut);
  assert.deepEqual(Array.from(context.loadedDevices), []);
});
