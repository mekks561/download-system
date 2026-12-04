// Real packaged Electron / production API / bundled MariaDB acceptance.
// Requires verify-business.mjs --keep to supply a private authenticated Redis.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { connectPage } from './cdp-client.mjs';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const pointer = JSON.parse(readFileSync(path.join(desktop, 'dist-downloads/acceptance-current.json'), 'utf8'));
const services = JSON.parse(readFileSync(pointer.statePath, 'utf8'));
const workspace = mkdtempSync(path.join(services.workspace, 'packaged business-'));
const userData = path.join(workspace, 'desktop data 中文');
mkdirSync(userData);
const exe = process.argv[2] || path.join(desktop, 'dist-acceptance-20261202/win-unpacked/DM Download Manager.exe');
assert.ok(existsSync(exe), 'Build the acceptance package first.');
const checks = [];
const ranges = [];
let child;
let client;
let childClosed;
let output;
const report = { startedAt: new Date().toISOString(), exe, workspace, userData, checks, success: false };
const check = (name) => { checks.push(name); console.log(`PASS: ${name}`); };

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}
async function until(probe, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch { /* wait for actual app / database readiness */ }
    if (child && child.exitCode !== null) throw new Error(`Desktop exited ${child.exitCode} while waiting for ${label}.`);
    await delay(250);
  }
  throw new Error(`Timed out: ${label}`);
}
const ports = { api: await freePort(), web: await freePort(), admin: await freePort(), debug: await freePort() };
report.ports = ports;
writeFileSync(path.join(userData, 'desktop.env'), `REDIS_URL=${services.env.REDIS_URL}\nAPI_PORT=${ports.api}\nWEB_PORT=${ports.web}\nADMIN_PORT=${ports.admin}\nENABLE_AUTO_SCALER=false\nDM_DOCKER_SCALING=false\n`);
const env = { ...process.env, PATH: path.join(process.env.SystemRoot, 'System32'), NODE_OPTIONS: '', NODE_PATH: '', DOTENV_CONFIG_PATH: path.join(workspace, 'no-development.env') };
for (const name of ['ELECTRON_RUN_AS_NODE', 'DATABASE_URL', 'REDIS_URL', 'API_PORT', 'WEB_PORT', 'ADMIN_PORT', 'WEB_URL', 'ADMIN_URL', 'JWT_SECRET', 'GM_JWT_SECRET', 'CSRF_SECRET', 'INTERNAL_SECRET', 'DM_DOWNLOAD_ROOT', 'UPLOAD_PATH', 'PLUGINS_DIR']) delete env[name];

async function start() {
  assert.equal(await listening(3307), false, 'An unrelated MariaDB is using the desktop port; refusing to interfere.');
  child = spawn(exe, [`--user-data-dir=${userData}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${ports.debug}`], { env, windowsHide: true });
  childClosed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  output = path.join(workspace, `launch-${Date.now()}.log`);
  child.stdout.on('data', (chunk) => appendFileSync(output, chunk));
  child.stderr.on('data', (chunk) => appendFileSync(output, chunk));
  await until(async () => {
    const response = await fetch(`http://127.0.0.1:${ports.api}/api/health`, { signal: AbortSignal.timeout(1000) });
    return response.ok && (await response.json()).success === true;
  }, 'production API health', 60_000);
  await until(async () => {
    client = await connectPage(ports.debug);
    return true;
  }, 'renderer debug connection');
  await until(() => client.evaluate("document.readyState === 'complete' && document.body.innerText.length > 20"), 'renderer content');
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  try { await client?.send('Browser.close'); } catch { /* expected when the process closes the connection */ }
  client?.close(); client = undefined;
  const code = await Promise.race([childClosed, delay(15_000).then(() => { throw new Error('Graceful desktop exit timed out.'); })]);
  assert.equal(code, 0);
  for (const port of [3307, ports.api, ports.web, ports.debug]) assert.equal(await listening(port), false, `Owned child port ${port} remains open after quit.`);
  child = undefined;
}
async function click(selector) {
  return client.evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node||node.disabled)throw Error('Missing or disabled button: '+${JSON.stringify(selector)});node.click();return true})()`);
}
async function fill(selector, value) {
  return client.evaluate(`(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node)throw Error('Missing input: '+${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(value)});node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
}
async function screenshot(name) {
  const image = await client.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(workspace, name), Buffer.from(image.data, 'base64'));
}
async function requestApi(route, method = 'GET', body) {
  return client.evaluate(`(async()=>{
    const headers={'Content-Type':'application/json'};
    const token=localStorage.getItem('token'); if(token)headers.Authorization='Bearer '+token;
    if(${JSON.stringify(method)}!=='GET'){
      const issued=await fetch('/api/auth/csrf-token',{credentials:'same-origin'}).then(x=>x.json());
      if(!issued.success)throw Error('Cannot obtain production CSRF token');
      headers['x-csrf-token']=issued.data.token;
    }
    const response=await fetch('/api'+${JSON.stringify(route)},{method:${JSON.stringify(method)},headers,credentials:'same-origin',body:${body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))}});
    const result=await response.json();
    if(!response.ok||!result.success)throw Error('API '+response.status+' '+JSON.stringify(result));
    return result.data;
  })()`);
}

const payload = Buffer.alloc(8 * 1024 * 1024, 0x5a);
const expectedHash = createHash('sha256').update(payload).digest('hex');
const fixture = createServer((req, res) => {
  const match = /^bytes=(\d+)-$/.exec(req.headers.range || '');
  const from = match ? Number(match[1]) : 0;
  ranges.push({ method: req.method, from });
  res.writeHead(match ? 206 : 200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length - from, 'Accept-Ranges': 'bytes', ...(match ? { 'Content-Range': `bytes ${from}-${payload.length - 1}/${payload.length}` } : {}) });
  if (req.method === 'HEAD') { res.end(); return; }
  let offset = from;
  const timer = setInterval(() => {
    const end = Math.min(offset + 64 * 1024, payload.length);
    res.write(payload.subarray(offset, end)); offset = end;
    if (offset === payload.length) { clearInterval(timer); res.end(); }
  }, 40);
  res.once('close', () => clearInterval(timer));
});

try {
  await start();
  for (const name of ['downloads', 'uploads', 'plugins']) assert.ok(statSync(path.join(userData, name)).isDirectory());
  check('Fresh production startup creates all storage directories without system Node/pnpm');
  await until(() => client.evaluate("location.pathname === '/onboarding' && !!document.querySelector('[data-testid=onboarding-step-1]')"), 'first-run onboarding');
  await client.evaluate("[...document.querySelectorAll('button')].find(x=>x.innerText.includes('继续')).click()");
  await until(() => client.evaluate("!!document.querySelector('[data-testid=onboarding-step-2]')"), 'admin form');
  for (const [field, value] of Object.entries({ username: 'acceptanceadmin', email: 'desktop-acceptance@example.invalid', password: 'DesktopAcceptance42!', confirmPassword: 'DesktopAcceptance42!' })) await fill(`#onboarding-${field}`, value);
  await delay(100);
  await click('[data-testid=onboarding-create-admin]');
  await until(() => client.evaluate("!!document.querySelector('[data-testid=onboarding-step-3]')"), 'real admin setup with CSRF');
  check('Administrator creation succeeds through the actual production browser client with CSRF enabled');
  await fill('#onboarding-downloadDir', path.join(userData, 'downloads'));
  await click('[data-testid=onboarding-save-config]');
  await until(() => client.evaluate("!!document.querySelector('[data-testid=onboarding-step-4]')"), 'download settings persistence');
  await click('[data-testid=onboarding-finish]');
  await until(() => client.evaluate("location.pathname === '/downloads' && !!localStorage.getItem('token')"), 'authenticated downloads page');
  check('Download settings persist and the onboarding flow reaches the authenticated downloads page');
  await screenshot('onboarding-complete.png');

  // Exercise logout and the actual login form, not a token injected by the test.
  await requestApi('/auth/logout', 'POST', {});
  await client.evaluate("localStorage.removeItem('token')");
  await client.send('Page.navigate', { url: `http://127.0.0.1:${ports.web}/login` });
  await until(() => client.evaluate("!!document.querySelector('input[type=email]')"), 'login form');
  await fill('input[type=email]', 'desktop-acceptance@example.invalid');
  await fill('input[type=password]', 'DesktopAcceptance42!');
  await delay(100);
  await client.evaluate("(()=>{const button=[...document.querySelectorAll('button')].find(x=>x.innerText==='登录');if(!button)throw Error('Login button not found');button.click()})()");
  await until(() => client.evaluate("!!localStorage.getItem('token') && location.pathname !== '/login'"), 'real login');
  check('Logout and real login form succeed with production CSRF enabled');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${ports.web}/downloads` });
  await until(() => client.evaluate("location.pathname === '/downloads' && document.body.innerText.includes('下载')"), 'downloads after login');

  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  // Create through the actual form: the idle hook deliberately does not poll
  // for tasks inserted externally, so API-only creation is not the UI workflow.
  await until(() => client.evaluate("!!document.querySelector('input.url-input')"), 'download form');
  await fill('input.url-input', `http://127.0.0.1:${fixture.address().port}/payload.bin`);
  await fill('input.filename-input', 'acceptance-payload.bin');
  await delay(100);
  await client.evaluate("document.querySelector('input.url-input').form.requestSubmit()");
  let download;
  await until(async () => {
    download = (await requestApi('/downloads')).find((item) => item.filename === 'acceptance-payload.bin');
    return Boolean(download);
  }, 'task created through the download form');
  report.downloadId = download.id;
  await requestApi(`/downloads/${download.id}/start`, 'POST', {});
  await until(async () => Number((await requestApi(`/downloads/${download.id}`)).downloadedBytes) >= 256 * 1024, 'real download progress');
  await requestApi(`/downloads/${download.id}/pause`, 'POST', {});
  const paused = await requestApi(`/downloads/${download.id}`);
  assert.equal(paused.status, 'paused');
  const part = path.join(userData, 'downloads/.acceptance-payload.bin.part');
  assert.ok(statSync(part).size > 0 && statSync(part).size < payload.length);
  check('Real HTTP transfer pauses with a nonempty partial file');
  await requestApi(`/downloads/${download.id}/resume`, 'POST', {});
  await until(async () => (await requestApi(`/downloads/${download.id}`)).status === 'completed', 'resumed download completion');
  const completed = await requestApi(`/downloads/${download.id}`);
  const file = path.join(userData, 'downloads', completed.filename);
  assert.equal(statSync(file).size, payload.length);
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), expectedHash);
  assert.ok(ranges.some((item) => item.from > 0), 'Resume did not issue an HTTP Range request.');
  report.sha256 = expectedHash;
  report.ranges = ranges;
  check('Resume uses HTTP Range and the completed file matches the fixture SHA256');
  await until(() => client.evaluate("document.body.innerText.includes('acceptance-payload.bin')"), 'rendered task list');
  await screenshot('download-complete.png');
  const secrets = readFileSync(path.join(userData, 'runtime-secrets.json'), 'utf8');
  await stop();
  check('Graceful quit stops the packaged API, MariaDB and renderer ports');
  await start();
  await until(() => client.evaluate("location.pathname !== '/onboarding' && location.pathname !== '/login' && !!localStorage.getItem('token') && !document.body.innerText.includes('加载中...')"), 'persisted login after restart');
  assert.equal((await requestApi(`/downloads/${download.id}`)).status, 'completed');
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), expectedHash);
  assert.equal(readFileSync(path.join(userData, 'runtime-secrets.json'), 'utf8'), secrets);
  check('Restart retains authentication, completed task, file contents and runtime secrets');
  await screenshot('restart-persistence.png');
  const mainLog = readFileSync(path.join(userData, 'logs/main.log'), 'utf8');
  assert.equal(/ENOENT.*(?:plugins|downloads)|插件装载失败/.test(mainLog), false, 'Fresh-start directory errors remain.');
  report.success = true;
} catch (error) {
  report.error = String(error);
  console.error(String(error));
  if (client) {
    try { report.page = await client.evaluate('({url:location.href,text:document.body.innerText})'); await screenshot('failure.png'); } catch { /* keep the original failure */ }
  }
  process.exitCode = 1;
} finally {
  try { await stop(); } catch (error) { report.cleanupError = String(error); report.success = false; process.exitCode = 1; child?.kill(); }
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
  report.finishedAt = new Date().toISOString();
  writeFileSync(path.join(workspace, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(path.join(services.workspace, 'packaged-current.json'), JSON.stringify({ reportPath: path.join(workspace, 'report.json') }));
  console.log(`Acceptance report: ${path.join(workspace, 'report.json')}`);
}
