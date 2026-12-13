const express = require('express');
const cors = require('cors');
const path = require('node:path');
const fs = require('node:fs');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const {createChatRouter} = require('./chat/router');
const {createEmailRouter} = require('./notifications/email');
const {replayTelemetry, toDemoPacket} = require('./telemetry/replay');
const {THINGSBOARD_HOST, isLocalDashboardRequest, createThingsBoardAuthorizer} = require('./thingsboard-auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Keep the local sensor archive on the dashboard origin.
app.get('/api/telemetry/archive/:barn', async (req, res) => {
  const {barn} = req.params;
  res.set('Cache-Control', 'no-store');
  if (!isLocalDashboardRequest(req)) return res.sendStatus(403);
  if (barn !== 'P1' && barn !== 'P2') return res.sendStatus(404);

  try {
    const file = path.join(__dirname, 'data', 'telemetry-archive.json');
    const archive = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    res.json({bucketMs: archive.bucketMs, history: archive.history[barn]});
  } catch (error) {
    const status = error.code === 'ENOENT' ? 404 : 503;
    res.status(status).json({message: 'Chưa đọc được bản lưu cảm biến.'});
  }
});

app.use('/api/notifications/email', (req, res, next) => {
  if (!isLocalDashboardRequest(req)) return res.status(403).json({message: 'Gửi email từ dashboard localhost.'});
  next();
}, createEmailRouter({authorize: createThingsBoardAuthorizer()}));

// Middlewares
app.use(cors());
// The chat has a separate bounded JSON parser for base64 image attachments.
app.use('/api/chat', createChatRouter());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Send three chart points at startup, then continue the replay every 5 seconds.
app.get('/api/telemetry/simulated', async (_req, res) => {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  res.set({'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'});
  res.flushHeaders();

  try {
    const file = path.join(__dirname, 'data', 'telemetry-simulated.json');
    for await (const sample of replayTelemetry(file, {initialSamples: 3, signal: controller.signal})) {
      if (!res.write(`data: ${JSON.stringify(toDemoPacket(sample))}\n\n`)) {
        res.destroy();
        break;
      }
    }
    if (!controller.signal.aborted) res.write('event: replay-end\ndata: {}\n\n');
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error('Simulated telemetry replay:', error.message);
      res.write('event: replay-error\ndata: {}\n\n');
    }
  } finally {
    if (!res.destroyed) res.end();
  }
});

// Helper function to forward headers, specifically X-Authorization
function getHeaders(req) {
  const headers = {
    'Content-Type': 'application/json'
  };
  if (req.headers['x-authorization']) {
    headers['X-Authorization'] = req.headers['x-authorization'];
  }
  return headers;
}

// 1. Auth Proxy Route
app.post('/proxy/api/auth/login', async (req, res) => {
  try {
    console.log(`[PROXY] Login request for: ${req.body.username}`);
    const response = await fetch(`${THINGSBOARD_HOST}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(req.body)
    });

    const data = await response.json();
    console.log(`[PROXY] Login response status: ${response.status}`);
    
    if (!response.ok) {
      return res.status(response.status).json(data);
    }
    
    res.json(data);
  } catch (error) {
    console.error('Error proxying login:', error);
    res.status(500).json({ message: 'Internal server error during ThingsBoard login connection' });
  }
});

// 2. Tenant Devices Proxy Route
app.get('/proxy/api/tenant/devices', async (req, res) => {
  try {
    const query = new URLSearchParams(req.query).toString();
    const url = `${THINGSBOARD_HOST}/api/tenant/devices?${query}`;
    console.log(`[PROXY] Fetching devices: ${url}`);

    const response = await fetch(url, {
      method: 'GET',
      headers: getHeaders(req)
    });

    const data = await response.json();
    console.log(`[PROXY] Fetching devices status: ${response.status}, count: ${data.data ? data.data.length : 0}`);

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (error) {
    console.error('Error proxying tenant devices:', error);
    res.status(500).json({ message: 'Failed to fetch devices list' });
  }
});

// 3. Telemetry Time Series Proxy Route
app.get('/proxy/api/plugins/telemetry/DEVICE/:deviceId/values/timeseries', async (req, res) => {
  try {
    const { deviceId } = req.params;
    const query = new URLSearchParams(req.query).toString();
    const url = `${THINGSBOARD_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/values/timeseries?${query}`;
    console.log(`[PROXY] Fetching telemetry for ${deviceId}: ${url}`);

    const response = await fetch(url, {
      method: 'GET',
      headers: getHeaders(req)
    });

    const data = await response.json();
    console.log(`[PROXY] Telemetry response for ${deviceId}:`, JSON.stringify(data));

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (error) {
    console.error('Error proxying telemetry timeseries:', error);
    res.status(500).json({ message: 'Failed to fetch telemetry data' });
  }
});

// 4. Telemetry Keys Proxy Route
app.get('/proxy/api/plugins/telemetry/DEVICE/:deviceId/keys/timeseries', async (req, res) => {
  try {
    const { deviceId } = req.params;
    const url = `${THINGSBOARD_HOST}/api/plugins/telemetry/DEVICE/${deviceId}/keys/timeseries`;
    console.log(`[PROXY] Fetching timeseries keys for ${deviceId}: ${url}`);

    const response = await fetch(url, {
      method: 'GET',
      headers: getHeaders(req)
    });

    const data = await response.json();
    console.log(`[PROXY] Timeseries keys for ${deviceId}:`, JSON.stringify(data));

    if (!response.ok) {
      return res.status(response.status).json(data);
    }

    res.json(data);
  } catch (error) {
    console.error('Error proxying telemetry keys:', error);
    res.status(500).json({ message: 'Failed to fetch telemetry keys' });
  }
});



// Start the server
app.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});
