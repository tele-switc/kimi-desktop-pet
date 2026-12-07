// 预加载脚本：只暴露桌宠需要的几个通道，不开 nodeIntegration
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  // 宠物走一步（{dx,dy} 像素，可为小数），主进程移动窗口并钳回屏幕内
  step: (d) => ipcRenderer.send('pet-step', d),
  // 拖拽开始：主进程记下窗口当前位置和尺寸
  dragStart: () => ipcRenderer.send('pet-drag-start'),
  // 拖拽结束：主进程清空拖拽原点并恢复正常状态
  dragEnd: () => ipcRenderer.send('pet-drag-end'),
  // 拖拽中：鼠标在屏幕坐标系的绝对位移，主进程直接叠加
  dragTo: (payload) => ipcRenderer.send('pet-drag', payload),
  // 动态设置透明区域鼠标穿透（透明部分不阻挡桌面，仅小球本体接收交互）
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet-set-ignore-mouse', ignore),
  // 滚轮调节大小（dy 正负决定方向，ax/ay 为鼠标视口坐标，vw/vh 为视口宽高）
  resize: (payload) => ipcRenderer.send('pet-resize', payload),
  // 双击：按检测结果打开 Kimi（桌面端 / CLI 终端）
  openTerminal: () => ipcRenderer.send('pet-open-terminal'),
  // 右键弹菜单（透明窗下原生 context-menu 不可靠时的兜底通道）
  showMenu: () => ipcRenderer.send('pet-show-menu'),
  // 点指示点：打开对应会话（Ghostty 里 kimi --session 恢复）
  openSession: (payload) => ipcRenderer.send('pet-open-session', payload),
  // 主进程通报当前缩放倍数（气泡反向补偿用）
  onScale: (cb) => ipcRenderer.on('pet-scale', (_e, s) => cb(s)),
  // 探头模式停靠（edge: left / right / top，严禁 bottom）
  dockPeek: (payload) => ipcRenderer.send('pet-dock-peek', payload),
  undockPeek: () => ipcRenderer.send('pet-undock-peek'),
  // 主进程通报光标屏幕坐标（眼睛追踪用）
  onCursor: (cb) => ipcRenderer.on('cursor-pos', (_e, p) => cb(p)),
  // 主进程通报行为模式（stay / kolo）
  onMode: (cb) => ipcRenderer.on('set-mode', (_e, m) => cb(m)),
  // 主进程通报 Kimi Code agent 状态（thinking/working/searching/permission/done/error/idle）
  onAgentState: (cb) => ipcRenderer.on('agent-state', (_e, p) => cb(p)),
  // 调试用：查询主进程权威状态
  debugState: () => ipcRenderer.invoke('pet-debug-state'),
  // 调试用：测试时开关鼠标穿透
  debugIgnoreMouse: (flag) => ipcRenderer.invoke('pet-debug-ignore-mouse', flag),
  // 调试用：重置 agent 状态跟踪
  debugResetAgent: () => ipcRenderer.invoke('pet-debug-reset-agent'),
  // 调试用：切换某会话的忽略状态
  debugIgnoreSession: (id) => ipcRenderer.invoke('pet-debug-ignore-session', id),
  // 主进程通报当前绑定的 Kimi 目标（desktop / terminal / none）
  onBinding: (cb) => ipcRenderer.on('pet-binding', (_e, p) => cb(p)),
  // 主进程气泡通报（装终端进度等；sticky 时气泡常驻等用户点掉）
  onToast: (cb) => ipcRenderer.on('pet-toast', (_e, p) => cb(p)),
  // 超强提醒开关：permission/ask 超时没人理，宠物闪现到光标旁上蹿下跳
  onSuperRemind: (cb) => ipcRenderer.on('super-remind', (_e, on) => cb(on)),
  // 拖拽时抑制提醒闪现（不然球会从手里被抢走）
  remindSuppress: (f) => ipcRenderer.send('pet-remind-suppress', f)
});
