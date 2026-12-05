let maxPeers = 6;
let ws = null;
let myId = null;
let roomId = null;
let nickname = '';
let isMuted = false;
window.isMuted = isMuted; // 同步给 voice-sfu.js 等模块读取（SFU 重发/换轨时依赖此状态恢复静音）
// 语音连接方式：'p2p' 原有 P2P 直连（默认，逻辑不变）/ 'sfu' LiveKit（见 voice-sfu.js）
// 仅替换人声通道；屏幕共享 / 摄像头 / 本地视频 / 本地音乐 / BGM 等 P2P 连接一律不受影响
let mediaMode = 'p2p';

/* ==================== 语音通道徽标（顶部 #voiceModeBadge） ==================== */
// sfuState 来自 SkySfu.onState：connecting / connected / reconnecting / error / disconnected
const VOICE_BADGE_P2P = { cls: 'is-p2p', text: 'P2P 直连', title: '当前语音通道：P2P 浏览器直连' };
const VOICE_BADGE_SFU = {
  connecting: { cls: 'is-connecting', text: 'SFU 连接中…', title: '正在连接 LiveKit SFU 语音服务器' },
  connected: { cls: 'is-sfu', text: 'SFU 语音', title: '当前语音通道：LiveKit SFU 服务器转发，已连接' },
  reconnecting: { cls: 'is-reconnecting', text: 'SFU 重连中…', title: 'SFU 语音连接中断，正在自动重连' },
  error: { cls: 'is-error', text: 'SFU 连接失败', title: 'SFU 语音连接失败，可尝试软刷新或联系管理员切回 P2P' },
  disconnected: { cls: 'is-connecting', text: 'SFU 连接中…', title: '正在连接 LiveKit SFU 语音服务器' }
};
function renderVoiceModeBadge(sfuState) {
  const el = document.getElementById('voiceModeBadge');
  if (!el) return;
  const b = mediaMode === 'sfu' ? (VOICE_BADGE_SFU[sfuState] || VOICE_BADGE_SFU.connecting) : VOICE_BADGE_P2P;
  el.className = 'voice-mode-badge ' + b.cls;
  el.title = b.title;
  const textEl = el.querySelector('.vmb-text');
  if (textEl) textEl.textContent = b.text;
}
// SFU 连接状态变化时实时刷新徽标（P2P 模式下该回调不会触发）
if (window.SkySfu && SkySfu.onState) {
  SkySfu.onState(function (s) { renderVoiceModeBadge(s); });
}
let localStream = null;
let screenStream = null;
let isSharingScreen = false;
let clientPublicIP = ''; // 存储客户端公网IP
let ipReady = false; // IP获取完成标志
let roomPingTimer = null; // 房间心跳定时器

// 消费等级颜色映射（从后端加载）
var vipLevelColorMap = {};
var vipLevelNameMap = {};
window.vipLevelColorMap = vipLevelColorMap; // 暴露给其他模块

function loadVipLevelConfigs() {
  var headers = {};
  var token = localStorage.getItem('skyToken');
  if (token) headers['Authorization'] = 'Bearer ' + token;
  fetch((window.API_BASE || '/sky/api') + '/vip/levels', {
    headers: headers
  })
  .then(function(r) { return r.json(); })
  .then(function(res) {
    if (res.code === 200 && Array.isArray(res.data)) {
      res.data.forEach(function(level) {
        if (level.is_active !== false) {
          vipLevelColorMap[level.level] = level.color || '#94a3b8';
          vipLevelNameMap[level.level] = level.name || '普通玩家';
        }
      });
    }
  })
  .catch(function() {});
}

const pcs = new Map();
const screenPCs = new Map();
const peersData = new Map();
window.peersData = peersData; // 暴露给 chat-toolbar.js 反查 userId
const WS_URL = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`;

// ========== 获取客户端公网IP ==========
async function fetchClientIP() {
  try {
    // 使用多个API获取公网IP
    const apis = [
      'https://api.ipify.org?format=json',
      'https://api.my-ip.io/v2/ip.json',
      'https://ipinfo.io/json'
    ];
    
    for (let i = 0; i < apis.length; i++) {
      try {
        const response = await fetch(apis[i]);
        if (response.ok) {
          const data = await response.json();
          // 提取IP（不同API格式不同）
          clientPublicIP = data.ip || data.data?.ip || data.ip_address || '';
          if (clientPublicIP) {
            ipReady = true;
            return clientPublicIP;
          }
        }
      } catch (e) {
      }
    }
    ipReady = true;
    return '';
  } catch (err) {
    console.error('获取客户端IP失败:', err);
    ipReady = true;
    return '';
  }
}

// 页面加载时获取IP（不等待完成）
fetchClientIP();

// ========== 音频设备管理 ==========



const ICE_SERVERS = [
  { urls: 'stun:lydn.qzz.io:3478' },
  {
    urls: 'turn:lydn.qzz.io:3478',
    username: '1111',
    credential: '1111'
  },
  {
    urls: 'turn:lydn.qzz.io:3478?transport=tcp',
    username: '1111',
    credential: '1111'
  }
];

const remoteScreenStreams = new Map();

// ========== 音频检测管理器（全局单例，修复内存泄漏）==========
const audioDetectorManager = {
  ctx: null,
  detectors: new Map(),
  
  getContext() {
    if (!this.ctx) {
      try {
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      } catch (e) {
        return null;
      }
    }
    return this.ctx;
  },
  
  addDetector(stream, peerId) {
    this.removeDetector(peerId);
    
    const ctx = this.getContext();
    if (!ctx) return;
    
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      
      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      let intervalId = null;
      
      function check() {
        try {
          analyser.getByteFrequencyData(dataArray);
          const sum = dataArray.reduce((a, b) => a + b, 0);
          const average = sum / dataArray.length;
          const waves = document.getElementById(`waves-${peerId}`);
          if (waves) {
            waves.classList.toggle('active', average > 10);
          }
        } catch (e) {
          clearInterval(intervalId);
        }
      }
      
      intervalId = setInterval(check, 100);
      
      this.detectors.set(peerId, { source, analyser, intervalId });
    } catch (e) {
      console.error('[音频检测] 添加失败:', e);
    }
  },
  
  removeDetector(peerId) {
    const detector = this.detectors.get(peerId);
    if (detector) {
      clearInterval(detector.intervalId);
      try { detector.source.disconnect(); } catch(e) {}
      this.detectors.delete(peerId);
    }
  },
  
  destroy() {
    this.detectors.forEach((_, peerId) => this.removeDetector(peerId));
    if (this.ctx) {
      try { this.ctx.close(); } catch(e) {}
      this.ctx = null;
    }
  }
};
// 暴露给 voice-sfu.js：SFU 远端音频复用同一套声波检测
window.audioDetectorManager = audioDetectorManager;

// ========== 麦克风获取重试机制 ==========
let micRetryCount = 0;
const MAX_MIC_RETRIES = 5;
const MIC_RETRY_DELAY = 3000;

async function acquireMicrophone(retry = false) {
  try {
    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      // 关闭浏览器 ML「语音隔离」：避免呼吸、尾音被当噪声掐掉导致声音发干、断续
      voiceIsolation: false,
      sampleRate: 48000
    };
    if (selectedAudioDeviceId) {
      audioConstraints.deviceId = { exact: selectedAudioDeviceId };
    }
    
    const stream = await navigator.mediaDevices.getUserMedia({ 
      audio: audioConstraints,
      video: false 
    });
    
    micRetryCount = 0;
    return stream;
    
  } catch (err) {
    if (retry && micRetryCount < MAX_MIC_RETRIES) {
      micRetryCount++;
      showWarning('麦克风被占用', `正在尝试重新获取 (${micRetryCount}/${MAX_MIC_RETRIES})`, MIC_RETRY_DELAY);
      return new Promise(resolve => {
        setTimeout(() => resolve(acquireMicrophone(true)), MIC_RETRY_DELAY);
      });
    }
    
    if (!retry) {
      showWarning('麦克风获取失败', '正在尝试重新获取...', MIC_RETRY_DELAY);
      return new Promise(resolve => {
        setTimeout(() => resolve(acquireMicrophone(true)), MIC_RETRY_DELAY);
      });
    }
    
    showWarning('麦克风获取失败', '将以静音模式进入房间，请检查设备是否被其他应用占用', 5000, 'warning');
    return createSilentStream();
  }
}

function createSilentStream() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 0;
    osc.connect(dest);
    osc.start();
    return dest.stream;
  } catch (e) {
    return null;
  }
}

// ========== 标签切换 ==========
let currentTab = 'chat';

function switchTab(tabName) {
  currentTab = tabName;
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === `tab-${tabName}`);
  });
}

// ========== 主屏幕共享显示 ==========
let activeScreenPeerId = null;

// 屏幕共享：渲染到左侧「屏幕共享」窗口
// （本地视频不再走此管道，统一由点歌逻辑通过 mvVideoPlayer 播放）
function showMainScreen(peerId, stream, nickname) {
  const emptyState = document.getElementById('screenEmptyState');
  const video = document.getElementById('mainScreenVideo');
  const controls = document.getElementById('mainScreenControls');
  const label = document.getElementById('mainScreenLabel');

  if (emptyState) emptyState.style.display = 'none';
  if (video) {
    video.srcObject = stream;
    video.setAttribute('style', 'display:block !important; position:absolute; top:0; left:0; width:100%; height:100%; z-index:1;');
    video.muted = peerId === myId;
    video.autoplay = true;
    video.playsInline = true;
    video.play().catch(e => {});
  }
  if (controls) controls.style.display = 'flex';
  if (label) label.textContent = nickname ? `${nickname} 的屏幕` : '屏幕共享';

  activeScreenPeerId = peerId;
}

function hideMainScreen() {
  const screenEmpty = document.getElementById('screenEmptyState');
  const screenVideo = document.getElementById('mainScreenVideo');
  const screenControls = document.getElementById('mainScreenControls');
  if (screenEmpty) {
    screenEmpty.style.display = 'flex';
    screenEmpty.style.flexDirection = 'column';
    screenEmpty.style.alignItems = 'center';
    screenEmpty.style.justifyContent = 'center';
  }
  if (screenVideo) {
    screenVideo.srcObject = null;
    screenVideo.setAttribute('style', 'display:none;');
  }
  if (screenControls) screenControls.style.display = 'none';

  activeScreenPeerId = null;
}

function toggleMainFullscreen() {
  const area = document.getElementById('mainScreenArea');
  if (!area) return;

  if (document.fullscreenElement === area) {
    document.exitFullscreen?.();
  } else {
    area.requestFullscreen?.();
  }
}

// 中间「视频播放」窗口全屏（点歌 MV / 本地视频点播共用）
function toggleVideoPlayerFullscreen() {
  const area = document.getElementById('videoPlayerArea');
  if (!area) return;

  if (document.fullscreenElement === area) {
    document.exitFullscreen?.();
  } else {
    area.requestFullscreen?.();
  }
}

function toggleCameraShareFullscreen() {
  const cameraArea = document.getElementById('cameraShareArea');
  if (!cameraArea) return;

  if (document.fullscreenElement === cameraArea) {
    document.exitFullscreen?.();
  } else {
    cameraArea.requestFullscreen?.();
  }
}

// ========== 渲染底部控制栏 ==========
function renderControlsBar() {
  const container = document.getElementById('controlsBar');
  if (!container) return;

  // 记住「声音控制弹窗」的打开状态：本函数会重建整条控制栏（container.innerHTML），
  // 若不恢复，任何事件触发的重渲染（高音质巡检、点歌进度、他人状态同步等）都会把已打开的弹窗自动关掉。
  const _audioPopupWasOpen = (function () {
    const el = document.getElementById('audioControlDropdown');
    return !!(el && el.style.display === 'block');
  })();

  // 布局交给 CSS 控制（.chat-toolbar > #controlsBar 使用 display:contents，
  // 让控制栏按钮与工具栏静态按钮排在同一行、间距一致），此处不再写死 flex
  container.style.removeProperty('display');

  // 统一使用 .toolbar-btn class（与工具栏静态按钮同款：主题色图标、同尺寸、同 hover）
  // 状态差异通过 is-active / is-muted / is-leave / is-disabled 修饰类表达，不再用内联样式
  const muteClass = isMuted ? 'toolbar-btn is-muted' : 'toolbar-btn is-active';

  const isMvPlaying = window.isMusicPlaying === true;

  // 偏好设置按钮高亮：任意一项开关处于开启状态即点亮
  const _prefs = window.RoomPrefs ? RoomPrefs.get() : { tts: true, subtitle: true, enterEffect: true, messageEffect: true };
  const anyPrefOn = !!(_prefs.tts || _prefs.subtitle || _prefs.enterEffect || _prefs.messageEffect);
  const bgmActive = (window.RoomBgm && RoomBgm.isControlActive()) || false;

  const canControlMv = !currentMvRequesterId || currentMvRequesterId === myId;
  const mvPlayBtnClass = canControlMv
    ? ('toolbar-btn' + (isMvPlaying ? '' : ' is-active'))
    : 'toolbar-btn is-disabled';

  container.innerHTML = `
    <div class="share-menu-wrapper" id="preferencesWrapper">
      <button id="preferencesBtn" title="偏好设置" class="toolbar-btn${anyPrefOn ? ' is-active' : ''}" data-icon="settings">
      </button>
    </div>
    <div class="share-menu-wrapper" id="audioControlWrapper">
      <button id="audioControlBtn" title="声音控制" class="${muteClass}" data-icon="${isMuted ? 'micOff' : 'mic'}">
      </button>
      <div class="share-menu-dropdown sound-control-popup" id="audioControlDropdown">
      <div class="sound-popup-header">
        <span class="sound-popup-title">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/></svg>
          声音控制
        </span>
        <div class="sound-popup-actions">
          <button type="button" class="sound-mute-btn ${isMuted ? 'is-muted' : ''}" onclick="toggleMuteFromPopup()" title="${isMuted ? '取消静音' : '静音'}">
            <span class="sound-mute-icon" data-icon="${isMuted ? 'micOff' : 'mic'}" data-icon-size="14"></span>
            <span>${isMuted ? '已静音' : '正常'}</span>
          </button>
          <button type="button" class="sound-close-btn" onclick="closeAudioControlPopup()" title="关闭">关闭</button>
        </div>
      </div>
        <div class="sound-device-row">
          <span class="sound-device-label">麦克风设备</span>
          <select class="sound-device-select" onchange="switchAudioDeviceFromPopup(this.value)"
            title="${(window.audioDevices && window.audioDevices.find(d => d.deviceId === window.selectedAudioDeviceId) || {}).label || '麦克风设备'}">
            ${window.audioDevices && window.audioDevices.length > 0 ? window.audioDevices.map((d, i) => {
              let name = d.label || `麦克风 ${i + 1}`;
              name = simplifyDeviceName(name, i + 1);
              // 默认设备添加前缀标识
              if (d.deviceId === 'default' || i === 0) {
                name = '默认 - ' + name;
              }
              const isSelected = d.deviceId === window.selectedAudioDeviceId;
              return `<option value="${d.deviceId}" ${isSelected ? 'selected' : ''} title="${d.label || name}">${name}</option>`;
            }).join('') : '<option>正在检测麦克风...</option>'}
          </select>
        </div>
        <div class="sound-effects-section">
          <div class="sound-effects-title-row">
            <span class="sound-effects-title">音效</span>
            <label class="sound-fx-toggle-row" title="一键开关混响">
              <input type="checkbox" ${voiceEffects.getCurrentEffect && voiceEffects.getCurrentEffect() !== 'normal' ? 'checked' : ''} onchange="toggleReverbQuick(this.checked)">
              <span>混响</span>
            </label>
          </div>
          <select class="sound-device-select sound-effect-select" onchange="applyVoiceEffect(this.value)" title="选择音效" ${voiceEffects.getCurrentEffect && voiceEffects.getCurrentEffect() === 'normal' ? 'disabled' : ''}>
            ${window.VOICE_EFFECTS_LIST ? window.VOICE_EFFECTS_LIST.map(e => `
              <option value="${e.id}" ${voiceEffects.getCurrentEffect && voiceEffects.getCurrentEffect() === e.id ? 'selected' : ''}>${e.name}</option>
            `).join('') : '<option>音效功能不可用</option>'}
          </select>
          <div class="sound-fx-volume-row">
            <span class="sound-fx-volume-label">干声</span>
            <input type="range" class="sound-fx-volume" min="0" max="100" value="${Math.round((voiceEffects.dryLevel || 0) * 100)}" oninput="setVoiceFxVolume('dry', this.value)">
            <span class="sound-fx-volume-value" id="fxDryVal">${Math.round((voiceEffects.dryLevel || 0) * 100)}%</span>
          </div>
          <div class="sound-fx-volume-row">
            <span class="sound-fx-volume-label">混响</span>
            <input type="range" class="sound-fx-volume" min="0" max="100" value="${Math.round((voiceEffects.wetLevel || 0) * 100)}" oninput="setVoiceFxVolume('wet', this.value)">
            <span class="sound-fx-volume-value" id="fxWetVal">${Math.round((voiceEffects.wetLevel || 0) * 100)}%</span>
          </div>
          <label class="sound-fx-monitor-row">
            <input type="checkbox" ${voiceEffects.monitorEnabled ? 'checked' : ''} onchange="toggleVoiceFxMonitor(this.checked)">
            <span>监听自己的声音（干声 + 混响）· 建议戴耳机</span>
          </label>
        </div>
      </div>
    </div>
    <div class="share-menu-wrapper" id="bgmWrapper">
      <button id="bgmBtn" title="背景音乐" class="toolbar-btn${bgmActive ? ' is-active' : ''}" data-icon="music">
      </button>
    </div>
    <div class="share-menu-wrapper" id="entertainCenterWrapper">
      <button id="entertainCenterBtn" title="娱乐中心" class="toolbar-btn${(isMvPlaying || isSharingScreen || isSharingCamera) ? ' is-active' : ''}" data-icon="entertainment">
      </button>
    </div>
    <button id="leaveBtn" title="退出房间" class="toolbar-btn is-leave" data-icon="door">
    </button>
  `;

  // 统一渲染控制栏内所有 data-icon 图标
  if (window.renderIcons) window.renderIcons(container);

  document.getElementById('preferencesBtn').onclick = (e) => {
    e.stopPropagation();
    togglePreferencesModal();
  };

  document.getElementById('audioControlBtn').onclick = (e) => {
    e.stopPropagation();
    toggleDropdown('audioControlDropdown');
  };

  document.getElementById('entertainCenterBtn').onclick = (e) => {
    e.stopPropagation();
    toggleEntertainCenter();
  };

  document.getElementById('bgmBtn').onclick = (e) => {
    e.stopPropagation();
    if (window.RoomBgm) RoomBgm.togglePanel();
  };

  document.getElementById('leaveBtn').onclick = () => leaveRoom();

  if (window.FeaturePricing && window.FeaturePricing.updatePriceTags) {
    FeaturePricing.updatePriceTags();
  }

  // 高音质采集插件：在声音弹出层内注入开关与采集源选择（仅插件在线时显示）
  if (window.HQMic && typeof HQMic.renderControls === 'function') HQMic.renderControls(container);

  // 恢复「声音控制弹窗」的打开状态（重建后默认隐藏，需还原）
  if (_audioPopupWasOpen) {
    const ad = document.getElementById('audioControlDropdown');
    if (ad) ad.style.display = 'block';
  }
}

// 高音质插件探测/状态变化后刷新控制栏
document.addEventListener('hqmic:refresh', renderControlsBar);

function toggleTts() {
  // 统一走偏好设置（持久化 + 弹窗状态同步）
  if (window.RoomPrefs) {
    RoomPrefs.toggle('tts');
    return;
  }
  if (window.TTS) {
    TTS.chatEnabled = !TTS.chatEnabled;
    TTS.skipChat();
    if (TTS.play) {
      TTS.play(TTS.chatEnabled ? '已开启消息朗读' : '已关闭消息朗读');
    }
  }
  renderControlsBar();
}

function applyVoiceEffect(effectId) {
  if (window.voiceEffects) {
    voiceEffects.applyEffect(effectId);
  }
  renderControlsBar();
  setTimeout(() => {
    const ad = document.getElementById('audioControlDropdown');
    if (ad) ad.style.display = 'block';
  }, 10);
}

// 音效干/湿音量调节（只更新数值显示，不重渲染控制栏，避免打断拖动）
function setVoiceFxVolume(kind, value) {
  if (!window.voiceEffects) return;
  const pct = Math.max(0, Math.min(100, Number(value) || 0));
  if (kind === 'dry') {
    voiceEffects.setDryVolume(pct / 100);
  } else {
    voiceEffects.setWetVolume(pct / 100);
  }
  const el = document.getElementById(kind === 'dry' ? 'fxDryVal' : 'fxWetVal');
  if (el) el.textContent = pct + '%';
}

// 一键开关混响：关闭=正常（无混响）；开启=恢复最近一次使用的混响效果
function toggleReverbQuick(on) {
  if (!window.voiceEffects) return;
  if (!on) {
    applyVoiceEffect('normal');
    return;
  }
  const fallback = (window.VOICE_EFFECTS_LIST || []).find(e => e.id !== 'normal');
  const target = voiceEffects.lastReverbId || (fallback && fallback.id) || 'normal';
  applyVoiceEffect(target);
}

// 本地监听开关：听到自己的干声+混响
// 关键：监听开启时扬声器会放出自己的声音，浏览器的回声消除(AEC)/降噪/自动增益
// 会把这段声音从麦克风信号里持续抵消，造成声音"一股一股"断续甚至被完全抵消。
// 因此开启监听时用 applyConstraints 对现有麦克风轨道热切换处理开关——
// 不重新采集、不更换轨道，音频图与 WebRTC 发送完全不受影响。
async function toggleVoiceFxMonitor(on) {
  if (!window.voiceEffects) return;
  voiceEffects.setMonitor(on);

  const rawStream = voiceEffects.originalStream;
  const rawTrack = rawStream && rawStream.getAudioTracks()[0];
  if (!rawTrack || rawTrack.readyState !== 'live') {
    showWarning('监听不可用', '请先连接麦克风', 3000, 'error');
    voiceEffects.setMonitor(false);
    renderControlsBar();
    return;
  }

  try {
    await rawTrack.applyConstraints({
      echoCancellation: !on,
      noiseSuppression: !on,
      autoGainControl: !on
    });
    const s = rawTrack.getSettings();
    console.info('[VoiceFx] 麦克风处理已切换:', 'AEC=' + s.echoCancellation, 'NS=' + s.noiseSuppression, 'AGC=' + s.autoGainControl);
  } catch (err) {
    // 部分设备/浏览器不支持热切换处理约束：保持监听开启，但提示可能断续
    console.warn('[VoiceFx] 切换麦克风处理约束失败:', err);
    showWarning('监听已开启', '当前设备不支持关闭回声消除，监听可能出现断续，建议戴耳机', 5000, 'warning');
  }
}

// 声音控制弹窗内的操作：执行后保持弹窗打开（整条控制栏会被重新渲染）
function toggleMuteFromPopup() {
  toggleMute();
  const ad = document.getElementById('audioControlDropdown');
  if (ad) ad.style.display = 'block';
}

// 手动关闭声音控制弹窗（弹窗内「✕」按钮调用）
function closeAudioControlPopup() {
  const ad = document.getElementById('audioControlDropdown');
  if (ad) ad.style.display = 'none';
}

async function switchAudioDeviceFromPopup(deviceId) {
  await switchAudioDevice(deviceId);
  const ad = document.getElementById('audioControlDropdown');
  if (ad) ad.style.display = 'block';
}

function toggleMvPlayWithMenu() {
  toggleMvPlay();
  setTimeout(() => {
    const ed = document.getElementById('entertainmentDropdown');
    if (ed) ed.style.display = 'block';
  }, 10);
}

function toggleMvMuteWithMenu() {
  toggleMvMute();
  setTimeout(() => {
    const ed = document.getElementById('entertainmentDropdown');
    if (ed) ed.style.display = 'block';
  }, 10);
}

function toggleDropdown(dropdownId) {
  const dropdown = document.getElementById(dropdownId);
  document.querySelectorAll('.share-menu-dropdown').forEach(el => {
    if (el.id !== dropdownId && el.id !== 'voiceEffectDropdown' && el.id !== 'shareMenuDropdown') el.style.display = 'none';
  });
  if (dropdown) {
    const isOpening = dropdown.style.display !== 'block';
    dropdown.style.display = isOpening ? 'block' : 'none';
    // 打开时刷新价格标签
    if (isOpening && window.FeaturePricing && window.FeaturePricing.updatePriceTags) {
      FeaturePricing.updatePriceTags();
    }
  }
}

function toggleShareMenu() {
  const isCurrentlySharing = isSharingScreen || isSharingCamera;

  if (isCurrentlySharing) {
    stopAnyShare();
    return;
  }

  if (amIInQueue()) {
    toggleScreenQueue();
    return;
  }

  if (amIInCameraQueue()) {
    toggleCameraQueue();
    return;
  }

  const dropdown = document.getElementById('shareMenuDropdown');
  if (dropdown) {
    const isOpening = !dropdown.classList.contains('show');
    dropdown.classList.toggle('show');
    if (isOpening && window.FeaturePricing && window.FeaturePricing.updatePriceTags) {
      FeaturePricing.updatePriceTags();
    }
  }
}

// 下拉菜单（分享/声音控制/娱乐中心）仅通过对应按钮再次点击关闭，不再支持点击外部关闭

function showChatHistoryModal() {
  const modal = document.getElementById('chatHistoryModal');
  const content = document.getElementById('chatHistoryContent');
  if (!modal || !content) return;
  
  const roomName = window.currentRoomName || 'default';
  const key = 'sky_chat_history_' + roomName;
  let history = [];
  
  try {
    history = JSON.parse(localStorage.getItem(key) || '[]');
  } catch (e) {
    console.error('[聊天历史] 加载失败:', e);
  }
  
  if (history.length === 0) {
    content.innerHTML = `<div style="text-align:center;color:rgba(255,255,255,0.5);padding:40px;">暂无聊天历史记录</div>`;
  } else {
    content.innerHTML = history.map(item => {
      const date = new Date(item.timestamp);
      const timeStr = `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')}`;
      if (item.isSystem) {
        return `<div style="text-align:center;color:rgba(255,255,255,0.5);font-size:12px;margin:8px 0;">${escapeHtml(item.message)}</div>`;
      }
      return `
        <div style="display:flex;gap:8px;margin-bottom:10px;">
          <div style="flex-shrink:0;width:32px;height:32px;border-radius:50%;background:rgba(255,255,255,0.1);display:flex;align-items:center;justify-content:center;font-size:14px;">
            ${item.isMe ? '我' : escapeHtml(item.nickname.charAt(0))}
          </div>
          <div style="flex:1;">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:2px;">
              <span style="font-weight:600;color:${item.isMe ? '#00e5ff' : '#a8edea'};">${item.isMe ? '我' : escapeHtml(item.nickname)}</span>
              <span style="font-size:11px;color:rgba(255,255,255,0.4);">${timeStr}</span>
            </div>
            <div style="background:rgba(255,255,255,0.08);border-radius:8px;padding:6px 12px;color:rgba(255,255,255,0.9);font-size:13px;">${item.image ? '<img class="chat-history-image" src="' + item.image + '" onclick="openChatImageLightbox(this.src)">' : escapeHtml(item.message)}</div>
          </div>
        </div>
      `;
    }).join('');
  }
  
  modal.classList.add('active');
}

function closeChatHistoryModal() {
  const modal = document.getElementById('chatHistoryModal');
  if (modal) modal.classList.remove('active');
}

// 聊天历史记录弹窗：点击遮罩（弹窗以外区域）自动关闭
(function bindChatHistoryOutsideClose() {
  const modal = document.getElementById('chatHistoryModal');
  if (!modal) return;
  if (modal.dataset.outsideCloseBound) return;
  modal.dataset.outsideCloseBound = '1';
  modal.addEventListener('click', function (e) {
    if (!e.target.closest('.modal-content')) closeChatHistoryModal();
  });
})();

function confirmClearChatHistory() {
  _doClearChat();
  closeChatHistoryModal();
  showChatHistoryModal();
}

function stopAnyShare() {
  if (isSharingScreen) {
    stopScreenShare();
  } else if (isSharingCamera) {
    stopCameraShare();
  }
}

function updateControlsBar() {
  renderControlsBar();
}


function showWarning(title, subtitle, duration = 5000, type = 'info') {
  let old = document.getElementById('ice-warning');
  if (old) old.remove();

  const div = document.createElement('div');
  div.id = 'ice-warning';
  
  // 根据类型选择样式
  let bgGradient, icon, shadow;
  switch(type) {
    case 'success':
      bgGradient = 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)';
      icon = '✨';
      shadow = '0 8px 32px rgba(102, 126, 234, 0.4)';
      break;
    case 'warning':
      bgGradient = 'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)';
      icon = '🌸';
      shadow = '0 8px 32px rgba(245, 87, 108, 0.4)';
      break;
    case 'error':
      bgGradient = 'linear-gradient(135deg, #ff6b6b 0%, #c92a2a 100%)';
      icon = '💔';
      shadow = '0 8px 32px rgba(201, 42, 42, 0.4)';
      break;
    default:
      bgGradient = 'linear-gradient(135deg, #a8edea 0%, #fed6e3 100%)';
      icon = '🌟';
      shadow = '0 8px 32px rgba(168, 237, 234, 0.4)';
  }
  
  div.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;">
      <span style="font-size:24px;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.2));">${icon}</span>
      <div>
        <div style="font-weight:600;font-size:15px;text-shadow:0 1px 2px rgba(0,0,0,0.2);">${title}</div>
        <div style="font-size:12px;opacity:0.95;margin-top:2px;">${subtitle}</div>
      </div>
    </div>
  `;
  div.style.cssText = `
    position: fixed;
    top: 20px;
    left: 50%;
    transform: translateX(-50%);
    background: ${bgGradient};
    color: #fff;
    padding: 14px 24px;
    border-radius: 50px;
    font-size: 14px;
    z-index: 2147483647;
    opacity: 1;
    box-shadow: ${shadow};
    font-family: 'Microsoft YaHei', 'PingFang SC', sans-serif;
    letter-spacing: 0.5px;
    animation: slideDownFade 0.4s ease;
    border: 1px solid rgba(255,255,255,0.3);
    backdrop-filter: blur(10px);
    max-width: 90%;
    text-align: center;
  `;

  // 添加动画样式
  const styleEl = document.createElement('style');
  styleEl.textContent = `
    @keyframes slideDownFade {
      from {
        opacity: 0;
        transform: translateX(-50%) translateY(-20px);
      }
      to {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
    }
  `;
  document.head.appendChild(styleEl);

  document.body.appendChild(div);

  setTimeout(() => {
    div.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
    div.style.opacity = '0';
    div.style.transform = 'translateX(-50%) translateY(-20px)';
    setTimeout(() => {
      div.remove();
      styleEl.remove();
    }, 400);
  }, duration);
}

function simplifyDeviceName(name, index) {
  if (!name) return `麦克风 ${index}`;

  let simplified = name.trim();

  // 只去除纯技术性前缀，保留有意义的设备类型信息
  const techPrefixes = [
    'USB Audio ',
    'HD Audio ',
    'High Definition Audio ',
    'Generic '
  ];

  techPrefixes.forEach(prefix => {
    if (simplified.toLowerCase().startsWith(prefix.toLowerCase())) {
      simplified = simplified.substring(prefix.length);
    }
  });

  // 英文设备名翻译为中文
  const translations = [
    { pattern: /\bMicrophone Array\b/i, replacement: '麦克风阵列' },
    { pattern: /\bMicrophone\b/i, replacement: '麦克风' },
    { pattern: /\bHeadset\b/i, replacement: '耳机' },
    { pattern: /\bHeadphones\b/i, replacement: '耳机' },
    { pattern: /\bSpeakers?\b/i, replacement: '扬声器' },
    { pattern: /\bAudio Device\b/i, replacement: '音频设备' },
    { pattern: /\bAudio\b/i, replacement: '音频' }
  ];

  translations.forEach(t => {
    simplified = simplified.replace(t.pattern, t.replacement);
  });

  // 去除冗余后缀标记（但保留厂商信息如 (Realtek)）
  const redundantPatterns = [
    /\(USB\)/g,
    /\(HD\)/g,
    /\(Stereo mix\)/gi,
    /\(Built-in\)/g,
    /\(Internal\)/g,
    /\(External\)/g,
    /\s+\d+$/g  // 末尾孤立数字
  ];

  redundantPatterns.forEach(pattern => {
    simplified = simplified.replace(pattern, '');
  });

  simplified = simplified.trim();

  // 清理多余空格和括号
  simplified = simplified.replace(/\s+/g, ' ').replace(/\(\)/g, '').trim();

  // 完整显示设备名（不再截断）
  if (!simplified || simplified.length === 0) {
    simplified = `麦克风 ${index}`;
  }

  return simplified;
}

async function init() {
  // createStars(); // 注释掉星星生成，减少性能消耗

  // 设置当前用户ID
  try {
    const tk = localStorage.getItem('skyToken') || sessionStorage.getItem('skyToken') || '';
    const parts = tk.split('.');
    if (parts.length === 3) {
      const p = JSON.parse(atob(parts[1]));
      window.myUserId = p.userId;
    }
  } catch(e) {}

  const urlParams = new URLSearchParams(location.search);
  roomId = urlParams.get('room');
  if (!roomId) {
    // 尝试从路径中提取 roomId，支持 /room/xxx 格式
    const pathMatch = location.pathname.match(/\/room\/(.+)/);
    if (pathMatch) {
      roomId = pathMatch[1];
    } else {
      roomId = urlParams.get('name') || 'default';
    }
  }
  window.currentRoomId = roomId; // 暴露给房间基金 / 房间信息面板使用
  const roomName = decodeURIComponent(urlParams.get('name') || '星空房间');
  document.getElementById('roomTitle').textContent = roomName;
  window.currentRoomName = roomName;
  
  nickname = localStorage.getItem('skyNickname') || '光之子';

  // 从服务端同步头像（兜底：localStorage 没有时从数据库加载）
  if (!localStorage.getItem('skyAvatar')) {
    var token = localStorage.getItem('skyToken');
    if (token) {
      fetch((window.API_BASE || '/sky/api') + '/auth/me', {
        headers: { 'Authorization': 'Bearer ' + token }
      })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.code === 200 && res.data && res.data.avatar) {
          localStorage.setItem('skyAvatar', res.data.avatar);
        }
      })
      .catch(function() {});
    }
  }
  
  updateTurnStatusUI('checking');
  
  renderSeats();
  
  enumerateAudioDevices(true);
  
  if (window.SoundManager) {
    SoundManager.init();
  }
  
  connectWebSocket();
  startTurnMonitor();

  // 添加键盘控制（左右箭头键控制MV播放位置）
  document.addEventListener('keydown', handleMvKeyboard);

  // 声音控制弹窗（#audioControlDropdown）不再因点击外部而自动关闭；
  // 用户通过弹窗内「✕」关闭按钮，或再次点击「声音控制」按钮关闭（toggleDropdown）
  
  // 初始化房间到期计时器
  if (window.RoomExpire) {
    window.RoomExpire.init();
  }
  
  // 加载消费等级配置
  loadVipLevelConfigs();
  
  // 更新功能价格标签
  if (window.FeaturePricing) {
    if (window.FeaturePricing.updatePriceTags) {
      setTimeout(() => FeaturePricing.updatePriceTags(), 500);
    }
    if (window.FeaturePricing.startCandleRefresh) {
      FeaturePricing.startCandleRefresh(15000);
    }
  }

  // 定期刷新消费等级（后台修改后前端自动更新）
  startVipLevelRefresh();

  // 房间基金：初始化 + 定时同步余额（消费注入 / 他人使用会实时变化）
  if (window.RoomFund) {
    window.RoomFund.startPolling(20000);
  }
  // 房间信息面板（左上角按钮）
  if (window.RoomInfo && typeof window.RoomInfo.init === 'function') {
    window.RoomInfo.init();
  }
}

// 定期刷新自己的消费等级
function startVipLevelRefresh() {
  setInterval(function() {
    var token = localStorage.getItem('skyToken');
    if (!token) return;
    fetch((window.API_BASE || '/sky/api') + '/vip/me', {
      headers: { 'Authorization': 'Bearer ' + token }
    })
    .then(function(r) { return r.json(); })
    .then(function(res) {
      if (res.code === 200 && res.data) {
        if (!window.roomInfo) window.roomInfo = {};
        window.roomInfo.vipLevel = res.data.level || 0;
        window.roomInfo.vipTitle = res.data.levelInfo ? (res.data.levelInfo.name || '') : '';
        renderSeats();
      }
    })
    .catch(function() {});
  }, 30000);
}

function createStars() {
  const container = document.getElementById('starsBg');
  if(!container) return;
  for (let i = 0; i < 100; i++) {
    const star = document.createElement('div');
    star.className = 'star';
    star.style.left = Math.random() * 100 + '%';
    star.style.top = Math.random() * 100 + '%';
    star.style.setProperty('--duration', (2 + Math.random() * 3) + 's');
    star.style.setProperty('--opacity', 0.3 + Math.random() * 0.7);
    container.appendChild(star);
  }
}

// 头像加载失败时的回退显示
function handleAvatarError(imgEl, iconName, size) {
  if (!imgEl) return;
  var fallbackHtml = window.icon(iconName, {size: size || 22});
  var parent = imgEl.parentNode;
  if (parent) {
    parent.innerHTML = fallbackHtml;
  }
}

// 装备/卸下头像框后实时刷新座位卡片（来自特效商店）
window.addEventListener('avatarframe:update', function () {
  if (typeof renderSeats === 'function') renderSeats();
});

function renderSeats() {
  const container = document.getElementById('seatsContainer');
  if(!container) return;
  const seats = [];
  
  seats.push({
    id: myId || 'me',
    userId: window.myUserId || window.roomInfo?.userId,
    nickname: nickname,
    isMe: true,
    isOccupied: true,
    isMuted: isMuted,
    hasScreen: isSharingScreen,
    hasCamera: isSharingCamera,
    inQueue: amIInQueue() || amIInCameraQueue(),
    isOwner: (window.roomInfo && window.roomInfo.isOwner) || false,
    isAdmin: (window.roomInfo && window.roomInfo.isAdmin) || false,
    isChatMuted: (window.roomInfo && window.roomInfo.isChatMuted) || false,
    noMusic: (window.roomInfo && window.roomInfo.noMusic) || false,
    noScreen: (window.roomInfo && window.roomInfo.noScreen) || false,
    noCamera: (window.roomInfo && window.roomInfo.noCamera) || false,
    vipLevel: (window.roomInfo && window.roomInfo.vipLevel) || 0,
    vipTitle: (window.roomInfo && window.roomInfo.vipTitle) || '',
    equippedEffects: (window.myEquippedEffects || {})
  });

  peersData.forEach((data, peerId) => {
    seats.push({
      id: peerId,
      userId: data.userId,
      nickname: data.nickname,
      avatar: data.avatar || '',
      isMe: false,
      isOccupied: true,
      isMuted: data.isMuted,
      hasScreen: data.hasScreen || false,
      hasCamera: data.hasCamera || false,
      inQueue: screenQueue.includes(peerId) || (typeof cameraQueue !== 'undefined' && cameraQueue.includes(peerId)),
      isOwner: data.isOwner || false,
      isAdmin: data.isAdmin || false,
      isChatMuted: data.isChatMuted || false,
      noMusic: data.noMusic || false,
      noScreen: data.noScreen || false,
      noCamera: data.noCamera || false,
      vipLevel: data.vipLevel || 0,
      vipTitle: data.vipTitle || '',
      equippedEffects: data.equippedEffects || {}
    });
  });
  
  while (seats.length < maxPeers) {
    seats.push({ isOccupied: false });
  }
  
  window.seats = seats;
  
  container.innerHTML = seats.map((seat, index) => {
    if (!seat.isOccupied) {
      return `
        <div class="seat empty glass-card">
          <div class="empty-seat-icon">${icon('diamond', {size:26})}</div>
          <span style="color: rgba(232,234,246,0.3); font-size: 14px;">等待相遇</span>
        </div>
      `;
    }
    
    const myAvatar = localStorage.getItem('skyAvatar') || '';
    const peerAvatar = seat.avatar || '';
    const getAvatarPath = (avatarId) => {
      if (!avatarId) return '';
      if (window.getAvatarUrl) return window.getAvatarUrl(avatarId);
      return '/sky/face/' + avatarId + '.bmp';
    };
    const fallbackIconName = ['candle', 'star', 'butterfly', 'sparkle'][index % 4];
    const frameKey = (seat.isMe
        ? ((window.myEquippedEffects && window.myEquippedEffects.avatar_frame) || (window.AvatarFrame && AvatarFrame.getMyFrameKey()) || null)
        : (seat.equippedEffects && seat.equippedEffects.avatar_frame)) || null;
    let avatarHTML = (seat.isMe && myAvatar)
      ? `<img src="${getAvatarPath(myAvatar)}" class="seat-avatar-img" onerror="handleAvatarError(this,'${fallbackIconName}',22)">`
      : (!seat.isMe && peerAvatar)
        ? `<img src="${getAvatarPath(peerAvatar)}" class="seat-avatar-img" onerror="handleAvatarError(this,'${fallbackIconName}',22)">`
        : icon(fallbackIconName, {size:22});
    if (window.AvatarFrame && frameKey) {
      avatarHTML = AvatarFrame.wrap(avatarHTML, frameKey);
    }
    const wavesClass = !seat.isMuted && !seat.isMe ? 'active' : '';
    const meClass = seat.isMe ? 'me' : '';
    const seatCosmeticClass = seat.userId ? `seat-cosmetic-${seat.userId}` : '';
    
    const inScreenQueue = screenQueue.includes(seat.id);
    const inCameraQueue = (typeof cameraQueue !== 'undefined') && cameraQueue.includes(seat.id);
    const queueBadge = (inScreenQueue || inCameraQueue) ? `
      <div style="position:absolute;top:-6px;right:-6px;background:#3b82f6;color:#fff;border-radius:50%;width:18px;height:18px;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:bold;z-index:10;">
        ${inScreenQueue ? screenQueue.indexOf(seat.id) + 1 : (typeof cameraQueue !== 'undefined' ? cameraQueue.indexOf(seat.id) + 1 : '')}
      </div>
    ` : '';
    
    const screenIndicator = seat.hasScreen ? `<span style="position:absolute;top:8px;left:8px;">${icon('monitor', {size:12})}</span>` : '';
    const cameraIndicator = seat.hasCamera ? `<span style="position:absolute;top:8px;left:28px;">${icon('video', {size:12})}</span>` : '';
    
    
    // 顶部横排: 身份 + 等级 + 连接方式
    let roleBadge = '';
    if (seat.isOwner) {
      roleBadge = '<span class="st-badge st-crown">' + icon('crown', {size:8}) + '房主</span>';
    } else if (seat.isAdmin) {
      roleBadge = '<span class="st-badge st-admin">' + icon('shield', {size:8}) + '管理</span>';
    }
    let vipBadge = '';
    if (seat.vipTitle) {
      var vipColor = vipLevelColorMap[seat.vipLevel] || '#94a3b8';
      vipBadge = '<span class="st-badge" style="background:' + vipColor + ';">' + seat.vipTitle + '</span>';
    }
    let connBadge = '';
    if (seat.isMe) {
      connBadge = (typeof getMyConnectionBadgeHTML === 'function') ? getMyConnectionBadgeHTML() : '';
    } else {
      connBadge = (typeof getConnectionBadgeHTML === 'function') ? getConnectionBadgeHTML(seat.id) : '';
    }
    let restrictBadges = '';
    if (seat.noMusic) restrictBadges += '<span class="st-badge st-restrict">禁歌</span>';
    if (seat.noScreen) restrictBadges += '<span class="st-badge st-restrict">禁屏</span>';
    if (seat.noCamera) restrictBadges += '<span class="st-badge st-restrict">禁摄</span>';
    
    const topBar = `<div class="seat-top-bar">${roleBadge}${vipBadge}${connBadge}${restrictBadges}</div>`;
    
    // 房主/管理员点击他人座位的麦克风按钮 → 直接强制静音/解除（与右键菜单一致）
    const canManageSeat = !seat.isMe && !!((window.roomInfo && window.roomInfo.isOwner) || (window.roomInfo && window.roomInfo.isAdmin));
    const peerMicBtn = canManageSeat
      ? `<button class="seat-control-btn ${seat.isMuted ? 'muted' : ''}" onclick="event.stopPropagation(); togglePeerForceMute('${seat.id}', ${!!seat.isMuted});" title="${seat.isMuted ? '解除静音' : '强制静音'}">
          ${seat.isMuted ? icon('micOff', {size:14}) : icon('mic', {size:14})}
        </button>`
      : `<button class="seat-control-btn ${seat.isMuted ? 'muted' : ''}" style="cursor:default;" title="${seat.isMuted ? '静音中' : '声音开启'}">
          ${seat.isMuted ? icon('micOff', {size:14}) : icon('mic', {size:14})}
        </button>`;

    const myControlBtns = seat.isMe ? `
      <div class="seat-controls-row">
        <button class="seat-control-btn ${seat.isMuted ? 'muted' : ''}" onclick="event.stopPropagation(); toggleMute();" title="${seat.isMuted ? '取消静音' : '静音'}">
          ${seat.isMuted ? icon('micOff', {size:14}) : icon('mic', {size:14})}
        </button>
        ${seat.hasScreen ? `
          <button class="seat-control-btn" onclick="event.stopPropagation(); stopScreenShare();" title="停止屏幕共享">
            ${icon('monitor', {size:14})}
          </button>
        ` : ''}
        ${seat.hasCamera ? `
          <button class="seat-control-btn" onclick="event.stopPropagation(); stopCameraShare();" title="停止摄像头共享">
            ${icon('video', {size:14})}
          </button>
        ` : ''}
        <button class="seat-control-btn leave" onclick="event.stopPropagation(); leaveRoom();" title="退出房间">
          ${icon('door', {size:14})}
        </button>
      </div>
    ` : `
      <div class="seat-controls-row">
        ${peerMicBtn}
        ${seat.hasScreen ? `
          <button class="seat-control-btn" onclick="event.stopPropagation(); focusOnPeerScreen('${seat.id}');" title="查看屏幕">
            ${icon('monitor', {size:14})}
          </button>
        ` : ''}
        ${seat.hasCamera ? `
          <button class="seat-control-btn" onclick="event.stopPropagation(); focusOnPeerCamera('${seat.id}');" title="查看摄像头">
            ${icon('video', {size:14})}
          </button>
        ` : ''}
        ${seat.userId ? `
        <button class="seat-control-btn" onclick="event.stopPropagation(); addFriendById(${seat.userId});" title="加好友">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
        </button>
        ` : ''}
      </div>
    `;
    
    return `
      <div class="seat occupied glass-card ${meClass} ${seatCosmeticClass}" id="seat-${seat.id}" data-user-id="${seat.userId || ''}" style="position:relative;cursor:pointer;" onclick="seatOnClick('${seat.id}', ${seat.isMe}, ${seat.hasScreen}, ${seat.hasCamera})" oncontextmenu="showUserContextMenu(event, '${seat.id}', ${seat.isMe}); return false;">
        ${topBar}
        ${queueBadge}
        ${screenIndicator}
        ${cameraIndicator}
        <div class="avatar-glow">
          <div class="avatar-inner">${avatarHTML}</div>
        </div>
        <div class="voice-waves ${wavesClass}" id="waves-${seat.id}">
          <span></span><span></span><span></span><span></span>
        </div>
        <span class="peer-name" style="font-size:14px;">${seat.nickname}${seat.isMe ? ' (我)' : ''}</span>
        ${myControlBtns}
      </div>
    `;
  }).join('');
  
  if (isSharingScreen && screenStream) {
    showMainScreen(myId, screenStream, nickname + ' (我)');
  }
  
  updatePeerCount();
  updateControlsBar();
}

let _userInfoCache = {};
let _userTooltipTimer = null;
let _userTooltipEl = null;

function getUserTooltipEl() {
  // 元素可能被资源清理（cleanupUnusedResources）从 DOM 移除，需检测并重建
  if (!_userTooltipEl || !document.body.contains(_userTooltipEl)) {
    _userTooltipEl = document.createElement('div');
    _userTooltipEl.className = 'user-hover-tooltip';
    document.body.appendChild(_userTooltipEl);
  }
  return _userTooltipEl;
}

async function showUserTooltip(e, seatEl) {
  try {
  clearTimeout(_userTooltipTimer);
  const userId = seatEl.dataset.userId;
  if (!userId) return;
  const tip = getUserTooltipEl();
  const rect = seatEl.getBoundingClientRect();
  
  let info = _userInfoCache[userId];
  if (!info) {
    tip.className = 'user-hover-tooltip';
    tip.innerHTML = '<span class="tooltip-loading">加载中...</span>';
    tip.style.display = 'block';
    tip.style.left = (rect.left + rect.width + 12) + 'px';
    tip.style.top = rect.top + 'px';
    try {
      const r = await fetch(`/sky/api/user/public-info?userId=${userId}`);
      const d = await r.json();
      if (d.code === 200 && d.data) {
        info = d.data;
        _userInfoCache[userId] = info;
        // 缓存10秒
        setTimeout(() => { delete _userInfoCache[userId]; }, 10000);
      }
    } catch (ex) {}
  }
  
  if (!info) {
    tip.style.display = 'none';
    return;
  }
  
  tip.className = 'user-hover-tooltip';
  var vColor = vipLevelColorMap[info.vipLevel] || '#94a3b8';
  tip.innerHTML = `
    <div class="tooltip-name">${escHtml(info.nickname)}</div>
    <div class="tooltip-level">⭐ Lv.${info.level}</div>
    <div class="tooltip-vip" style="color:${vColor};">${info.vipLevel > 1 ? '💎 ' + escHtml(info.vipTitle) : '💎 普通用户'}</div>
    <div class="tooltip-candles">🕯️ ${info.candles} 蜡烛</div>
  `;
  
  const vw = window.innerWidth;
  const tipW = 200;
  let left = rect.left + rect.width + 12;
  if (left + tipW > vw - 10) left = rect.left - tipW - 12;
  if (left < 10) left = 10;
  const top = Math.max(10, Math.min(rect.top, window.innerHeight - 130));
  
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
  tip.style.display = 'block';
  } catch(e) { console.error('[Tooltip] error:', e); }
}

function hideUserTooltip() {
  _userTooltipTimer = setTimeout(() => {
    const tip = _userTooltipEl;
    if (tip) tip.style.display = 'none';
  }, 200);
}

function escHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function seatOnClick(peerId, isMe, hasScreen, hasCamera) {
  if (hasScreen && !isMe) {
    focusOnPeerScreen(peerId);
  } else if (hasCamera && !isMe) {
    focusOnPeerCamera(peerId);
  }
}

function updatePeerCount() {
  const count = 1 + peersData.size;
  const countEl = document.getElementById('peerCount');
  if(countEl) countEl.textContent = count;
  const maxEl = document.getElementById('maxPeerCount');
  if(maxEl) maxEl.textContent = maxPeers;
}

let wsConnectTimer = null;
const WS_CONNECT_TIMEOUT = 5000;

function clearWsTimer() {
  if (wsConnectTimer) {
    clearTimeout(wsConnectTimer);
    wsConnectTimer = null;
  }
}

function connectWebSocket() {
  
  clearWsTimer();
  wsConnectTimer = setTimeout(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showWarning('服务器连接超时', '无法连接到语音服务器，请检查网络或服务器状态');
      ws?.close();
    }
  }, WS_CONNECT_TIMEOUT);
  
  ws = new WebSocket(WS_URL);
  
  ws.onopen = async () => {
    clearWsTimer();
    
    try {
      localStream = await acquireMicrophone();
      
      if (localStream) {
        localStream.getAudioTracks().forEach(t => {
          t.enabled = true;
          t.onended = async () => {
            if (!isMuted) {
              showWarning('麦克风连接中断', '正在尝试重新连接...', 3000);
              const newStream = await acquireMicrophone(true);
              if (newStream) {
                localStream = newStream;
                localStream.getAudioTracks().forEach(nt => nt.enabled = !isMuted);
                if (window.pcs) {
                  for (const [peerId, pc] of window.pcs.entries()) {
                    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
                    if (sender && localStream.getAudioTracks()[0]) {
                      sender.replaceTrack(localStream.getAudioTracks()[0]).catch(() => {});
                    }
                  }
                }
                // SFU 模式：把重新采集到的麦克风轨道替换发布到 LiveKit
                if (mediaMode === 'sfu' && window.SkySfu && localStream.getAudioTracks()[0]) {
                  SkySfu.replaceAudioTrack(localStream.getAudioTracks()[0]);
                  SkySfu.setMuted(isMuted);
                }
                // 重连后重建本地频谱检测
                if (localStream) setupAudioDetection(localStream, myId);
                showWarning('麦克风已重新连接', '', 2000, 'success');
              }
            }
          };
        });
        
        if (window.voiceEffects) {
          try {
            const processedStream = await voiceEffects.processStream(localStream);
            if (processedStream) {
              localStream.getAudioTracks().forEach(t => localStream.removeTrack(t));
              processedStream.getAudioTracks().forEach(t => localStream.addTrack(t));
            }
          } catch (e) {
            console.error('[VoiceEffects] 集成失败:', e);
          }
        }
        
        isMuted = false;
        renderControlsBar();
        await enumerateAudioDevices();
      }
      
    } catch (err) {
      console.error('麦克风获取失败:', err);
    }
    
    // 等待IP获取完成（最多等3秒）
    let waitCount = 0;
    while (!ipReady && waitCount < 30) {
      await new Promise(r => setTimeout(r, 100));
      waitCount++;
    }
    
    send({
      type: 'join',
      roomId: roomId,
      roomName: window.currentRoomName || roomId,
      peerId: generateId(),
      nickname: nickname,
      clientIP: clientPublicIP,
      token: localStorage.getItem('skyToken') || '',
      password: sessionStorage.getItem('roomPassword') || ''
    });

    // 启动房间心跳（通过房间WS通知服务器用户在线）
    if (roomPingTimer) clearInterval(roomPingTimer);
    roomPingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'room_ping' }));
      }
    }, 25000);
  };
  
  ws.onmessage = async (e) => {
    const msg = JSON.parse(e.data);
    
    // 处理大厅类消息（房间页面也能收到好友通知、上线特效等）
    if (msg.type === 'lobby_status_update') {
      if (msg.onlineStatus === 'online' && !msg.isBackfill) {
        // 仅对"我的好友"播放上线提示音，避免对所有人都会响
        var onlineIsFriend = window.SkyFriends ? window.SkyFriends.isFriend(msg.userId) : null;
        if (onlineIsFriend === true && window.SoundManager) {
          SoundManager.play('friendOnline');
        }
        // 特效由 lobby_effect_online 统一处理，避免重复
      }
      return;
    }
    if (msg.type === 'lobby_effect_online') {
      if (window.EffectsPlayer) {
        EffectsPlayer.playOnlineEffect(msg.effectKey, { nickname: msg.nickname, avatar: msg.avatar });
      }
      return;
    }
    if (msg.type === 'lobby_user_offline') {
      // 可选：好友下线提示
      return;
    }
    
    // 拦截标注消息
    if (msg.type === 'annotation' && window.ScreenAnnotate) {
      ScreenAnnotate.receiveAnnotation(msg);
      return;
    }
    
    switch (msg.type) {
      case 'room_type_changed': {
        // 管理员在后台把本房间改成了其他类型：弹窗提示，由用户自行重新进入房间。
        // 不做自动跳转：跳转会把房间页压进浏览器历史，导致「离开房间」回到上一个房间类型页
        const targetType = msg.roomType;
        if (targetType === 'full') break;
        const typeName = targetType === 'voiceHall' ? '语音厅' : (targetType === 'cinema' ? '放映厅' : '直播厅');
        const backToLobby = () => {
          // 断开连接前先解除本页的断线兜底，避免被 onclose 里的「跳回大厅」抢占
          try { ws.onclose = null; ws.onerror = null; } catch (e) { /* ignore */ }
          try { window._isLeaving = true; window._isSoftRefreshing = true; } catch (e) { /* ignore */ }
          try { send({ type: 'leave' }); } catch (e) { /* ignore */ }
          try { if (ws) ws.close(1000); } catch (e) { /* ignore */ }
          setTimeout(() => { window.location.replace('https://lydn.qzz.io:72/sky/'); }, 300);
        };
        if (window.SkyAlert && SkyAlert.show) {
          SkyAlert.show('房间类型已变更为「' + typeName + '」，请重新进入房间。', '房间类型已变更').then(backToLobby);
        } else {
          backToLobby();
        }
        return;
      }

      case 'media_mode_changed': {
        // 管理员在后台切换了本房间的语音连接方式：P2P ↔ LiveKit 立即切换，无需退出重进
        const nextMode = msg.mediaMode === 'sfu' ? 'sfu' : 'p2p';
        if (nextMode === mediaMode) break;
        switchMediaMode(nextMode);
        break;
      }

      case 'debug_owner':
        console.table(msg.data);
        break;

      case 'kicked_by_login':
        // 单点登录：账号在其他地方登录
        localStorage.removeItem('skyToken');
        localStorage.removeItem('skyUserId');
        SkyAlert.show(msg.message || '您的账号在其他地方登录').then(() => {
          window.location.href = '/sky/login.html';
        });
        return;

      case 'joined':
        myId = msg.peerId;
        // 语音连接方式由后台房间配置决定（默认 p2p，保持原逻辑）
        mediaMode = (msg.roomInfo && msg.roomInfo.mediaMode === 'sfu') ? 'sfu' : 'p2p';
        renderVoiceModeBadge('connecting');
        msg.peers.forEach(p => {
          peersData.set(p.peerId, {
            userId: p.userId,
            nickname: p.nickname,
            avatar: p.avatar || '',
            isMuted: p.isMuted,
            hasScreen: p.hasScreen || false,
            hasCamera: p.hasCamera || false,
            isOwner: p.isOwner || false,
            isAdmin: p.isAdmin || false,
            isChatMuted: p.isChatMuted || false,
            noMusic: p.noMusic || false,
            noScreen: p.noScreen || false,
            noCamera: p.noCamera || false,
            vipLevel: p.vipLevel || 0,
            vipTitle: p.vipTitle || '',
            level: p.level || 1,
            equippedEffects: p.equippedEffects || {}
          });
          // P2P 模式：按 peerId 大小决定谁发起协商；SFU 模式人声走 LiveKit，不建 P2P 音频连接
          if (myId < p.peerId && mediaMode === 'p2p') {
            createOffer(p.peerId);
          }
        });
        if (msg.screenQueue) {
          screenQueue = msg.screenQueue;
          updateMyQueuePosition();
        }
        if (msg.musicQueue) {
          musicQueue = msg.musicQueue || [];
          renderMusicQueue();
        }
        // 同步房间级媒体互斥锁（进房时可能已有他人在放本地视频/音乐）
        window.roomMediaLock = msg.mediaLock || null;
        if (typeof ecRefreshEntryButtons === 'function') ecRefreshEntryButtons();
        if (msg.currentMusic && msg.isPlaying) {
          playMv(msg.currentMusic);
          if (msg.playPosition !== undefined && msg.playPosition > 0) {
            setTimeout(() => {
              const video = document.getElementById('mvVideoPlayer');
              if (video) {
                video.currentTime = msg.playPosition;
              }
            }, 500);
          }
        }
        // 存储房间最大人数
        if (msg.maxPeers) {
          maxPeers = msg.maxPeers;
        }
        // 存储房间权限信息
        if (msg.roomInfo) {
          window.roomInfo = msg.roomInfo;
          if (msg.roomInfo.isChatMuted) {
            appendChat('', '你已被禁言', false, true);
            // 重连/进房时仍处于房主禁言态：同步禁用输入框（房主解禁由 room_you_muted 恢复）
            if (window.setChatInputMuted) setChatInputMuted(0, true, '🔇 你已被禁言，无法发送消息');
          }
        }
        renderSeats();
        // 自己说话的频谱：给本地麦克风流加检测（此前只检测远端流，导致自己说话时座位卡片无频谱）
        if (localStream) setupAudioDetection(localStream, myId);
        updateRoomManageButton();
        // 房间已加载完成，往聊天流里插入一条安全提示消息
        if (typeof appendSafetyNotice === 'function') appendSafetyNotice();
        // 已收到 joined 并完成座位渲染，关闭进房加载动画
        if (window.SkyLoading) window.SkyLoading.done('joined');

        // 记录自身装备的头像框（供座位卡片渲染），并预热头像框注册表
        window.myEquippedEffects = msg.equippedEffects || {};
        if (window.AvatarFrame) {
          AvatarFrame.setMyEquipped(window.myEquippedEffects);
          AvatarFrame.ensureInit().then(function () { renderSeats(); });
        }

        // 自己的进场特效
        if (msg.equippedEffects && msg.equippedEffects.enter_room && window.EffectsPlayer) {
          setTimeout(() => {
            const myUserId = localStorage.getItem('skyUserId') || msg.peerId;
            const seatEl = document.querySelector('.seat[data-user-id="' + myUserId + '"]') ||
                           document.getElementById('seat-' + msg.peerId);
            EffectsPlayer.playEnterEffect(msg.equippedEffects.enter_room, seatEl, { nickname: nickname, avatar: localStorage.getItem('skyAvatar') || '' });
          }, 800);
        }

        // 自动启动字幕（遵循偏好设置，默认开启，且需要麦克风未静音）
        if (window.Subtitle && window.Subtitle.supported !== false && !window.Subtitle._started) {
          Subtitle._started = true;
          const wantSubtitle = window.RoomPrefs ? RoomPrefs.get('subtitle') : true;
          if (wantSubtitle && !isMuted) {
            Subtitle.start(nickname, myId);
          }
          renderControlsBar();
        }
        // 进入房间后统一应用一次偏好（朗读 / 特效屏蔽）
        if (window.RoomPrefs) RoomPrefs.applyAll({ withSubtitle: false });
        // 初始化背景音乐模块（注入元素、加载偏好、渲染控制栏按钮）
        if (window.RoomBgm) RoomBgm.init();
        // SFU 语音：WebSocket 进房完成后建立 LiveKit 音频通道（人声之外的一切仍走原 WS / 原 P2P 通道）
        if (mediaMode === 'sfu') {
          if (!window.SkySfu) {
            renderVoiceModeBadge('error');
            showWarning('SFU 语音模块未加载', '请刷新页面重试，或联系管理员切回 P2P', 6000, 'error');
          } else {
            SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted })
              .catch(function (e) {
                // 徽标由 onState 回调驱动（失败后仍在自动重连）；这里只做弹窗提示
                showWarning('SFU 语音连接失败', (e && e.message) || '正在自动重连，或联系管理员切回 P2P', 6000, 'error');
              });
          }
        }
        break;

      case 'peer_joined':
        // 用户重新上线，从离线集合中移除
        if (window.disconnectedPeers) window.disconnectedPeers.delete(msg.peerId);
        peersData.set(msg.peerId, {
          userId: msg.userId,
          nickname: msg.nickname,
          avatar: msg.avatar || '',
          isMuted: msg.isMuted,
          hasScreen: msg.hasScreen || false,
          hasCamera: msg.hasCamera || false,
          isOwner: msg.isOwner || false,
          isAdmin: msg.isAdmin || false,
          isChatMuted: msg.isChatMuted || false,
          noMusic: msg.noMusic || false,
          noScreen: msg.noScreen || false,
          noCamera: msg.noCamera || false,
          vipLevel: msg.vipLevel || 0,
          vipTitle: msg.vipTitle || '',
          level: msg.level || 1,
          equippedEffects: msg.equippedEffects || {}
        });
        renderSeats();
        appendChat('', `${msg.nickname} 加入了房间`, false, true);
        // 语音播报加入
        if (window.TTS && window.TTS.playWelcome) {
          setTimeout(() => TTS.playWelcome(msg.nickname), 500);
        }
        // 进场特效
        if (msg.enterEffectKey && window.EffectsPlayer) {
          setTimeout(() => {
            const seatEl = document.querySelector('.seat[data-user-id="' + msg.userId + '"]');
            EffectsPlayer.playEnterEffect(msg.enterEffectKey, seatEl, { nickname: msg.nickname, avatar: msg.avatar });
          }, 600);
        }
        
        // 好友进入房间音效（服务端 isFriend 与客户端好友列表双重校验，避免非好友误响）
        var enterIsFriend = !!msg.isFriend;
        if (window.SkyFriends) {
          var enterClientCheck = window.SkyFriends.isFriend(msg.userId);
          if (enterClientCheck === false) enterIsFriend = false;
        }
        if (enterIsFriend && window.SoundManager) {
          SoundManager.play('friendEnterRoom');
        }
        // SFU 模式下新成员的人声经 LiveKit 订阅，不发起 P2P 音频协商
        if (myId < msg.peerId && mediaMode === 'p2p') {
          createOffer(msg.peerId);
        }
        if (isSharingScreen && screenStream) {
          createScreenOffer(msg.peerId);
        }
        if (isSharingCamera && cameraStream) {
          createCameraOffer(msg.peerId);
        }
        if (typeof isLocalVideoSharing !== 'undefined' && isLocalVideoSharing && localVideoStream) {
          createLocalVideoOffer(msg.peerId);
        }
        if (typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing && localMusicStream) {
          createLocalMusicOffer(msg.peerId);
        }
        // 房主正在广播背景音乐时，向新加入的人推流
        if (window.RoomBgm) RoomBgm.onPeerJoined(msg.peerId);
        break;
        
      case 'peer_effect_update':
        // 某用户装备/卸下特效（含头像框），实时刷新其座位头像框
        if (msg.userId && msg.equippedEffects) {
          peersData.forEach(function (data, pid) {
            if (data.userId === msg.userId) {
              data.equippedEffects = msg.equippedEffects;
            }
          });
          renderSeats();
        }
        break;

      case 'peer_left':
        const leftData = peersData.get(msg.peerId);
        const leftName = msg.nickname || (leftData && leftData.nickname ? leftData.nickname : '光之子');
        const leftQueueIdx = screenQueue.indexOf(msg.peerId);
        
        
        if (leftQueueIdx !== -1) {
          screenQueue.splice(leftQueueIdx, 1);
          broadcastQueueUpdate();
        }
        cleanupPeer(msg.peerId);
        if (window.RoomBgm) RoomBgm.onPeerLeft(msg.peerId);
        peersData.delete(msg.peerId);
        // 标记用户已离线，其他人可以删除他的点歌
        if (window.disconnectedPeers) window.disconnectedPeers.add(msg.peerId);
        renderSeats();
        // 被踢出的用户已在 tts_announce 中播报，不再重复
        if (!msg.wasBanned) {
          appendChat('', `${leftName} 离开了房间`, false, true);
          // 语音播报离开
          if (window.TTS && window.TTS.play) {
            setTimeout(() => TTS.play(`${leftName} 离开了房间`), 300);
          }
        }
        break;
        
      case 'peer_mute':
        
        // 检查是否是针对自己的操作
        if (msg.peerId === myId) {
          isMuted = msg.isMuted;
          window.isMuted = isMuted; // 同步给 voice-sfu.js（重发轨道时保持被强制静音的状态）

          // 实际关闭/打开麦克风
          if (localStream) {
            localStream.getAudioTracks().forEach(t => {
              t.enabled = !isMuted;
            });
          }
          // 房主强制静音时同步 SFU 发布状态
          if (mediaMode === 'sfu' && window.SkySfu) SkySfu.setMuted(isMuted);

          renderControlsBar();
          renderSeats();
          if (window.TTS && window.TTS.enabled !== false) {
            TTS.play(msg.isMuted ? '已静音麦克风' : '已开启麦克风');
          }
        } else {
          // 对其他用户的操作
          const data = peersData.get(msg.peerId);
          if (data) {
            data.isMuted = msg.isMuted;
            renderSeats();
            if (window.TTS && window.TTS.enabled !== false) {
              const otherName = data.nickname || '有人';
              TTS.play(msg.isMuted ? `${otherName}已静音麦克风` : `${otherName}已开启麦克风`);
            }
          } else {
          }
        }
        break;
        
      case 'peer_screen':
      case 'screen_queue_update':
      case 'screen_queue_your_turn':
        await handleScreenMessage(msg);
        break;
        
      case 'offer':
        if (msg.mediaType === 'screen') {
          await handleScreenOffer(msg);
        } else if (msg.mediaType === 'camera') {
          await handleCameraOffer(msg);
        } else if (msg.mediaType === 'localVideo') {
          await handleLocalVideoOffer(msg);
        } else if (msg.mediaType === 'localMusic') {
          await handleLocalMusicOffer(msg);
        } else if (msg.mediaType === 'roomBgm') {
          await handleBgmOffer(msg);
        } else {
          await handleOffer(msg);
        }
        break;
        
      case 'answer':
        if (msg.mediaType === 'screen') {
          await handleScreenAnswer(msg);
        } else if (msg.mediaType === 'camera') {
          await handleCameraAnswer(msg);
        } else if (msg.mediaType === 'localVideo') {
          await handleLocalVideoAnswer(msg);
        } else if (msg.mediaType === 'localMusic') {
          await handleLocalMusicAnswer(msg);
        } else if (msg.mediaType === 'roomBgm') {
          await handleBgmAnswer(msg);
        } else {
          await handleAnswer(msg);
        }
        break;
        
      case 'ice_candidate':
        if (msg.mediaType === 'screen') {
          await handleScreenIceCandidate(msg);
        } else if (msg.mediaType === 'camera') {
          await handleCameraIceCandidate(msg);
        } else if (msg.mediaType === 'localVideo') {
          await handleLocalVideoIceCandidate(msg);
        } else if (msg.mediaType === 'localMusic') {
          await handleLocalMusicIceCandidate(msg);
        } else if (msg.mediaType === 'roomBgm') {
          await handleBgmIceCandidate(msg);
        } else {
          await handleIceCandidate(msg);
        }
        break;

      case 'room_bgm_status':
        // 房间背景音乐状态广播（曲目/播放/停止），仅做 UI 同步
        if (window.RoomBgm) RoomBgm.handleStatus(msg);
        break;
        
      case 'peer_camera':
      case 'camera_share':
      case 'camera_queue_update':
      case 'camera_queue_your_turn':
        handleCameraMessage(msg);
        break;
        
      case 'chat':
        appendChat(msg.nickname, msg.message, msg.from === myId, false, msg.isSubtitle, {
          nickname: msg.nickname,
          level: msg.level || 1,
          isOwner: msg.isOwner || false,
          isAdmin: msg.isAdmin || false,
          vipLevel: msg.vipLevel || 0,
          vipTitle: msg.vipTitle || ''
        }, msg.isImage === true, msg.image);
        // 消息特效（字幕消息不触发特效，避免与字幕识别结果干涉）
        const _isSubtitleMsg = msg.isSubtitle || (msg.message && msg.message.startsWith('【字幕】'));
        if (msg.effectKey && window.EffectsPlayer && !_isSubtitleMsg) {
          setTimeout(() => {
            const container = document.getElementById('chatMessages');
            if (container) {
              const lastMsg = container.lastElementChild;
              if (lastMsg) EffectsPlayer.playMessageEffect(msg.effectKey, lastMsg);
            }
          }, 100);
        }
        break;
        
      case 'music_order':
      case 'music_remove':
      case 'music_play':
      case 'music_pause':
      case 'music_seek':
      case 'music_position':
      case 'music_next':
        handleMusicMessage(msg);
        break;

      // 房间级媒体互斥锁（点歌 / 本地视频 / 本地音乐 三选一，全房共享）
      case 'media_lock':
      case 'media_lock_denied':
        if (typeof ecHandleMediaLockMessage === 'function') ecHandleMediaLockMessage(msg);
        break;

      // 房间基金余额变动（有人消费注入 / 有人用基金代付）
      case 'room_fund':
        if (window.RoomFund) window.RoomFund.handleBroadcast(msg.fund);
        break;

      // 烛火雨：开始飘落 / 有人抢到
      case 'candle_rain_start':
        if (window.CandleRain) window.CandleRain.handleStart(msg.rain);
        break;
      case 'candle_rain_grab':
        if (window.CandleRain) window.CandleRain.handleGrab(msg.grab);
        break;

      case 'force_kick':
        // 被管理员踢出房间
        SkyAlert.show('你已被管理员移出房间', '提示').then(() => {
          location.href = 'https://lydn.qzz.io:72/sky/';
        });
        break;

      case 'room_closed':
        // 房间被管理员关闭
        {
          const result = await SkyAlert.show(
            '该房间已被管理员关闭。您可以创建自己的房间或前往大厅加入其他房间。',
            '房间已关闭',
            [
              { text: '前往大厅', type: 'primary', key: 'lobby' },
              { text: '租用房间', type: 'primary', key: 'rent' }
            ]
          );
          if (result === 'rent') {
            location.href = '/sky/room-shop.html';
          } else {
            location.href = '/sky/';
          }
        }
        break;

      case 'room_expired':
        // 房间到期
        SkyAlert.show('房间已到期，请返回大厅', '提示').then(() => {
          location.href = '/sky/';
        });
        break;

      case 'room_you_muted':
        if (window.roomInfo) window.roomInfo.isChatMuted = msg.isMuted;
        appendChat('', msg.message, false, true);
        // 房主/管理员禁言：禁用输入框（无倒计时，等解禁）；解除禁言：恢复输入框
        if (msg.isMuted) {
          if (window.setChatInputMuted) setChatInputMuted(0, true, '🔇 你已被禁言，无法发送消息');
        } else {
          if (window.clearChatInputMuted) clearChatInputMuted();
        }
        renderSeats();
        break;

      case 'moderation_mute':
        // 聊天审核全局禁言状态同步（进房/切换房间/解封时服务端主动推送，无需先发言）
        if (msg.muted) {
          if (window.setChatInputMuted) setChatInputMuted(msg.remainSec || 0, !!msg.permanent);
        } else if (!(window.roomInfo && window.roomInfo.isChatMuted)) {
          // 仅当房主禁言也解除时才恢复输入框
          if (window.clearChatInputMuted) clearChatInputMuted();
        }
        break;

      case 'room_you_admin':
        if (window.roomInfo) window.roomInfo.isAdmin = msg.isAdmin;
        appendChat('', msg.message, false, true);
        updateRoomManageButton();
        renderSeats();
        break;

      case 'room_you_restricted':
        if (window.roomInfo) {
          if (msg.restrictType === 'music') window.roomInfo.noMusic = msg.restricted;
          if (msg.restrictType === 'screen') window.roomInfo.noScreen = msg.restricted;
          if (msg.restrictType === 'camera') window.roomInfo.noCamera = msg.restricted;
        }
        appendChat('', msg.message, false, true);
        renderControlsBar();
        renderSeats();
        break;

      case 'room_info_update':
        if (msg.roomInfo) {
          window.roomInfo = Object.assign(window.roomInfo || {}, msg.roomInfo);
          renderSeats();
          updateRoomManageButton();
        }
        break;

      case 'tts_announce':
        if (window.TTS && window.TTS.play) {
          TTS.play(msg.message);
        }
        appendChat('', msg.message, false, true);
        break;

      case 'gift_effect':
        showGiftEffect(msg);
        break;

      case 'peer_permission_update': {
        const p = peersData.get(msg.peerId);
        if (p) {
          if (msg.isChatMuted !== undefined) p.isChatMuted = msg.isChatMuted;
          if (msg.isAdmin !== undefined) p.isAdmin = msg.isAdmin;
          if (msg.isOwner !== undefined) p.isOwner = msg.isOwner;
          if (msg.noMusic !== undefined) p.noMusic = msg.noMusic;
          if (msg.noScreen !== undefined) p.noScreen = msg.noScreen;
          if (msg.noCamera !== undefined) p.noCamera = msg.noCamera;
          renderSeats();
        }
        // 如果是自己权限变化，同步更新 window.roomInfo
        if (msg.peerId === myId) {
          window.roomInfo = window.roomInfo || {};
          if (msg.isOwner !== undefined) {
            window.roomInfo.isOwner = msg.isOwner;
            updateRoomManageButton();
          }
          if (msg.isAdmin !== undefined) {
            window.roomInfo.isAdmin = msg.isAdmin;
            updateRoomManageButton();
          }
          if (msg.isChatMuted !== undefined) window.roomInfo.isChatMuted = msg.isChatMuted;
          if (msg.noMusic !== undefined) window.roomInfo.noMusic = msg.noMusic;
          if (msg.noScreen !== undefined) window.roomInfo.noScreen = msg.noScreen;
          if (msg.noCamera !== undefined) window.roomInfo.noCamera = msg.noCamera;
          renderSeats();
        }
        break;
      }

      case 'room_password_set':
        // 功能已移除
        break;

      case 'room_banned_list':
        handleBannedList(msg.bannedUsers);
        break;

      case 'room_unban_success':
        // 解除拉黑成功通知
        appendChat('', '已成功解除拉黑，该用户可以重新进入房间', false, true);
        break;

      case 'lobby_message':
        // 收到好友私聊消息通知
        if (msg.fromNickname) {
          const toastMsg = document.createElement('div');
          toastMsg.style.cssText = 'position:fixed;top:60px;right:16px;z-index:99999;background:rgba(20,20,35,0.95);border:1px solid rgba(255,215,0,0.3);border-radius:10px;padding:10px 14px;max-width:280px;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,0.4);';
          toastMsg.innerHTML = '<div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:4px;">💬 好友消息</div>' +
            '<div style="font-size:13px;font-weight:600;color:#FFD700;">' + escapeHtml(msg.fromNickname) + '</div>' +
            '<div style="font-size:12px;color:rgba(255,255,255,0.7);margin-top:4px;word-break:break-all;">' + escapeHtml(msg.message || '') + '</div>';
          toastMsg.onclick = () => { toastMsg.remove(); };
          document.body.appendChild(toastMsg);
          setTimeout(() => { try { toastMsg.remove(); } catch(e) {} }, 6000);
          // 音效
          if (window.SoundManager) SoundManager.play('friendMessage');
        }
        break;

      case 'error':
        // 进房出错（房间不存在/已满/被封等），立即关闭加载动画
        if (window.SkyLoading) window.SkyLoading.hide(true);
        if (msg.code === 'ROOM_BANNED') {
          SkyAlert.show(msg.message, '提示').then(() => { location.href = 'https://lydn.qzz.io:72/sky/'; });
          break;
        }
        if (msg.code === 'ROOM_NOT_FOUND') {
          SkyAlert.show(msg.message || '房间不存在或已失效', '提示').then(() => { location.href = 'https://lydn.qzz.io:72/sky/'; });
          break;
        }
        // 刷屏禁言/频率提示：显示在聊天区（含剩余禁言时间），不朗读 TTS 避免频繁语音打扰
        if (msg.code === 'CHAT_FLOOD') {
          appendChat('', msg.message, false, true);
          // 禁言处罚：禁用输入框并显示倒计时，到期自动恢复；普通频率拦截（muted=false）不禁用
          if (msg.muted && window.setChatInputMuted) {
            setChatInputMuted(msg.remainSec || 0, !!msg.permanent);
          }
          break;
        }
        if (msg.code === 'CHAT_MUTED' || msg.code === 'NO_MUSIC' || msg.code === 'NO_SCREEN' || msg.code === 'NO_CAMERA') {
          appendChat('', msg.message, false, true);
          if (msg.code === 'CHAT_MUTED' && msg.muted && window.setChatInputMuted) {
            setChatInputMuted(0, true, '🔇 ' + (msg.message || '你已被禁言，无法发送消息'));
          }
          if (window.TTS && window.TTS.play) TTS.play(msg.message);
          break;
        }
        SkyToast.error(msg.message);
        if (msg.code === 'ROOM_FULL') {
          location.href = 'https://lydn.qzz.io:72/sky/';
        }
        break;
    }
  };

  ws.onclose = (e) => {
    clearWsTimer();
    if (roomPingTimer) {
      clearInterval(roomPingTimer);
      roomPingTimer = null;
    }
    // 软刷新重连时不跳转，由 softRefreshRoom 接管
    if (window._isSoftRefreshing) return;
    if (e.code !== 1000 && e.code !== 1001) {
      showWarning('服务器连接已断开', '连接意外中断，请刷新页面重试');
       location.href = 'https://lydn.qzz.io:72/sky/';
    }
  };
  
  ws.onerror = (err) => {
    clearWsTimer();
    console.error('WebSocket 错误:', err);
    showWarning('服务器连接失败', '无法建立WebSocket连接，请检查服务器状态');
  };
}

function createPC(targetId) {
  // 清理同一 peerId 的旧 PC、音频元素和检测器（软刷新 / 重连场景下防止资源泄漏）
  const existingPC = pcs.get(targetId);
  if (existingPC) {
    try { existingPC.close(); } catch(e) {}
  }
  document.querySelectorAll('audio[data-peer="' + targetId + '"]').forEach(function(el) { el.remove(); });
  audioDetectorManager.removeDetector(targetId);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  monitorICEConnection(pc, `audio-${targetId}`, targetId);

  if (localStream) {
    localStream.getTracks().forEach(track => {
      pc.addTrack(track, localStream);
    });
  }
  
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      send({
        type: 'ice_candidate',
        to: targetId,
        candidate: e.candidate,
        mediaType: 'audio'
      });
    } else {
      setTimeout(() => {
        detectConnectionTypeForPeer(pc, targetId);
      }, 1000);
    }
  };
  
  pc.ontrack = (e) => {
    const stream = e.streams[0];
    const audio = new Audio();
    audio.srcObject = stream;
    audio.autoplay = true;
    audio.muted = false;
    audio.volume = 1.0;
    audio.style.display = 'none';
    audio.setAttribute('data-peer', targetId);
    document.body.appendChild(audio);
    
    audio.play().catch(err => {
      const unlock = () => {
        audio.play().catch(() => {});
        document.removeEventListener('click', unlock);
      };
      document.addEventListener('click', unlock);
    });
    setupAudioDetection(stream, targetId);
  };
  
  pcs.set(targetId, pc);
  return pc;
}

async function createOffer(targetId) {
  const pc = createPC(targetId);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({
      type: 'offer',
      to: targetId,
      sdp: offer.sdp,
      mediaType: 'audio'
    });
  } catch (err) {
    console.error('创建 offer 失败:', err);
  }
}

async function handleOffer(msg) {
  // SFU 模式下人声经 LiveKit 转发，忽略 P2P 音频协商（其他 mediaType 在消息分发处已各自分流）
  if (mediaMode === 'sfu') return;
  const pc = createPC(msg.from);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: msg.sdp }));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({
      type: 'answer',
      to: msg.from,
      sdp: answer.sdp,
      mediaType: 'audio'
    });
  } catch (err) {
    console.error('处理 offer 失败:', err);
  }
}

async function handleAnswer(msg) {
  const pc = pcs.get(msg.from);
  if (!pc) return;
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp }));
  } catch (err) {
    console.error('设置 answer 失败:', err);
  }
}

async function handleIceCandidate(msg) {
  const pc = pcs.get(msg.from);
  if (!pc) return;
  try {
    await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
  } catch (err) {
    console.error('添加 ICE candidate 失败:', err);
  }
}

function setupAudioDetection(stream, peerId) {
  audioDetectorManager.addDetector(stream, peerId);
}

function toggleMute() {
  isMuted = !isMuted;
  if (localStream) {
    localStream.getAudioTracks().forEach(t => {
      t.enabled = !isMuted;
    });
  }
  // 麦克风状态联动字幕识别
  if (window.Subtitle && Subtitle.enabled) {
    if (isMuted) {
      // 静音时停止识别（完全停止，不只是暂停）
      Subtitle.pause('麦克风静音');
    } else {
      // 取消静音时恢复识别
      Subtitle.resume('麦克风开启');
    }
  }
  // SFU 模式同步静音状态到 LiveKit（P2P 模式仅靠 track.enabled 即可，无需额外处理）
  if (mediaMode === 'sfu' && window.SkySfu) SkySfu.setMuted(isMuted);
  send({ type: 'mute', isMuted });
  updateControlsBar();
  renderSeats();
}

function toggleSubtitle() {
  if (!window.Subtitle) return;

  // 统一走偏好设置（持久化 + 弹窗状态同步）
  if (window.RoomPrefs) {
    RoomPrefs.toggle('subtitle');
    return;
  }

  if (Subtitle.enabled) {
    Subtitle.stop();
    if (window.TTS && TTS.play) {
      TTS.play('已关闭实时字幕');
    }
  } else {
    Subtitle.start(nickname, myId);
    if (window.TTS && TTS.play) {
      TTS.play('已开启实时字幕');
    }
  }
  updateControlsBar();
}

function toggleChat() {
  switchTab('chat');
  updateControlsBar();
}

/* ==================== 语音连接方式运行时切换（P2P ↔ LiveKit SFU） ==================== */
// 只替换人声通道；屏幕共享 / 摄像头 / 本地视频 / 本地音乐 / BGM 的 P2P 连接一律不动。
async function switchMediaMode(nextMode) {
  const prevMode = mediaMode;
  try {
    if (nextMode === 'sfu') {
      // 1) 销毁全部 P2P 人声连接及其远端 audio 元素（data-peer 仅人声 PC 使用；屏幕/摄像头等各有独立容器）
      pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
      pcs.clear();
      peersData.forEach((_d, pid) => {
        document.querySelectorAll('audio[data-peer="' + pid + '"]').forEach(el => el.remove());
        audioDetectorManager.removeDetector(pid);
      });
      mediaMode = 'sfu';
      renderVoiceModeBadge('connecting');
      if (!window.SkySfu) throw new Error('SFU 语音模块未加载');
      // 2) 建立 LiveKit 连接并发布当前麦克风轨道（localStream 已是变声 AudioGraph 处理后的流）
      await SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted });
      appendChat('', '🔊 语音连接已切换为 SFU 模式', false, true);
    } else {
      // 切回 P2P：先置模式（leave 的状态回调据此渲染 P2P 徽标），断开 LiveKit（不停止本地麦克风），再按 peerId 规则重建直连
      mediaMode = 'p2p';
      renderVoiceModeBadge();
      if (window.SkySfu) await SkySfu.leave();
      const peerIds = [];
      peersData.forEach((_d, pid) => peerIds.push(pid));
      for (let i = 0; i < peerIds.length; i++) {
        if (myId < peerIds[i]) {
          try { await createOffer(peerIds[i]); } catch (e) {}
          await new Promise(r => setTimeout(r, 50));
        }
      }
      appendChat('', '🔊 语音连接已切换为 P2P 直连', false, true);
    }
  } catch (e) {
    // 失败回滚状态标记，避免 UI 与真实通道不一致；并撤销对方通道的残留连接/自动重连
    mediaMode = prevMode;
    if (prevMode === 'p2p') {
      if (window.SkySfu) { try { await SkySfu.leave(); } catch (e2) {} }
      renderVoiceModeBadge();
    } else if (window.SkySfu) {
      try { await SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted }); } catch (e2) {}
    }
    showWarning('语音通道切换失败', (e && e.message) || '请尝试刷新房间', 6000, 'error');
  }
}

function leaveRoom() {
  stopTurnMonitor();
  if (window.RoomBgm) RoomBgm.onLeave();
  if (window.SkySfu && mediaMode === 'sfu') { try { SkySfu.leave(); } catch (e) {} }

  const queueIdx = screenQueue.indexOf(myId);
  if (queueIdx !== -1) {
    screenQueue.splice(queueIdx, 1);
    broadcastQueueUpdate();
  }
  
  send({ type: 'leave' });
  ws?.close();
  
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  if (screenStream) screenStream.getTracks().forEach(t => t.stop());
  if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
  
  pcs.forEach(pc => pc.close());
  screenPCs.forEach(pc => pc.close());
  cameraPCs.forEach(pc => pc.close());
  pcs.clear();
  screenPCs.clear();
  cameraPCs.clear();
  remoteScreenStreams.clear();
  remoteCameraStreams.clear();
  
  window.history.back() || (location.href = 'https://lydn.qzz.io:72/sky/');
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function generateId() {
  return 'sky-' + Math.random().toString(36).slice(2, 9);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function cleanupPeer(peerId) {
  const pc = pcs.get(peerId);
  if (pc) { pc.close(); pcs.delete(peerId); }
  
  audioDetectorManager.removeDetector(peerId);
  
  cleanupScreenRecv(peerId);
  cleanupCameraRecv(peerId);
  
  const sendKey = `send_${peerId}`;
  const sendPc = screenPCs.get(sendKey);
  if (sendPc) { sendPc.close(); screenPCs.delete(sendKey); }
  
  const cameraSendKey = `camera_send_${peerId}`;
  const cameraSendPc = cameraPCs.get(cameraSendKey);
  if (cameraSendPc) { cameraSendPc.close(); cameraPCs.delete(cameraSendKey); }

  // 本地视频 / 本地音乐 P2P 连接清理（send_/recv_ 两种方向）
  if (typeof localVideoPCs !== 'undefined') {
    [`send_${peerId}`, `recv_${peerId}`].forEach(k => {
      const p = localVideoPCs.get(k);
      if (p) { try { p.close(); } catch (e) {} localVideoPCs.delete(k); }
    });
    // 若正在观看该用户的本地视频，收回观看窗口
    if (typeof remoteLocalVideoPeerId !== 'undefined' && remoteLocalVideoPeerId === peerId &&
        typeof hideRemoteLocalVideo === 'function') {
      hideRemoteLocalVideo();
    }
  }
  if (typeof localMusicPCs !== 'undefined') {
    [`send_${peerId}`, `recv_${peerId}`].forEach(k => {
      const p = localMusicPCs.get(k);
      if (p) { try { p.close(); } catch (e) {} localMusicPCs.delete(k); }
    });
    if (typeof remoteLocalMusicPeerId !== 'undefined' && remoteLocalMusicPeerId === peerId &&
        typeof hideRemoteLocalMusic === 'function') {
      hideRemoteLocalMusic();
    }
  }
}

// 定期更新进度
setInterval(updateMvProgress, 500);

// ========== 房间权限管理 ==========

function updateRoomManageButton() {
  const isOwner = window.roomInfo && window.roomInfo.isOwner;
  const isAdmin = window.roomInfo && window.roomInfo.isAdmin;
  const hasPermission = isOwner || isAdmin;
  
  const btn = document.getElementById('roomManageBtn');
  if (!hasPermission) {
    if (btn) btn.remove();
  }
}

function toggleMuteUser(peerId) {
  const peer = peersData.get(peerId);
  if (!peer) return;
  const newMuted = !peer.isChatMuted;
  send({ type: 'room_mute_user', targetPeerId: peerId, muted: newMuted });
}

function toggleAdmin(peerId) {
  const peer = peersData.get(peerId);
  if (!peer) return;
  const newAdmin = !peer.isAdmin;
  send({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: newAdmin });
}

function kickUser(peerId) {
  SkyConfirm.show('确定要踢出并拉黑该用户吗？', '确认', { danger: true }).then((ok) => {
    if (!ok) return;
    send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
  });
}

// ========== 黑名单管理 ==========

function showBannedListDialog() {
  // 请求黑名单列表
  send({ type: 'room_get_banned_list' });
}

function handleBannedList(bannedUsers) {
  // 创建黑名单管理对话框（使用 SkyDialog CSS 体系）
  const overlay = document.createElement('div');
  overlay.className = 'sky-dialog-overlay';

  const box = document.createElement('div');
  box.className = 'sky-dialog-box';
  box.style.cssText = 'min-width:300px;max-width:360px;';

  const title = document.createElement('div');
  title.className = 'sky-dialog-title';
  title.textContent = '黑名单管理';
  box.appendChild(title);

  const listContainer = document.createElement('div');
  listContainer.style.cssText = 'max-height:300px;overflow-y:auto;margin:8px 0 16px;';

  if (bannedUsers.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.textContent = '当前没有被拉黑的用户';
    emptyMsg.style.cssText = 'text-align:center;color:rgba(255,255,255,0.5);padding:20px 0;font-size:13px;';
    listContainer.appendChild(emptyMsg);
  } else {
    bannedUsers.forEach(user => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.06);';
      
      const userInfo = document.createElement('div');
      userInfo.style.cssText = 'display:flex;align-items:center;gap:10px;flex:1;min-width:0;';
      
      const avatarEl = document.createElement('div');
      avatarEl.style.cssText = 'width:32px;height:32px;border-radius:50%;background:rgba(255,255,255,0.1);display:flex;align-items:center;justify-content:center;font-size:14px;overflow:hidden;flex-shrink:0;';
      if (user.avatar) {
        const img = document.createElement('img');
        img.src = window.getAvatarUrl ? window.getAvatarUrl(user.avatar) : '/sky/face/' + user.avatar + '.bmp';
        img.style.cssText = 'width:32px;height:32px;border-radius:50%;object-fit:cover;';
        avatarEl.appendChild(img);
      } else {
        avatarEl.textContent = user.nickname ? user.nickname.charAt(0) : '?';
      }
      userInfo.appendChild(avatarEl);
      
      const nameEl = document.createElement('span');
      nameEl.textContent = user.nickname;
      nameEl.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:rgba(255,255,255,0.85);font-size:13px;';
      userInfo.appendChild(nameEl);
      
      row.appendChild(userInfo);

      const unbanBtn = document.createElement('button');
      unbanBtn.className = 'sky-dialog-btn';
      unbanBtn.style.cssText = 'padding:5px 14px;font-size:12px;background:rgba(255,80,80,0.15);border:1px solid rgba(255,80,80,0.3);border-radius:8px;color:#ff6b6b;cursor:pointer;transition:all 0.2s;flex-shrink:0;';
      unbanBtn.textContent = '移出黑名单';
      unbanBtn.onmouseenter = () => { unbanBtn.style.background = 'rgba(255,80,80,0.3)'; };
      unbanBtn.onmouseleave = () => { unbanBtn.style.background = 'rgba(255,80,80,0.15)'; };
      unbanBtn.onclick = () => {
        SkyConfirm.show(`确定要解除对「${user.nickname}」的拉黑吗？解除后该用户可以重新进入房间。`, '解除拉黑').then((ok) => {
          if (ok) {
            send({ type: 'room_unban_user', targetUserId: user.userId });
            row.style.transition = 'opacity 0.3s, max-height 0.3s';
            row.style.opacity = '0';
            row.style.maxHeight = '0';
            row.style.padding = '0';
            row.style.overflow = 'hidden';
            setTimeout(() => {
              row.remove();
              if (listContainer.querySelectorAll('div[style*="display:flex"]').length === 0) {
                const emptyMsg = document.createElement('div');
                emptyMsg.textContent = '当前没有被拉黑的用户';
                emptyMsg.style.cssText = 'text-align:center;color:rgba(255,255,255,0.5);padding:20px 0;font-size:13px;';
                listContainer.appendChild(emptyMsg);
              }
            }, 300);
          }
        });
      };
      row.appendChild(unbanBtn);
      
      listContainer.appendChild(row);
    });
  }

  box.appendChild(listContainer);

  const btnsContainer = document.createElement('div');
  btnsContainer.className = 'sky-dialog-btns';
  btnsContainer.style.cssText = 'justify-content:center;';

  const closeBtn = document.createElement('button');
  closeBtn.className = 'sky-dialog-btn sky-dialog-btn-ok';
  closeBtn.textContent = '关闭';
  closeBtn.onclick = () => {
    overlay.classList.remove('show');
    setTimeout(() => overlay.remove(), 200);
  };
  btnsContainer.appendChild(closeBtn);
  box.appendChild(btnsContainer);

  overlay.appendChild(box);
  // 弹窗仅通过"关闭"按钮关闭，不再支持点击遮罩关闭
  document.body.appendChild(overlay);

  // 动画入场：先添加到 DOM，再触发 .show class
  requestAnimationFrame(() => overlay.classList.add('show'));
}

function showRoomPasswordSettingsDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'sky-dialog-overlay';

  const box = document.createElement('div');
  box.className = 'sky-dialog-box';
  box.style.cssText = 'min-width:300px;max-width:360px;';

  const title = document.createElement('div');
  title.className = 'sky-dialog-title';
  title.textContent = '修改房间密码';
  box.appendChild(title);

  const content = document.createElement('div');
  content.style.cssText = 'margin:16px 0;';

  const form = document.createElement('form');
  form.setAttribute('autocomplete', 'off');
  form.onsubmit = (e) => { e.preventDefault(); };

  const oldPasswordGroup = document.createElement('div');
  oldPasswordGroup.style.cssText = 'margin-bottom:12px;';
  
  const oldLabel = document.createElement('label');
  oldLabel.textContent = '当前密码（留空表示无密码）';
  oldLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:12px;color:rgba(255,255,255,0.6);';
  oldPasswordGroup.appendChild(oldLabel);
  
  const oldInput = document.createElement('input');
  oldInput.type = 'text';
  oldInput.placeholder = '当前密码';
  oldInput.setAttribute('autocomplete', 'off');
  oldInput.setAttribute('name', 'oldPwd_' + Math.random().toString(36).substr(2, 9));
  oldInput.style.cssText = '-webkit-text-security:disc;width:100%;padding:8px 12px;border:1px solid rgba(255,255,255,0.15);border-radius:8px;background:rgba(0,0,0,0.3);color:#fff;font-size:13px;box-sizing:border-box;';
  oldPasswordGroup.appendChild(oldInput);
  form.appendChild(oldPasswordGroup);

  const newPasswordGroup = document.createElement('div');
  
  const newLabel = document.createElement('label');
  newLabel.textContent = '新密码（留空表示移除密码）';
  newLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:12px;color:rgba(255,255,255,0.6);';
  newPasswordGroup.appendChild(newLabel);
  
  const newInput = document.createElement('input');
  newInput.type = 'text';
  newInput.placeholder = '新密码';
  newInput.setAttribute('autocomplete', 'off');
  newInput.setAttribute('name', 'newPwd_' + Math.random().toString(36).substr(2, 9));
  newInput.style.cssText = '-webkit-text-security:disc;width:100%;padding:8px 12px;border:1px solid rgba(255,255,255,0.15);border-radius:8px;background:rgba(0,0,0,0.3);color:#fff;font-size:13px;box-sizing:border-box;';
  newPasswordGroup.appendChild(newInput);
  form.appendChild(newPasswordGroup);

  content.appendChild(form);
  box.appendChild(content);

  const btnsContainer = document.createElement('div');
  btnsContainer.className = 'sky-dialog-btns';
  btnsContainer.style.cssText = 'justify-content:center;gap:12px;';

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'sky-dialog-btn';
  cancelBtn.textContent = '取消';
  cancelBtn.style.cssText = 'padding:6px 20px;font-size:13px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.15);border-radius:8px;color:rgba(255,255,255,0.8);cursor:pointer;transition:all 0.2s;';
  cancelBtn.onmouseenter = () => { cancelBtn.style.background = 'rgba(255,255,255,0.15)'; };
  cancelBtn.onmouseleave = () => { cancelBtn.style.background = 'rgba(255,255,255,0.08)'; };
  cancelBtn.onclick = () => {
    overlay.classList.remove('show');
    setTimeout(() => overlay.remove(), 200);
  };
  btnsContainer.appendChild(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.className = 'sky-dialog-btn sky-dialog-btn-ok';
  confirmBtn.textContent = '确认';
  confirmBtn.onclick = async () => {
    const newPassword = newInput.value.trim();
    
    try {
      const token = localStorage.getItem('skyToken') || '';
      const response = await fetch('/sky/api/room/set-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token
        },
        body: JSON.stringify({ roomId: roomId, password: newPassword })
      });
      const data = await response.json();
      
      if (data.code === 200) {
        SkyToast.success(data.message);
        overlay.classList.remove('show');
        setTimeout(() => overlay.remove(), 200);
      } else {
        SkyToast.error(data.message || '设置失败');
      }
    } catch (error) {
      SkyToast.error('设置失败，请重试');
    }
  };
  btnsContainer.appendChild(confirmBtn);
  
  box.appendChild(btnsContainer);

  overlay.appendChild(box);
  // 弹窗仅通过按钮关闭，不再支持点击遮罩关闭
  document.body.appendChild(overlay);

  requestAnimationFrame(() => overlay.classList.add('show'));
}

// ========== 右键管理员菜单 ==========

// 座位卡片麦克风按钮：房主/管理员点击他人麦克风 → 直接强制静音/解除（与右键菜单一致）
function togglePeerForceMute(peerId, targetIsMuted) {
  send({ type: 'room_admin_action', action: targetIsMuted ? 'force_unmute' : 'force_mute', targetPeerId: peerId });
}

function showUserContextMenu(e, peerId, isMe) {
  // 关闭已有菜单
  hideUserContextMenu();
  
  const peer = peersData.get(peerId);
  const myInfo = window.roomInfo || {};
  const isOwner = myInfo.isOwner;
  const isAdmin = myInfo.isAdmin;
  const canManage = (isOwner || isAdmin) && !isMe;
  
  const targetIsOwner = peer ? peer.isOwner : false;
  const targetIsAdmin = peer ? peer.isAdmin : false;
  const targetIsMuted = peer ? peer.isMuted : false;
  const targetIsChatMuted = peer ? peer.isChatMuted : false;
  const targetNoMusic = peer ? peer.noMusic : false;
  const targetNoScreen = peer ? peer.noScreen : false;
  const targetNoCamera = peer ? peer.noCamera : false;
  const targetName = peer ? peer.nickname : nickname;
  
  // 构建菜单项
  const items = [];

  // === 查看用户信息（始终可用：自己或他人）===
  const seatEl = document.getElementById('seat-' + peerId);
  const targetUserId = (seatEl && seatEl.dataset.userId) ? seatEl.dataset.userId : (isMe ? window.userId : null);
  if (targetUserId) {
    items.push({
      icon: icon('person', {size:16}),
      label: '查看用户信息',
      onClick: () => { showUserInfoDialog(targetUserId, targetName); }
    });
    items.push({ divider: true });
  }
  
  if (canManage) {
    // === 管理员菜单 ===
    // 强制静音/解除静音
    items.push({
      icon: targetIsMuted ? icon('mic', {size:16}) : icon('micOff', {size:16}),
      label: targetIsMuted ? '解除静音' : '强制静音',
      onClick: () => { send({ type: 'room_admin_action', action: targetIsMuted ? 'force_unmute' : 'force_mute', targetPeerId: peerId }); }
    });
    
    // 禁言/解除禁言
    items.push({
      icon: targetIsChatMuted ? icon('chatOff', {size:16}) : icon('megaphone', {size:16}),
      label: targetIsChatMuted ? '解除禁言' : '禁言',
      onClick: () => { send({ type: 'room_mute_user', targetPeerId: peerId, muted: !targetIsChatMuted }); }
    });
    
    // 禁止/允许点歌
    items.push({
      icon: targetNoMusic ? icon('music', {size:16}) : icon('musicOff', {size:16}),
      label: targetNoMusic ? '允许点歌' : '禁止点歌',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'music', restricted: !targetNoMusic }); }
    });
    
    // 禁止/允许屏幕共享
    items.push({
      icon: targetNoScreen ? icon('monitor', {size:16}) : icon('monitorOff', {size:16}),
      label: targetNoScreen ? '允许屏幕共享' : '禁止屏幕共享',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'screen', restricted: !targetNoScreen }); }
    });
    
    // 禁止/允许摄像头
    items.push({
      icon: targetNoCamera ? icon('camera', {size:16}) : icon('cameraOff', {size:16}),
      label: targetNoCamera ? '允许摄像头' : '禁止摄像头',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'camera', restricted: !targetNoCamera }); }
    });
    
    // 分隔线
    items.push({ divider: true });
    
    // 设为管理员/取消管理员（仅房主可用）
    if (isOwner && !targetIsOwner) {
      items.push({
        icon: targetIsAdmin ? icon('userMinus', {size:16}) : icon('userPlus', {size:16}),
        label: targetIsAdmin ? '取消管理员' : '设为管理员',
        onClick: () => { send({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: !targetIsAdmin }); }
      });
    }
    
    // 转让房主（仅房主可用）
    if (isOwner && !isMe && !targetIsOwner) {
      items.push({
        icon: icon('transfer', {size:16}),
        label: '转让房主',
        danger: true,
        onClick: () => {
          SkyConfirm.show(`确定将房主转让给 ${targetName} 吗？`, '转让房主', { danger: true }).then((ok) => {
            if (ok) send({ type: 'room_transfer_owner', targetPeerId: peerId });
          });
        }
      });
    }
    
    // 踢出并拉黑
    if (!targetIsOwner) {
      items.push({ divider: true });
      items.push({
        icon: icon('ban', {size:16}),
        label: '踢出并拉黑',
        danger: true,
        onClick: () => {
          SkyConfirm.show(`确定要踢出并拉黑 ${targetName} 吗？`, '确认', { danger: true }).then((ok) => {
            if (ok) send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
          });
        }
      });
    }
  }
  
  // === 房主/管理员右键自己时的菜单 ===
  if (isMe && (isOwner || isAdmin)) {
    items.push({ divider: true });
    items.push({
      icon: icon('shield', {size:16}),
      label: '黑名单管理',
      onClick: () => { showBannedListDialog(); }
    });
    items.push({
      icon: icon('lock', {size:16}),
      label: '修改房间密码',
      onClick: () => { showRoomPasswordSettingsDialog(); }
    });
  }
  
  // === 所有用户右键自己时的菜单 ===
  if (isMe) {
    items.push({ divider: true });
    items.push({
      icon: icon('refresh', {size:16}),
      label: '刷新房间',
      onClick: () => { showSoftRefreshDialog(); }
    });
  }
  
  // === 所有人可用的菜单 ===
  if (!isMe) {
    if (items.length > 0) items.push({ divider: true });
    
    const locallyMuted = window.locallyMutedPeers && window.locallyMutedPeers.has(peerId);
    items.push({
      icon: locallyMuted ? icon('mic', {size:16}) : icon('micOff', {size:16}),
      label: locallyMuted ? '恢复收听' : '仅对我静音',
      onClick: () => { toggleLocalMute(peerId); }
    });
  }
  
  if (items.length === 0) return;
  
  // 创建菜单 DOM
  const menu = document.createElement('div');
  menu.id = 'userContextMenu';
  menu.style.cssText = `
    position:fixed;z-index:9999;
    background:rgba(20,20,30,0.95);
    backdrop-filter:blur(16px);
    border:1px solid rgba(255,255,255,0.12);
    border-radius:12px;
    padding:6px 0;
    min-width:180px;
    max-height:80vh;
    overflow-y:auto;
    box-shadow:0 8px 32px rgba(0,0,0,0.5);
    font-size:14px;
    color:#fff;
  `;
  
  // 用户名标题
  const title = document.createElement('div');
  title.style.cssText = 'padding:8px 16px 6px;font-size:12px;color:rgba(255,255,255,0.5);border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:4px;';
  title.textContent = isMe ? '房间管理' : targetName;
  menu.appendChild(title);
  
  let _lastWasDivider = true; // 用于跳过相邻/开头的分隔线
  items.forEach(item => {
    if (item.divider) {
      if (_lastWasDivider) return;
      _lastWasDivider = true;
      const div = document.createElement('div');
      div.style.cssText = 'height:1px;background:rgba(255,255,255,0.08);margin:4px 0;';
      menu.appendChild(div);
      return;
    }
    
    _lastWasDivider = false;
    const btn = document.createElement('div');
    btn.style.cssText = `
      display:flex;align-items:center;gap:10px;
      padding:8px 16px;cursor:pointer;
      transition:background 0.15s;
      color:${item.danger ? '#ef4444' : 'rgba(255,255,255,0.9)'};
    `;
    btn.innerHTML = `<span style="display:inline-flex;width:18px;height:18px;align-items:center;justify-content:center;flex-shrink:0;">${item.icon}</span><span>${item.label}</span>`;
    btn.onmouseenter = () => { btn.style.background = item.danger ? 'rgba(239,68,68,0.15)' : 'rgba(255,255,255,0.08)'; };
    btn.onmouseleave = () => { btn.style.background = 'transparent'; };
    btn.onclick = () => {
      item.onClick();
      hideUserContextMenu();
    };
    menu.appendChild(btn);
  });
  
  document.body.appendChild(menu);
  
  // 定位菜单
  const menuRect = menu.getBoundingClientRect();
  let x = e.clientX;
  let y = e.clientY;
  if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width - 8;
  if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height - 8;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  
  // 阻止默认右键菜单
  e.preventDefault();
  e.stopPropagation();
}

function hideUserContextMenu() {
  const menu = document.getElementById('userContextMenu');
  if (menu) menu.remove();
}

// 屏蔽整个房间的浏览器默认右键菜单
document.addEventListener('contextmenu', function(e) {
  // 仅在座位区域阻止默认右键
  const seat = e.target.closest('.seat');
  if (seat) {
    e.preventDefault();
  }
});

// 右键菜单点击菜单项后自行关闭；滚动时关闭；点击菜单外（空白处）也关闭
// 滚动时关闭菜单
document.addEventListener('scroll', hideUserContextMenu, true);

// 点击空白处关闭：点在菜单内部不关，交给菜单项自己处理
document.addEventListener('click', function(e) {
  const menu = document.getElementById('userContextMenu');
  if (!menu) return;
  if (!menu.contains(e.target)) hideUserContextMenu();
}, true);

// === 仅对我静音（不影响其他人） ===
window.locallyMutedPeers = window.locallyMutedPeers || new Set();

function toggleLocalMute(peerId) {
  if (window.locallyMutedPeers.has(peerId)) {
    window.locallyMutedPeers.delete(peerId);
    // 恢复音量
    const audio = document.querySelector(`audio[data-peer="${peerId}"]`);
    if (audio) audio.volume = audio.dataset.originalVolume || 1;
    appendChat('', `已恢复收听 ${peersData.get(peerId)?.nickname || ''}`, false, true);
  } else {
    window.locallyMutedPeers.add(peerId);
    // 静音
    const audio = document.querySelector(`audio[data-peer="${peerId}"]`);
    if (audio) {
      audio.dataset.originalVolume = audio.volume;
      audio.volume = 0;
    }
    appendChat('', `已仅对你静音 ${peersData.get(peerId)?.nickname || ''}`, false, true);
  }
  renderSeats();
}

// ========== 礼物消息（直接发到聊天框，和聊天消息混在一起，有金色高亮特效） ==========
function showGiftEffect(msg) {
  try {
    const fromName = escapeHtml(msg.fromName || '用户');
    const toName = escapeHtml(msg.toName || '用户');
    const qty = msg.quantity || 1;
    const giftIcon = msg.giftIcon || '';

    // ★ 播放礼物视觉特效（根据数量匹配不同等级的动画）
    if (window.EffectsPlayer && window.EffectsPlayer.playGiftEffect) {
      EffectsPlayer.playGiftEffect(qty, { from: fromName, to: toName, icon: giftIcon });
    }

    const container = document.getElementById('chatMessages');
    if (!container) return;

    const div = document.createElement('div');

    // 根据礼物数量添加不同的 CSS 类
    let cls = 'chat-message gift-msg';
    let qtyCls = '';
    if (qty >= 1314) { cls += ' gift-huge'; qtyCls = 'gift-qty-rainbow'; }
    else if (qty >= 999) { cls += ' gift-huge'; qtyCls = 'gift-qty-crown'; }
    else if (qty >= 520) { cls += ' gift-big'; qtyCls = 'gift-qty-love'; }
    else if (qty >= 66) { cls += ' gift-big'; }

    div.className = cls;

    let inner = '<div class="msg-text">';
    inner += '<span class="gift-names">' + fromName + '送给' + toName + '</span>';
    if (giftIcon) {
      inner += '<img class="gift-icon" src="' + giftIcon + '" onerror="this.style.display=\'none\'">';
    } else {
      inner += '<span class="gift-icon" style="font-size:20px;">🎁</span>';
    }
    inner += '<span class="gift-qty' + (qtyCls ? ' ' + qtyCls : '') + '">×' + qty + '个</span>';
    inner += '</div>';
    div.innerHTML = inner;

    container.appendChild(div);

    // 滚动到底部
    const wrapper = document.getElementById('chatMessagesWrapper');
    requestAnimationFrame(function () {
      if (wrapper) wrapper.scrollTop = wrapper.scrollHeight;
      else container.scrollTop = container.scrollHeight;
    });
  } catch (e) {
    console.error('礼物特效错误:', e);
  }
}

// ========== 礼物面板 ==========
var giftPanelData = null;
var selectedGift = null;
var currentGiftTab = '';

function toggleGiftPanel() {
  var panel = document.getElementById('giftPanel');
  var overlay = document.getElementById('giftPanelOverlay');
  if (!panel) return;
  panel.classList.toggle('active');
  if (overlay) overlay.classList.toggle('active', panel.classList.contains('active'));
  if (panel.classList.contains('active')) {
    refreshGiftPanel();
  } else {
    selectedGift = null;
  }
}

function closeGiftPanel() {
  var panel = document.getElementById('giftPanel');
  var overlay = document.getElementById('giftPanelOverlay');
  if (panel) panel.classList.remove('active');
  if (overlay) overlay.classList.remove('active');
  selectedGift = null;
}

function openGiftPanel() {
  var panel = document.getElementById('giftPanel');
  var overlay = document.getElementById('giftPanelOverlay');
  if (!panel) return;
  panel.classList.add('active');
  if (overlay) overlay.classList.add('active');
  refreshGiftPanel();
}

function refreshGiftPanel() {
  selectedGift = null;
  var infoEl = document.getElementById('giftSelectedInfo');
  if (infoEl) infoEl.textContent = '';
  loadGiftUserList();
  loadGiftCatalog();
}

function loadGiftCatalog() {
  var container = document.getElementById('giftPanelContent');
  var token = localStorage.getItem('skyToken');
  if (!container) return;
  container.innerHTML = '<div style="text-align:center;padding:20px;color:rgba(255,255,255,0.5);">加载中...</div>';

  fetch((window.API_BASE || '/sky/api') + '/gifts/catalog', {
    headers: token ? { 'Authorization': 'Bearer ' + token } : {}
  })
  .then(function(r) { return r.json(); })
  .then(function(res) {
    if (res.code !== 200) {
      container.innerHTML = '<div style="text-align:center;padding:20px;color:#ef4444;">加载失败</div>';
      return;
    }
    var cEl = document.getElementById('giftMyCandles');
    if (cEl) cEl.textContent = '🕯️ ' + (res.data.candles || 0) + ' (累计消费: ' + (res.data.userTotalSpent || 0) + ')';

    giftPanelData = res.data;
    currentGiftTab = '';
    renderGiftTabs();
  })
  .catch(function() {
    container.innerHTML = '<div style="text-align:center;padding:20px;color:#ef4444;">网络错误</div>';
  });
}

function renderGiftTabs() {
  var container = document.getElementById('giftPanelContent');
  if (!container || !giftPanelData) return;

  var levels = giftPanelData.levels || {};
  var sortedKeys = Object.keys(levels).sort(function(a, b) { return parseInt(a) - parseInt(b); });

  if (sortedKeys.length === 0) {
    container.innerHTML = '<div style="text-align:center;padding:20px;color:rgba(255,255,255,0.5);">暂无礼物</div>';
    return;
  }

  // 默认选中第一个解锁的tab
  if (!currentGiftTab || !levels[currentGiftTab]) {
    currentGiftTab = sortedKeys[0];
    for (var i = 0; i < sortedKeys.length; i++) {
      if (levels[sortedKeys[i]].unlocked) {
        currentGiftTab = sortedKeys[i];
        break;
      }
    }
  }

  // Tab 栏
  var html = '<div class="gift-tabs">';
  sortedKeys.forEach(function(levelKey) {
    var lv = levels[levelKey];
    var isActive = currentGiftTab === levelKey;
    var unlocked = lv.unlocked;
    var cls = 'gift-tab' + (isActive ? ' active' : '') + (!unlocked ? ' locked' : '');
    html += '<div class="' + cls + '" onclick="switchGiftTab(\'' + levelKey + '\')">' +
      (unlocked ? '' : '🔒 ') + lv.name + '</div>';
  });
  html += '</div>';

  // 当前tab的礼物
  var currentLevel = levels[currentGiftTab];
  if (currentLevel) {
    var gifts = currentLevel.gifts || [];
    var unlocked = currentLevel.unlocked;

    html += '<div class="gift-grid">';
    gifts.forEach(function(g) {
      var selected = selectedGift && selectedGift.id === g.id && selectedGift.level === currentGiftTab;
      var itemCls = 'gift-grid-item' + (selected ? ' selected' : '') + (!unlocked ? ' locked' : '');
      html += '<div class="' + itemCls + '" data-gift-id="' + g.id + '" data-level="' + currentGiftTab + '" data-price="' + g.price + '" data-icon="' + escapeHtml(g.icon) + '" data-name="' + escapeHtml(g.name) + '" onclick="selectGift(this)" ondblclick="quickSendGift(this)">';
      html += '<img src="' + escapeHtml(g.icon) + '" class="gift-grid-icon" onerror="this.style.display=\'none\'">';
      html += '<div class="gift-grid-price">🕯️' + g.price + '</div>';
      html += '</div>';
    });
    html += '</div>';

    if (!unlocked) {
      html += '<div style="text-align:center;padding:10px 0 4px;font-size:11px;color:rgba(255,255,255,0.35);">需要累计消费 <span style="color:#fbbf24;">' + currentLevel.minSpent + '</span> 蜡烛解锁此等级</div>';
    }

    // 预设数量按钮
    if (unlocked) {
      html += '<div class="gift-presets">';
      var presets = [1, 6, 66, 88, 99, 520, 999, 1314];
      var curQty = parseInt(document.getElementById('giftQtyInput').value) || 1;
      presets.forEach(function(n) {
        var active = curQty === n ? ' active' : '';
        html += '<div class="gift-preset-btn' + active + '" data-qty="' + n + '" onclick="setGiftQty(' + n + ')">' + n + '</div>';
      });
      html += '</div>';
    }
  }

  container.innerHTML = html;
}

function switchGiftTab(levelKey) {
  currentGiftTab = levelKey;
  selectedGift = null;
  var infoEl = document.getElementById('giftSelectedInfo');
  if (infoEl) infoEl.textContent = '';
  var prev = document.querySelector('.gift-grid-item.selected');
  if (prev) prev.classList.remove('selected');
  renderGiftTabs();
}

function loadGiftUserList() {
  var select = document.getElementById('giftTargetUser');
  if (!select) return;

  var myId = localStorage.getItem('skyUserId');
  var current = select.value;

  select.innerHTML = '<option value="">选择对象...</option>';

  if (window.seats && window.seats.length) {
    window.seats.forEach(function(seat) {
      if (seat && seat.userId && String(seat.userId) !== String(myId)) {
        var opt = document.createElement('option');
        opt.value = seat.userId;
        opt.textContent = seat.nickname || '用户' + seat.userId;
        select.appendChild(opt);
      }
    });
  }

  if (current) select.value = current;
}

function selectGift(el) {
  // 如果已锁定则忽略
  if (el.classList.contains('locked')) {
    if (window.SkyToast) window.SkyToast.show('等级不足，无法选择此礼物', 'warning');
    return;
  }

  // 取消之前的选择
  var prev = document.querySelector('.gift-grid-item.selected');
  if (prev) prev.classList.remove('selected');

  el.classList.add('selected');

  selectedGift = {
    id: el.getAttribute('data-gift-id'),
    level: el.getAttribute('data-level'),
    price: parseInt(el.getAttribute('data-price') || 0),
    icon: el.getAttribute('data-icon'),
    name: el.getAttribute('data-name')
  };

  var infoEl = document.getElementById('giftSelectedInfo');
  if (infoEl) {
    var qty = parseInt(document.getElementById('giftQtyInput').value) || 1;
    infoEl.textContent = '🕯️' + (selectedGift.price * qty);
  }
}

function setGiftQty(n) {
  var input = document.getElementById('giftQtyInput');
  if (input) {
    input.value = n;
    // 更新预设按钮高亮
    document.querySelectorAll('.gift-preset-btn').forEach(function(btn) {
      btn.classList.toggle('active', parseInt(btn.textContent) === n);
    });
  }
  // 更新总价
  if (selectedGift) {
    var infoEl = document.getElementById('giftSelectedInfo');
    if (infoEl) infoEl.textContent = '🕯️' + (selectedGift.price * n);
  }
}

function quickSendGift(el) {
  if (el.classList.contains('locked')) return;
  // 快速双击发送: 选中 + 立即发送
  var targetSelect = document.getElementById('giftTargetUser');
  if (!targetSelect || !targetSelect.value) {
    if (window.SkyToast) window.SkyToast.show('请先选择赠送对象', 'warning');
    // 先选中礼物但不发送
    selectGift(el);
    return;
  }
  // 选中并发送
  selectGift(el);
  sendSelectedGift();
}

function sendSelectedGift() {
  if (!selectedGift) {
    if (window.SkyToast) window.SkyToast.show('请先选择一个礼物', 'warning');
    return;
  }

  var select = document.getElementById('giftTargetUser');
  var targetId = select ? select.value : '';
  if (!targetId) {
    if (window.SkyToast) window.SkyToast.show('请选择赠送对象', 'warning');
    return;
  }

  var qtyInput = document.getElementById('giftQtyInput');
  var qty = Math.max(1, Math.min(999, parseInt(qtyInput ? qtyInput.value : 1) || 1));

  var totalPrice = selectedGift.price * qty;
  if (giftPanelData && (giftPanelData.candles || 0) < totalPrice) {
    var need = totalPrice - (giftPanelData.candles || 0);
    // 规则：礼物只能用个人蜡烛赠送，房间基金不能用于刷礼物
    if (window.SkyToast) window.SkyToast.show('🕯️ 蜡烛不足，还需要 ' + need + ' 蜡烛（礼物不可使用房间基金）', 'error');
    return;
  }

  var token = localStorage.getItem('skyToken');
  if (!token) return;

  var sendBtn = document.getElementById('giftSendBtn');
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '⏳...'; }

  fetch((window.API_BASE || '/sky/api') + '/gifts/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token
    },
    body: JSON.stringify({ toUserId: targetId, giftId: selectedGift.id, quantity: qty })
  })
  .then(function(r) { return r.json(); })
  .then(function(res) {
    if (res.code === 200) {
      if (window.SkyToast) window.SkyToast.success(res.message);
      selectedGift = null;
      loadGiftCatalog();
      if (window.CurrencySystem) {
        // currency-system 没有 refresh()，原来这行是死代码，改成真正的重新拉取
        if (typeof CurrencySystem.loadFromDB === 'function') CurrencySystem.loadFromDB();
      }
      // 礼物被系统扣除的部分已注入房间基金，提示并刷新面板上的余额
      if (res.data && res.data.fund && res.data.fund.deposited > 0) {
        if (window.RoomFund) window.RoomFund.fetchInfo(true);
        if (window.SkyToast) window.SkyToast.success('礼物已为房间基金添砖加瓦 🕯️+' + res.data.fund.deposited);
      }
      var infoEl = document.getElementById('giftSelectedInfo');
      if (infoEl) infoEl.textContent = '';
    } else {
      if (window.SkyToast) window.SkyToast.show(res.message, 'error');
    }
  })
  .catch(function() {
    if (window.SkyToast) window.SkyToast.show('网络错误，赠送失败', 'error');
  })
  .finally(function() {
    if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '🎁 赠送'; }
  });
}

// 监听数量变化更新合计
document.addEventListener('input', function(e) {
  if (e.target && e.target.id === 'giftQtyInput') {
    if (selectedGift) {
      var qty = parseInt(e.target.value) || 1;
      var infoEl = document.getElementById('giftSelectedInfo');
      if (infoEl) infoEl.textContent = '🕯️' + (selectedGift.price * qty);
    }
  }
});

// ========== 资源监控系统（低配置设备优化）==========
const resourceMonitor = {
  lastCheck: 0,
  checkInterval: 10000,
  
  init() {
    setInterval(() => this.check(), this.checkInterval);
  },
  
  check() {
    const now = Date.now();
    if (now - this.lastCheck < this.checkInterval) return;
    this.lastCheck = now;
    
    this.checkMemory();
    this.cleanupUnusedResources();
  },
  
  checkMemory() {
    if (performance && performance.memory) {
      const usedMB = (performance.memory.usedJSHeapSize / 1024 / 1024).toFixed(1);
      if (performance.memory.usedJSHeapSize > 500 * 1024 * 1024) {
        console.warn('[资源监控] 内存使用过高:', usedMB + 'MB');
        this.cleanupUnusedResources(true);
      }
    }
  },
  
  cleanupUnusedResources(force = false) {
    try {
      document.querySelectorAll('audio[data-peer]').forEach(audio => {
        const peerId = audio.getAttribute('data-peer');
        if (peerId && (!window.peersData || !window.peersData.has(peerId))) {
          audio.remove();
        }
      });
      
      // 注意：座位卡片悬停提示 (.user-hover-tooltip) 是常驻单例元素，
      // 由 _userTooltipEl 统一管理，不应被清理，否则会导致悬停提示失效。
      // 仅清理非激活的游离 tooltip 元素，保留当前单例。
      document.querySelectorAll('.user-hover-tooltip').forEach(el => {
        if (el !== _userTooltipEl) el.remove();
      });
      
      if (force) {
        this.clearUnusedTimers();
      }
    } catch (e) {
      console.error('[资源监控] 清理失败:', e);
    }
  },
  
  clearUnusedTimers() {
    try {
      if (window.screenQueueInterval) {
        clearInterval(window.screenQueueInterval);
        window.screenQueueInterval = null;
      }
      if (window.musicQueueInterval) {
        clearInterval(window.musicQueueInterval);
        window.musicQueueInterval = null;
      }
    } catch (e) {}
  }
};

resourceMonitor.init();

// ========== 房间软刷新（不退出房间的情况下修复功能异常）==========
// reconnectWS=false: 快速刷新 — 重建语音连接 + 刷新 UI，其他用户无感知
// reconnectWS=true:  深度重连 — 额外重连 WebSocket，其他用户会看到离开/加入
window._isSoftRefreshing = false;

async function softRefreshRoom(opts) {
  opts = opts || {};
  var reconnectWS = opts.reconnectWS || false;

  if (window._isSoftRefreshing) {
    if (window.SkyToast) SkyToast.show('正在刷新中，请稍候…', 'info');
    return;
  }
  window._isSoftRefreshing = true;

  // ---- 进度遮罩 ----
  var overlay = document.createElement('div');
  overlay.id = 'softRefreshOverlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,0.5);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:16px;';
  overlay.innerHTML =
    '<div style="width:48px;height:48px;border:3px solid rgba(0,229,255,0.2);border-top-color:#00e5ff;border-radius:50%;animation:srSpin 0.8s linear infinite;"></div>' +
    '<div style="color:rgba(255,255,255,0.85);font-size:15px;letter-spacing:0.5px;">正在刷新房间…</div>' +
    '<div id="srStep" style="color:rgba(255,255,255,0.5);font-size:12px;">准备中</div>';
  var styleAnim = document.createElement('style');
  styleAnim.textContent = '@keyframes srSpin{to{transform:rotate(360deg)}}';
  document.head.appendChild(styleAnim);
  document.body.appendChild(overlay);

  function setStep(text) {
    var el = document.getElementById('srStep');
    if (el) el.textContent = text;
  }

  try {
    // ---- 1. 停止字幕识别（稍后重新启动）----
    setStep('停止字幕识别…');
    if (window.Subtitle) {
      Subtitle._started = false;
      try { Subtitle.stop(); } catch(e) {}
      try { Subtitle.pause('soft-refresh'); } catch(e) {}
    }

    // ---- 2. 清理所有现有 peer connections ----
    setStep('清理语音连接…');
    pcs.forEach(function(pc) { try { pc.close(); } catch(e) {} });
    pcs.clear();

    screenPCs.forEach(function(pc) { try { pc.close(); } catch(e) {} });
    screenPCs.clear();
    remoteScreenStreams.clear();

    if (typeof cameraPCs !== 'undefined') {
      cameraPCs.forEach(function(pc) { try { pc.close(); } catch(e) {} });
      cameraPCs.clear();
    }
    if (typeof remoteCameraStreams !== 'undefined') remoteCameraStreams.clear();

    // 本地视频 / 本地音乐 P2P 连接一并清理；稍后若仍在共享会重新向所有人发 offer
    if (typeof localVideoPCs !== 'undefined') {
      localVideoPCs.forEach(function(pc) { try { pc.close(); } catch(e) {} });
      localVideoPCs.clear();
    }
    if (typeof localMusicPCs !== 'undefined') {
      localMusicPCs.forEach(function(pc) { try { pc.close(); } catch(e) {} });
      localMusicPCs.clear();
    }

    // 清理音频检测器和远端音频元素
    audioDetectorManager.destroy();
    document.querySelectorAll('audio[data-peer]').forEach(function(el) { el.remove(); });

    // ---- 3. 重新获取麦克风（仅在不重连 WS 时；重连 WS 时由 connectWebSocket→onopen 处理）----
    if (!reconnectWS) {
      setStep('重新获取麦克风…');
      if (localStream) {
        localStream.getTracks().forEach(function(t) { t.stop(); });
      }
      localStream = await acquireMicrophone();

      if (localStream) {
        localStream.getAudioTracks().forEach(function(t) { t.enabled = !isMuted; });
        // 应用变声效果
        if (window.voiceEffects) {
          try {
            var processedStream = await voiceEffects.processStream(localStream);
            if (processedStream) {
              localStream.getAudioTracks().forEach(function(t) { localStream.removeTrack(t); });
              processedStream.getAudioTracks().forEach(function(t) { localStream.addTrack(t); });
            }
          } catch(e) {}
        }
        // 本地音频检测
        setupAudioDetection(localStream, myId);
      }
    }

    // ---- 4. 处理 WebSocket ----
    if (reconnectWS && ws) {
      setStep('重新连接服务器…');
      // SFU 语音随 WS 一起断开；重连后 joined 会按最新房间模式自动重新进入 LiveKit
      if (window.SkySfu && mediaMode === 'sfu') { try { await SkySfu.leave(); } catch(e) {} }
      // 停止旧麦克风（connectWebSocket→onopen 会重新获取）
      if (localStream) {
        localStream.getTracks().forEach(function(t) { t.stop(); });
        localStream = null;
      }
      var oldWs = ws;
      try { oldWs.close(1000, 'soft-refresh'); } catch(e) {}
      ws = null;

      // 重新连接（connectWebSocket 会创建新 ws 并发送 join）
      connectWebSocket();

      // 等待新 WS 连接建立
      var waitCount = 0;
      while ((!ws || ws.readyState !== WebSocket.OPEN) && waitCount < 50) {
        await new Promise(function(r) { setTimeout(r, 100); });
        waitCount++;
      }
      // connectWebSocket → onopen 会自动获取麦克风并发送 join
      // join 后服务器会返回 joined，客户端自动重建 peer connections
    } else {
      // ---- 5. 不重连 WS：重建语音连接 ----
      setStep(mediaMode === 'sfu' ? '重建 SFU 语音连接…' : '重建语音连接…');
      if (mediaMode === 'sfu' && window.SkySfu) {
        // SFU 快速刷新：用重新获取的麦克风流重建 LiveKit 连接（屏幕/摄像头等共享连接仍按原逻辑重建）
        try {
          await SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted });
        } catch(e) {}
      } else {
        var peerIds = [];
        peersData.forEach(function(data, peerId) {
          peerIds.push(peerId);
        });
        // 串行创建 offer，避免并发冲突
        // 对所有 peer 创建 offer（不限 ID 大小），因为本地 PC 已全部关闭，
        // 需要主动发起 offer 让远端也重建 PC（handleOffer → createPC 会清理旧 PC）
        for (var i = 0; i < peerIds.length; i++) {
          try {
            await createOffer(peerIds[i]);
          } catch(e) {}
          await new Promise(function(r) { setTimeout(r, 50); });
        }
      }

      // 正在共享本地视频/本地音乐时，软刷新后重建推流连接（上面已把 PC 全部关闭）
      if (typeof isLocalVideoSharing !== 'undefined' && isLocalVideoSharing && typeof localVideoStream !== 'undefined' && localVideoStream) {
        peersData.forEach(function(_, pid) {
          if (pid !== myId) { try { createLocalVideoOffer(pid); } catch(e) {} }
        });
      }
      if (typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing && typeof localMusicStream !== 'undefined' && localMusicStream) {
        peersData.forEach(function(_, pid) {
          if (pid !== myId) { try { createLocalMusicOffer(pid); } catch(e) {} }
        });
      }
    }

    // ---- 6. 重新渲染 UI ----
    setStep('刷新界面…');
    renderSeats();
    renderControlsBar();

    // ---- 7. 重新初始化模块 ----
    setStep('初始化模块…');
    if (window.SoundManager) {
      try { SoundManager.init(); } catch(e) {}
    }
    if (window.TTS && window.TTS.init) {
      try { TTS.init(); } catch(e) {}
    }

    // 重新启动字幕（遵循偏好设置）
    if (window.Subtitle && window.Subtitle.supported !== false) {
      Subtitle._started = false;
      var wantSubtitle = window.RoomPrefs ? RoomPrefs.get('subtitle') : true;
      if (wantSubtitle && !isMuted) {
        try { Subtitle.start(nickname, myId); } catch(e) {}
        Subtitle._started = true;
      }
    }

    // 应用偏好设置
    if (window.RoomPrefs) {
      try { RoomPrefs.applyAll({ withSubtitle: false }); } catch(e) {}
    }

    // 重新初始化背景音乐
    if (window.RoomBgm) {
      try { RoomBgm.init(); } catch(e) {}
    }

    // 重新检测 TURN 服务器
    if (typeof checkTURNInBackground === 'function') {
      try { checkTURNInBackground(true); } catch(e) {}
    }

    // ---- 8. 完成 ----
    setStep('完成');
    await new Promise(function(r) { setTimeout(r, 300); });

    // 移除遮罩
    overlay.style.transition = 'opacity 0.3s ease';
    overlay.style.opacity = '0';
    setTimeout(function() {
      overlay.remove();
      styleAnim.remove();
    }, 300);

    if (window.SkyToast) SkyToast.success('房间已刷新，功能已恢复');

  } catch (err) {
    console.error('[软刷新] 失败:', err);

    // 移除遮罩
    overlay.remove();
    styleAnim.remove();

    if (window.SkyToast) {
      SkyToast.show('刷新遇到问题，尝试深度重连？', 'warning');
    }
    // 自动尝试深度重连
    setTimeout(function() {
      window._isSoftRefreshing = false;
      softRefreshRoom({ reconnectWS: true });
    }, 1500);
    return;
  }

  window._isSoftRefreshing = false;
}

// 显示软刷新选择对话框
function showSoftRefreshDialog() {
  // 自定义三按钮对话框
  var overlay = document.createElement('div');
  overlay.className = 'sky-dialog-overlay';

  var box = document.createElement('div');
  box.className = 'sky-dialog-box';
  box.innerHTML =
    '<div class="sky-dialog-title">🔄 刷新房间</div>' +
    '<div class="sky-dialog-msg" style="white-space:pre-line;">遇到功能异常？选择刷新方式：\n\n<strong style="color:#00e5ff;">快速刷新</strong>：重建语音连接并刷新界面，其他用户无感知（推荐）\n\n<strong style="color:#fbbf24;">深度重连</strong>：重新连接服务器，其他用户会看到你短暂离开后重新加入</div>' +
    '<div class="sky-dialog-btns" style="flex-wrap:wrap;">' +
      '<button class="sky-dialog-btn sky-dialog-btn-cancel" id="srCancel">取消</button>' +
      '<button class="sky-dialog-btn" id="srDeep" style="background:linear-gradient(135deg,rgba(251,191,36,0.8),rgba(245,158,11,0.8));color:#fff;">深度重连</button>' +
      '<button class="sky-dialog-btn sky-dialog-btn-ok" id="srQuick">快速刷新</button>' +
    '</div>';

  overlay.appendChild(box);
  document.body.appendChild(overlay);
  requestAnimationFrame(function() { overlay.classList.add('show'); });

  var resolved = false;
  function close(result) {
    if (resolved) return;
    resolved = true;
    overlay.classList.remove('show');
    setTimeout(function() { overlay.remove(); }, 200);
    if (result === 'quick') softRefreshRoom({ reconnectWS: false });
    else if (result === 'deep') softRefreshRoom({ reconnectWS: true });
  }

  document.getElementById('srQuick').onclick = function() { close('quick'); };
  document.getElementById('srDeep').onclick = function() { close('deep'); };
  document.getElementById('srCancel').onclick = function() { close('cancel'); };
  // 弹窗仅通过按钮关闭，不再支持点击遮罩关闭

  // ESC 关闭
  var escHandler = function(e) {
    if (e.key === 'Escape') {
      document.removeEventListener('keydown', escHandler);
      close('cancel');
    }
  };
  document.addEventListener('keydown', escHandler);
}

// 键盘快捷键：Ctrl+Shift+R → 快速刷新
document.addEventListener('keydown', function(e) {
  if (e.ctrlKey && e.shiftKey && (e.key === 'R' || e.key === 'r')) {
    e.preventDefault();
    e.stopPropagation();
    showSoftRefreshDialog();
  }
});

init();

