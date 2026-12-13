const {createHash} = require('node:crypto');

const THINGSBOARD_HOST = 'https://thingsboard.cloud';

function isLoopback(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
}

function isLocalDashboardRequest(req) {
  const origin = req.get('Origin');
  const fetchSite = req.get('Sec-Fetch-Site');
  return isLoopback(req) && ['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) &&
    (!origin || origin === `${req.protocol}://${req.get('Host')}`) &&
    (!fetchSite || fetchSite === 'same-origin' || fetchSite === 'none');
}

function createThingsBoardAuthorizer({fetchImpl = fetch, allowLocal = false} = {}) {
  const authenticated = new Map();
  return async function authorize(req) {
    if (allowLocal && isLoopback(req)) return true;
    const token = req.get('X-Authorization');
    if (!token || !/^Bearer [A-Za-z0-9._-]+$/.test(token)) return false;
    const hash = createHash('sha256').update(token).digest('hex');
    if ((authenticated.get(hash) || 0) > Date.now()) return true;
    try {
      const response = await fetchImpl(`${THINGSBOARD_HOST}/api/auth/user`, {
        headers: {'X-Authorization': token},
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return false;
      if (authenticated.size > 1000) authenticated.clear();
      authenticated.set(hash, Date.now() + 60000);
      return true;
    } catch {
      return false;
    }
  };
}

module.exports = {THINGSBOARD_HOST, isLocalDashboardRequest, createThingsBoardAuthorizer};
