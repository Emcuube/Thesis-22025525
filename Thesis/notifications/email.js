const express = require('express');

const metrics = {
  temperature: {label: 'Nhiệt độ', unit: '°C'},
  humidity: {label: 'Độ ẩm', unit: '%RH'},
  co2: {label: 'CO₂', unit: 'ppm'},
  aqi: {label: 'AQI', unit: ''},
  tvoc: {label: 'TVOC', unit: 'mg/m³'},
};
const smtpFailureMessages = {
  EDNS: 'Chưa phân giải được địa chỉ máy chủ SMTP. Kiểm tra kết nối mạng rồi thử lại.',
  EAUTH: 'Máy chủ SMTP từ chối đăng nhập. Kiểm tra Gmail gửi và mật khẩu ứng dụng.',
  ETIMEDOUT: 'Kết nối tới máy chủ SMTP hết thời gian. Thử lại sau khi kiểm tra mạng.',
  ECONNECTION: 'Chưa kết nối được máy chủ SMTP. Kiểm tra mạng và cổng SMTP.',
  ESOCKET: 'Kết nối tới máy chủ SMTP bị gián đoạn. Thử lại sau khi kiểm tra mạng.',
  EENVELOPE: 'Máy chủ SMTP từ chối địa chỉ gửi hoặc người nhận. Kiểm tra lại hai địa chỉ email.',
  ETLS: 'Chưa thiết lập được kết nối bảo mật tới SMTP. Kiểm tra cổng và cấu hình TLS.',
};
const modelRisks = {
  app: 'Viêm phổi – màng phổi (APP)',
  ped: 'Tiêu chảy PED',
  ecoli: 'Tiêu chảy do E. coli',
  heat_stress: 'Stress nhiệt',
};

function emailAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  const match = /^([a-z0-9.!#$%&'*+/=?^_`{|}~-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(address);
  if (!match || address.length > 254) return null;
  const [, local, domain] = match;
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (domain.split('.').some(label => label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null;
  return address;
}

function smtpSettings(env) {
  const host = env.SMTP_HOST?.trim();
  const port = Number(env.SMTP_PORT || 587);
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASS;
  const from = emailAddress(env.SMTP_FROM || user);
  if (!host || !from || !Number.isInteger(port) || port < 1 || port > 65535 || Boolean(user) !== Boolean(pass)) return null;
  const secure = env.SMTP_SECURE === undefined ? port === 465 : env.SMTP_SECURE.toLowerCase() === 'true';
  return {
    from,
    transport: {
      host, port, secure,
      auth: user ? {user, pass} : undefined,
      requireTLS: !secure && Boolean(user),
      connectionTimeout: 15000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      disableFileAccess: true,
      disableUrlAccess: true,
    },
  };
}

function emailContent(alert) {
  if (alert === undefined) {
    return {
      subject: 'EcoSense · Email thử',
      text: 'Đây là email thử cho tính năng cảnh báo vượt ngưỡng của EcoSense.',
    };
  }
  if (!alert || !['P1', 'P2'].includes(alert.device) || typeof alert.node !== 'string' || !/^Node [1-5]$/.test(alert.node) ||
      !Number.isSafeInteger(alert.timestamp) || alert.timestamp < 0 || alert.timestamp > 8.64e15 ||
      typeof alert.replayed !== 'boolean') return null;

  const number = new Intl.NumberFormat('vi-VN', {maximumFractionDigits: 3});
  let title;
  let detail;
  if (alert.kind === 'model') {
    if (typeof alert.risk !== 'string' || !Object.hasOwn(modelRisks, alert.risk) ||
        ![1, 2].includes(alert.level) || !Number.isFinite(alert.risk_percent) ||
        alert.risk_percent < 0 || alert.risk_percent > 100) return null;
    title = `Cảnh báo nguy cơ ${modelRisks[alert.risk]}`;
    const level = alert.level === 2 ? 'cảnh báo cao' : 'cảnh báo';
    detail = `Mô hình ghi nhận mức ${level} với ${number.format(alert.risk_percent)}% điểm cảnh báo.`;
  } else {
    if (alert.kind !== undefined || typeof alert.metric !== 'string' || !Object.hasOwn(metrics, alert.metric) ||
        !Number.isFinite(alert.value) || !Number.isFinite(alert.limit)) return null;
    const above = alert.direction === 'above' && alert.value > alert.limit;
    const below = alert.direction === 'below' && alert.value < alert.limit;
    if (!above && !below) return null;
    const metric = metrics[alert.metric];
    title = `${above ? 'Vượt ngưỡng' : 'Dưới ngưỡng'} ${metric.label}`;
    const formatValue = value => [number.format(value), metric.unit].filter(Boolean).join(' ');
    detail = `${metric.label} đo được ${formatValue(alert.value)}, ${above ? 'cao hơn' : 'thấp hơn'} ngưỡng ${formatValue(alert.limit)}.`;
  }
  const location = `${alert.device} · ${alert.node}`;
  const when = new Date(alert.timestamp).toLocaleString('vi-VN', {timeZoneName: 'short'});
  const lines = [
    `EcoSense ghi nhận cảnh báo tại ${location}.`,
    detail,
    `Thời điểm đo ${when}.`,
  ];
  return {
    subject: `EcoSense · ${title} tại ${location}`,
    text: lines.join('\n\n'),
  };
}

function createEmailRouter({
  env = process.env,
  authorize = () => false,
  createTransport = options => require('nodemailer').createTransport(options),
} = {}) {
  const router = express.Router();
  const settings = smtpSettings(env);
  let transport;
  let attempts = 0;
  let resetsAt = 0;

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  async function checkAuthorization(req, res, next) {
    try {
      if (await authorize(req)) return next();
    } catch {
      // Treat an unavailable authorization service as an unsigned request.
    }
    return res.status(401).json({message: 'Đăng nhập ThingsBoard để gửi email.'});
  }

  router.post('/', checkAuthorization, express.json({limit: '4kb', inflate: false}), async (req, res) => {
    const to = emailAddress(req.body?.to);
    const content = emailContent(req.body?.alert);
    if (!to || !content) return res.status(400).json({message: 'Địa chỉ email hoặc thông tin cảnh báo không hợp lệ.'});
    if (!settings) return res.status(503).json({message: 'Chưa cấu hình email gửi. Điền thông tin SMTP trong file .env rồi khởi động lại web.'});

    const now = Date.now();
    if (now >= resetsAt) {
      resetsAt = now + 60000;
      attempts = 0;
    }
    if (attempts >= 30) return res.status(429).json({message: 'Đã đạt giới hạn gửi email. Thử lại sau một phút.'});
    attempts++;

    try {
      transport ||= createTransport(settings.transport);
      const result = await transport.sendMail({from: settings.from, to, ...content});
      if (result.accepted?.some(address => String(address).toLowerCase() === to.toLowerCase())) {
        return res.json({message: 'Đã gửi email.'});
      }
    } catch (error) {
      const code = error?.code;
      if (Object.hasOwn(smtpFailureMessages, code)) {
        console.warn('SMTP send failed:', code);
        return res.status(502).json({message: smtpFailureMessages[code]});
      }
      console.warn('SMTP send failed:', 'UNKNOWN');
    }
    return res.status(502).json({message: 'Máy chủ SMTP chưa nhận email. Kiểm tra cấu hình và thử lại.'});
  });

  router.use((error, _req, res, next) => {
    if (![400, 413, 415].includes(error.status)) return next(error);
    return res.status(error.status).json({message: 'Nội dung gửi email không hợp lệ.'});
  });
  return router;
}

module.exports = {createEmailRouter};
