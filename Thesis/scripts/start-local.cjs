const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '..');
if (fs.existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));
const modelName = process.env.OLLAMA_MODEL || 'qwen3:4b';
const visionModelName = process.env.OLLAMA_VISION_MODEL || 'qwen3-vl:4b-instruct';
const predictionURL = process.env.PREDICTION_API_URL || 'http://127.0.0.1:8000';
const ollamaURL = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const webPort = process.env.PORT || '3000';
const children = [];
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

function launch(command, args, options = {}) {
  const child = spawn(command, args, {cwd: root, stdio: 'inherit', ...options});
  children.push(child);
  child.on('error', error => {console.error(`Không chạy được ${command}: ${error.message}`); stop(1);});
  child.on('exit', code => {if (!stopping && code) {console.error(`${command} đã dừng (${code}).`); stop(1);}});
  return child;
}
async function getJSON(url) {
  try {const response = await fetch(url, {signal: AbortSignal.timeout(2000)}); return response.ok ? response.json() : null;}
  catch {return null;}
}
async function waitFor(url, check) {
  for (let i = 0; i < 120 && !stopping; i++) {
    const data = await getJSON(url);
    if (data && check(data)) return data;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Chưa kết nối được ${url}. Kiểm tra log dịch vụ ở trên.`);
}
function isDefaultLocal(url, port) {
  const parsed = new URL(url);
  return ['127.0.0.1', 'localhost'].includes(parsed.hostname) && parsed.port === String(port);
}

async function main() {
  const health = await getJSON(`${predictionURL}/health`);
  if (health?.model_loaded && health.percent_kind !== 'model_warning_score') {
    throw new Error('API dự đoán đang chạy bản cũ. Dừng phiên cũ ở cổng 8000 rồi chạy lại launcher để cập nhật %.');
  }
  if (!health?.model_loaded) {
    if (!isDefaultLocal(predictionURL, 8000)) throw new Error('Dịch vụ model đã cấu hình chưa sẵn sàng.');
    const project = path.resolve(root, '../environmental-risk');
    const python = path.join(project, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (!fs.existsSync(python)) throw new Error('Thiếu environmental-risk/.venv. Tạo venv và cài requirements.txt của project model trước.');
    launch(python, ['-m', 'uvicorn', 'pig_risk.api:app', '--host', '127.0.0.1', '--port', '8000'], {cwd: project});
    await waitFor(`${predictionURL}/health`, data => data.model_loaded);
  }
  let tags = await getJSON(`${ollamaURL}/api/tags`);
  const bundled = path.join(root, '.runtime/ollama/ollama');
  const ollama = fs.existsSync(bundled) ? bundled : 'ollama';
  const ollamaEnv = {...process.env, OLLAMA_HOST: new URL(ollamaURL).host,
    ...(fs.existsSync(bundled) && !process.env.OLLAMA_MODELS ? {OLLAMA_MODELS: path.join(root, '.runtime/ollama-models')} : {})};
  if (!tags) {
    if (!isDefaultLocal(ollamaURL, 11434)) throw new Error('Ollama đã cấu hình chưa sẵn sàng.');
    launch(ollama, ['serve'], {env: ollamaEnv});
    tags = await waitFor(`${ollamaURL}/api/tags`, data => Array.isArray(data.models));
  }
  for (const requiredModel of new Set([modelName, visionModelName])) {
    if (tags.models.some(item => item.name === requiredModel || item.model === requiredModel)) continue;
    if (!isDefaultLocal(ollamaURL, 11434)) throw new Error(`Cần cài model ${requiredModel} trên máy chủ Ollama.`);
    console.log(`Đang tải ${requiredModel}; chỉ cần tải lần đầu.`);
    await new Promise((resolve, reject) => {
      const child = launch(ollama, ['pull', requiredModel], {env: ollamaEnv});
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Không tải được model Ollama.')));
      child.on('error', reject);
    });
  }
  const webURL = `http://127.0.0.1:${webPort}`;
  const existingWeb = await getJSON(`${webURL}/api/chat/status`);
  if (existingWeb && !existingWeb.capabilities?.image_upload) {
    throw new Error(`Web đang chạy bản cũ ở cổng ${webPort}. Dừng phiên cũ rồi chạy lại launcher để cập nhật tính năng ảnh.`);
  }
  if (!existingWeb) launch(process.execPath, [path.join(root, 'server.js')]);
  await waitFor(`${webURL}/api/chat/status`, data => data.knowledge_ready);
  console.log(`\nSẵn sàng: http://localhost:${webPort} · ${modelName} + ${visionModelName} + model dự đoán đã train.`);
  console.log('Ctrl+C dừng những dịch vụ do lệnh này khởi động. Dịch vụ đã chạy trước đó được giữ nguyên.');
  setInterval(() => {}, 60000);
}
main().catch(error => {console.error(error.message); stop(1);});
