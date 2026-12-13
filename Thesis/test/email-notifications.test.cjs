const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const {createEmailRouter} = require('../notifications/email');

const smtp = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'sender@example.test',
  SMTP_PASS: 'fake-password',
};
const to = 'recipient@example.test';

async function requests(t, {env = smtp, createTransport} = {}) {
  const app = express();
  app.use('/api/notifications/email', createEmailRouter({
    env,
    createTransport,
    authorize: req => req.get('X-Authorization') === 'Bearer demo-token',
  }));
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    listening.on('error', reject);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  return (body, authenticated = true) => fetch(
    `http://127.0.0.1:${server.address().port}/api/notifications/email`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated && {'X-Authorization': 'Bearer demo-token'}),
      },
      body: JSON.stringify(body),
    }
  );
}

test('email sends a test and alerts for readings above or below limits', async t => {
  const sent = [];
  const post = await requests(t, {createTransport(options) {
    assert.equal(options.port, 587);
    assert.equal(options.secure, false);
    assert.equal(options.requireTLS, true);
    assert.equal(options.connectionTimeout, 15000);
    return {sendMail: async message => {
      sent.push(message);
      return {accepted: [message.to]};
    }};
  }});
  assert.equal((await post({to})).status, 200);
  const alert = {
    device: 'P2',
    node: 'Node 3',
    metric: 'co2',
    value: 1350,
    limit: 1000,
    direction: 'above',
    timestamp: Date.UTC(2026, 11, 7, 18),
    replayed: true,
  };
  assert.equal((await post({to: 'other@example.test', alert})).status, 200);
  assert.equal((await post({to, alert: {
    ...alert,
    metric: 'temperature',
    value: 13,
    limit: 14,
    direction: 'below',
  }})).status, 200);
  assert.equal(sent[0].to, to);
  assert.equal(sent[0].from, smtp.SMTP_USER);
  assert.match(sent[0].subject, /Email thử/);
  assert.equal(sent[1].to, 'other@example.test');
  assert.match(sent[1].subject, /Vượt ngưỡng CO₂.*P2.*Node 3/);
  assert.match(sent[1].text, /1\.350 ppm.*cao hơn ngưỡng 1\.000 ppm/);
  assert.doesNotMatch(sent[1].text, /dữ liệu mẫu/);
  assert.match(sent[2].subject, /Dưới ngưỡng Nhiệt độ.*P2.*Node 3/);
  assert.match(sent[2].text, /13 °C.*thấp hơn ngưỡng 14 °C/);
  assert.doesNotMatch(sent[2].text, /dữ liệu mẫu/);
});

test('email sends a model risk alert and rejects invalid model scores', async t => {
  const sent = [];
  const post = await requests(t, {createTransport() {
    return {sendMail: async message => {
      sent.push(message);
      return {accepted: [message.to]};
    }};
  }});
  const alert = {
    kind: 'model',
    device: 'P1',
    node: 'Node 1',
    risk: 'app',
    level: 1,
    risk_percent: 99.1,
    timestamp: Date.UTC(2026, 11, 7, 16, 52),
    replayed: true,
  };
  assert.equal((await post({to, alert})).status, 200);
  for (const invalid of [{risk: '__proto__'}, {risk_percent: 101}, {risk_percent: '99.1'}, {level: 0}]) {
    assert.equal((await post({to, alert: {...alert, ...invalid}})).status, 400);
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, to);
  assert.match(sent[0].subject, /nguy cơ Viêm phổi – màng phổi \(APP\).*P1.*Node 1/);
  assert.match(sent[0].text, /99,1% điểm cảnh báo/);
  assert.match(sent[0].text, /Thời điểm đo/);
  assert.doesNotMatch(sent[0].text, /dữ liệu mẫu/);
});

test('email requires authorization, a single recipient and SMTP configuration', async t => {
  const post = await requests(t, {env: {}, createTransport() {assert.fail('Cannot use SMTP');}});
  assert.equal((await post({to}, false)).status, 401);
  assert.equal((await post({to: 'one@example.test,two@example.test'})).status, 400);
  assert.equal((await post({to, alert: {device: 'P1', node: {toString: null}}})).status, 400);
  const missing = await post({to});
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).message, /Chưa cấu hình email gửi/);
});

test('email reports a failure when the relay does not accept a message', async t => {
  const post = await requests(t, {env: {...smtp, SMTP_PORT: '465'}, createTransport(options) {
    assert.equal(options.secure, true);
    return {sendMail: async () => ({accepted: []})};
  }});
  const rejected = await post({to});
  assert.equal(rejected.status, 502);
  assert.match((await rejected.json()).message, /chưa nhận email/);
});

test('email describes DNS failures without exposing SMTP diagnostic text', async t => {
  const post = await requests(t, {createTransport() {
    return {sendMail: async () => {
      throw Object.assign(new Error('private relay details'), {code: 'EDNS'});
    }};
  }});
  const failed = await post({to});
  assert.equal(failed.status, 502);
  const {message} = await failed.json();
  assert.match(message, /phân giải được địa chỉ/);
  assert.doesNotMatch(message, /private relay details/);
});
