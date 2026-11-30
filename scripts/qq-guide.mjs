#!/usr/bin/env node
// QQ 机器人向导技能 · 浏览器 CDP 脚本（零依赖，只用 Node 原生模块）
//
// 设计：
//   - 浏览器常驻（detached 启动），每条命令是新 Node 进程，靠 DevToolsActivePort 恢复端口重连。
//   - 默认开可见窗口，给人扫码 / 实名 / 创建；QQ_GUIDE_HEADLESS=1 时无窗口（仅供本机自动化测试）。
//   - 所有命令输出一行 JSON 到 stdout，出错输出 {ok:false,error} 并以非零码退出。
//   - CDP 端口随机分配（--remote-debugging-port=0），不加 --remote-allow-origins，登录态存用户专属目录。
//
// 用法：node qq-guide.mjs <command> [args...]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const HEADLESS = process.env.QQ_GUIDE_HEADLESS === '1';
const FIXED_PORT = process.env.QQ_GUIDE_CDP_PORT ? Number(process.env.QQ_GUIDE_CDP_PORT) : 0;
let PORT = FIXED_PORT;
let BASE = 'http://127.0.0.1:' + PORT;
// 登录态存用户专属目录（不是公共 temp），Unix 下 0700。
const PROFILE = path.join(os.homedir(), '.qq-guide', 'browser-profile');

let proc = null;
let ws = null;
let seq = 0;
const pending = new Map();
const contexts = new Map();

export const sleep = ms => new Promise(r => setTimeout(r, ms));

function readPortFile() {
  if (FIXED_PORT) { PORT = FIXED_PORT; BASE = 'http://127.0.0.1:' + PORT; return PORT; }
  try {
    const line = fs.readFileSync(path.join(PROFILE, 'DevToolsActivePort'), 'utf8').trim().split('\n')[0];
    if (/^\d+$/.test(line)) { PORT = Number(line); BASE = 'http://127.0.0.1:' + PORT; return PORT; }
  } catch {}
  return 0;
}
async function resolvePort(waitMs = 0) {
  const got = readPortFile();
  if (got || !waitMs) return got;
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await sleep(250);
    const p = readPortFile();
    if (p) return p;
  }
  return 0;
}

function which(cmd) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const names = process.platform === 'win32' ? [cmd + '.exe', cmd] : [cmd];
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return null;
}

function findBrowser() {
  const cands = [];
  if (process.platform === 'win32') {
    const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    cands.push(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      path.join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    cands.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  }
  for (const p of cands) if (p && fs.existsSync(p)) return p;
  for (const n of ['google-chrome', 'microsoft-edge', 'msedge', 'chromium', 'chromium-browser', 'chrome']) {
    const p = which(n);
    if (p) return p;
  }
  return null;
}

async function cdpAlive() {
  try { return (await fetch(BASE + '/json/version')).ok; } catch { return false; }
}

export async function ensureBrowser() {
  await resolvePort();
  if (await cdpAlive()) { await ensureConn(); return; }
  const exe = findBrowser();
  if (!exe) throw new Error('找不到 Edge/Chrome 浏览器（请安装其一，或用 QQ_GUIDE_BROWSER 指定路径）');
  const override = process.env.QQ_GUIDE_BROWSER;
  const bin = override && fs.existsSync(override) ? override : exe;
  try { fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 }); } catch {}
  // 删掉上次的端口文件：随机端口每次都变，留着旧值会让本次读到旧端口连不上。
  try { fs.unlinkSync(path.join(PROFILE, 'DevToolsActivePort')); } catch {}
  PORT = FIXED_PORT; BASE = 'http://127.0.0.1:' + PORT;
  const args = [
    ...(HEADLESS ? ['--headless=new', '--disable-gpu'] : []),
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-popup-blocking',
    '--disable-sync', '--disable-features=SigninIntercept,EdgeFRE,msEdgeSync',
    '--remote-debugging-port=' + FIXED_PORT, '--user-data-dir=' + PROFILE,
    '--window-size=1280,900', 'about:blank',
  ];
  proc = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: HEADLESS });
  try { proc.unref(); } catch {}
  // 边等端口文件、边探活：文件出现后立刻读，读到就连，别只靠一次性 resolvePort。
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    if (!PORT) readPortFile();
    if (PORT && await cdpAlive()) break;
    await sleep(300);
  }
  if (!PORT || !(await cdpAlive())) throw new Error('浏览器启动超时（CDP 端口未就绪）');
  await ensureConn();
}

async function openWs(t) {
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    } else if (m.method === 'Runtime.executionContextCreated') {
      contexts.set(m.params.context.id, m.params.context);
    } else if (m.method === 'Runtime.executionContextDestroyed') {
      contexts.delete(m.params.executionContextId);
    } else if (m.method === 'Runtime.executionContextsCleared') {
      contexts.clear();
    }
  };
  contexts.clear();
  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(500); // 等 Runtime 把已存在的上下文重新汇报一遍
}

async function ensureConn() {
  if (ws && ws.readyState === 1) return;
  const list = await (await fetch(BASE + '/json/list')).json();
  const pages = list.filter(x => x.type === 'page');
  // 优先连 q.qq.com 标签，别被 Edge 首启的同步/欢迎页抢走。
  let t = pages.find(x => (x.url || '').includes('q.qq.com')) || pages[0];
  if (!t) t = await (await fetch(BASE + '/json/new?about:blank', { method: 'PUT' })).json();
  await openWs(t);
}

export async function attachTo(urlFragment) {
  const list = await (await fetch(BASE + '/json/list')).json();
  const t = list.find(x => x.type === 'page' && (!urlFragment || (x.url || '').includes(urlFragment)));
  if (!t) return false;
  if (ws && ws.readyState === 1) {
    const cur = await evals('location.href').catch(() => '');
    if (cur && cur.includes(urlFragment)) return true;
  }
  if (ws) { try { ws.close(); } catch {} }
  ws = null;
  await openWs(t);
  return true;
}

export async function listTabs() {
  const list = await (await fetch(BASE + '/json/list')).json();
  return list.filter(x => x.type === 'page').map(x => ({ title: x.title, url: x.url, id: x.id }));
}

export function send(method, params = {}) {
  const id = ++seq;
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }
    }, 30000);
  });
}

export async function evals(expression, contextId) {
  const params = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
  if (contextId) params.contextId = contextId;
  const r = await send('Runtime.evaluate', params);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}

export async function listContexts() {
  return [...contexts.values()].map(c => ({ id: c.id, origin: c.origin, name: c.name }));
}

export async function findQrNode() {
  await send('DOM.enable');
  const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
  let fx = 0, fy = 0;
  try {
    const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'iframe' });
    for (const nid of nodeIds) {
      const { model } = await send('DOM.getBoxModel', { nodeId: nid });
      const c = model.content;
      const x = Math.min(c[0], c[2], c[4], c[6]);
      const y = Math.min(c[1], c[3], c[5], c[7]);
      const w = Math.max(c[0], c[2], c[4], c[6]) - x;
      if (w > 300) { fx = x; fy = y; break; }
    }
  } catch {}
  for (const c of contexts.values()) {
    if (!c.origin.includes('ptlogin')) continue;
    try {
      const r = await evals(`(()=>{const e=document.querySelector('#qrlogin_img');if(!e)return null;const r=e.getBoundingClientRect();return{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)};})()`, c.id);
      if (r && r.w > 0) return { x: r.x + fx, y: r.y + fy, w: r.w, h: r.h };
    } catch {}
  }
  return null;
}

export async function shotQr() {
  const box = await findQrNode();
  if (!box) return null;
  const pad = 8;
  const r = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.w + pad * 2, height: box.h + pad * 2, scale: 4 },
    captureBeyondViewport: false,
  });
  return 'data:image/png;base64,' + r.data;
}

export async function nav(url, waitMs = 5000) {
  await send('Page.navigate', { url });
  await sleep(waitMs);
}

export async function shot() {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  return 'data:image/png;base64,' + r.data;
}

export async function pageInfo() {
  return await evals(`(()=>{let ck='';try{ck=document.cookie||'';}catch(e){}
    const t=document.body?document.body.innerText:'';const url=location.href;
    const onqq=/q\\.qq\\.com/.test(url);
    const needConfirm=/确认登录/.test(t)&&/选择登录主体|请选择您要登录的开发者主体/.test(t);
    // 登录成功的专属标志必须出现在 q.qq.com 页面上；单个"退出登录"在 Edge 同步页也会出现，不能算。
    const authed=onqq&&/我的机器人|创建机器人|开发设置|开发管理|账号信息|个人中心|应用管理/.test(t);
    const loggedIn=authed&&!needConfirm;
    return{url,title:document.title,hasCookie:/qlogin_uid|uin|skey/.test(ck),needConfirm,loggedIn,
      text:t.replace(/\\s+/g,' ').slice(0,1200)};})()`);
}

export async function confirmLogin() {
  for (const c of contexts.values()) {
    if (!c.origin.includes('q.qq.com')) continue;
    try {
      const box = await evals(`(()=>{const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
        const all=[...document.querySelectorAll('button,a,div,span,li,[role=button],label')].filter(vis);
        const btn=all.find(x=>(x.textContent||'').trim()==='确认登录');if(!btn)return null;
        const r=btn.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2};})()`, c.id);
      if (!box) continue;
      await realClick(box.x, box.y);
      return { clicked: true, x: Math.round(box.x), y: Math.round(box.y) };
    } catch {}
  }
  return { clicked: false };
}

async function realClick(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

export async function clickReal(txt, opts = {}) {
  const { exact = true, minW = 0, maxLen = 120 } = opts;
  for (const c of contexts.values()) {
    if (!c.origin.includes('q.qq.com')) continue;
    try {
      const box = await evals(`(()=>{const q=${JSON.stringify(txt)},exact=${exact},maxLen=${maxLen};
        const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
        const all=[...document.querySelectorAll('button,a,div,span,li,[role=button],[role=tab],label')].filter(vis);
        const e=all.find(x=>{const s=(x.textContent||'').trim();return exact?s===q:(s.includes(q)&&s.length<=maxLen);});
        if(!e)return null;const r=e.getBoundingClientRect();
        return{x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),w:Math.round(r.width)};})()`, c.id);
      if (!box || box.w < minW) continue;
      await realClick(box.x, box.y);
      return { ok: true, x: box.x, y: box.y };
    } catch {}
  }
  return { ok: false };
}

export async function fillFirst(value) {
  return await evals(`(()=>{const e=document.querySelector('input[type=text],input:not([type]),textarea');if(!e)return false;
    const proto=e.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
    const setter=Object.getOwnPropertyDescriptor(proto,'value').set;setter.call(e,${JSON.stringify(value)});
    e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
}

export async function gotoDashboard() {
  const tabs = async () => (await (await fetch(BASE + '/json/list')).json()).filter(x => x.type === 'page');
  let list = await tabs();
  if (list.some(x => (x.url || '').includes('/qqbot/dashboard'))) {
    await attachTo('/qqbot/dashboard');
    const cur = await evals('location.href').catch(() => '');
    if (cur.includes('/manage/')) await nav('https://q.qq.com/qqbot/dashboard/', 3000);
    return true;
  }
  await clickReal('去创建或管理我的 QQ 机器人', { exact: false, maxLen: 60 });
  await sleep(3500);
  list = await tabs();
  if (list.some(x => (x.url || '').includes('/qqbot/dashboard'))) {
    await attachTo('/qqbot/dashboard');
    await sleep(1500);
    return true;
  }
  return false;
}

export async function listBots() {
  for (const c of contexts.values()) {
    if (!c.origin.includes('q.qq.com')) continue;
    try {
      const r = await evals(`(()=>{if(!/dashboard/.test(location.href)||/\\/manage\\//.test(location.href))return null;
        const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
        const cards=[...document.querySelectorAll('div,li,a')].filter(e=>{const r=e.getBoundingClientRect();
          const t=(e.innerText||'');return vis(e)&&r.width>200&&r.width<420&&r.height>90&&r.height<220&&/累计进群|累计用户/.test(t);});
        const names=[];for(const card of cards){const t=(card.innerText||'').trim();const first=(t.split('\\n')[0]||'').trim();
          if(first&&first.length<=30&&!/创建|管理|添加/.test(first))names.push(first);}return [...new Set(names)];})()`, c.id);
      if (r == null) continue;
      return r;
    } catch {}
  }
  return [];
}

export async function openBot(name) {
  for (const c of contexts.values()) {
    if (!c.origin.includes('q.qq.com')) continue;
    try {
      const box = await evals(`(()=>{const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
        const cand=[...document.querySelectorAll('div,li,a')].filter(vis);
        const card=cand.find(e=>{const r=e.getBoundingClientRect();const t=(e.innerText||'');
          return r.width>200&&r.width<420&&r.height>90&&r.height<220&&/累计进群|累计用户/.test(t)
            &&(t.split('\\n')[0]||'').trim().includes(${JSON.stringify(name)});});
        if(!card)return null;const r=card.getBoundingClientRect();
        return{x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`, c.id);
      if (!box) continue;
      await realClick(box.x, box.y);
      return true;
    } catch {}
  }
  return false;
}

export async function readDevSettings() {
  for (const c of contexts.values()) {
    if (!c.origin.includes('q.qq.com')) continue;
    try {
      const r = await evals(`(()=>{const t=(document.body?document.body.innerText:'').replace(/\\s+/g,' ');
        if(!/服务器 IP 白名单/.test(t))return null;
        const appid=(t.match(/AppID\\s*(\\d{6,})/)||[])[1]||'';
        const ips=(t.match(/(\\d{1,3}\\.){3}\\d{1,3}/g)||[]);
        return{url:location.href,appid,whitelistEmpty:!/\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}/.test(
          (t.split('服务器 IP 白名单')[1]||'').slice(0,220)),ips:[...new Set(ips)],text:t.slice(0,2000)};})()`, c.id);
      if (r == null) continue;
      return r;
    } catch {}
  }
  return null;
}

export async function closeBrowser() {
  try { if (ws) ws.close(); } catch {}
  ws = null;
  contexts.clear();
  const killByProfile = () => {
    if (process.platform === 'win32') {
      try {
        const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object {$_.CommandLine -like '*qq-guide*browser-profile*'} | ForEach-Object {$_.ProcessId}`;
        const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
        for (const pid of (r.stdout || '').split(/\s+/).map(s => s.trim()).filter(s => /^\d+$/.test(s))) {
          try { spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
        }
      } catch {}
    } else {
      try { spawnSync('pkill', ['-f', 'qq-guide.*browser-profile'], { stdio: 'ignore' }); } catch {}
    }
  };
  killByProfile();
  if (proc) { try { proc.kill(); } catch {} proc = null; }
  PORT = FIXED_PORT;
  BASE = 'http://127.0.0.1:' + PORT;
}

// ---------- CLI ----------
// 同步写 fd 1，配合末尾 process.exit 不会截断输出。
function out(obj) { fs.writeSync(1, JSON.stringify(obj) + '\n'); }
function dataUriToFile(uri, file) {
  const m = /^data:image\/png;base64,(.*)$/.exec(uri || '');
  if (!m) return false;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(path.resolve(file), Buffer.from(m[1], 'base64'));
  return true;
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  if (!cmd) { out({ ok: false, error: 'missing command; try: open status confirm bots dev click fill nav shot close' }); process.exit(2); }

  // close/reset 不需要先连浏览器
  if (cmd === 'close' || cmd === 'reset') {
    await closeBrowser();
    if (cmd === 'reset') { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {} }
    out({ ok: true, closed: true, profileRemoved: cmd === 'reset' });
    return;
  }

  await ensureBrowser();
  let r;
  switch (cmd) {
    case 'open':
      await nav('https://q.qq.com/', a[0] ? Number(a[0]) : 6000);
      r = { ok: true, ...(await pageInfo()) };
      break;
    case 'nav':
      if (!a[0]) throw new Error('nav needs a URL');
      await nav(a[0], a[1] ? Number(a[1]) : 5000);
      r = { ok: true, ...(await pageInfo()) };
      break;
    case 'status':
      r = { ok: true, ...(await pageInfo()), tabs: await listTabs() };
      break;
    case 'confirm':
      r = { ok: true, ...(await confirmLogin()) };
      break;
    case 'bots': {
      const ok = await gotoDashboard();
      const bots = ok ? await listBots() : [];
      r = { ok, bots };
      break;
    }
    case 'dev': {
      const ok = await gotoDashboard();
      if (!ok || !a[0]) { r = { ok: false, error: 'need bot name: dev <name>' }; break; }
      await openBot(a[0]);
      await sleep(2000);
      await clickReal('开发设置', { exact: false, maxLen: 40 });
      await sleep(2500);
      const info = await readDevSettings();
      r = { ok: !!info, ...(info || { error: '读不到开发设置页（页面可能改版或未点进去）' }) };
      break;
    }
    case 'click':
      if (!a[0]) throw new Error('click needs text');
      r = { ok: true, ...(await clickReal(a[0], { exact: a[1] !== '--contains', maxLen: 120 })) };
      break;
    case 'fill':
      if (a[0] == null) throw new Error('fill needs text');
      r = { ok: await fillFirst(a[0]) };
      break;
    case 'shot': {
      const uri = await shot();
      if (a[0]) { r = { ok: dataUriToFile(uri, a[0]), file: path.resolve(a[0]) }; }
      else { r = { ok: true, bytes: uri.length, dataUriPrefix: uri.slice(0, 30) }; }
      break;
    }
    case 'qr': {
      const uri = await shotQr();
      if (!uri) { r = { ok: false, error: '当前页没有二维码（可能已登录）' }; break; }
      const file = a[0] || path.join(process.cwd(), 'qq-qr.png');
      r = { ok: dataUriToFile(uri, file), file: path.resolve(file) };
      break;
    }
    case 'tabs':
      r = { ok: true, tabs: await listTabs() };
      break;
    case 'contexts':
      r = { ok: true, contexts: await listContexts() };
      break;
    default:
      throw new Error('unknown command: ' + cmd);
  }
  out(r);
}

main()
  .then(() => process.exit(0))
  .catch(e => { out({ ok: false, error: String(e && e.message || e) }); process.exit(1); });
// 不主动关浏览器：保留常驻与登录态，下次命令复用。用 close 显式清理。
// 必须显式 process.exit：WebSocket 与 send() 的超时定时器会吊住事件循环，
// 进程不退出的话调用方（AI / shell）会一直等。浏览器是 detached，退出脚本不影响它。
