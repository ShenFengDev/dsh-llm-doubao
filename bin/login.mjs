#!/usr/bin/env node
/**
 * 从豆包桌面客户端导出登录态（cookie）到插件数据目录。
 *
 * 用法：
 *   node bin/login.mjs                # 自动探测 CDP 端口；没有就带调试端口重启豆包客户端
 *   node bin/login.mjs --no-restart   # 只探测，不重启客户端
 *   node bin/login.mjs --port 9222
 *   node bin/login.mjs --print        # 额外打印 cookie 长度与关键字段（不打印完整值）
 *
 * 原理：豆包客户端是 Chromium 壳，用 --remote-debugging-port 启动后可以用
 * CDP 的 Network.getAllCookies 一次性拿到全部 HttpOnly cookie。
 */

import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksUsable, parseCookieIds } from '../lib/cookie.js';

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DATA_FILE = join(HERE, '.data', 'doubao-cookies.json');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

/**
 * 找到豆包客户端 Doubao.exe 的真实路径。
 * 顺序：--exe 参数 > 环境变量 DOUBAO_EXE > 注册表 HKCU\SOFTWARE\Doubao\ThirdParty >
 *       正在运行的进程 > 注册表 Uninstall > 常见安装路径。
 *
 * 权威键：豆包安装器在任何 PC 上都会写 HKCU\SOFTWARE\Doubao（根键，非子键）：
 *   InstallDir=E:\Doubao  ExeFileName=Doubao.exe  DataDir=...\User Data  Version=2.x
 * exe 实际位于 <InstallDir>\app\<ExeFileName>。原版把路径硬编码成
 * D:\Doubao\app\Doubao.exe，装在别处时带调试端口重启直接失败。
 */
function findDoubaoExe() {
  const fromArg = value('--exe', '');
  if (fromArg && existsSync(fromArg)) return resolve(fromArg);
  const fromEnv = process.env.DOUBAO_EXE;
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);

  // ① 权威注册表键：HKCU\SOFTWARE\Doubao 根键（所有 PC 都有）
  try {
    const stdout = execFileSync('reg', [
      'query', 'HKCU\\SOFTWARE\\Doubao',
      '/v', 'InstallDir',
    ], { encoding: 'utf8', timeout: 10_000 });
    const dir = (stdout.match(/REG_SZ\s+(.+?)\s*$/m) ?? [])[1]?.trim();
    const exeName = (() => {
      try {
        const out = execFileSync('reg', [
          'query', 'HKCU\\SOFTWARE\\Doubao',
          '/v', 'ExeFileName',
        ], { encoding: 'utf8', timeout: 10_000 });
        return (out.match(/REG_SZ\s+(.+?)\s*$/m) ?? [])[1]?.trim() || 'Doubao.exe';
      } catch {
        return 'Doubao.exe';
      }
    })();
    if (dir) {
      // 豆包 2.x：exe 在 <InstallDir>\app\；兼容老版本直接放根目录的布局
      for (const candidate of [join(dir, 'app', exeName), join(dir, exeName)]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {
    /* 键不存在或查询失败，继续往下找 */
  }

  // ② 正在运行的进程路径
  try {
    const stdout = execFileSync('powershell', [
      '-NoProfile', '-Command',
      `(Get-Process Doubao -ErrorAction Stop | Where-Object { $_.Path } | Select-Object -First 1).Path`,
    ], { encoding: 'utf8', timeout: 10_000 }).trim();
    if (stdout && existsSync(stdout)) return stdout;
  } catch {
    /* 豆包没在跑或查询失败，继续往下找 */
  }

  // ③ 注册表卸载信息（HKCU Uninstall，DisplayIcon 指向 icon.ico）
  try {
    const stdout = execFileSync('powershell', [
      '-NoProfile', '-Command',
      [
        "$keys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
        "$item = Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*豆包*' -or $_.DisplayName -like '*Doubao*' } | Select-Object -First 1",
        "if ($item) { ($item.DisplayIcon -replace ',\\d+$',''), $item.InstallLocation, $item.UninstallString | Where-Object { $_ } | Select-Object -First 1 }",
      ].join('; '),
    ], { encoding: 'utf8', timeout: 10_000 }).trim();
    if (stdout) {
      const candidate = stdout.trim().replace(/^"|"$/g, '').replace(/,\\d+$/, '').trim();
      // DisplayIcon / UninstallString 都指向安装根目录下的文件，取其目录再找 app\Doubao.exe
      for (const base of [dirname(candidate), candidate]) {
        if (existsSync(join(base, 'app', 'Doubao.exe'))) return join(base, 'app', 'Doubao.exe');
        if (existsSync(join(base, 'Doubao.exe'))) return join(base, 'Doubao.exe');
      }
    }
  } catch {
    /* 注册表查询失败，继续 */
  }

  // ④ 常见安装路径兜底
  const candidates = [
    'E:\\Doubao\\app\\Doubao.exe',
    'D:\\Doubao\\app\\Doubao.exe',
    'C:\\Program Files\\Doubao\\app\\Doubao.exe',
    'C:\\Program Files (x86)\\Doubao\\app\\Doubao.exe',
    join(process.env.LOCALAPPDATA ?? '', 'Doubao', 'app', 'Doubao.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Doubao', 'app', 'Doubao.exe'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return '';
}

const port = Number(value('--port', '9222'));
const allowRestart = !flag('--no-restart');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpTargets(p) {
  try {
    const response = await fetch(`http://127.0.0.1:${p}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function restartDoubao(exePath) {
  console.log('→ 豆包客户端没有开调试端口，正在带 --remote-debugging-port 重启…');
  try {
    execFileSync('taskkill', ['/F', '/IM', 'Doubao.exe'], { stdio: 'ignore' });
  } catch {
    /* 没在跑也无所谓 */
  }
  execFileSync('powershell', [
    '-NoProfile',
    '-Command',
    `Start-Process -FilePath '${exePath}' -ArgumentList '--remote-debugging-port=${port}','--remote-allow-origins=*'`,
  ], { stdio: 'ignore' });
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP 连接超时')), 8000);
      this.ws.addEventListener('open', () => { clearTimeout(timer); res(); }, { once: true });
      this.ws.addEventListener('error', (event) => { clearTimeout(timer); rej(new Error(`CDP 连接失败：${event?.message ?? 'error'}`)); }, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      if (payload.id && this.pending.has(payload.id)) {
        const { resolve: res, reject: rej } = this.pending.get(payload.id);
        this.pending.delete(payload.id);
        if (payload.error) rej(new Error(payload.error.message ?? 'cdp error'));
        else res(payload.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`CDP ${method} 超时`));
        }
      }, 15_000);
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

function pickCookieDomain(cookie) {
  const domain = String(cookie?.domain ?? '');
  return domain.includes('doubao.com') || domain.includes('bytedance.com') || domain.endsWith('.volces.com');
}

async function main() {
  let targets = await cdpTargets(port);
  if (targets === null && allowRestart) {
    const exePath = findDoubaoExe();
    if (!exePath) {
      console.error('✗ 找不到 Doubao.exe：请用 --exe 指定路径，或设置环境变量 DOUBAO_EXE');
      console.error('  例如：node bin/login.mjs --exe "E:\\Doubao\\app\\Doubao.exe"');
      process.exit(1);
    }
    console.log(`→ 使用豆包客户端：${exePath}`);
    restartDoubao(exePath);
    for (let i = 0; i < 30; i += 1) {
      await sleep(1000);
      targets = await cdpTargets(port);
      if (targets !== null) break;
    }
  }
  if (targets === null) {
    console.error(`✗ 连不上豆包客户端调试端口 127.0.0.1:${port}`);
    console.error(`  手动启动：Start-Process "${findDoubaoExe() || 'E:\\Doubao\\app\\Doubao.exe'}" -ArgumentList "--remote-debugging-port=${port}"`);
    process.exit(1);
  }

  const page = targets.find((t) => t.type === 'page' && String(t.url).includes('doubao-chat/chat'))
    ?? targets.find((t) => t.type === 'page');
  if (!page?.webSocketDebuggerUrl) {
    console.error('✗ 没找到可用的豆包页面 target');
    process.exit(1);
  }
  console.log(`→ 已连接页面：${page.url}`);

  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Network.enable');
  const { cookies } = await cdp.send('Network.getAllCookies');
  cdp.close();

  const wanted = (cookies ?? []).filter(pickCookieDomain);
  if (wanted.length === 0) {
    console.error('✗ 没有拿到 doubao.com 域 cookie，确认客户端已登录');
    process.exit(1);
  }

  // 相同 name 只保留一条（服务端按 path 优先，这里取最长 path）
  const merged = new Map();
  for (const cookie of wanted) {
    const prev = merged.get(cookie.name);
    if (!prev || String(cookie.path ?? '').length > String(prev.path ?? '').length) merged.set(cookie.name, cookie);
  }
  const list = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  const cookieHeader = list.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');

  if (!looksUsable(cookieHeader)) {
    console.error('✗ 导出的 cookie 里没有可用的 sessionid —— 客户端可能未登录');
    process.exit(1);
  }

  mkdirSync(dirname(DATA_FILE), { recursive: true });
  const payload = {
    savedAt: new Date().toISOString(),
    cookieHeader,
    cookieLength: cookieHeader.length,
    usable: true,
    ids: parseCookieIds(cookieHeader),
    cookies: list.map((cookie) => ({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      expires: cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : 'session',
      valueLength: String(cookie.value).length,
    })),
  };
  writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');

  console.log(`✓ 已导出 ${list.length} 条 cookie（${cookieHeader.length} 字符）→ ${DATA_FILE}`);
  const ids = parseCookieIds(cookieHeader);
  console.log(`  device_id=${ids.deviceId}  web_id=${ids.webId}`);
  const sessionid = list.find((cookie) => cookie.name === 'sessionid');
  if (sessionid) {
    const expires = sessionid.expires > 0 ? new Date(sessionid.expires * 1000).toISOString() : 'session';
    console.log(`  sessionid 长度 ${String(sessionid.value).length}，过期 ${expires}`);
  }
  if (flag('--print')) {
    console.log('  关键 cookie：', list.filter((c) => ['sessionid', 'sessionid_ss', 's_v_web_id', 'ttwid', 'sid_guard'].includes(c.name)).map((c) => c.name).join(', '));
  }
  console.log('  接下来：重启 DSH 或调用 POST /api/dsh-llm-doubao/cookie 让插件重读。');
}

main().catch((error) => {
  console.error(`✗ ${String(error?.message ?? error)}`);
  process.exit(1);
});
