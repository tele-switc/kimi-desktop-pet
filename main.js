// Kimi 桌宠 · 主进程
// 透明无边框小窗，置顶悬浮；宠物"走路"= 窗口本身在屏幕上平移
const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, screen, Notification, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { aggregate, effectiveState, needsReminder, STALE_TTL, REMIND_MAX_AGE } = require('./agent-state.cjs');
const { clampWindow, clampStep, clampToRect, nearestArea } = require('./display-areas.cjs');
const { applyStationaryCollectionBehavior } = require('./mac-window.cjs');
const { spawn, exec, execFile, execSync, execFileSync } = require('child_process');

// 统一 userData：打包版 productName 是"Kimi桌宠"（默认 userData 会跟着变），
// 不统一到固定目录的话，hook 写入的联动状态和打包版读的目录会对不上
app.setPath('userData', path.join(app.getPath('appData'), 'kimi-desktop-pet'));

const logFile = path.join(app.getPath('userData'), 'main.log');
function logMsg(msg) {
  try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`); } catch(e) {}
}
try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] Started (PID ${process.pid})\n`); } catch(e) {}
process.on('uncaughtException', err => {
  logMsg(`[UncaughtException] ${err.stack}`);
});
process.on('unhandledRejection', reason => {
  logMsg(`[UnhandledRejection] ${reason ? (reason.stack || reason) : 'unknown'}`);
});
process.on('exit', code => {
  logMsg(`[Process Exit] code=${code}`);
});

// 单实例锁：桌宠不需要双胞胎，重复启动直接硬退出（误双击/重复启动绝不下崽）
// KIMI_PET_ALLOW_MULTI=1 放行：测试场景需要与常驻实例并存的隔离实例时用
const gotTheLock = (process.env.KIMI_PET_ALLOW_MULTI === '1') || app.requestSingleInstanceLock();
if (!gotTheLock) {
  logMsg('退出：无法获取单实例锁 (Another instance is holding lock)');
  app.quit();
  process.exit(0); // 必须立即硬退出，防止第二个实例继续执行 whenReady 变成吃 CPU/内存的僵尸进程！
}

logMsg('成功获取单实例锁');
app.on('second-instance', () => {
  logMsg('收到 second-instance 事件，保持原地置顶（绝不抢输入焦点，绝不闪现）');
  if (win) {
    if (win.isMinimized()) win.restore();
    try {
      const [x, y] = win.getPosition();
      // 只有在坐标真正丢失（虚空黑洞）时才捞回；只要在屏幕上就坚决不乱改宠物位置！
      if (!isReasonableCoord(x, y)) {
        const size = win.getSize()[0];
        const area = screen.getPrimaryDisplay().workArea;
        const targetX = (Number.isFinite(lastGoodX) && isReasonableCoord(lastGoodX, lastGoodY))
          ? lastGoodX
          : Math.round(area.x + area.width - size - 60);
        const targetY = (Number.isFinite(lastGoodY) && isReasonableCoord(lastGoodX, lastGoodY))
          ? lastGoodY
          : Math.round(area.y + area.height - size - 60);
        safeSetPosition('second-instance', Math.round(targetX), Math.round(targetY));
      }
    } catch (e) {}
    win.showInactive();
    ensureAlwaysOnTop();
    toast('我在这里哦！🐾', null, false);
  }
});

const SIZE = 240; // 基准边长（正方形，宠物住在底部，上方留白给气泡和 zzz）
const MIN_SCALE = 0.4, MAX_SCALE = 2.5; // 滚轮缩放的上下限（96px ~ 600px）
let win = null;
let tray = null;
let scale = 1;     // 当前缩放倍数，实际窗口边长 = SIZE * scale
let mode = 'auto'; // 行为模式：auto 自由百变（默认自动切换模式） / stay 乖乖待着 / kolo 到处乱跑 / peek 边缘探头 / sleep 睡觉打盹
let dblAction = 'desktop'; // 双击动作：固定只打开/激活 Kimi Code 桌面端
let remindMin = 0; // 超强提醒（分钟）：permission/ask 超时没人理就闪现到光标旁蹦跶；0=关
let lastGoodX = null, lastGoodY = null; // 记录最后一次在屏幕内的健康物理坐标，防丢救援时以此为准，坚决不闪现到屏幕中央
let walkCurPosX = null, walkCurPosY = null, lastStepTime = 0; // 连续物理浮点坐标追踪，绝不每帧读取异步系统窗口位置
// 坐标数值守卫：NaN 和 INT_MIN 之类的哨兵/溢出值都会让 setPosition/setBounds 抛异常
const saneCoord = (v) => Number.isFinite(v) && Math.abs(v) < 100000;
// 检查坐标是否落在合理屏幕范围内，坚决拦截 Windows 最小化甩出的负两万/负三万虚拟离屏虚空（-20938, -32000 等）
function isReasonableCoord(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x <= -4000 || y <= -4000 || x >= 60000 || y >= 60000) return false;
  return true;
}
// 进程探活：kill(pid, 0)，ESRCH=死了，EPERM=活着但无权（也算活）
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}
// 强力置顶：Windows 下使用原生顶层 HWND_TOPMOST，macOS 下使用 screen-saver 级别
// 注意：严禁调用 win.moveTop()，moveTop 会在 Windows 上粗暴强抢前台焦点导致用户打字断触！
function ensureAlwaysOnTop() {
  if (!win || win.isDestroyed()) return;
  if (process.platform === 'darwin') {
    win.setAlwaysOnTop(true, 'screen-saver');
  } else {
    win.setAlwaysOnTop(true);
  }
}

// setPosition 防弹衣：虚空坐标拦截 + 自动恢复最小化 + 崩溃防爆日志
// 核心：必须使用 setBounds 同时锁死期望尺寸，彻底拦截 Windows 150% 等高 DPI 下每次 setPosition 产生的单像素舍入膨胀漂移
function safeSetPosition(tag, x, y) {
  if (!win || win.isDestroyed()) return;
  if (!isReasonableCoord(x, y)) {
    logMsg(`[safeSetPosition:${tag}] 拦截虚空坐标 (${x}, ${y})`);
    return;
  }
  if (win.isMinimized && win.isMinimized()) {
    win.restore();
    win.showInactive();
    ensureAlwaysOnTop();
  }
  try {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const curSize = Math.round(SIZE * scale);
    win.setBounds({ x: rx, y: ry, width: curSize, height: curSize });
    lastGoodX = rx;
    lastGoodY = ry;
  } catch (e) {
    logMsg(`[setPosition:${tag}] 拒绝执行 (${x}, ${y}): ${e.message}`);
  }
}
let lastSessions = []; // 最近一次聚合出的活跃会话清单（菜单"会话状态"用）
// 会话状态的中文名（菜单明细用）
const SESSION_LABEL = { working: '在忙', searching: '搜索中', thinking: '思考中', permission: '等你批准', ask: '问你问题', done: '刚搞定', error: '出错了', idle: '空闲' };

// 持久化：记住上次的大小和位置（userData/settings.json）
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized && win.isMinimized()) return; // 最小化时绝对不存虚空坐标
    const [x, y] = win.getPosition();
    if (!isReasonableCoord(x, y)) return; // 负坐标黑洞绝对不存
    // 合并保留其他键（如 agentLinkInstalled），不整个覆盖
    fs.writeFile(settingsFile(), JSON.stringify({ ...loadSettings(), scale, x, y, mode, dblclick: dblAction, remindMin, ignoredSessions: [...ignoredSessions] }), () => {});
  }, 400);
}

// Kimi Code 联动自动安装：逻辑在 agent-hook.cjs（纯 Node 模块，可单测），这里只负责接线
const { ensureAgentHook: installAgentHook } = require('./agent-hook.cjs');
function ensureAgentHook() {
  installAgentHook({
    kimiHome: process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code'),
    hookSrc: path.join(__dirname, 'pet-hook.cjs'),
    loadSettings,
    // 合并保留其他键（scale/x/y/mode），不整个覆盖
    patchSettings: (patch) => fs.writeFileSync(settingsFile(), JSON.stringify({ ...loadSettings(), ...patch })),
  });
}

// 切换行为模式并通报渲染层
function setMode(m) {
  mode = m;
  if (win) {
    win.webContents.send('set-mode', m);
  }
  saveSettings();
}

// 切换双击动作（terminal 开终端 / website 开官网）
function setDblAction(a) {
  dblAction = a;
  saveSettings();
}

// 切换超强提醒超时（分钟，0=关）
function setRemindMin(m) {
  remindMin = m;
  saveSettings();
}

// 按会话忽略监控：忽略的会话不出点、不参与聚合/提醒；只隐藏，不影响会话本身
let ignoredSessions = new Set();
function toggleIgnoreSession(id) {
  if (!id) return;
  ignoredSessions.has(id) ? ignoredSessions.delete(id) : ignoredSessions.add(id);
  saveSettings();
}

// 调整大小：窗口等比缩放 + 页面同步 zoom，位置钳回屏幕内
// fx/fy 为缩放锚点（窗口内相对位置 0~1，默认中心），缩放前后锚点在屏幕上的位置不变
function setScale(s, fx = 0.5, fy = 0.5) {
  if (!win) return;
  s = Math.min(Math.max(s, MIN_SCALE), MAX_SCALE);
  if (s === scale) return;
  const oldSize = win.getSize()[0];
  scale = s;
  const size = Math.round(SIZE * s);
  let [x, y] = win.getPosition();
  if (!saneCoord(x) || !saneCoord(y)) return; // 显示器热插拔重配置时读数可能是 NaN/哨兵值
  x += fx * (oldSize - size);
  y += fy * (oldSize - size);
  // 多屏：钳进窗口中心最近的显示器工作区
  const c = clampWindow(screen.getAllDisplays().map(d => d.workArea), x, y, size);
  try {
    win.setResizable(true);
    win.setMinimumSize(size, size);
    win.setMaximumSize(size, size);
    win.setBounds({ x: Math.round(c.x), y: Math.round(c.y), width: size, height: size });
    win.setResizable(false);
  } catch (e) {
    console.log('[setScale] 拒绝执行:', e.message); // 显示器重配置时 workArea 可能是坏值
    return;
  }
  walkCurPosX = null; walkCurPosY = null;
  win.webContents.setZoomFactor(s);
  win.webContents.send('pet-scale', s);
  saveSettings();
}

// ============ Kimi 绑定自动检测：根据装的什么决定双击绑定谁 ============
// 目标：desktop（Kimi 桌面端）/ terminal（Kimi CLI 终端）/ none
// 性能：全部用同步 fs 检查（毫秒级），不 spawn 任何外部进程，绝不阻塞主进程。

// 在 PATH 里找可执行文件
function which(name) {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['', '.cmd', '.exe', '.ps1', '.bat'] : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name + ext);
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}

// 获取 Kimi Code 桌面端路径（同步 fs，快）
function getKimiDesktopPath() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Kimi Code', 'Kimi Code.exe'),
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Kimi Code', 'Kimi Code.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Kimi Code', 'Kimi Code.exe')
    ];
    for (const p of candidates) if (fs.existsSync(p)) return p;
  } else if (process.platform === 'darwin') {
    for (const p of ['/Applications/Kimi Code.app', path.join(os.homedir(), 'Applications', 'Kimi Code.app')]) {
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

// 检测 Kimi CLI：PATH 优先
function findKimiCLI() {
  const cli = which('kimi');
  if (cli) return { cmd: cli, via: 'PATH' };
  const extras = [
    path.join(os.homedir(), '.local', 'bin', 'kimi'),
    path.join(os.homedir(), '.kimi-code', 'kimi'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'kimi.cmd')
  ];
  for (const p of extras) if (fs.existsSync(p)) return { cmd: p, via: 'local' };
  return null;
}

let bindingCache = null;
function resolveBinding() {
  const st = loadSettings();
  const manual = st.binding;
  const desktop = getKimiDesktopPath();
  const cli = findKimiCLI();
  let type;
  if (manual === 'desktop' || manual === 'terminal') {
    type = (manual === 'desktop' && desktop) || (manual === 'terminal' && cli) ? manual
      : (desktop ? 'desktop' : cli ? 'terminal' : 'none');
  } else {
    type = desktop ? 'desktop' : cli ? 'terminal' : 'none';
  }
  const label = type === 'desktop' ? 'Kimi Code 桌面端'
    : type === 'terminal' ? 'Kimi Code 终端' : '未检测到 Kimi';
  bindingCache = {
    type, label, manual: manual || 'auto',
    desktop, cli,
    detail: type === 'desktop' ? desktop : type === 'terminal' ? (cli ? cli.cmd : '') : ''
  };
  return bindingCache;
}
function detectBinding() { return bindingCache || resolveBinding(); }

function setBinding(b) {
  fs.writeFileSync(settingsFile(), JSON.stringify({ ...loadSettings(), binding: b }));
  resolveBinding();
  if (win) win.webContents.send('pet-binding', { type: bindingCache.type, label: bindingCache.label });
  toast(`绑定已切换：${bindingCache.label}`, null, false);
}

// 唤醒 / 激活：按检测结果走桌面端或终端
function openKimiDesktop() {
  const b = detectBinding();
  if (b.type === 'desktop') {
    const exe = b.desktop;
    logMsg(`[activateKimi] 激活 ${b.label}: ${exe}`);
    try {
      if (process.platform === 'win32') {
        // explorer.exe 走 ShellExecute，比 cmd start 可靠（已开带到最前，未开拉起）
        spawn('explorer.exe', [exe], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', exe], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
      }
      toast(`已在 ${b.label} 中打开`, null, false);
      return true;
    } catch (e) {
      logMsg(`[activateKimi] 桌面端启动失败: ${e.message}`);
    }
  } else if (b.type === 'terminal') {
    const cmd = b.cli.cmd;
    logMsg(`[activateKimi] 启动 ${b.label}: ${cmd} (via ${b.cli.via})`);
    try {
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', 'Kimi Code', 'cmd', '/k', `""${cmd}"`],
          { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', ['-a', 'Terminal', 'kimi'], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn(cmd, [], { detached: true, stdio: 'ignore' }).unref();
      }
      toast('已在终端启动 Kimi Code', null, false);
      return true;
    } catch (e) {
      logMsg(`[activateKimi] 终端启动失败: ${e.message}`);
    }
  } else {
    toast('没检测到 Kimi Code 桌面端或 CLI', null, false);
  }
  return false;
}

// 菜单（右键和托盘共用）
function buildMenu() {
  const binding = detectBinding();
  const openLabel = binding.type === 'desktop' ? '🚀 打开 Kimi Code 桌面端'
    : binding.type === 'terminal' ? '🚀 打开 Kimi Code 终端'
    : '🚀 打开 Kimi（未检测到）';
  return Menu.buildFromTemplate([
    { label: openLabel, click: openKimiDesktop },
    {
      label: `绑定目标（当前：${binding.label}）`, submenu: [
        { label: '🤖 自动检测（推荐）', type: 'radio', checked: binding.manual === 'auto', click: () => setBinding('auto') },
        { label: `🖥️ Kimi 桌面端${getKimiDesktopPath() ? '' : '（未安装）'}`, type: 'radio', checked: binding.manual === 'desktop', enabled: !!getKimiDesktopPath(), click: () => setBinding('desktop') },
        { label: `⌨️ Kimi CLI 终端${findKimiCLI() ? '' : '（未安装）'}`, type: 'radio', checked: binding.manual === 'terminal', enabled: !!findKimiCLI(), click: () => setBinding('terminal') }
      ]
    },
    {
      label: '行为模式', submenu: [
        { label: '🎲 自由百变 (全自动随机切换所有模式)', type: 'radio', checked: mode === 'auto', click: () => setMode('auto') },
        { label: '🛋️ 乖乖待着 (仅原地发呆生活)', type: 'radio', checked: mode === 'stay', click: () => setMode('stay') },
        { label: '⚽ 自由漫步 (仅全屏游走乱跑)', type: 'radio', checked: mode === 'kolo', click: () => setMode('kolo') },
        { label: '📌 边缘探头 (仅左/右/顶边偷看)', type: 'radio', checked: mode === 'peek', click: () => setMode('peek') },
        { label: '💤 贪睡打盹 (仅安静睡觉小憩)', type: 'radio', checked: mode === 'sleep', click: () => setMode('sleep') }
      ]
    },
    {
      label: '缩放尺寸', submenu: [
        { label: '迷你 (96px)', click: () => setScale(0.4) },
        { label: '小巧 (128px)', click: () => setScale(0.533) },
        { label: '较小 (160px)', click: () => setScale(0.67) },
        { label: '标准 (240px)', click: () => setScale(1.0) },
        { label: '放大 (360px)', click: () => setScale(1.5) },
        { label: '巨大 (480px)', click: () => setScale(2.0) }
      ]
    },
    // 超强提醒：permission/ask 超时没人理，闪现到光标旁上蹿下跳
    {
      label: '超强提醒', submenu: [
        { label: '关', type: 'radio', checked: remindMin === 0, click: () => setRemindMin(0) },
        { label: '1 分钟', type: 'radio', checked: remindMin === 1, click: () => setRemindMin(1) },
        { label: '5 分钟', type: 'radio', checked: remindMin === 5, click: () => setRemindMin(5) },
        { label: '10 分钟', type: 'radio', checked: remindMin === 10, click: () => setRemindMin(10) }
      ]
    },
    // 开机自启：状态以系统为准（登录项是 OS 存的）
    {
      label: '开机自启', submenu: [
        { label: '开', type: 'radio', checked: app.getLoginItemSettings().openAtLogin, click: () => app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: app.isPackaged ? [] : [__dirname] }) },
        { label: '关', type: 'radio', checked: !app.getLoginItemSettings().openAtLogin, click: () => app.setLoginItemSettings({ openAtLogin: false }) }
      ]
    },
    // 会话状态明细：悬停展开二级目录——打开终端 / 取消监控（取消后隐身，有活动自动回来）；同项目多窗带 id 后缀区分
    {
      label: `会话状态（${lastSessions.length}）`,
      submenu: lastSessions.length
        ? lastSessions.map(x => {
            const dup = lastSessions.filter(y => y.proj && y.proj === x.proj).length > 1;
            const name = `「${x.proj || x.id}${dup ? ' ·' + x.id.slice(-4) : ''}」`;
            return {
              label: `${name}${SESSION_LABEL[x.state] || x.state}`,
              submenu: [
                { label: '打开终端', click: () => openSessionTerminal(x.id, x.cwd) },
                { label: '取消监控', click: () => toggleIgnoreSession(x.id) }
              ]
            };
          })
        : [{ label: '（没有活跃会话）', enabled: false }]
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]);
}

// 双击/菜单：开一个 Kimi Code 终端（login shell 跑 kimi，PATH 走用户自己的配置）
const GHOSTTY_APP = '/Applications/Ghostty.app';
function openKimiTerminal() {
  try {
    if (process.platform === 'darwin') {
      if (fs.existsSync(GHOSTTY_APP)) {
        spawn(path.join(GHOSTTY_APP, 'Contents', 'MacOS', 'ghostty'),
          ['-e', process.env.SHELL || '/bin/zsh', '-lc', 'kimi'],
          { detached: true, stdio: 'ignore' }).unref();
      } else {
        installGhosttyThenOpen();
      }
      return;
    }
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', 'cmd', '/k', 'kimi'], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) {
    console.log('[terminal] 打开终端失败:', e.message);
  }
}

// 这个会话的终端是否已经开着：返回匹配的 kimi 进程 pid，没有返回 null
// 1) --session id 启动的按参数匹配；2) 裸 kimi 进程按工作目录匹配（lsof 取进程 cwd）
// 注意用 ps 而不是 pgrep：macOS 上 pgrep 对运行久、环境大的进程读不到参数会漏判
function findSessionPid(id, cwd) {
  try {
    const args = execSync('ps -eo pid,args', { timeout: 2000 }).toString();
    const m = args.match(new RegExp(`^\\s*(\\d+)\\s+kimi --session ${id}\\b`, 'm'));
    if (m) return Number(m[1]);
  } catch {}
  if (cwd) {
    try {
      const pids = execSync(`ps -eo pid,comm | awk '$2=="kimi"{print $1}'`, { timeout: 2000 })
        .toString().trim().split('\n').filter(Boolean);
      for (const pid of pids) {
        try {
          const lsof = execSync(`lsof -a -p ${pid} -d cwd -Fn`, { timeout: 1000 }).toString();
          const m = lsof.match(/^n(.+)$/m);
          if (m && m[1] === cwd) return Number(pid);
        } catch {}
      }
    } catch {}
  }
  return null;
}

// 顺父链找宿主终端：raw=true 返回进程名（System Events 用），否则返回应用名（open -a 用）
function hostTerminalApp(pid, raw = false) {
  const APPS = { ghostty: 'Ghostty', Terminal: 'Terminal', iTerm2: 'iTerm', WezTerm: 'WezTerm', kitty: 'kitty', Alacritty: 'Alacritty', Warp: 'Warp' };
  try {
    let cur = pid;
    for (let i = 0; i < 8 && cur > 1; i++) {
      const comm = execSync(`ps -o comm= -p ${cur}`, { timeout: 1000 }).toString().trim().split('/').pop();
      if (APPS[comm]) return raw ? comm : APPS[comm];
      cur = parseInt(execSync(`ps -o ppid= -p ${cur}`, { timeout: 1000 }).toString().trim(), 10) || 0;
    }
  } catch {}
  return raw ? 'ghostty' : 'Ghostty';
}

// 从会话存储里取标题（state.json 的 title 字段 = 首条消息，和终端窗口标题一致）
function sessionTitle(id) {
  try {
    // 注意：* 不能在引号里（否则当字面量不展开），id 单独加引号
    const dir = execSync(`ls -d "$HOME"/.kimi-code/sessions/*/"${id}" 2>/dev/null | head -1`, { timeout: 1500, shell: '/bin/bash' }).toString().trim();
    if (!dir) return null;
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    return typeof st.title === 'string' && st.title ? st.title : null;
  } catch { return null; }
}

// 打开指定会话的终端（Ghostty 里 kimi --session 恢复）；已开着的会话只唤前台不重复开
function openSessionTerminal(id, cwd) {
  try {
    if (!/^[\w-]+$/.test(String(id || ''))) return; // session id 只允许安全字符
    const alivePid = findSessionPid(id, cwd);
    if (alivePid) {
      // 已有终端在跑这个会话：frontmost 抬宿主进程；有标题再精确抬起那个窗口（AXRaise 需辅助功能授权）
      const comm = hostTerminalApp(alivePid, true);
      const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const proc = `(first process whose name is "${comm}")`;
      const lines = ['tell application "System Events"', `  set frontmost of ${proc} to true`];
      const title = sessionTitle(id);
      if (title) {
        // 不包 try：匹配不到窗口就让 osascript 报错进日志（frontmost 已先执行，不受影响）
        lines.push(`  perform action "AXRaise" of (first window of ${proc} whose name contains "${esc(title)}")`);
      }
      lines.push('end tell');
      // execFileSync 按行传参（不走 shell，多行脚本不会坏），报错直接进日志
      try {
        execFileSync('osascript', lines.flatMap(l => ['-e', l]), { timeout: 5000, stdio: 'pipe' });
      } catch (e) {
        console.log('[open-session] 前台唤起失败:', (e.stderr || '').toString().trim() || e.message);
      }
      return;
    }
    // shell 安全引号（单引号包裹 + 内部单引号转义），防目录名注入；Ghostty 不吃 spawn 的 cwd，必须 cd
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    if (process.platform === 'darwin') {
      if (!fs.existsSync(GHOSTTY_APP)) return;
      const cmd = cwd ? `cd ${q(cwd)} && kimi --session ${id}` : `kimi --session ${id}`;
      spawn(path.join(GHOSTTY_APP, 'Contents', 'MacOS', 'ghostty'),
        ['-e', process.env.SHELL || '/bin/zsh', '-lc', cmd],
        { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      const cmd = cwd ? `cd /d "${String(cwd).replace(/"/g, '""')}" & kimi --session ${id}` : `kimi --session ${id}`;
      spawn('cmd', ['/c', 'start', 'cmd', '/k', cmd], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) {
    console.log('[open-session] 打开失败:', e.message);
  }
}

// 没装 Ghostty：有 Homebrew 就自动装（装完自动开）；没 brew 就开可见终端引导装（需输一次密码）
function installGhosttyThenOpen() {
  const brew = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find(p => fs.existsSync(p));
  if (!brew) {
    // Homebrew 安装必须用户输密码，没法后台静默装：开个可见终端跑完整脚本，输完密码全自动
    toast('装 brew 要密码', '弹出的终端里输入登录密码（输入时看不见字符是正常的），先装 Homebrew 再自动装 Ghostty，装完自动打开 Kimi Code 终端。', true);
    const scriptPath = path.join(os.tmpdir(), 'kimi-pet-install-ghostty.sh');
    fs.writeFileSync(scriptPath, [
      '#!/bin/bash',
      'set -e',
      '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
      'eval "$(/opt/homebrew/bin/brew shellenv)" 2>/dev/null || eval "$(/usr/local/bin/brew shellenv)"',
      'brew install --cask ghostty',
      `/Applications/Ghostty.app/Contents/MacOS/ghostty -e "$SHELL" -lc kimi &`,
      'exit 0'
    ].join('\n'), { mode: 0o755 });
    spawn('open', ['-a', 'Terminal.app', scriptPath], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  toast('装 Ghostty 中…', '正在通过 Homebrew 安装 Ghostty，装完会自动打开 Kimi Code 终端。', true);
  const inst = spawn(brew, ['install', '--cask', 'ghostty'], { detached: true, stdio: 'ignore' });
  inst.on('close', (code) => {
    clearToast();
    if (code === 0 && fs.existsSync(GHOSTTY_APP)) openKimiTerminal();
    else toast('装失败了', 'Ghostty 自动安装失败，可以去 ghostty.org 手动下载安装。', true);
  });
}

// 气泡通报（短提示；sticky 时常驻等用户点掉）+ 需要行动/有详情时补一条系统通知
function toast(text, notify, sticky) {
  if (win) win.webContents.send('pet-toast', { text, sticky: !!sticky });
  if (notify && Notification.isSupported()) {
    new Notification({ title: 'Kimi 桌宠', body: notify }).show();
  }
}
// 清掉常驻气泡（比如装完 Ghostty 时收掉进度提示）
function clearToast() { if (win) win.webContents.send('pet-toast', { clear: true }); }

function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;

  // 恢复上次的大小和模式；默认采用精致紧凑尺寸 (0.65 倍，约 156px)，默认 auto 自由多变模式
  const st = loadSettings();
  scale = Math.min(Math.max(st.scale !== undefined ? st.scale : 0.65, MIN_SCALE), MAX_SCALE);
  mode = st.mode || 'auto';
  dblAction = 'desktop';
  // 超强提醒超时：菜单只给 1/5/10；KIMI_PET_REMIND_MIN 是测试覆盖通道，设了就优先于设置文件
  remindMin = process.env.KIMI_PET_REMIND_MIN !== undefined
    ? (Number(process.env.KIMI_PET_REMIND_MIN) || 0)
    : ([1, 5, 10].includes(st.remindMin) ? st.remindMin : 0);
  ignoredSessions = new Set(Array.isArray(st.ignoredSessions) ? st.ignoredSessions : []);
  const size0 = Math.round(SIZE * scale);
  const onScreen = (x, y) => screen.getAllDisplays().some(d => {
    const b = d.bounds;
    // 只要窗口与显示器存在至少 30px 可视交叠（包含探头贴边半身在外的合法状态），即视为在屏内
    return (x + size0 >= b.x + 30) && (x <= b.x + b.width - 30) &&
           (y + size0 >= b.y + 30) && (y <= b.y + b.height - 30);
  });
  const isHealthyPos = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (!isReasonableCoord(x, y)) return false;
    // 如果坐标在屏幕极左上角死角 (例如 <= 15)，判定为挤压异常，回退到底部停靠位
    if (x <= 15 && y <= 15) return false;
    return onScreen(x, y);
  };
  const pos = isHealthyPos(st.x, st.y)
    ? { x: Math.round(st.x), y: Math.round(st.y) }
    : { x: Math.round(wa.x + wa.width - size0 - 60), y: Math.round(wa.y + wa.height - size0 - 60) }; // 默认停靠右下角，离任务栏 60px 舒适可见区

  lastGoodX = pos.x;
  lastGoodY = pos.y;

  win = new BrowserWindow({
    title: 'Kimi 桌宠',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    width: size0,
    height: size0,
    minWidth: size0,
    minHeight: size0,
    maxWidth: size0,
    maxHeight: size0,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true, // 不在任务栏多占一个窗口，保持桌面清爽干净
    fullscreenable: false,
    maximizable: false,
    minimizable: false, // 禁止被系统随意最小化，防止掉入负两万像素虚空黑洞
    show: false,
    // macOS：panel 类型是浮动工具面板，台前调度不按普通文档窗口管理它（学 Clawd）
    ...(process.platform === 'darwin' ? { type: 'panel', roundedCorners: false } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // 坚决屏蔽 F11 全屏、Alt+Enter 等任何可能使窗口意外放大至全屏的按键，防止覆盖全桌面
  win.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F11' || (input.alt && input.key === 'Enter') || (input.control && input.key === 'f')) {
      event.preventDefault();
    }
  });

  win.on('enter-full-screen', () => {
    logMsg('[Window] 拦截意外全屏，强制退出');
    win.setFullScreen(false);
  });
  win.on('maximize', () => {
    logMsg('[Window] 拦截意外最大化，强制解除');
    win.unmaximize();
  });

  // Windows 系统防丢防最小化加固
  win.on('minimize', () => {
    logMsg('[Window] 收到 minimize 事件，立即自动恢复并置顶');
    win.restore();
    win.showInactive();
    ensureAlwaysOnTop();
  });
  win.on('restore', () => {
    logMsg('[Window] 收到 restore 事件');
    ensureAlwaysOnTop();
  });
  win.on('hide', () => {
    logMsg('[Window] 收到 hide 事件，自动保持可见');
    win.showInactive();
    ensureAlwaysOnTop();
  });

  // 自动防丢捞回守护：每 1.5 秒检查窗口真实状态，如遇系统睡眠/切屏/Win+D导致的最小化或坐标坠入虚空，温柔恢复原状，绝不突兀闪现到屏幕中央
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const isMin = win.isMinimized && win.isMinimized();

      // 1. 如果被系统最小化（如 Win+D），只负责自动恢复并置顶，系统会自动还原其原本所在几何位置，严禁擅自修改坐标或查询尺寸
      if (isMin) {
        logMsg(`[Rescue Watcher] 窗口被最小化，执行恢复并置顶（原地恢复）`);
        win.restore();
        win.showInactive();
        ensureAlwaysOnTop();
        return; // 给系统 1 帧过渡时间恢复原坐标与尺寸，绝不能在最小化状态下查尺寸！
      }

      // 2. 如果窗口不可见，重新显现并置顶，绝不擅自更改坐标
      const isVis = win.isVisible && win.isVisible();
      if (!isVis) {
        logMsg(`[Rescue Watcher] 窗口不可见，执行 showInactive 并置顶（原地保持）`);
        win.showInactive();
        ensureAlwaysOnTop();
      }

      // 3. 坚决拦截意外全屏或异常撑大，杜绝透明窗口覆盖整个桌面导致点不了东西
      if (win.isFullScreen && win.isFullScreen()) {
        logMsg('[Rescue Watcher] 强制退出意外全屏');
        win.setFullScreen(false);
      }
      if (win.isMaximized && win.isMaximized()) {
        logMsg('[Rescue Watcher] 强制解除意外最大化');
        win.unmaximize();
      }

      // 4. 只有在非最小化、非全屏正常状态下才检查尺寸
      const [curW, curH] = win.getSize();
      const expectedSize = Math.round(SIZE * scale);
      // 允许高 DPI（如 150%）下的轻微四舍五入偏差（±2px 属于正常系统舍入，大于 16px 才算异常），彻底杜绝每 1.5s 误触发重置导致闪现
      if (Math.abs(curW - expectedSize) > 16 || Math.abs(curH - expectedSize) > 16) {
        logMsg(`[Rescue Watcher] 窗口尺寸严重失常 (${curW}x${curH})，恢复至标准尺寸 ${expectedSize}x${expectedSize}`);
        try {
          const [cx, cy] = win.getPosition();
          win.setBounds({ x: cx, y: cy, width: expectedSize, height: expectedSize });
        } catch (err) {}
      }

      // 5. 只有当坐标真正脱离一切物理屏进入虚空（<-4000 或 >60000）时，才触发防丢坐标救援
      const [x, y] = win.getPosition();
      const size = win.getSize()[0];
      if (!isReasonableCoord(x, y)) {
        logMsg(`[Rescue Watcher] 触发防丢坐标救援！pos=(${x}, ${y})`);
        const area = screen.getPrimaryDisplay().workArea;
        const targetX = (Number.isFinite(lastGoodX) && isReasonableCoord(lastGoodX, lastGoodY))
          ? lastGoodX
          : Math.round(area.x + area.width - size - 60);
        const targetY = (Number.isFinite(lastGoodY) && isReasonableCoord(lastGoodX, lastGoodY))
          ? lastGoodY
          : Math.round(area.y + area.height - size - 60);

        safeSetPosition('rescue-coord', Math.round(targetX), Math.round(targetY));
        win.showInactive();
        ensureAlwaysOnTop();
        saveSettings();
      } else {
        lastGoodX = x;
        lastGoodY = y;
      }
    } catch (e) {
      logMsg(`[Rescue Watcher Error] ${e.message}`);
    }
  }, 1500);

  // 置顶到浮层：Windows 用标准置顶，macOS 用 screen-saver
  if (process.platform === 'darwin') {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.showInactive();
  } else {
    ensureAlwaysOnTop();
    win.showInactive();
  }
  logMsg(`[createWindow] Bounds: ${JSON.stringify(win.getBounds())}, visible: ${win.isVisible()}`);
  win.webContents.on('console-message', (event, level, message, line, sourceId) => {
    logMsg(`[Renderer Console] ${message} (${sourceId}:${line})`);
  });
  win.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    logMsg(`[did-fail-load] ${errorCode}: ${errorDescription}`);
  });
  // macOS 原生加固：豁免台前调度左侧保留区钳制 + 挪进 stationary 私有 Space（切 Space 动画不藏）
  const reapplyStationary = () => applyStationaryCollectionBehavior(win);
  reapplyStationary();

  win.loadFile(path.join(__dirname, 'index.html'));

  // 窗口销毁后立即置空：退出流程中两个轮询定时器还在跑，不置空会向已销毁窗口发消息抛异常
  win.on('closed', () => { win = null; });

  // Electron 会按 origin 记住上次的页面 zoom，启动时强制同步回当前 scale，
  // 否则窗口尺寸(240)和 zoom(上次残留)脱节，拖拽/锚点换算全乱
  win.webContents.on('did-finish-load', () => {
    win.webContents.setZoomFactor(scale);
    // 恢复持久化缩放时渲染层的 curScale 初值是错的(1)，必须主动通报，否则气泡补偿算错
    win.webContents.send('pet-scale', scale);
    // 同理，行为模式也要在启动时通报
    win.webContents.send('set-mode', mode);
    // 通报当前绑定目标，双击气泡文案据此显示
    const b = detectBinding();
    win.webContents.send('pet-binding', { type: b.type, label: b.label });
    reapplyStationary(); // 加载后 macOS 可能重置行为，补一刀（Clawd 的 event-level safety net 思路）
    setTimeout(() => {
      win.webContents.capturePage().then(img => {
        const capFile = path.join(app.getPath('userData'), 'captured.png');
        fs.writeFileSync(capFile, img.toPNG());
        logMsg(`capturePage saved to ${capFile}: size=${img.getSize().width}x${img.getSize().height}, isEmpty=${img.isEmpty()}`);
      }).catch(e => logMsg(`capturePage error: ${e.message}`));
      toast('Kimi桌宠已就绪！🐾', null, false);
    }, 600);
  });
  // 位置尺寸变化后 macOS 可能又把行为洗掉，周期兜底
  if (process.platform === 'darwin') setInterval(() => { if (win) reapplyStationary(); }, 10000);

  // 缓存显示器与工作区配置，监听热插拔，避免高频反复调用底层 EnumDisplayMonitors 耗尽 CPU
  let cachedAreas = screen.getAllDisplays().map(d => d.workArea);
  let cachedPrimaryArea = screen.getPrimaryDisplay().workArea;
  const updateCachedAreas = () => {
    try {
      cachedAreas = screen.getAllDisplays().map(d => d.workArea);
      cachedPrimaryArea = screen.getPrimaryDisplay().workArea;
    } catch (e) {}
  };
  screen.on('display-metrics-changed', updateCachedAreas);
  screen.on('display-added', updateCachedAreas);
  screen.on('display-removed', updateCachedAreas);

  // 光标位置轮询：超轻量无阻塞查询 GetCursorPos，鼠标静止时不派发冗余 IPC，显著节省 CPU
  let lastSentCursor = { x: -1, y: -1, wx: -1, wy: -1 };
  let cachedWinPos = { wx: pos.x + size0 / 2, wy: pos.y + size0 / 2 };

  const updateWinPosCache = () => {
    if (!win || win.isDestroyed()) return;
    try {
      const [wx, wy] = win.getPosition();
      const s = win.getSize()[0];
      if (isReasonableCoord(wx, wy)) {
        cachedWinPos = { wx: wx + s / 2, wy: wy + s / 2 };
      }
    } catch (e) {}
  };
  win.on('move', updateWinPosCache);
  win.on('resize', updateWinPosCache);

  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const p = screen.getCursorScreenPoint();
      const curWx = cachedWinPos.wx;
      const curWy = cachedWinPos.wy;

      // 只有光标或窗口位置发生实际位移（距离 > 1px）时才跨进程派发 IPC，鼠标静止时彻底静默零开销
      if (Math.abs(p.x - lastSentCursor.x) <= 1 &&
          Math.abs(p.y - lastSentCursor.y) <= 1 &&
          Math.abs(curWx - lastSentCursor.wx) <= 1 &&
          Math.abs(curWy - lastSentCursor.wy) <= 1) {
        return;
      }
      lastSentCursor = { x: p.x, y: p.y, wx: curWx, wy: curWy };

      win.webContents.send('cursor-pos', {
        x: p.x, y: p.y,
        wx: curWx, wy: curWy,
        area: cachedPrimaryArea,
        areas: cachedAreas
      });
    } catch (e) {}
  }, 40);

  // Kimi Code 联动：每个会话一个状态文件，轮询整个目录聚合成全局状态转发渲染层
  // KIMI_PET_STATE_DIR 可覆盖路径：测试时用独立目录，避免被真实 hook 状态污染
  const agentStateDir = process.env.KIMI_PET_STATE_DIR || path.join(app.getPath('userData'), 'agent-state');
  // 旧版本的全局单状态文件已弃用，顺手清掉
  try { fs.rmSync(path.join(app.getPath('userData'), 'agent-state.json'), { force: true }); } catch {}
  let lastAgent = 'idle', lastSesSig = '[]';
  const lastEventTs = new Map(); // 会话 id → 上次见到的事件 ts（同状态新事件也要重新通报）
  let reminding = false, lastRemindMove = 0; // 超强提醒状态与上次闪现时间
  let remindSuppressed = false;              // 拖拽中渲染层要求抑制闪现
  let remindOrigin = null, remindDragged = false; // 提醒进场前的位置 / 期间是否被用户拖过
  let lastRemindTarget = null;                    // 上次闪现落点（测试断言用）
  setInterval(() => {
    if (!win) return;
    const now = Date.now();
    const sessions = [];
    let isNewEvent = false;
    let files = [];
    try { files = fs.readdirSync(agentStateDir); } catch {} // 目录不存在 = 没有任何会话活动
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      let s = null;
      try { s = JSON.parse(fs.readFileSync(path.join(agentStateDir, f), 'utf8')); } catch {}
      if (!s || !Number.isFinite(s.ts)) continue;
      // 进程探活：CLI 已死才提前清场；Windows 下 hook 调用方 pid 是临时子进程，宿主为 Kimi Code.exe，
      // 依靠 Kimi Code.exe 进程监控与 effectiveState(s, now).stale 做生命周期管理，不误杀正在干活的会话
      const isWin = process.platform === 'win32';
      const hasLivePid = Array.isArray(s.pids) && s.pids.length && s.pids.some(pidAlive);
      if (!isWin && Array.isArray(s.pids) && s.pids.length && !hasLivePid) {
        try { fs.rmSync(path.join(agentStateDir, f), { force: true }); } catch {}
        lastEventTs.delete(id);
        continue;
      }
      // 超时清场只在没有活 pid 时生效：CLI 活着的会话（不管忙闲）一直保留；死了立即清场
      // 但 pid 被复用的死会话会误判"活着"：24h 保险丝兜底（正常任务碰不到）
      const e = effectiveState(s, now);
      if (e.stale && (!hasLivePid || now - s.ts > 24 * 3600 * 1000)) {
        try { fs.rmSync(path.join(agentStateDir, f), { force: true }); } catch {}
        lastEventTs.delete(id);
        continue;
      }
      const seenTs = lastEventTs.get(id);
      if (seenTs !== s.ts) {
        lastEventTs.set(id, s.ts); isNewEvent = true;
        // 被忽略的会话有"观察期间的新事件"才算又开始活动（启动时第一次见到不算，防重启全员恢复）
        if (seenTs !== undefined && ignoredSessions.delete(id)) saveSettings();
      }
      sessions.push({ ...s, id });
    }
    const { state, ts } = aggregate(sessions.filter(s => !ignoredSessions.has(s.id)), now);
    // 渲染层点清单与菜单明细同一份：都不含被忽略的（忽略即隐身，有活动自动回来）
    const sesList = sessions
      .map(s => ({ id: s.id, proj: s.proj || '', cwd: s.cwd || '', state: effectiveState(s, now).state }))
      .filter(x => !ignoredSessions.has(x.id));
    lastSessions = sesList;
    const sesSig = JSON.stringify(sesList) + JSON.stringify([...ignoredSessions]);
    // 超强提醒：有超时没人理的 permission/ask（不含被忽略的），就隔 ~1.2s 闪现到光标旁边
    const remind = remindMin > 0 && needsReminder(sessions.filter(s => !ignoredSessions.has(s.id)), now, remindMin * 60000);
    if (remind !== reminding) {
      reminding = remind;
      if (reminding) {
        remindOrigin = win.getPosition(); // 进场前记住家，散场送回去（闪现会改持久化位置）
        remindDragged = false;
        // 系统通知同步推一条：用户不看屏幕也能收到（取刚超龄的那个会话报项目名）
        const att = sessions.find(s => {
          const e = effectiveState(s, now);
          const age = now - s.ts;
          return !e.stale && ['permission', 'ask'].includes(e.state) && age > remindMin * 60000 && age < REMIND_MAX_AGE;
        });
        if (att && Notification.isSupported()) {
          new Notification({ title: 'Kimi 桌宠',
            body: `「${att.proj || '那边'}」${att.state === 'ask' ? '在问你问题' : '在等你批准'}，去看看吧` }).show();
        }
      } else if (remindOrigin && !remindDragged) {
        safeSetPosition("remind-restore", remindOrigin[0], remindOrigin[1]); // 没被用户拖走才送回，拖过就尊重新位置
      }
      remindOrigin = remind ? remindOrigin : null;
      win.webContents.send('super-remind', remind);
    }
    if (reminding && !remindSuppressed && now - lastRemindMove > 1200) {
      lastRemindMove = now;
      const p = screen.getCursorScreenPoint();
      const size = win.getSize()[0];
      // 光标附近随机落脚（别正压光标），多屏钳进光标所在屏
      const c = clampWindow(screen.getAllDisplays().map(d => d.workArea),
        p.x + (Math.random() - 0.5) * 160 - size / 2,
        p.y + (Math.random() - 0.5) * 120 - 40 - size / 2, size);
      lastRemindTarget = { x: Math.round(c.x), y: Math.round(c.y) };
      safeSetPosition("remind", lastRemindTarget.x, lastRemindTarget.y);
    }
    // 清单变化（会话完成/过期退场）即使没有新事件也要通报，否则徽标和菜单会过期
    if (state !== lastAgent || isNewEvent || sesSig !== lastSesSig) {
      lastAgent = state;
      lastSesSig = sesSig;
      win.webContents.send('agent-state', { state, ts, sessions: sesList });
      // 托盘 tooltip 顺带显示会话概况
      if (tray) {
        const active = sesList.filter(x => x.state !== 'idle').length;
        tray.setToolTip(`Kimi 桌宠${sesList.length ? ` · ${sesList.length} 个会话${active ? `（${active} 个在忙）` : ''}` : ''}`);
      }
    }
  }, 500);

  // 桌宠生命周期：常驻桌面贴心陪伴，绝不因 Kimi Code 未启动或关闭而突兀自杀消失！
  // 用户可随时双击桌宠唤醒/打开 Kimi Code 桌面端；如需退出桌宠，右键或托盘点击「退出」即可。

  // 滚轮缩放：往上滚变大，往下滚变小，步进 8%，以鼠标位置为锚点
  // ax/ay 与 vw/vh 同为渲染层视口坐标，相除即锚点相对位置，与 zoom 坐标语义无关
  ipcMain.on('pet-resize', (event, { dy, ax, ay, vw, vh }) => {
    if (!win || !vw || !vh || !dy) return; // dy=0（横向滚动等）不该触发缩放
    let next = Math.round(scale * (dy < 0 ? 1.08 : 1 / 1.08) * 100) / 100;
    if (next > 0.94 && next < 1.06) next = 1; // 经过标准尺寸附近时吸附，方便回正
    setScale(next, ax / vw, ay / vh);
  });

  // 右键菜单：渲染层 IPC 为主（透明转发窗下最可靠），主进程原生事件为兜底
  let petMenuCooldown = 0;
  win.webContents.on('context-menu', (e) => {
    if (petMenuCooldown > Date.now()) return; // 渲染层刚弹过，跳过避免双弹
    buildMenu().popup({ window: win });
  });
  ipcMain.on('pet-show-menu', () => {
    if (win && !win.isDestroyed()) {
      petMenuCooldown = Date.now() + 400;
      buildMenu().popup({ window: win });
    }
  });

  // 位置变化持久化（拖拽/走路/钳制都会触发，已防抖）
  win.on('move', saveSettings);

  // 宠物走一步：窗口平移 {dx,dy}；多屏按 clampStep 钳制（屏内不动、死角钳进目标屏）
  // 保持连续物理浮点坐标追踪，绝不每帧重复调用 win.getPosition()，彻底杜绝 Windows DWM 异步消息队列延迟带来的微顿、丢步与闪现
  ipcMain.on('pet-step', (event, { dx, dy, tx, ty }) => {
    if (!win || !saneCoord(dx) || !saneCoord(dy)) return;
    const now = Date.now();
    if (walkCurPosX === null || walkCurPosY === null || (now - lastStepTime > 300)) {
      const [x, y] = win.getPosition();
      if (!saneCoord(x) || !saneCoord(y) || !isReasonableCoord(x, y)) return; // 虚空坐标不平移
      walkCurPosX = x;
      walkCurPosY = y;
    }
    lastStepTime = now;
    walkCurPosX += dx;
    walkCurPosY += dy;
    const size = win.getSize()[0];
    const areas = screen.getAllDisplays().map(d => d.workArea);
    const want = clampStep(areas, walkCurPosX, walkCurPosY, size, tx, ty);
    walkCurPosX = want.x;
    walkCurPosY = want.y;
    safeSetPosition("step", Math.round(want.x), Math.round(want.y));
    // macOS 对菜单栏这类交界处有"禁区"：落点被拒（系统强行挪回）时，
    // 直接跳进补了内收的目标屏里——跨屏就该是一跳，不是硬挤
    if (process.platform === 'darwin') {
      const [ax, ay] = win.getPosition();
      if (Math.abs(ax - want.x) > 2 || Math.abs(ay - want.y) > 2) {
        const hasT = Number.isFinite(tx) && Number.isFinite(ty);
        const r = nearestArea(areas, hasT ? tx : want.x + size / 2, hasT ? ty : want.y + size / 2);
        if (r) {
          const j = clampToRect({ x: r.x + 8, y: r.y + 8, width: r.width - 16, height: r.height - 16 }, want.x, want.y, size);
          safeSetPosition("step-jump", j.x, j.y);
          walkCurPosX = j.x;
          walkCurPosY = j.y;
        }
      }
    }
  });

  // 拖拽开始：主进程记下窗口当前位置
  let dragOrigin = null;
  ipcMain.on('pet-drag-start', () => {
    if (!win) return;
    walkCurPosX = null; walkCurPosY = null;
    dragOrigin = { x: win.getPosition()[0], y: win.getPosition()[1], size: win.getSize()[0] };
  });
  // 拖拽结束：清空拖拽原点
  ipcMain.on('pet-drag-end', () => {
    walkCurPosX = null; walkCurPosY = null;
    dragOrigin = null;
  });
  // 拖拽：dx/dy 是鼠标在屏幕坐标系的绝对位移，直接叠加到按下时的窗口位置。
  // 不能用 clientX：它相对窗口，窗口一动就产生反馈（实测只跟得上一半）
  ipcMain.on('pet-drag', (event, { dx, dy }) => {
    if (!win || !dragOrigin || !saneCoord(dx) || !saneCoord(dy) ||
        !saneCoord(dragOrigin.x) || !saneCoord(dragOrigin.y) ||
        !isReasonableCoord(dragOrigin.x, dragOrigin.y)) return;
    safeSetPosition('drag', Math.round(dragOrigin.x + dx), Math.round(dragOrigin.y + dy));
  });

  // 动态点击穿透管理（只在小球本体/气泡接收交互，周围透明部分穿透不阻碍桌面）
  let isDebugIgnoring = false;
  ipcMain.on('pet-set-ignore-mouse', (_event, ignore) => {
    if (!win || win.isDestroyed() || isDebugIgnoring) return;
    try {
      if (ignore) {
        win.setIgnoreMouseEvents(true, { forward: true });
      } else {
        win.setIgnoreMouseEvents(false);
      }
    } catch (e) {}
  });

  // 双击：严格只打开/激活 Kimi Code 桌面端
  ipcMain.on('pet-open-terminal', () => {
    openKimiDesktop();
  });

  // 探头模式贴边：仅允许 left / right / top，严禁 bottom！
  ipcMain.on('pet-dock-peek', (event, { edge }) => {
    if (!win) return;
    try {
      const p = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const area = p.workArea;
      const size = win.getSize()[0];
      let curX = win.getPosition()[0];
      let curY = win.getPosition()[1];
      if (!isReasonableCoord(curX, curY)) {
        curX = (Number.isFinite(lastGoodX) && isReasonableCoord(lastGoodX, lastGoodY)) ? lastGoodX : Math.round(area.x + area.width - size - 40);
        curY = (Number.isFinite(lastGoodY) && isReasonableCoord(lastGoodX, lastGoodY)) ? lastGoodY : Math.round(area.y + area.height - size - 40);
      }

      let targetX = curX, targetY = curY;
      if (edge === 'left') {
        targetX = area.x - Math.round(size * 0.38);
        targetY = Math.max(area.y + 30, Math.min(area.y + area.height - size - 60, curY));
      } else if (edge === 'right') {
        targetX = area.x + area.width - Math.round(size * 0.62);
        targetY = Math.max(area.y + 30, Math.min(area.y + area.height - size - 60, curY));
      } else if (edge === 'top') {
        targetY = area.y - Math.round(size * 0.38);
        targetX = Math.max(area.x + 30, Math.min(area.x + area.width - size - 30, curX));
      } else {
        // 非法边（如 bottom）强制重定向到 left
        targetX = area.x - Math.round(size * 0.38);
        targetY = Math.max(area.y + 30, Math.min(area.y + area.height - size - 60, curY));
      }
      safeSetPosition('dock-peek', Math.round(targetX), Math.round(targetY));
    } catch (e) {
      logMsg(`[dock-peek] 异常: ${e.message}`);
    }
  });

  // 退出探头恢复内收
  ipcMain.on('pet-undock-peek', () => {
    if (!win) return;
    try {
      const p = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const area = p.workArea;
      const size = win.getSize()[0];
      let [curX, curY] = win.getPosition();
      if (!isReasonableCoord(curX, curY)) {
        curX = (Number.isFinite(lastGoodX) && isReasonableCoord(lastGoodX, lastGoodY)) ? lastGoodX : Math.round(area.x + area.width - size - 40);
        curY = (Number.isFinite(lastGoodY) && isReasonableCoord(lastGoodX, lastGoodY)) ? lastGoodY : Math.round(area.y + area.height - size - 40);
      }
      const targetX = Math.max(area.x + 50, Math.min(area.x + area.width - size - 50, curX));
      const targetY = Math.max(area.y + 50, Math.min(area.y + area.height - size - 70, curY));
      safeSetPosition('undock-peek', Math.round(targetX), Math.round(targetY));
    } catch (e) {}
  });

  // 点指示点：打开那个会话本身（终端里 kimi --session 恢复）
  ipcMain.on('pet-open-session', (_e, { id, cwd }) => openSessionTerminal(id, cwd));

  // 拖拽时抑制提醒闪现（渲染层通报）；提醒期间被拖过就不送回原位了
  ipcMain.on('pet-remind-suppress', (_e, f) => {
    remindSuppressed = !!f;
    if (f && reminding) remindDragged = true;
  });

  // 调试用：回报主进程权威状态（自动化测试断言用）
  ipcMain.handle('pet-debug-state', () => ({
    scale,
    mode,
    bounds: win ? win.getBounds() : null,
    zoom: win ? win.webContents.getZoomFactor() : null,
    area: screen.getPrimaryDisplay().workArea,
    areas: screen.getAllDisplays().map(d => d.workArea),
    cursor: screen.getCursorScreenPoint(),
    remindTarget: lastRemindTarget,
    trayBounds: tray ? tray.getBounds() : null,
    binding: (() => { const b = detectBinding(); return { type: b.type, label: b.label, detail: b.detail, manual: b.manual, desktop: b.desktop, cli: b.cli }; })()
  }));
  // 调试用：测试时屏蔽用户鼠标干扰（窗口变点击穿透）
  ipcMain.handle('pet-debug-ignore-mouse', (_e, flag) => {
    isDebugIgnoring = !!flag;
    if (win) win.setIgnoreMouseEvents(!!flag);
  });
  // 调试用：重置 agent 状态跟踪（长测试套件里让用例互不污染）
  ipcMain.handle('pet-debug-reset-agent', () => { lastAgent = 'idle'; lastSesSig = '[]'; lastEventTs.clear(); });
  // 调试用：切换某会话的忽略状态（忽略/恢复监控）
  ipcMain.handle('pet-debug-ignore-session', (_e, id) => toggleIgnoreSession(id));
}

app.whenReady().then(() => {
  logMsg('app.whenReady triggered');
  // macOS：先不占用 Dock 图标再做窗口——要压住全屏应用，agent 身份会影响 Space 归属
  if (app.dock) app.dock.hide();
  ensureAgentHook(); // Kimi Code 联动：有则装，无则跳过，手动卸过尊重
  createWindow();
  logMsg('createWindow called');

  // 托盘：macOS 菜单栏 / Windows 系统托盘，和右键同一套菜单
  // 44px 图必须声明 scaleFactor=2 按 22pt 渲染，否则 macOS 当 @1x 显示整整大一倍
  // template image：macOS 按菜单栏明暗自动上色（深底白、浅底黑），Windows 忽略此设置
  const trayImg = nativeImage.createFromBuffer(
    fs.readFileSync(path.join(__dirname, 'assets', 'tray.png')), { scaleFactor: 2 });
  trayImg.setTemplateImage(true);
  tray = new Tray(trayImg);
  tray.setToolTip('Kimi 桌宠');
  const popMenu = () => tray.popUpContextMenu(buildMenu());
  tray.on('click', popMenu);
  tray.on('right-click', popMenu);
  logMsg('tray created');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // 多屏热插拔：显示器被拔掉时，把球钳回最近的存活屏
  screen.on('display-removed', () => {
    if (!win) return;
    const areas = screen.getAllDisplays().map(d => d.workArea);
    if (!areas.length) return;
    const [x, y] = win.getPosition();
    const c = clampWindow(areas, x, y, win.getSize()[0]);
    safeSetPosition("display-removed", c.x, c.y);
  });
});

app.on('window-all-closed', () => {
  logMsg('app event: window-all-closed');
  app.quit();
});

// 退出前把状态同步落盘（日常防抖 400ms，退出时可能等不到；合并保留其他键）
app.on('before-quit', () => {
  logMsg('app event: before-quit');
  clearTimeout(saveTimer);
  if (!win || win.isDestroyed()) return;
  if (!win.isMinimized || !win.isMinimized()) {
    const [x, y] = win.getPosition();
    if (isReasonableCoord(x, y)) {
      try { fs.writeFileSync(settingsFile(), JSON.stringify({ ...loadSettings(), scale, x, y, mode, dblclick: dblAction, remindMin, ignoredSessions: [...ignoredSessions] })); } catch {}
    }
  }
});
