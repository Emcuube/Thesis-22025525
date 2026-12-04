const express = require('express');
const crypto = require('node:crypto');
const {createChatService} = require('./service');

function createChatRouter({service, fetchImpl = fetch, env = process.env, authorize} = {}) {
  service ||= createChatService({fetchImpl, env});
  const router = express.Router();
  const authenticated = new Map();
  const counters = new Map();
  const active = {chat: 0, risk: 0};
  const requireAuth = env.NODE_ENV === 'production' || env.CHAT_REQUIRE_AUTH === 'true';

  async function checkAuth(req) {
    if (authorize) return authorize(req);
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!requireAuth && local) return true;
    const token = req.get('X-Authorization');
    if (!token || !/^Bearer [A-Za-z0-9._-]+$/.test(token)) return false;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    if ((authenticated.get(hash) || 0) > Date.now()) return true;
    try {
      const response = await fetchImpl('https://thingsboard.cloud/api/auth/user',
        {headers: {'X-Authorization': token}, signal: AbortSignal.timeout(5000)});
      if (!response.ok) return false;
      if (authenticated.size > 1000) authenticated.clear();
      authenticated.set(hash, Date.now() + 60000);
      return true;
    } catch {return false;}
  }

  router.use((_req, res, next) => {res.set('Cache-Control', 'no-store'); next();});
  router.use(express.json({limit: '6mb', inflate: false}));
  router.use((error, _req, res, next) => {
    if (error.type === 'entity.too.large') return res.status(413).json({message: 'Ảnh quá lớn. Chọn ảnh tối đa 4 MB sau khi thu nhỏ.'});
    if (error.status === 400 || error.status === 415) return res.status(error.status).json({message: 'Nội dung gửi lên không hợp lệ.'});
    next(error);
  });
  router.get('/status', async (_req, res) => {
    try {res.json(await service.status());}
    catch {res.status(503).json({message: 'Chưa kiểm tra được kết nối trợ lý.'});}
  });
  router.post(['/', '/risk'], async (req, res) => {
    const origin = req.get('Origin');
    if (origin) {
      try {if (new URL(origin).host !== req.get('Host')) return res.status(403).json({message: 'Origin không hợp lệ.'});}
      catch {return res.status(403).json({message: 'Origin không hợp lệ.'});}
    }
    const channel = req.path.replace(/\/$/, '') === '/risk' ? 'risk' : 'chat';
    const identity = `${channel}:${req.socket.remoteAddress}`;
    if (counters.size > 1000) counters.clear();
    const now = Date.now();
    const count = counters.get(identity);
    const window = count && now < count.expires ? count : {n: 0, expires: now + 60000};
    if (++window.n > (channel === 'risk' ? 120 : 20) || active[channel] >= 2) {
      return res.status(429).json({message: 'Dịch vụ đang bận. Bạn thử lại sau ít giây nhé.'});
    }
    counters.set(identity, window);
    if (!(await checkAuth(req))) return res.status(401).json({message: 'Vui lòng đăng nhập ThingsBoard để sử dụng trợ lý.'});
    if (active[channel] >= 2) return res.status(429).json({message: 'Dịch vụ đang bận. Bạn thử lại sau ít giây nhé.'});
    active[channel]++;
    try {res.json(await (channel === 'risk' ? service.liveRisk(req.body) : service.chat(req.body)));}
    catch (error) {
      const status = [400, 503].includes(error.status) ? error.status : 500;
      res.status(status).json({message: status === 500 ? 'Chưa xử lý được câu hỏi; bạn thử lại nhé.' : error.message,
        code: error.code || (status === 400 ? 'invalid_request' : 'chat_unavailable')});
    } finally {active[channel]--;}
  });
  return router;
}

module.exports = {createChatRouter};
