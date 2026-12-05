// live-room.js — 直播间（桌面布局模板）核心逻辑
// 说明：
//   - 与「语音厅（纯语音）」相反：保留视频能力（摄像头 / 屏幕共享 / 大屏观看）。
//   - 权限模型：只有房主能推流（麦克风 + 摄像头/屏幕），其他人是观众——只能听、只能看，
//     不能发言、不能开摄像头、不能共享屏幕。
//   - 布局：左上角房间名 / 中间大屏幕 / 下方展开的礼物面板 / 右侧上半用户列表、下半聊天区。
//   - 复用站点既有独立模块：icons / sky-dialog / emoji-picker / chat-toolbar / audio-device /
//     voice-effects / effects-player / connection-monitor / subtitle / currency-system / room-fund /
//     preferences / sound-manager / room-upgrade / room-expire / room-friends / avatar-frame /
//     room-info / candle-rain / room-bgm。

/* ==================== 全局状态（与 room.js 保持同名，供各模块裸引用） ==================== */
let maxPeers = 6;
let ws = null;
let myId = null;
let roomId = null;
let nickname = '';
let isMuted = false;
let localStream = null;
let clientPublicIP = '';
let roomPingTimer = null;
let myUserId = null;
let myLevel = 1;              // 我的经验等级（用于用户列表 LV 徽章）

const WS_URL = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`;

const ICE_SERVERS = [
  { urls: 'stun:lydn.qzz.io:3478' },
  { urls: 'turn:lydn.qzz.io:3478', username: '1111', credential: '1111' },
  { urls: 'turn:lydn.qzz.io:3478?transport=tcp', username: '1111', credential: '1111' }
];

const pcs = new Map();
const peersData = new Map();
window.pcs = pcs;
window.peersData = peersData;

/* 直播间视频状态（仅房主推流） */
let liveStream = null;        // 房主本地预览流（摄像头 / 屏幕）
let liveMode = '';            // '' | 'camera' | 'screen'
let liveVideoTrack = null;    // 当前发布的视频轨

var vipLevelColorMap = {};
var vipLevelNameMap = {};
window.vipLevelColorMap = vipLevelColorMap;

window.myEquippedEffects = {};
window.roomInfo = {};
window.roomMediaLock = null;
window.seats = [];

const LOBBY_URL = 'https://lydn.qzz.io:72/sky/';

/* ==================== 工具函数 ==================== */
function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
function generateId() {
  return 'sky-' + Math.random().toString(36).slice(2, 9);
}
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML;
}
function getToken() { return localStorage.getItem('skyToken') || ''; }

let pendingRejoin = false; // 修改昵称 / 输入房间密码后需要重新进房

let _loadingHidden = false;
function hideLoading(immediate) {
  if (_loadingHidden) return;
  _loadingHidden = true;
  // 交给共享加载模块淡出（尊重最短展示时间，immediate=true 立即淡出）
  if (window.SkyLoading && window.SkyLoading.hide) { window.SkyLoading.hide(immediate === true); return; }
  const el = document.getElementById('vrLoading');
  if (!el) return;
  el.classList.add('hide');
  setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 500);
}

let _tipTimer = null;
function showWarning(title, subtitle, duration, type) {
  try {
    let tip = document.getElementById('vrTip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'vrTip';
      tip.className = 'vr-tip';
      document.body.appendChild(tip);
    }
    const text = title ? (title + (subtitle ? '：' + subtitle : '')) : (subtitle || '');
    tip.textContent = text;
    tip.style.display = 'block';
    tip.style.color = type === 'error' ? '#fca5a5' : (type === 'warning' ? '#fcd34d' : '#fff');
    if (_tipTimer) clearTimeout(_tipTimer);
    _tipTimer = setTimeout(() => { tip.style.display = 'none'; }, duration || 3000);
  } catch (e) { /* ignore */ }
}

function handleAvatarError(imgEl, iconName, size) {
  if (!imgEl) return;
  const avatarId = imgEl.getAttribute('data-avatar-id');
  const level = parseInt(imgEl.getAttribute('data-avatar-level') || '1', 10);
  if (avatarId && level < 10) {
    imgEl.setAttribute('data-avatar-level', String(level + 1));
    imgEl.src = '/sky/server/face/' + (level + 1) + '/' + avatarId + '.bmp';
    return;
  }
  const parent = imgEl.parentNode;
  if (parent) {
    parent.innerHTML = (typeof icon === 'function') ? icon(iconName || 'star', { size: size || 22 }) : '';
  }
}

/* ==================== 头像 / 消费等级配置 ==================== */
var avatarLevelMap = {};
function loadAvatarConfig() {
  const token = getToken();
  fetch((window.API_BASE || '/sky/api') + '/avatars/config', {
    headers: token ? { Authorization: 'Bearer ' + token } : {}
  })
    .then(r => r.json())
    .then(res => {
      if (res.code === 200 && res.data && res.data.avatarLevelMap) {
        avatarLevelMap = res.data.avatarLevelMap || {};
      }
    })
    .catch(() => {});
}
window.getAvatarUrl = function (avatarId) {
  if (!avatarId) return '';
  var level = avatarLevelMap[avatarId];
  if (level === undefined || level === null) level = 1;
  return '/sky/server/face/' + level + '/' + avatarId + '.bmp';
};

function loadVipLevelConfigs() {
  const token = getToken();
  fetch((window.API_BASE || '/sky/api') + '/vip/levels', {
    headers: token ? { Authorization: 'Bearer ' + token } : {}
  })
    .then(r => r.json())
    .then(res => {
      if (res.code === 200 && Array.isArray(res.data)) {
        res.data.forEach(level => {
          if (level.is_active !== false) {
            vipLevelColorMap[level.level] = level.color || '#94a3b8';
            vipLevelNameMap[level.level] = level.name || '普通玩家';
          }
        });
        if (typeof renderSeats === 'function') renderSeats();
      }
    })
    .catch(() => {});
}

// 我的经验等级（用户列表中自己的 LV 徽章）
function loadMyLevel() {
  const token = getToken();
  if (!token) return;
  fetch((window.API_BASE || '/sky/api') + '/user/level', {
    headers: { Authorization: 'Bearer ' + token }
  })
    .then(r => r.json())
    .then(res => {
      if (res.code === 200 && res.data && res.data.level) {
        myLevel = parseInt(res.data.level, 10) || 1;
        window.myLevel = myLevel;
        if (typeof renderSeats === 'function') renderSeats();
      }
    })
    .catch(() => {});
}

/* ==================== 付费入口（复用房间基金 / 个人蜡烛） ==================== */
window.FeaturePricing = {
  _fallback: { music_order: 1, local_music: 5, gift: 0 },
  async _fetchAllPrices() {
    try {
      const r = await fetch('/sky/api/feature/pricing');
      const d = await r.json();
      if (d.code === 200 && d.data) {
        const map = {};
        d.data.forEach(item => { map[item.feature_key] = item.price; });
        return map;
      }
      return Object.assign({}, this._fallback);
    } catch (e) {
      return Object.assign({}, this._fallback);
    }
  },
  async _fetchPrice(featureKey) {
    const all = await this._fetchAllPrices();
    return all[featureKey] !== undefined ? all[featureKey] : (this._fallback[featureKey] || 0);
  },
  async requestFeature(featureKey, featureLabel) {
    if (window.RoomFund && typeof window.RoomFund.requestFeature === 'function') {
      return await window.RoomFund.requestFeature(featureKey, featureLabel);
    }
    return true;
  },
  async updatePriceTags() { this._updateCandleDisplay(); },
  _updateCandleDisplay() {},
  startCandleRefresh() {}
};

/* ==================== 音频检测（说话波纹） ==================== */
const audioDetectorManager = {
  ctx: null,
  detectors: new Map(),
  getContext() {
    if (!this.ctx) {
      try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; }
    }
    return this.ctx;
  },
  addDetector(stream, peerId) {
    this.removeDetector(peerId);
    const ctx = this.getContext();
    if (!ctx || !stream) return;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const intervalId = setInterval(() => {
        try {
          analyser.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
          const waves = document.getElementById('waves-' + peerId);
          if (waves) waves.classList.toggle('active', (sum / dataArray.length) > 10);
        } catch (e) {
          clearInterval(intervalId);
        }
      }, 100);
      this.detectors.set(peerId, { source, analyser, intervalId });
    } catch (e) { /* ignore */ }
  },
  removeDetector(peerId) {
    const d = this.detectors.get(peerId);
    if (d) {
      clearInterval(d.intervalId);
      try { d.source.disconnect(); } catch (e) {}
      this.detectors.delete(peerId);
    }
  },
  destroy() {
    this.detectors.forEach((_, pid) => this.removeDetector(pid));
    if (this.ctx) { try { this.ctx.close(); } catch (e) {} this.ctx = null; }
  }
};
window.audioDetectorManager = audioDetectorManager;

/* ==================== 麦克风 ==================== */
async function acquireMicrophone(retry) {
  const constraints = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 48000
    },
    video: false
  };
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    return stream;
  } catch (e) {
    if (!retry) return acquireMicrophone(true);
    showWarning('无法获取麦克风', '请检查浏览器麦克风权限', 5000, 'error');
    return null;
  }
}

function setMutedState(v) {
  isMuted = !!v;
  window.isMuted = isMuted; // subtitle.js 等模块读取 window.isMuted
}

function toggleMute() {
  if (!isRoomOwner()) {
    showWarning('仅房主可发言', '直播厅里观众只能听，不能说话', 3000, 'warning');
    return;
  }
  if (!localStream) acquireOwnerMedia();
  setMutedState(!isMuted);
  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  }
  if (window.Subtitle && Subtitle.enabled) {
    if (isMuted) Subtitle.pause('麦克风静音');
    else Subtitle.resume('麦克风开启');
  }
  send({ type: 'mute', isMuted: isMuted });
  renderSeats();
  renderControlsBar();
}

/* ==================== 语音变声 ==================== */
window.applyVoiceEffect = function (effectId) {
  if (window.voiceEffects) {
    if (localStream && localStream.getAudioTracks().length > 0) {
      voiceEffects.processStream(localStream).then(function (processed) {
        if (processed) {
          voiceEffects.applyEffect(effectId);
          const newTrack = processed.getAudioTracks()[0];
          if (newTrack) {
            pcs.forEach(function (pc) {
              const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
              if (sender) sender.replaceTrack(newTrack).catch(function () {});
            });
          }
        }
        renderAudioSheet();
      }).catch(function () { renderAudioSheet(); });
    } else {
      voiceEffects.applyEffect(effectId);
      renderAudioSheet();
    }
  } else {
    renderAudioSheet();
  }
};

/* ==================== WebRTC（纯语音） ==================== */
function setupAudioDetection(stream, peerId) {
  audioDetectorManager.addDetector(stream, peerId);
}

function createPC(targetId) {
  const existing = pcs.get(targetId);
  if (existing) { try { existing.close(); } catch (e) {} }
  document.querySelectorAll('audio[data-peer="' + targetId + '"]').forEach(el => el.remove());
  audioDetectorManager.removeDetector(targetId);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  if (typeof monitorICEConnection === 'function') monitorICEConnection(pc, 'video-' + targetId, targetId);
  // 直播间只有房主推流：房主推送麦克风音频，并预留 sendonly 视频通道
  // （之后切摄像头/屏幕只需 replaceTrack 换轨，无需重新协商）
  if (isRoomOwner()) {
    if (localStream) localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
    try {
      const vt = pc.addTransceiver('video', { direction: 'sendonly' });
      videoSenders.set(targetId, vt.sender);
      // 房主直播中：新建连接时直接挂上当前视频轨（覆盖新观众加入 / 观众刷新房间的场景）
      if (liveMode && liveVideoTrack) { try { vt.sender.replaceTrack(liveVideoTrack); } catch (e) {} }
    } catch (e) { /* ignore */ }
  }

  pc.onicecandidate = e => {
    if (e.candidate) {
      send({ type: 'ice_candidate', to: targetId, candidate: e.candidate, mediaType: 'audio' });
    } else if (typeof detectConnectionTypeForPeer === 'function') {
      setTimeout(() => detectConnectionTypeForPeer(pc, targetId), 1000);
    }
  };
  // 远端音视频统一交给大屏播放（直播间没有独立麦位）
  pc.ontrack = e => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    attachLiveTrack(e.track, stream);
    if (e.track && e.track.kind === 'audio') setupAudioDetection(stream, targetId);
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed' && peersData.has(targetId) && ws && ws.readyState === WebSocket.OPEN) {
      setTimeout(() => { if (peersData.has(targetId)) createOffer(targetId); }, 2000);
    }
  };
  pcs.set(targetId, pc);
  return pc;
}

// 直播间：只有房主推流，观众不发起协商（否则双方反复协商）
async function createOffer(targetId) {
  if (!isRoomOwner()) return;
  const pc = createPC(targetId);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'offer', to: targetId, sdp: offer.sdp, mediaType: 'video' });
  } catch (e) { /* ignore */ }
}

async function handleOffer(msg) {
  const pc = createPC(msg.from);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: msg.sdp }));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'answer', to: msg.from, sdp: answer.sdp, mediaType: 'video' });
  } catch (e) { /* ignore */ }
}

async function handleAnswer(msg) {
  const pc = pcs.get(msg.from);
  if (!pc) return;
  try { await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp })); } catch (e) {}
}

async function handleIceCandidate(msg) {
  const pc = pcs.get(msg.from);
  if (!pc || !msg.candidate) return;
  try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch (e) {}
}

// 供其他模块从统一入口回调音频协商
window.vrHandleAudioOffer = handleOffer;

function cleanupPeer(peerId) {
  const pc = pcs.get(peerId);
  if (pc) { try { pc.close(); } catch (e) {} pcs.delete(peerId); }
  videoSenders.delete(peerId);
  document.querySelectorAll('audio[data-peer="' + peerId + '"]').forEach(el => el.remove());
  audioDetectorManager.removeDetector(peerId);
}

/* ==================== 直播间：推流 / 收流（仅房主） ==================== */
const videoSenders = new Map();          // peerId -> 房主预留的视频 sender
let remoteLiveStream = null;             // 观众端收到的直播流
let remoteLiveState = { camera: false, screen: false };

function isRoomOwner() {
  return !!(window.roomInfo && window.roomInfo.isOwner);
}

// 房主采集麦克风（观众不申请麦克风权限，做到「只能听不能说」）
async function acquireOwnerMedia() {
  if (localStream) return localStream;
  const stream = await acquireMicrophone();
  if (!stream) return null;
  stream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  localStream = stream;
  window.localStream = localStream;
  window.isMuted = isMuted;
  if (window.voiceEffects) {
    try {
      const processed = await voiceEffects.processStream(localStream);
      if (processed) {
        localStream.getAudioTracks().forEach(t => localStream.removeTrack(t));
        processed.getAudioTracks().forEach(t => localStream.addTrack(t));
      }
    } catch (e) { /* ignore */ }
  }
  setupAudioDetection(localStream, myId || 'me');
  if (typeof enumerateAudioDevices === 'function') enumerateAudioDevices();
  return localStream;
}

// 开播后按视频真实宽高比收缩大屏宽度（居中显示），消除画面两侧黑边；未开播/移动端占满全宽
let liveFitRaf = 0;
function fitLiveScreen() {
  if (liveFitRaf) cancelAnimationFrame(liveFitRaf);
  liveFitRaf = requestAnimationFrame(() => {
    liveFitRaf = 0;
    const box = document.getElementById('lrScreen');
    const video = document.getElementById('lrScreenVideo');
    if (!box || !video) return;
    // 移动端竖屏布局、未开播或视频尺寸未知：大屏恢复全宽
    if (window.innerWidth <= 900 || !box.classList.contains('is-live') || !video.videoWidth) {
      box.style.width = '';
      return;
    }
    // 可用宽度取父容器（is-live 下 align-self:center，自身不再拉伸全宽）；
    // 高度由纵向 flex 分配决定，与宽度无关
    box.style.width = '';
    const cs = getComputedStyle(box);
    const availW = box.parentElement.clientWidth - parseFloat(cs.marginLeft || 0) - parseFloat(cs.marginRight || 0);
    const h = box.clientHeight;
    if (!availW || !h) return;
    const ratio = video.videoWidth / video.videoHeight;
    box.style.width = Math.min(availW, Math.round(h * ratio)) + 'px';
  });
}

// 观众端：把远端音视频轨汇总到一个流，交给大屏播放
function attachLiveTrack(track, stream) {
  if (!track) return;
  if (!remoteLiveStream) remoteLiveStream = new MediaStream();
  if (!remoteLiveStream.getTracks().some(t => t.id === track.id)) remoteLiveStream.addTrack(track);
  track.addEventListener('ended', () => { try { remoteLiveStream.removeTrack(track); } catch (e) {} });
  const video = document.getElementById('lrScreenVideo');
  if (video && video.srcObject !== remoteLiveStream) {
    video.srcObject = remoteLiveStream;
    video.muted = false;
    video.volume = 1;
    video.play().catch(() => {});
  }
  const box = document.getElementById('lrScreen');
  if (box) box.classList.add('is-live');
  // 兜底：观众收到视频轨但状态消息丢失时，仍按房主记录把 UI 翻成直播中
  if (!isRoomOwner() && track && track.kind === 'video' && !remoteLiveState.camera && !remoteLiveState.screen) {
    let screen = false;
    peersData.forEach(d => { if (d.isOwner && d.hasScreen) screen = true; });
    remoteLiveState = { camera: !screen, screen: screen };
  }
  updateLiveStateUI();
  fitLiveScreen();
}

function clearRemoteLive() {
  remoteLiveState = { camera: false, screen: false };
  if (remoteLiveStream) {
    remoteLiveStream.getTracks().forEach(t => { try { remoteLiveStream.removeTrack(t); } catch (e) {} });
  }
  const video = document.getElementById('lrScreenVideo');
  if (video) { try { video.srcObject = null; } catch (e) {} }
  if (!isRoomOwner()) {
    const box = document.getElementById('lrScreen');
    if (box) box.classList.remove('is-live');
  }
  updateLiveStateUI();
  fitLiveScreen();
}

// 房主：发布视频轨（已建好的连接直接换轨，无需重新协商）
function publishVideoTrack(track, mode) {
  liveMode = mode;
  liveVideoTrack = track;
  if (!liveStream) liveStream = new MediaStream();
  liveStream.getVideoTracks().forEach(t => { try { liveStream.removeTrack(t); } catch (e) {} });
  liveStream.addTrack(track);
  const video = document.getElementById('lrScreenVideo');
  if (video) { video.srcObject = liveStream; video.muted = true; video.play().catch(() => {}); }
  const box = document.getElementById('lrScreen');
  if (box) box.classList.add('is-live');
  videoSenders.forEach(sender => { try { sender.replaceTrack(track); } catch (e) {} });
  // 让服务端与其他观众知道当前直播形态
  send({ type: mode === 'screen' ? 'screen_share' : 'camera_share', enabled: true });
  renderPeerList();
  updateLiveStateUI();
  fitLiveScreen();
}

async function toggleLiveCamera() {
  if (!isRoomOwner()) {
    showWarning('仅房主可开播', '直播厅里观众只能听和看，不能开摄像头', 3000, 'warning');
    return;
  }
  if (liveMode === 'camera') { stopLiveVideo(); return; }
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    const track = s.getVideoTracks()[0];
    if (!track) { showWarning('无法打开摄像头', '未获取到视频轨道', 3000, 'error'); return; }
    stopLiveVideo(true); // 切换形态：先停旧轨，不广播停播
    publishVideoTrack(track, 'camera');
  } catch (e) {
    showWarning('无法打开摄像头', '请检查浏览器摄像头权限', 3000, 'error');
  }
}

async function toggleLiveScreen() {
  if (!isRoomOwner()) {
    showWarning('仅房主可开播', '直播厅里观众只能听和看，不能共享屏幕', 3000, 'warning');
    return;
  }
  if (liveMode === 'screen') { stopLiveVideo(); return; }
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const track = s.getVideoTracks()[0];
    if (!track) return;
    track.addEventListener('ended', () => stopLiveVideo());
    stopLiveVideo(true);
    publishVideoTrack(track, 'screen');
  } catch (e) { /* 用户取消 */ }
}

// silent=true 表示切换形态，只停轨、不广播「停播」
function stopLiveVideo(silent) {
  const prevMode = liveMode;
  if (liveVideoTrack) { try { liveVideoTrack.stop(); } catch (e) {} }
  liveVideoTrack = null;
  if (liveStream) liveStream.getVideoTracks().forEach(t => { try { liveStream.removeTrack(t); } catch (e) {} });
  videoSenders.forEach(sender => { try { sender.replaceTrack(null); } catch (e) {} });
  liveMode = '';
  if (!silent && prevMode) {
    send({ type: prevMode === 'screen' ? 'screen_share' : 'camera_share', enabled: false });
  }
  const video = document.getElementById('lrScreenVideo');
  if (video) { try { video.srcObject = null; } catch (e) {} }
  const box = document.getElementById('lrScreen');
  if (box) box.classList.remove('is-live');
  renderPeerList();
  updateLiveStateUI();
  fitLiveScreen();
}

function updateLiveStateUI() {
  const owner = isRoomOwner();
  const mode = owner ? liveMode : (remoteLiveState.screen ? 'screen' : (remoteLiveState.camera ? 'camera' : ''));
  const liveNow = !!mode;
  const stateEl = document.getElementById('lrLiveState');
  if (stateEl) {
    stateEl.textContent = liveNow ? (mode === 'screen' ? '🖥 屏幕共享中' : '🔴 直播中') : (owner ? '未开播' : '主播未开播');
    stateEl.classList.toggle('live', liveNow);
  }
  const badge = document.getElementById('lrLiveBadge');
  if (badge) {
    badge.classList.toggle('show', liveNow);
    const bt = document.getElementById('lrLiveBadgeText');
    if (bt) bt.textContent = mode === 'screen' ? '屏幕共享中' : '直播中';
  }
  // 控制按钮状态（房主可操作，观众置灰）
  const camBtn = document.getElementById('lrCamBtn');
  if (camBtn) {
    camBtn.classList.toggle('locked', !owner);
    camBtn.classList.toggle('off', liveMode !== 'camera');
    const l = document.getElementById('lrCamLabel');
    if (l) l.textContent = liveMode === 'camera' ? '关闭摄像头' : '摄像头';
  }
  const scrBtn = document.getElementById('lrScreenBtn');
  if (scrBtn) {
    scrBtn.classList.toggle('locked', !owner);
    scrBtn.classList.toggle('off', liveMode !== 'screen');
    const l2 = document.getElementById('lrScreenLabel');
    if (l2) l2.textContent = liveMode === 'screen' ? '停止共享' : '屏幕共享';
  }
  const text = document.getElementById('lrScreenEmptyText');
  if (text) text.textContent = owner ? '你还没有开播' : '主播还未开播';
  const tip = document.getElementById('lrScreenEmptyTip');
  if (tip) {
    tip.textContent = owner ? '点击下方「摄像头」或「屏幕共享」开始直播' : '房主开播后画面会显示在这里 · 观众只能听不能说';
  }
}

// 观众端：根据房主（唯一推流者）的 hasCamera / hasScreen 重算直播状态。
// 用于晚进房 / 刷新页面后——服务端 joined 已携带房主正在直播的字段，但此前前端未使用，
// 导致观众虽能收到画面却一直显示「主播未开播」。
function syncRemoteLiveStateFromPeers() {
  if (isRoomOwner()) return;
  let camera = false, screen = false;
  peersData.forEach(d => {
    if (d.isOwner) {
      if (d.hasCamera) camera = true;
      if (d.hasScreen) screen = true;
    }
  });
  remoteLiveState = { camera: camera, screen: screen };
  updateLiveStateUI();
  fitLiveScreen();
}

/* ==================== 用户列表渲染 ==================== */
// 经验等级徽章（与其他页面的 .chat-badge-level 样式一致）
function getLevelBadge(seat) {
  const lv = parseInt(seat && seat.level, 10);
  return '<span class="chat-badge chat-badge-level">LV' + (lv > 0 ? lv : 1) + '</span>';
}
function getRoleBadge(seat) {
  if (seat.isOwner) return '<span class="st-badge st-crown">' + icon('crown', { size: 8 }) + '房主</span>';
  if (seat.isAdmin) return '<span class="st-badge st-admin">' + icon('shield', { size: 8 }) + '管理</span>';
  return '';
}
function getVipBadge(seat) {
  if (!seat.vipTitle) return '';
  const color = vipLevelColorMap[seat.vipLevel] || '#94a3b8';
  return '<span class="st-badge" style="background:' + color + ';">' + escapeHtml(seat.vipTitle) + '</span>';
}
function getRestrictBadges(seat) {
  let html = '';
  if (seat.noMusic) html += '<span class="st-badge st-restrict">禁歌</span>';
  if (seat.isChatMuted) html += '<span class="st-badge st-restrict">禁言</span>';
  return html;
}

/* ==================== 用户列表（替代麦位） ==================== */
function renderPeerList() {
  const container = document.getElementById('userListContainer');
  if (!container) return;

  const info = window.roomInfo || {};
  const list = [{
    id: myId || 'me',
    userId: myUserId,
    nickname: nickname,
    isMe: true,
    isOwner: !!info.isOwner,
    isAdmin: !!info.isAdmin,
    isChatMuted: !!info.isChatMuted,
    noMusic: !!info.noMusic,
    level: info.level || myLevel || 1,
    vipLevel: info.vipLevel || 0,
    vipTitle: info.vipTitle || '',
    equippedEffects: window.myEquippedEffects || {},
    isMuted: isMuted,
    hasCamera: liveMode === 'camera',
    hasScreen: liveMode === 'screen'
  }];

  peersData.forEach((data, peerId) => {
    list.push({
      id: peerId,
      userId: data.userId,
      nickname: data.nickname,
      avatar: data.avatar || '',
      isMe: false,
      isOwner: data.isOwner || false,
      isAdmin: data.isAdmin || false,
      isChatMuted: data.isChatMuted || false,
      noMusic: data.noMusic || false,
      level: data.level || 1,
      vipLevel: data.vipLevel || 0,
      vipTitle: data.vipTitle || '',
      equippedEffects: data.equippedEffects || {},
      isMuted: data.isMuted,
      hasCamera: !!data.hasCamera,
      hasScreen: !!data.hasScreen
    });
  });

  // 房主置顶，其次是自己
  list.sort((a, b) => (b.isOwner ? 1 : 0) - (a.isOwner ? 1 : 0) || (a.isMe ? -1 : 1));
  window.seats = list;
  window.peerList = list;

  container.innerHTML = list.map(item => {
    const myAvatar = localStorage.getItem('skyAvatar') || '';
    const avatarId = item.isMe ? myAvatar : (item.avatar || '');
    const frameKey = (item.isMe
      ? ((window.myEquippedEffects && window.myEquippedEffects.avatar_frame) || (window.AvatarFrame && AvatarFrame.getMyFrameKey()) || null)
      : (item.equippedEffects && item.equippedEffects.avatar_frame)) || null;

    let avatarHTML = avatarId
      ? '<img src="' + window.getAvatarUrl(avatarId) + '" data-avatar-id="' + avatarId + '" onerror="handleAvatarError(this,\'star\',22)">'
      : icon('star', { size: 22 });
    if (window.AvatarFrame && frameKey) avatarHTML = AvatarFrame.wrap(avatarHTML, frameKey);

    const connBadge = item.isMe
      ? (typeof getMyConnectionBadgeHTML === 'function' ? getMyConnectionBadgeHTML() : '')
      : (typeof getConnectionBadgeHTML === 'function' ? getConnectionBadgeHTML(item.id) : '');

    const liveFlags = item.isOwner
      ? ((item.hasCamera ? '<span class="lr-flag-on" title="摄像头直播中">' + icon('camera', { size: 13 }) + '</span>' : '')
         + (item.hasScreen ? '<span class="lr-flag-on" title="屏幕共享中">' + icon('monitor', { size: 13 }) + '</span>' : '')
         + (item.isMuted ? icon('micOff', { size: 13 }) : icon('mic', { size: 13 })))
      : (item.isChatMuted ? '<span title="已禁言">' + icon('micOff', { size: 13 }) + '</span>' : '');

    return '<div class="lr-user-item' + (item.isMe ? ' is-me' : '') + (item.isOwner ? ' is-anchor' : '') + '"' +
      ' id="user-' + item.id + '" data-peer-id="' + item.id + '" data-user-id="' + (item.userId || '') + '">' +
      '<div class="lr-user-avatar">' + avatarHTML + '</div>' +
      '<div class="lr-user-main">' +
        '<div class="lr-user-name">' +
          escapeHtml(item.nickname || '光之子') +
          (item.isMe ? '<span class="vr-self-tag"> (我)</span>' : '') +
        '</div>' +
        '<div class="lr-user-badges">' +
          getLevelBadge(item) +
          getRoleBadge(item) +
          getVipBadge(item) +
          getRestrictBadges(item) +
          connBadge +
        '</div>' +
      '</div>' +
      '<div class="lr-user-flags">' + liveFlags + '</div>' +
    '</div>';
  }).join('');

  // 点击用户：左键他人 → 用户操作面板；左键自己无操作（声音控制走控制条按钮）
  // 右键（含自己/他人）→ 复用 room 页的用户右键菜单
  if (!container._lrBound) {
    container._lrBound = true;
    container.addEventListener('click', e => {
      const itemEl = e.target.closest('.lr-user-item');
      if (!itemEl) return;
      const peerId = itemEl.getAttribute('data-peer-id');
      if (peerId === myId) return;
      openUserSheet(peerId);
    });
    container.addEventListener('contextmenu', e => {
      const itemEl = e.target.closest('.lr-user-item');
      if (!itemEl) return;
      const peerId = itemEl.getAttribute('data-peer-id');
      showUserContextMenu(e, peerId, peerId === myId);
    });
  }

  const countEl = document.getElementById('lrUserCount');
  if (countEl) countEl.textContent = String(list.length);

  updatePeerCount();
  renderControlsBar();
  updateLiveStateUI();
}

// 兼容原麦位渲染入口（joined / peer_joined / peer_left 等处调用）
function renderSeats() { renderPeerList(); }

function updatePeerCount() {
  const countEl = document.getElementById('peerCount');
  if (countEl) countEl.textContent = String(1 + peersData.size);
  const maxEl = document.getElementById('maxPeerCount');
  if (maxEl) maxEl.textContent = String(maxPeers);
}

function renderControlsBar() {
  const owner = isRoomOwner();
  const micBtn = document.getElementById('vrMicBtn');
  if (micBtn) {
    micBtn.classList.toggle('locked', !owner);
    micBtn.title = owner ? '麦克风' : '仅房主可以发言';
    micBtn.classList.toggle('off', isMuted || !owner);
    const iconEl = micBtn.querySelector('.sky-icon');
    if (iconEl) iconEl.innerHTML = icon((isMuted || !owner) ? 'micOff' : 'mic', { size: 22 });
    const label = document.getElementById('vrMicLabel');
    if (label) label.textContent = !owner ? '仅房主' : (isMuted ? '已静音' : '麦克风');
  }
  // 声音控制仅房主可用（观众只能听不能说，无需麦克风 / 变声设置）
  const audioBtn = document.getElementById('lrAudioBtn');
  if (audioBtn) {
    audioBtn.classList.toggle('locked', !owner);
    audioBtn.title = owner ? '声音控制' : '仅房主可以使用声音控制';
  }
  const muteLabel = document.getElementById('vrAudioMuteLabel');
  if (muteLabel) muteLabel.textContent = isMuted ? '取消静音' : '静音';
  const muteIcon = document.querySelector('#vrAudioMuteItem .sky-icon');
  if (muteIcon) muteIcon.innerHTML = icon(isMuted ? 'micOff' : 'mic', { size: 18 });
  const info = window.roomInfo || {};
  const manageEntry = document.getElementById('vrManageEntry');
  if (manageEntry) manageEntry.style.display = (info.isOwner || info.isAdmin) ? 'flex' : 'none';
}

/* ==================== 声音控制抽屉 ==================== */
function toggleAudioPopup() {
  // 非房主（观众）禁用声音控制
  if (!isRoomOwner()) {
    if (window.SkyToast && SkyToast.error) SkyToast.error('仅房主可以使用声音控制');
    return;
  }
  const sheet = document.getElementById('vrAudioSheet');
  if (!sheet) return;
  const willOpen = !sheet.classList.contains('active');
  sheet.classList.toggle('active', willOpen);
  if (willOpen) renderAudioSheet();
}

function renderAudioSheet() {
  const micList = document.getElementById('vrMicList');
  if (micList) {
    const devices = window.audioDevices || [];
    if (!devices.length) {
      micList.innerHTML = '<div class="vr-empty">正在检测麦克风...</div>';
    } else {
      micList.innerHTML = devices.map(d => {
        const selected = d.deviceId === window.selectedAudioDeviceId;
        return '<div class="vr-list-item' + (selected ? ' active' : '') + '" data-device="' + escapeHtml(d.deviceId) + '">' +
          icon('mic', { size: 18 }) +
          '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
          escapeHtml(d.label || ('麦克风 ' + (devices.indexOf(d) + 1))) + '</span>' +
          (selected ? '<span class="vr-item-sub">✓</span>' : '') +
        '</div>';
      }).join('');
      micList.querySelectorAll('[data-device]').forEach(el => {
        el.addEventListener('click', () => switchAudioDevice(el.getAttribute('data-device')));
      });
    }
  }
  const fxList = document.getElementById('vrEffectList');
  if (fxList) {
    const effects = window.VOICE_EFFECTS_LIST || [];
    if (!effects.length) {
      fxList.innerHTML = '<div class="vr-empty">变声功能不可用</div>';
    } else {
      const cur = window.voiceEffects ? voiceEffects.currentEffect : 'normal';
      fxList.innerHTML = effects.map(e => {
        const selected = cur === e.id;
        return '<div class="vr-list-item' + (selected ? ' active' : '') + '" data-effect="' + escapeHtml(e.id) + '">' +
          '<span>' + (e.icon || '🎚️') + '</span>' +
          '<span style="flex:1;">' + escapeHtml(e.name) + '</span>' +
          (selected ? '<span class="vr-item-sub">✓</span>' : '') +
        '</div>';
      }).join('');
      fxList.querySelectorAll('[data-effect]').forEach(el => {
        el.addEventListener('click', () => window.applyVoiceEffect(el.getAttribute('data-effect')));
      });
    }
  }
  renderControlsBar();
}

/* ==================== 抽屉（聊天 / 更多） ==================== */
let chatPanelOpen = false;
let chatUnread = 0;

// 直播间聊天区常驻显示，这里只做聚焦与滚到底部
function toggleChatPanel() {
  const input = document.getElementById('chatInput');
  if (input) { try { input.focus(); } catch (e) {} }
  const wrap = document.getElementById('chatMessagesWrapper');
  if (wrap) wrap.scrollTop = wrap.scrollHeight;
}

function updateChatUnread() {
  const dot = document.getElementById('vrChatUnread');
  if (dot) dot.classList.toggle('show', chatUnread > 0 && !chatPanelOpen);
}

function openMoreSheet() {
  const sheet = document.getElementById('vrMoreSheet');
  if (sheet) sheet.classList.add('active');
  if (typeof VrMedia !== 'undefined' && VrMedia.refreshEntryStates) VrMedia.refreshEntryStates();
}
function closeMoreSheet() {
  const sheet = document.getElementById('vrMoreSheet');
  if (sheet) sheet.classList.remove('active');
}

// accessibility.js 的左右方向键切页
function switchTab(tab) {
  if (tab === 'chat') toggleChatPanel();
}

/* ==================== 用户操作面板 ==================== */
let currentSheetPeer = null;

function openUserSheet(peerId) {
  const data = peersData.get(peerId);
  if (!data) return;
  currentSheetPeer = peerId;
  const info = window.roomInfo || {};
  const isMgr = !!(info.isOwner || info.isAdmin);
  const isOwnerMe = !!info.isOwner;
  const title = document.getElementById('vrUserSheetTitle');
  if (title) title.textContent = data.nickname || '用户';

  const avatarId = data.avatar || '';
  const roleBadge = data.isOwner ? '<span class="st-badge st-crown">房主</span>'
    : (data.isAdmin ? '<span class="st-badge st-admin">管理</span>' : '');
  const vipBadge = data.vipTitle
    ? '<span class="st-badge" style="background:' + (vipLevelColorMap[data.vipLevel] || '#94a3b8') + ';">' + escapeHtml(data.vipTitle) + '</span>'
    : '';

  let actions = '';
  if (data.userId) {
    actions += '<div class="vr-list-item" data-act="friend">' + icon('userPlus', { size: 18 }) + '<span>加好友</span></div>';
    actions += '<div class="vr-list-item" data-act="chat">' + icon('effectMessage', { size: 18 }) + '<span>私聊</span></div>';
  }
  if (isMgr) {
    actions += '<div class="vr-group-title">管理员操作</div>';
    actions += '<div class="vr-list-item" data-act="chatmute">' + icon('chatOff', { size: 18 }) +
      '<span>' + (data.isChatMuted ? '解除禁言' : '禁言（文字）') + '</span></div>';
    actions += '<div class="vr-list-item" data-act="forcemute">' + icon(data.isMuted ? 'volume' : 'micOff', { size: 18 }) +
      '<span>' + (data.isMuted ? '解除静音（强制开麦）' : '强制静音') + '</span></div>';
    actions += '<div class="vr-list-item" data-act="restrictmusic">' + icon('musicOff', { size: 18 }) +
      '<span>' + (data.noMusic ? '恢复点歌权限' : '禁止点歌') + '</span></div>';
    if (isOwnerMe) {
      actions += '<div class="vr-list-item" data-act="admin">' + icon('shield', { size: 18 }) +
        '<span>' + (data.isAdmin ? '取消管理员' : '设为管理员') + '</span></div>';
    }
    actions += '<div class="vr-list-item danger" data-act="kick">' + icon('door', { size: 18 }) + '<span>踢出房间</span></div>';
    actions += '<div class="vr-list-item danger" data-act="ban">' + icon('ban', { size: 18 }) + '<span>踢出并拉黑</span></div>';
    if (isOwnerMe) {
      actions += '<div class="vr-list-item danger" data-act="transfer">' + icon('transfer', { size: 18 }) + '<span>转让房主</span></div>';
    }
  }

  const body = document.getElementById('vrUserSheetBody');
  if (body) {
    body.innerHTML =
      '<div class="vr-user-head">' +
        '<div class="vr-user-avatar">' +
          (avatarId ? '<img src="' + window.getAvatarUrl(avatarId) + '" alt="">' : icon('person', { size: 26 })) +
        '</div>' +
        '<div style="min-width:0;">' +
          '<div class="vr-user-name">' + escapeHtml(data.nickname || '') + '</div>' +
          '<div class="vr-user-sub">LV' + (data.level || 1) + '</div>' +
          '<div class="vr-seat-badges" style="justify-content:flex-start;margin-top:4px;">' + roleBadge + vipBadge +
            '<span class="st-badge">' + (data.isMuted ? '静音中' : '麦克风开') + '</span>' +
          '</div>' +
        '</div>' +
      '</div>' + actions;

    body.querySelectorAll('[data-act]').forEach(el => {
      el.addEventListener('click', () => handleUserAction(el.getAttribute('data-act')));
    });
  }
  const sheet = document.getElementById('vrUserSheet');
  if (sheet) sheet.classList.add('active');
}

function closeUserSheet() {
  currentSheetPeer = null;
  const sheet = document.getElementById('vrUserSheet');
  if (sheet) sheet.classList.remove('active');
}

function handleUserAction(act) {
  const peerId = currentSheetPeer;
  const data = peersData.get(peerId);
  if (!data) { closeUserSheet(); return; }
  switch (act) {
    case 'friend':
      if (window.addFriendById && data.userId) window.addFriendById(data.userId);
      break;
    case 'chat':
      if (window.openFloatingChat && data.userId) window.openFloatingChat(data.userId, data.nickname, data.avatar || '');
      break;
    case 'chatmute':
      send({ type: 'room_mute_user', targetPeerId: peerId, muted: !data.isChatMuted });
      break;
    case 'forcemute':
      send({ type: 'room_admin_action', action: data.isMuted ? 'force_unmute' : 'force_mute', targetPeerId: peerId });
      break;
    case 'restrictmusic':
      send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'music', restricted: !data.noMusic });
      break;
    case 'admin':
      send({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: !data.isAdmin });
      break;
    case 'kick':
      SkyConfirm.show('确定将「' + escapeHtml(data.nickname) + '」踢出房间？', '踢出房间').then(ok => {
        if (ok) send({ type: 'room_admin_action', action: 'force_kick', targetPeerId: peerId });
      });
      break;
    case 'ban':
      SkyConfirm.show('确定将「' + escapeHtml(data.nickname) + '」踢出并拉黑？（对方将无法再次进入本房间）', '拉黑用户').then(ok => {
        if (ok) send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
      });
      break;
    case 'transfer':
      SkyConfirm.show('确定把房主转让给「' + escapeHtml(data.nickname) + '」？你将降为管理员。', '转让房主').then(ok => {
        if (ok) send({ type: 'room_transfer_owner', targetPeerId: peerId });
      });
      break;
  }
  closeUserSheet();
}

/* ==================== 用户右键菜单（移植自 room 页 showUserContextMenu） ==================== */
function showUserContextMenu(e, peerId, isMe) {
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

  const items = [];

  // === 查看用户信息（始终可用：自己或他人）===
  const itemEl = document.querySelector('.lr-user-item[data-peer-id="' + peerId + '"]');
  const targetUserId = (itemEl && itemEl.dataset.userId) || (isMe ? window.myUserId : null);
  if (targetUserId) {
    items.push({
      icon: icon('person', { size: 16 }),
      label: '查看用户信息',
      onClick: () => { showUserInfoDialog(targetUserId, targetName); }
    });
    items.push({ divider: true });
  }

  if (canManage) {
    // 强制静音/解除静音
    items.push({
      icon: targetIsMuted ? icon('mic', { size: 16 }) : icon('micOff', { size: 16 }),
      label: targetIsMuted ? '解除静音' : '强制静音',
      onClick: () => { send({ type: 'room_admin_action', action: targetIsMuted ? 'force_unmute' : 'force_mute', targetPeerId: peerId }); }
    });
    // 禁言/解除禁言
    items.push({
      icon: targetIsChatMuted ? icon('chatOff', { size: 16 }) : icon('megaphone', { size: 16 }),
      label: targetIsChatMuted ? '解除禁言' : '禁言',
      onClick: () => { send({ type: 'room_mute_user', targetPeerId: peerId, muted: !targetIsChatMuted }); }
    });
    // 禁止/允许点歌
    items.push({
      icon: targetNoMusic ? icon('music', { size: 16 }) : icon('musicOff', { size: 16 }),
      label: targetNoMusic ? '允许点歌' : '禁止点歌',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'music', restricted: !targetNoMusic }); }
    });
    // 禁止/允许屏幕共享
    items.push({
      icon: targetNoScreen ? icon('monitor', { size: 16 }) : icon('monitorOff', { size: 16 }),
      label: targetNoScreen ? '允许屏幕共享' : '禁止屏幕共享',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'screen', restricted: !targetNoScreen }); }
    });
    // 禁止/允许摄像头
    items.push({
      icon: targetNoCamera ? icon('camera', { size: 16 }) : icon('cameraOff', { size: 16 }),
      label: targetNoCamera ? '允许摄像头' : '禁止摄像头',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'camera', restricted: !targetNoCamera }); }
    });
    items.push({ divider: true });

    // 设为管理员/取消管理员（仅房主）
    if (isOwner && !targetIsOwner) {
      items.push({
        icon: targetIsAdmin ? icon('userMinus', { size: 16 }) : icon('userPlus', { size: 16 }),
        label: targetIsAdmin ? '取消管理员' : '设为管理员',
        onClick: () => { send({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: !targetIsAdmin }); }
      });
    }
    // 转让房主（仅房主）
    if (isOwner && !isMe && !targetIsOwner) {
      items.push({
        icon: icon('transfer', { size: 16 }),
        label: '转让房主',
        danger: true,
        onClick: () => {
          SkyConfirm.show('确定将房主转让给 ' + targetName + ' 吗？', '转让房主', { danger: true }).then((ok) => {
            if (ok) send({ type: 'room_transfer_owner', targetPeerId: peerId });
          });
        }
      });
    }
    // 踢出并拉黑
    if (!targetIsOwner) {
      items.push({ divider: true });
      items.push({
        icon: icon('ban', { size: 16 }),
        label: '踢出并拉黑',
        danger: true,
        onClick: () => {
          SkyConfirm.show('确定要踢出并拉黑 ' + targetName + ' 吗？', '确认', { danger: true }).then((ok) => {
            if (ok) send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
          });
        }
      });
    }
  }

  // === 房主/管理员右键自己：房间管理入口 ===
  if (isMe && (isOwner || isAdmin)) {
    items.push({ divider: true });
    items.push({
      icon: icon('shield', { size: 16 }),
      label: '黑名单管理',
      onClick: () => { openRoomManage(); }
    });
    items.push({
      icon: icon('lock', { size: 16 }),
      label: '修改房间密码',
      onClick: () => { showRoomPasswordSettingsDialog(); }
    });
  }

  // === 右键自己：刷新房间（与 room.html 一致）===
  if (isMe) {
    items.push({ divider: true });
    items.push({
      icon: icon('refresh', { size: 16 }),
      label: '刷新房间',
      onClick: () => { if (window.showSoftRefreshDialog) window.showSoftRefreshDialog(); }
    });
  }

  // === 所有人可用：仅对我静音 ===
  if (!isMe) {
    if (items.length > 0) items.push({ divider: true });
    const locallyMuted = window.locallyMutedPeers && window.locallyMutedPeers.has(peerId);
    items.push({
      icon: locallyMuted ? icon('mic', { size: 16 }) : icon('micOff', { size: 16 }),
      label: locallyMuted ? '恢复收听' : '仅对我静音',
      onClick: () => { toggleLocalMute(peerId); }
    });
  }

  if (items.length === 0) return;

  const menu = document.createElement('div');
  menu.id = 'userContextMenu';
  menu.style.cssText =
    'position:fixed;z-index:9999;' +
    'background:rgba(20,20,30,0.95);' +
    'backdrop-filter:blur(16px);' +
    'border:1px solid rgba(255,255,255,0.12);' +
    'border-radius:12px;padding:6px 0;min-width:180px;' +
    'max-height:80vh;overflow-y:auto;' +
    'box-shadow:0 8px 32px rgba(0,0,0,0.5);' +
    'font-size:14px;color:#fff;';

  const title = document.createElement('div');
  title.style.cssText = 'padding:8px 16px 6px;font-size:12px;color:rgba(255,255,255,0.5);border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:4px;';
  title.textContent = isMe ? '房间管理' : targetName;
  menu.appendChild(title);

  let lastWasDivider = true; // 跳过相邻/开头的分隔线
  items.forEach(item => {
    if (item.divider) {
      if (lastWasDivider) return;
      lastWasDivider = true;
      const div = document.createElement('div');
      div.style.cssText = 'height:1px;background:rgba(255,255,255,0.08);margin:4px 0;';
      menu.appendChild(div);
      return;
    }
    lastWasDivider = false;
    const btn = document.createElement('div');
    btn.style.cssText =
      'display:flex;align-items:center;gap:10px;padding:8px 16px;cursor:pointer;' +
      'transition:background 0.15s;' +
      'color:' + (item.danger ? '#ef4444' : 'rgba(255,255,255,0.9)') + ';';
    btn.innerHTML =
      '<span style="display:inline-flex;width:18px;height:18px;align-items:center;justify-content:center;flex-shrink:0;">' + item.icon + '</span>' +
      '<span>' + item.label + '</span>';
    btn.onmouseenter = () => { btn.style.background = item.danger ? 'rgba(239,68,68,0.15)' : 'rgba(255,255,255,0.08)'; };
    btn.onmouseleave = () => { btn.style.background = 'transparent'; };
    btn.onclick = () => {
      item.onClick();
      hideUserContextMenu();
    };
    menu.appendChild(btn);
  });

  document.body.appendChild(menu);

  // 定位菜单（避免超出视口）
  const menuRect = menu.getBoundingClientRect();
  let x = e.clientX;
  let y = e.clientY;
  if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width - 8;
  if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height - 8;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';

  e.preventDefault();
  e.stopPropagation();
}

function hideUserContextMenu() {
  const menu = document.getElementById('userContextMenu');
  if (menu) menu.remove();
}

// 滚动时关闭右键菜单
document.addEventListener('scroll', hideUserContextMenu, true);

// === 仅对我静音（不影响其他人）===
window.locallyMutedPeers = window.locallyMutedPeers || new Set();

function toggleLocalMute(peerId) {
  if (window.locallyMutedPeers.has(peerId)) {
    window.locallyMutedPeers.delete(peerId);
    const audio = document.querySelector('audio[data-peer="' + peerId + '"]');
    if (audio) audio.volume = audio.dataset.originalVolume || 1;
    appendChat('', '已恢复收听 ' + (peersData.get(peerId) ? peersData.get(peerId).nickname : ''), false, true);
  } else {
    window.locallyMutedPeers.add(peerId);
    const audio = document.querySelector('audio[data-peer="' + peerId + '"]');
    if (audio) {
      audio.dataset.originalVolume = audio.volume;
      audio.volume = 0;
    }
    appendChat('', '已仅对你静音 ' + (peersData.get(peerId) ? peersData.get(peerId).nickname : ''), false, true);
  }
  renderSeats();
}

// === 修改房间密码（移植自 room 页，自包含 fetch 调用）===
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
  form.onsubmit = (ev) => { ev.preventDefault(); };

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
      const response = await fetch((window.API_BASE || '/sky/api') + '/room/set-password', {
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
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
}

/* ==================== 房间管理（黑名单 / 广播） ==================== */
function openRoomManage() {
  const sheet = document.getElementById('vrManageSheet');
  if (sheet) sheet.classList.add('active');
  renderRoomManage();
  send({ type: 'room_get_banned_list' });
}
function closeRoomManage() {
  const sheet = document.getElementById('vrManageSheet');
  if (sheet) sheet.classList.remove('active');
}

let bannedUsers = [];

function renderRoomManage() {
  const body = document.getElementById('vrManageBody');
  if (!body) return;
  body.innerHTML =
    '<div class="vr-group-title">房间广播（全员可见）</div>' +
    '<div class="vr-list-item" data-mg="broadcast">' + icon('megaphone', { size: 18 }) + '<span>发送房间公告</span></div>' +
    '<div class="vr-group-title">黑名单</div>' +
    '<div id="vrBannedList">' +
      (bannedUsers.length
        ? bannedUsers.map(u =>
            '<div class="vr-banned-item">' +
              '<span class="vr-ban-name">' + escapeHtml(u.nickname || ('用户' + u.userId)) + '</span>' +
              '<button class="vr-plain-btn" data-unban="' + u.userId + '">解除</button>' +
            '</div>').join('')
        : '<div class="vr-empty">暂无被拉黑用户</div>') +
    '</div>';

  body.querySelectorAll('[data-mg]').forEach(el => {
    el.addEventListener('click', () => {
      if (el.getAttribute('data-mg') === 'broadcast') {
        SkyPrompt.show('请输入要广播的内容（最多 100 字）', '', '房间公告').then(text => {
          if (!text) return;
          send({ type: 'admin_action', action: 'broadcast', message: String(text).slice(0, 100) });
        });
      }
    });
  });
  body.querySelectorAll('[data-unban]').forEach(el => {
    el.addEventListener('click', () => {
      send({ type: 'room_unban_user', targetUserId: Number(el.getAttribute('data-unban')) });
    });
  });
}

/* ==================== 礼物面板 ==================== */
let giftCatalog = null;
let currentGiftTab = null;
let selectedGift = null;
let giftQty = 1;
const GIFT_PRESETS = [1, 6, 66, 88, 99, 520, 999, 1314];

function toggleGiftPanel() {
  const panel = document.getElementById('giftPanel');
  if (!panel) return;
  if (panel.classList.contains('active')) closeGiftPanel();
  else openGiftPanel();
}

function openGiftPanel() {
  const panel = document.getElementById('giftPanel');
  const overlay = document.getElementById('giftPanelOverlay');
  if (!panel) return;
  panel.classList.add('active');
  if (overlay) overlay.classList.add('active');
  loadGiftUserList();
  renderGiftQtyPresets();
  loadGiftCatalog();
}

function closeGiftPanel() {
  const panel = document.getElementById('giftPanel');
  const overlay = document.getElementById('giftPanelOverlay');
  if (panel) panel.classList.remove('active');
  if (overlay) overlay.classList.remove('active');
}

function refreshGiftPanel() {
  giftCatalog = null;
  selectedGift = null;
  loadGiftCatalog(true);
  loadGiftUserList();
}

function loadGiftUserList() {
  const sel = document.getElementById('giftTargetUser');
  if (!sel) return;
  const seats = window.seats || [];
  let html = '<option value="">选择对象</option>';
  seats.forEach(s => {
    if (!s.isOccupied || !s.userId || s.userId === myUserId) return;
    html += '<option value="' + s.userId + '">' + escapeHtml(s.nickname) + '</option>';
  });
  sel.innerHTML = html;
}

function loadGiftCatalog(force) {
  const box = document.getElementById('giftPanelContent');
  if (!box) return;
  if (giftCatalog && !force) { renderGiftTabs(); return; }
  box.innerHTML = '加载中...';
  fetch((window.API_BASE || '/sky/api') + '/gifts/catalog', {
    headers: { Authorization: 'Bearer ' + getToken() }
  })
    .then(r => r.json())
    .then(res => {
      if (res.code === 200 && res.data) {
        giftCatalog = res.data;
        const candlesEl = document.getElementById('giftMyCandles');
        if (candlesEl) candlesEl.textContent = String(giftCatalog.candles || 0);
        renderGiftTabs();
      } else {
        box.innerHTML = '<div class="vr-empty">' + escapeHtml(res.message || '礼物列表加载失败') + '</div>';
      }
    })
    .catch(() => { box.innerHTML = '<div class="vr-empty">礼物列表加载失败</div>'; });
}

function renderGiftTabs() {
  const box = document.getElementById('giftPanelContent');
  if (!box || !giftCatalog || !giftCatalog.levels) return;
  const levels = Object.keys(giftCatalog.levels).map(Number).sort((a, b) => a - b);
  if (!levels.length) { box.innerHTML = '<div class="vr-empty">暂无可赠送礼物</div>'; return; }
  if (currentGiftTab === null || levels.indexOf(Number(currentGiftTab)) < 0) {
    currentGiftTab = String(levels[0]);
  }
  const tabs = '<div class="gift-tabs">' + levels.map(lv => {
    const cfg = giftCatalog.levels[String(lv)];
    const locked = cfg.unlocked === false;
    return '<div class="gift-tab' + (String(lv) === String(currentGiftTab) ? ' active' : '') + (locked ? ' locked' : '') +
      '" data-tab="' + lv + '">' + escapeHtml(cfg.name || ('等级' + lv)) + (locked ? ' 🔒' : '') + '</div>';
  }).join('') + '</div>';

  const cfg = giftCatalog.levels[String(currentGiftTab)] || { gifts: [] };
  const gifts = (cfg.gifts || []).filter(g => g.is_active !== false);
  const grid = '<div class="gift-grid">' + (gifts.length ? gifts.map(g => {
    const locked = g.unlocked === false;
    const imgSrc = g.icon || ((window.API_BASE || '/sky/api') + '/gifts/image/' + currentGiftTab + '/' + encodeURIComponent(g.file));
    return '<div class="gift-grid-item' + (locked ? ' locked' : '') + '" data-gift="' + g.id + '">' +
      '<img class="gift-grid-icon" src="' + imgSrc + '" alt="' + escapeHtml(g.name) + '" onerror="this.style.opacity=0.2">' +
      '<div class="gift-grid-price">🕯️' + (g.price || 0) + '</div>' +
    '</div>';
  }).join('') : '<div class="vr-empty">该等级暂无礼物</div>') + '</div>';

  box.innerHTML = tabs + grid;
  box.querySelectorAll('[data-tab]').forEach(el => {
    el.addEventListener('click', () => { currentGiftTab = el.getAttribute('data-tab'); renderGiftTabs(); });
  });
  box.querySelectorAll('[data-gift]').forEach(el => {
    el.addEventListener('click', () => {
      if (el.classList.contains('locked')) { showWarning('', '该礼物尚未解锁', 2000, 'info'); return; }
      selectGift(el);
    });
  });
}

function selectGift(el) {
  const giftId = Number(el.getAttribute('data-gift'));
  const cfg = giftCatalog && giftCatalog.levels[String(currentGiftTab)];
  const gift = cfg && (cfg.gifts || []).find(g => g.id === giftId);
  if (!gift) return;
  selectedGift = gift;
  document.querySelectorAll('#giftPanelContent .gift-grid-item').forEach(x => x.classList.remove('selected'));
  el.classList.add('selected');
  updateGiftSelectedInfo();
}

function renderGiftQtyPresets() {
  const row = document.getElementById('giftQtyRow');
  if (!row) return;
  row.innerHTML = '<span class="vr-qty-label">数量</span>' +
    GIFT_PRESETS.map(n => '<button class="gift-preset-btn' + (n === giftQty ? ' active' : '') + '" data-qty="' + n + '">' + n + '</button>').join('') +
    '<input type="number" min="1" max="9999" id="vrGiftQty" value="' + giftQty + '">';
  row.querySelectorAll('[data-qty]').forEach(el => {
    el.addEventListener('click', () => { setGiftQty(Number(el.getAttribute('data-qty'))); });
  });
  const input = document.getElementById('vrGiftQty');
  if (input) {
    input.addEventListener('change', () => {
      const v = Math.max(1, Math.min(9999, Number(input.value) || 1));
      setGiftQty(v);
    });
  }
}

function setGiftQty(n) {
  giftQty = Math.max(1, Math.min(9999, Number(n) || 1));
  renderGiftQtyPresets();
  updateGiftSelectedInfo();
}

function updateGiftSelectedInfo() {
  const el = document.getElementById('giftSelectedInfo');
  if (!el) return;
  if (!selectedGift) { el.textContent = ''; return; }
  el.textContent = selectedGift.name + ' × ' + giftQty + ' = 🕯️' + ((selectedGift.price || 0) * giftQty);
}

function sendSelectedGift() {
  const sel = document.getElementById('giftTargetUser');
  const toUserId = sel ? sel.value : '';
  if (!toUserId) { showWarning('', '请先选择赠送对象', 2000, 'warning'); return; }
  if (!selectedGift) { showWarning('', '请先选择礼物', 2000, 'warning'); return; }

  const qty = Math.max(1, Math.min(999, giftQty || 1));
  const totalPrice = (selectedGift.price || 0) * qty;
  if (giftCatalog && (giftCatalog.candles || 0) < totalPrice) {
    const need = totalPrice - (giftCatalog.candles || 0);
    showWarning('', '🕯️ 蜡烛不足，还需要 ' + need + ' 蜡烛（礼物不可使用房间基金）', 3500, 'error');
    return;
  }
  const token = getToken();
  if (!token) { showWarning('', '请先登录后再赠送', 2500, 'warning'); return; }

  const sendBtn = document.getElementById('giftSendBtn');
  if (sendBtn) sendBtn.disabled = true;

  fetch((window.API_BASE || '/sky/api') + '/gifts/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ toUserId: toUserId, giftId: selectedGift.id, quantity: qty })
  })
    .then(r => r.json())
    .then(res => {
      if (res.code === 200) {
        SkyToast.success(res.message || '赠送成功');
        selectedGift = null;
        loadGiftCatalog(true);
        if (window.CurrencySystem && CurrencySystem.loadFromDB) CurrencySystem.loadFromDB();
        if (res.data && res.data.fund && res.data.fund.deposited > 0) {
          if (window.RoomFund) RoomFund.fetchInfo(true);
          SkyToast.success('礼物已为房间基金添砖加瓦 🕯️+' + res.data.fund.deposited);
        }
        const infoEl = document.getElementById('giftSelectedInfo');
        if (infoEl) infoEl.textContent = '';
      } else {
        SkyToast.error(res.message || '赠送失败');
      }
    })
    .catch(() => SkyToast.error('网络错误，赠送失败'))
    .finally(() => { if (sendBtn) sendBtn.disabled = false; });
}

function showGiftEffect(msg) {
  appendChat('', '🎁 ' + (msg.fromName || '有人') + ' 送给 ' + (msg.toName || '对方') + ' ' +
    (msg.giftName || '礼物') + ' ×' + (msg.quantity || 1), false, true);
  if (window.EffectsPlayer) {
    EffectsPlayer.playGiftEffect(msg.quantity || 1, {
      from: msg.fromName,
      to: msg.toName,
      icon: msg.giftIcon || ''
    });
  }
  if (window.TTS && TTS.play) {
    TTS.play((msg.fromName || '有人') + '送给' + (msg.toName || '对方') + (msg.quantity || 1) + '个' + (msg.giftName || '礼物'));
  }
}

/* ==================== 聊天历史记录 ==================== */
function showChatHistoryModal() {
  const modal = document.getElementById('chatHistoryModal');
  const content = document.getElementById('chatHistoryContent');
  if (!modal || !content) return;
  let history = [];
  try {
    history = JSON.parse(localStorage.getItem('sky_chat_history_' + (window.currentRoomName || 'default')) || '[]');
  } catch (e) { history = []; }
  if (!Array.isArray(history) || !history.length) {
    content.innerHTML = '<div class="vr-empty">暂无聊天记录</div>';
  } else {
    content.innerHTML = history.map(item => {
      const imgHtml = item.image ? '<img class="chat-history-image" src="' + item.image + '" alt="图片">' : '';
      return '<div class="history-item" style="margin-bottom:10px;">' +
        '<div style="font-size:12px;color:rgba(255,255,255,0.5);">' + escapeHtml(item.nickname || '') + '</div>' +
        '<div style="font-size:13px;word-break:break-all;">' + (imgHtml || escapeHtml(item.message || '')) + '</div>' +
      '</div>';
    }).join('');
  }
  modal.classList.add('active');
}
function closeChatHistoryModal() {
  const modal = document.getElementById('chatHistoryModal');
  if (modal) modal.classList.remove('active');
}
function confirmClearChatHistory() {
  SkyConfirm.show('确定清空本机保存的聊天记录？此操作不影响其他用户。', '清空记录').then(ok => {
    if (!ok) return;
    if (typeof _doClearChat === 'function') _doClearChat();
    const content = document.getElementById('chatHistoryContent');
    if (content) content.innerHTML = '<div class="vr-empty">暂无聊天记录</div>';
    closeChatHistoryModal();
    SkyToast.success('已清空本机聊天记录');
  });
}

// ===== 温馨提示：与大厅一致（头像 + 名称 + 气泡），作为一条普通消息融入聊天流 =====
// 覆盖 chat-toolbar.js 的同名函数（本文件后加载，函数声明覆盖全局）
const LR_NOTICE_SENDER = '星空小助手';
const LR_NOTICE_TEXT = '温馨提示：请保护好个人隐私，切勿向陌生人透露密码、验证码、手机号等信息；谨防来源不明的链接与二维码，请勿点击或扫描，谨防上当受骗。';

function appendSafetyNotice() {
  const container = document.getElementById('chatMessages');
  if (!container || container.querySelector('.notice-msg')) return;
  const div = document.createElement('div');
  div.className = 'chat-message notice-msg';
  const textHtml = (typeof window.renderEmoticons === 'function')
    ? window.renderEmoticons(escapeHtml(LR_NOTICE_TEXT))
    : escapeHtml(LR_NOTICE_TEXT);
  div.innerHTML =
    '<div class="lr-notice-avatar">' + icon('star', { size: 16 }) + '</div>' +
    '<div class="lr-notice-body">' +
      '<div class="lr-notice-meta">' +
        '<span class="lr-notice-name">' + LR_NOTICE_SENDER + '</span>' +
        '<span class="lr-notice-tag">温馨提示</span>' +
      '</div>' +
      '<div class="lr-notice-text">' + textHtml + '</div>' +
    '</div>';
  container.appendChild(div);

  const wrapper = document.getElementById('chatMessagesWrapper');
  requestAnimationFrame(() => {
    if (wrapper) wrapper.scrollTop = wrapper.scrollHeight;
    else container.scrollTop = container.scrollHeight;
  });
}

// 聊天区有新消息时提示未读
(function wrapAppendChat() {
  const orig = window.appendChat;
  if (typeof orig !== 'function') return;
  window.appendChat = function (nick, message, isMe, isSystem, isSubtitle, senderData, isImage, imageUrl) {
    if (!isMe && !isSystem && !isSubtitle && !chatPanelOpen) {
      chatUnread++;
      updateChatUnread();
    }
    return orig.apply(this, arguments);
  };
})();

/* ==================== 离开房间 ==================== */
function leaveRoom() {
  try {
    if (typeof stopTurnMonitor === 'function') stopTurnMonitor();
    if (window.RoomBgm && RoomBgm.onLeave) RoomBgm.onLeave();
    if (window.VrMedia && VrMedia.stopAll) VrMedia.stopAll();
    send({ type: 'leave' });
    if (ws) ws.close();
  } catch (e) { /* ignore */ }
  if (roomPingTimer) clearInterval(roomPingTimer);
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
  pcs.clear();
  audioDetectorManager.destroy();
  if (window.Subtitle && Subtitle.stop) Subtitle.stop();
  window.history.back();
  setTimeout(() => { window.location.href = LOBBY_URL; }, 300);
}

/* ==================== 登录（无 token 时游客登录） ==================== */
async function ensureLogin() {
  let token = localStorage.getItem('skyToken');
  if (token) {
    try {
      const r = await fetch((window.API_BASE || '/sky/api') + '/vip/me', { headers: { Authorization: 'Bearer ' + token } });
      const d = await r.json();
      if (d.code === 200) return;
    } catch (e) { /* ignore */ }
    localStorage.removeItem('skyToken');
  }
  try {
    const r = await fetch((window.API_BASE || '/sky/api') + '/auth/guest-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: nickname })
    });
    const d = await r.json();
    if (d.code === 200 && d.data && d.data.token) {
      localStorage.setItem('skyToken', d.data.token);
      localStorage.setItem('skyIsGuest', 'true');
    }
  } catch (e) { /* ignore */ }
}

function readUserIdFromToken() {
  try {
    const tk = localStorage.getItem('skyToken') || '';
    const parts = tk.split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(atob(parts[1]));
      return payload.userId || null;
    }
  } catch (e) { /* ignore */ }
  return null;
}

/* ==================== WebSocket ==================== */
function connectWebSocket() {
  try { ws = new WebSocket(WS_URL); } catch (e) { showWarning('连接失败', '无法建立语音服务器连接', 5000, 'error'); return; }

  ws.onopen = async () => {
    try {
      // 直播间只有房主需要麦克风（观众「只能听不能说」，不申请麦克风权限）
      window.nickname = nickname;
    } catch (e) { /* ignore */ }

    send({
      type: 'join',
      roomId: roomId,
      roomName: window.currentRoomName || roomId,
      peerId: generateId(),
      nickname: nickname,
      clientIP: clientPublicIP,
      token: getToken(),
      password: sessionStorage.getItem('roomPassword') || ''
    });

    if (roomPingTimer) clearInterval(roomPingTimer);
    roomPingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'room_ping' }));
    }, 25000);
  };

  ws.onmessage = async e => {
    let msg;
    try { msg = JSON.parse(e.data); } catch (err) { return; }
    await handleRoomMessage(msg);
  };

  ws.onerror = () => { showWarning('连接异常', '语音服务器连接出现问题', 4000, 'error'); };
  ws.onclose = () => {
    if (roomPingTimer) clearInterval(roomPingTimer);
    if (pendingRejoin) {
      pendingRejoin = false;
      setTimeout(() => connectWebSocket(), 500);
    }
  };
}

async function handleRoomMessage(msg) {
  if (msg.type === 'lobby_status_update') {
    if (msg.onlineStatus === 'online' && !msg.isBackfill && window.SoundManager) {
      const isFriend = window.SkyFriends ? window.SkyFriends.isFriend(msg.userId) : null;
      if (isFriend === true) SoundManager.play('friendOnline');
    }
    return;
  }
  if (msg.type === 'lobby_effect_online') {
    if (window.EffectsPlayer) EffectsPlayer.playOnlineEffect(msg.effectKey, { nickname: msg.nickname, avatar: msg.avatar });
    return;
  }
  if (msg.type === 'lobby_message') {
    if (msg.fromNickname) {
      appendChat('', '💬 好友 ' + msg.fromNickname + '：' + (msg.message || ''), false, true);
      if (window.SoundManager) SoundManager.play('friendMessage');
    }
    return;
  }

  switch (msg.type) {
    case 'room_type_changed': {
      // 管理员在后台把本房间改成了其他类型：弹窗提示，由用户自行重新进入房间。
      // 不做自动跳转：跳转会把房间页压进浏览器历史，导致「离开房间」回到上一个房间类型页
      const targetType = msg.roomType;
      if (targetType === 'live') break;
      const typeName = targetType === 'voiceHall' ? '语音厅' : (targetType === 'cinema' ? '放映厅' : '星耀厅');
      const backToLobby = () => {
        // 断开连接前先解除本页的断线兜底，避免被 onclose 里的「跳回大厅」抢占
        try { ws.onclose = null; ws.onerror = null; } catch (e) { /* ignore */ }
        try { window._isLeaving = true; window._isSoftRefreshing = true; } catch (e) { /* ignore */ }
        try { send({ type: 'leave' }); } catch (e) { /* ignore */ }
        try { if (ws) ws.close(1000); } catch (e) { /* ignore */ }
        setTimeout(() => { window.location.replace(LOBBY_URL); }, 300);
      };
      if (window.SkyAlert && SkyAlert.show) {
        SkyAlert.show('房间类型已变更为「' + typeName + '」，请重新进入房间。', '房间类型已变更').then(backToLobby);
      } else {
        backToLobby();
      }
      return;
    }

    case 'kicked_by_login':
      localStorage.removeItem('skyToken');
      localStorage.removeItem('skyUserId');
      SkyAlert.show(msg.message || '您的账号在其他地方登录').then(() => { window.location.href = '/sky/login.html'; });
      return;

    case 'joined': {
      myId = msg.peerId;
      window.myId = myId;
      peersData.clear();
      (msg.peers || []).forEach(p => {
        peersData.set(p.peerId, {
          userId: p.userId,
          nickname: p.nickname,
          avatar: p.avatar || '',
          isMuted: p.isMuted,
          isOwner: p.isOwner || false,
          isAdmin: p.isAdmin || false,
          isChatMuted: p.isChatMuted || false,
          noMusic: p.noMusic || false,
          hasCamera: !!p.hasCamera,
          hasScreen: !!p.hasScreen,
          level: p.level || 1,
          vipLevel: p.vipLevel || 0,
          vipTitle: p.vipTitle || '',
          equippedEffects: p.equippedEffects || {}
        });
      });
      if (msg.maxPeers) maxPeers = msg.maxPeers;
      if (msg.roomInfo) {
        window.roomInfo = msg.roomInfo;
        if (msg.roomInfo.isChatMuted) {
          appendChat('', '你已被禁言', false, true);
          if (window.setChatInputMuted) setChatInputMuted(0, true, '🔇 你已被禁言，无法发送消息');
        }
        // 直播间：房主负责推流（麦克风 + 摄像头/屏幕），观众只收流
        if (msg.roomInfo.isOwner) {
          acquireOwnerMedia().then(() => {
            peersData.forEach((_, pid) => createOffer(pid));
            renderPeerList();
          });
        }
        // 观众晚进房：服务端 joined 已携带房主 hasCamera/hasScreen，据此纠正「主播未开播」误报
        syncRemoteLiveStateFromPeers();
      }
      window.myEquippedEffects = msg.equippedEffects || {};
      if (window.AvatarFrame) {
        AvatarFrame.setMyEquipped(window.myEquippedEffects);
        AvatarFrame.ensureInit().then(() => renderSeats());
      }
      renderSeats();
      if (localStream) setupAudioDetection(localStream, myId);
      appendSafetyNotice();
      if (typeof VrMedia !== 'undefined') VrMedia.applyJoined(msg);

      // 自己的进场特效
      if (msg.equippedEffects && msg.equippedEffects.enter_room && window.EffectsPlayer) {
        setTimeout(() => {
          const seatEl = document.querySelector('.lr-user-item[data-peer-id="' + myId + '"]');
          EffectsPlayer.playEnterEffect(msg.equippedEffects.enter_room, seatEl, {
            nickname: nickname,
            avatar: localStorage.getItem('skyAvatar') || ''
          });
        }, 800);
      }

      // 实时字幕（遵循偏好设置）
      if (window.Subtitle && window.Subtitle.supported !== false && !window.Subtitle._started) {
        window.Subtitle._started = true;
        const want = window.RoomPrefs ? RoomPrefs.get('subtitle') : false;
        if (want && !isMuted) Subtitle.start(nickname, myId);
      }
      if (window.RoomPrefs) RoomPrefs.applyAll({ withSubtitle: false });
      if (window.RoomBgm) RoomBgm.init();
      if (window.RoomExpire) { RoomExpire.init(); }
      if (window.RoomFund) RoomFund.startPolling(20000);
      if (window.CurrencySystem) {
        const uid = myUserId || readUserIdFromToken();
        if (uid && CurrencySystem.init) CurrencySystem.init(uid);
      }
      hideLoading();
      break;
    }

    case 'peer_joined':
      peersData.set(msg.peerId, {
        userId: msg.userId,
        nickname: msg.nickname,
        avatar: msg.avatar || '',
        isMuted: msg.isMuted,
        isOwner: msg.isOwner || false,
        isAdmin: msg.isAdmin || false,
        isChatMuted: msg.isChatMuted || false,
        noMusic: msg.noMusic || false,
        hasCamera: !!msg.hasCamera,
        hasScreen: !!msg.hasScreen,
        level: msg.level || 1,
        vipLevel: msg.vipLevel || 0,
        vipTitle: msg.vipTitle || '',
        equippedEffects: msg.equippedEffects || {}
      });
      renderSeats();
      appendChat('', (msg.nickname || '有人') + ' 加入了房间', false, true);
      if (window.TTS && TTS.playWelcome) setTimeout(() => TTS.playWelcome(msg.nickname), 500);
      if (msg.enterEffectKey && window.EffectsPlayer) {
        setTimeout(() => {
          const seatEl = document.querySelector('.lr-user-item[data-peer-id="' + msg.peerId + '"]');
          EffectsPlayer.playEnterEffect(msg.enterEffectKey, seatEl, { nickname: msg.nickname, avatar: msg.avatar });
        }, 600);
      }
      if (window.SkyFriends && window.SoundManager) {
        let isFriend = !!msg.isFriend;
        const clientCheck = window.SkyFriends.isFriend(msg.userId);
        if (clientCheck === false) isFriend = false;
        if (isFriend) SoundManager.play('friendEnterRoom');
      }
      if (isRoomOwner()) createOffer(msg.peerId);
      if (window.RoomBgm) RoomBgm.onPeerJoined(msg.peerId);
      if (typeof createLocalMusicOffer === 'function' && typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing) {
        createLocalMusicOffer(msg.peerId);
      }
      break;

    case 'peer_left': {
      const left = peersData.get(msg.peerId);
      const leftWasOwner = !!(left && left.isOwner);
      const leftName = msg.nickname || (left && left.nickname) || '光之子';
      cleanupPeer(msg.peerId);
      if (window.RoomBgm) RoomBgm.onPeerLeft(msg.peerId);
      peersData.delete(msg.peerId);
      if (typeof VrMedia !== 'undefined' && VrMedia.onPeerLeft) VrMedia.onPeerLeft();
      if (leftWasOwner && !isRoomOwner()) clearRemoteLive();
      renderSeats();
      if (!msg.wasBanned) {
        appendChat('', leftName + ' 离开了房间', false, true);
        if (window.TTS && TTS.play) setTimeout(() => TTS.play(leftName + ' 离开了房间'), 300);
      }
      break;
    }

    case 'peer_mute': {
      if (msg.peerId === myId) {
        isMuted = msg.isMuted;
        if (localStream) localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
      } else {
        const d = peersData.get(msg.peerId);
        if (d) d.isMuted = msg.isMuted;
      }
      renderSeats();
      break;
    }

    case 'peer_permission_update': {
      const p = peersData.get(msg.peerId);
      if (p) {
        if (msg.isChatMuted !== undefined) p.isChatMuted = msg.isChatMuted;
        if (msg.isAdmin !== undefined) p.isAdmin = msg.isAdmin;
        if (msg.isOwner !== undefined) p.isOwner = msg.isOwner;
        if (msg.noMusic !== undefined) p.noMusic = msg.noMusic;
      }
      if (msg.peerId === myId) {
        window.roomInfo = window.roomInfo || {};
        if (msg.isOwner !== undefined) window.roomInfo.isOwner = msg.isOwner;
        if (msg.isAdmin !== undefined) window.roomInfo.isAdmin = msg.isAdmin;
        if (msg.isChatMuted !== undefined) window.roomInfo.isChatMuted = msg.isChatMuted;
        if (msg.noMusic !== undefined) window.roomInfo.noMusic = msg.noMusic;
      }
      renderSeats();
      break;
    }

    case 'room_info_update':
      if (msg.roomInfo) window.roomInfo = Object.assign(window.roomInfo || {}, msg.roomInfo);
      renderSeats();
      break;

    case 'room_you_muted':
      window.roomInfo = window.roomInfo || {};
      window.roomInfo.isChatMuted = msg.isMuted;
      appendChat('', msg.message, false, true);
      if (msg.isMuted) {
        if (window.setChatInputMuted) setChatInputMuted(0, true, '🔇 你已被禁言，无法发送消息');
      } else if (window.clearChatInputMuted) {
        clearChatInputMuted();
      }
      renderSeats();
      break;

    case 'room_you_admin':
      window.roomInfo = window.roomInfo || {};
      window.roomInfo.isAdmin = msg.isAdmin;
      appendChat('', msg.message, false, true);
      renderSeats();
      break;

    case 'room_you_restricted':
      window.roomInfo = window.roomInfo || {};
      if (msg.restrictType === 'music') window.roomInfo.noMusic = msg.restricted;
      appendChat('', msg.message, false, true);
      renderSeats();
      break;

    case 'moderation_mute':
      if (msg.muted) {
        if (window.setChatInputMuted) setChatInputMuted(msg.remainSec || 0, !!msg.permanent);
      } else if (!(window.roomInfo && window.roomInfo.isChatMuted)) {
        if (window.clearChatInputMuted) clearChatInputMuted();
      }
      break;

    case 'tts_announce':
      if (window.TTS && TTS.play) TTS.play(msg.message);
      appendChat('', msg.message, false, true);
      break;

    case 'gift_effect':
      showGiftEffect(msg);
      break;

    case 'room_banned_list':
      bannedUsers = msg.bannedUsers || [];
      renderRoomManage();
      break;

    case 'room_unban_success':
      appendChat('', '已解除拉黑，该用户可以重新进入房间', false, true);
      send({ type: 'room_get_banned_list' });
      break;

    case 'peer_camera': {
      const cd = peersData.get(msg.peerId);
      if (cd) cd.hasCamera = !!msg.enabled;
      if (msg.peerId !== myId) {
        if (!msg.enabled) clearRemoteLive();
        syncRemoteLiveStateFromPeers();
      }
      renderPeerList();
      break;
    }

    case 'peer_screen': {
      const sd = peersData.get(msg.peerId);
      if (sd) sd.hasScreen = !!msg.enabled;
      if (msg.peerId !== myId) {
        if (!msg.enabled) clearRemoteLive();
        syncRemoteLiveStateFromPeers();
      }
      renderPeerList();
      break;
    }

    case 'chat':
      appendChat(msg.nickname, msg.message, msg.from === myId, false, msg.isSubtitle, {
        nickname: msg.nickname,
        level: msg.level || 1,
        isOwner: !!msg.isOwner,
        isAdmin: !!msg.isAdmin,
        vipLevel: msg.vipLevel || 0,
        vipTitle: msg.vipTitle || ''
      }, msg.isImage === true, msg.image);
      {
        const isSubtitleMsg = msg.isSubtitle || (msg.message && msg.message.indexOf('【字幕】') === 0);
        if (msg.effectKey && window.EffectsPlayer && !isSubtitleMsg) {
          setTimeout(() => {
            const c = document.getElementById('chatMessages');
            const last = c ? c.lastElementChild : null;
            if (last) EffectsPlayer.playMessageEffect(msg.effectKey, last);
          }, 100);
        }
      }
      break;

    case 'offer':
      if (msg.mediaType === 'localMusic') {
        if (typeof handleLocalMusicOffer === 'function') await handleLocalMusicOffer(msg);
      } else if (msg.mediaType === 'roomBgm') {
        if (window.RoomBgm && RoomBgm.handleOffer) await RoomBgm.handleOffer(msg);
      } else {
        await handleOffer(msg);
      }
      break;

    case 'answer':
      if (msg.mediaType === 'localMusic') {
        if (typeof handleLocalMusicAnswer === 'function') await handleLocalMusicAnswer(msg);
      } else if (msg.mediaType === 'roomBgm') {
        if (window.RoomBgm && RoomBgm.handleAnswer) await RoomBgm.handleAnswer(msg);
      } else {
        await handleAnswer(msg);
      }
      break;

    case 'ice_candidate':
      if (msg.mediaType === 'localMusic') {
        if (typeof handleLocalMusicIceCandidate === 'function') await handleLocalMusicIceCandidate(msg);
      } else if (msg.mediaType === 'roomBgm') {
        if (window.RoomBgm && RoomBgm.handleIceCandidate) await RoomBgm.handleIceCandidate(msg);
      } else {
        await handleIceCandidate(msg);
      }
      break;

    case 'room_bgm_status':
      if (window.RoomBgm && RoomBgm.handleStatus) RoomBgm.handleStatus(msg);
      break;

    case 'media_lock':
      if (typeof VrMedia !== 'undefined') VrMedia.onMediaLock(msg);
      break;
    case 'media_lock_denied':
      if (typeof VrMedia !== 'undefined') VrMedia.onMediaLockDenied(msg);
      break;

    case 'music_order':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicOrder(msg);
      break;
    case 'music_remove':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicRemove(msg);
      break;
    case 'music_play':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicPlay(msg);
      break;
    case 'music_pause':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicPause(msg);
      break;
    case 'music_next':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicNext(msg);
      break;
    case 'music_seek':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicSeek(msg);
      break;
    case 'music_position':
      if (typeof VrMedia !== 'undefined') VrMedia.onMusicPosition(msg);
      break;

    case 'room_fund':
      if (window.RoomFund && RoomFund.handleBroadcast) RoomFund.handleBroadcast(msg.fund);
      break;

    case 'candle_rain_start':
      if (window.CandleRain && CandleRain.handleStart) CandleRain.handleStart(msg.rain);
      break;
    case 'candle_rain_grab':
      if (window.CandleRain && CandleRain.handleGrab) CandleRain.handleGrab(msg.grab);
      break;

    case 'room_expired':
      SkyAlert.show(msg.message || '房间已到期').then(() => { window.location.href = LOBBY_URL; });
      break;

    case 'room_closed':
      SkyAlert.show(msg.message || '房间已被关闭').then(() => { window.location.href = LOBBY_URL; });
      break;

    case 'error':
      handleServerError(msg);
      break;

    default:
      break;
  }
}

function handleServerError(msg) {
  if (window.SkyLoading) window.SkyLoading.hide(true);
  if (msg.code === 'ROOM_BANNED' || msg.code === 'ROOM_NOT_FOUND' || msg.code === 'ROOM_FULL' || msg.code === 'KICKED' || msg.code === 'BANNED') {
    SkyAlert.show(msg.message || '无法进入房间', '提示').then(() => { window.location.href = LOBBY_URL; });
    return;
  }
  if (msg.code === 'PASSWORD_REQUIRED' || msg.code === 'WRONG_PASSWORD') {
    SkyPrompt.show('该房间需要密码，请输入房间密码', '', '进入房间').then(pw => {
      if (!pw) { window.location.href = LOBBY_URL; return; }
      sessionStorage.setItem('roomPassword', pw);
      pendingRejoin = true;
      connectWebSocket();
    });
    return;
  }
  if (msg.code === 'NAME_TAKEN') {
    SkyPrompt.show('该昵称已被占用，请换一个昵称', nickname, '修改昵称').then(nn => {
      if (!nn) { window.location.href = LOBBY_URL; return; }
      nickname = String(nn).slice(0, 20);
      window.nickname = nickname;
      localStorage.setItem('skyNickname', nickname);
      pendingRejoin = true;
      connectWebSocket();
    });
    return;
  }
  if (msg.code === 'CHAT_FLOOD') {
    appendChat('', msg.message, false, true);
    if (msg.muted && window.setChatInputMuted) setChatInputMuted(msg.remainSec || 0, !!msg.permanent);
    return;
  }
  if (msg.code === 'CHAT_MUTED') {
    appendChat('', msg.message, false, true);
    if (msg.muted && window.setChatInputMuted) setChatInputMuted(0, true, '🔇 ' + (msg.message || '你已被禁言'));
    return;
  }
  if (msg.code === 'CHAT_FLOOD' || msg.code === 'NO_MUSIC' || msg.code === 'NO_SCREEN' || msg.code === 'NO_CAMERA') {
    appendChat('', msg.message, false, true);
    return;
  }
  SkyToast.error(msg.message || '操作失败');
}

/* ==================== 初始化 ==================== */
// 取客户端公网 IP（用于服务端封禁判定）。失败或超时都不阻塞进房。
async function fetchClientIP() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const r = await fetch('https://api.ipify.org?format=json', { signal: ctrl.signal });
    clearTimeout(timer);
    const d = await r.json();
    if (d && d.ip) clientPublicIP = d.ip;
  } catch (e) { /* 忽略：服务端会回退到连接来源 IP */ }
}

async function init() {
  const params = new URLSearchParams(location.search);
  roomId = params.get('room') || '';
  if (!roomId) {
    const m = location.pathname.match(/\/room\/(.+)/);
    if (m) roomId = m[1];
  }
  if (!roomId) {
    document.body.innerHTML = '<div style="padding:40px 20px;text-align:center;color:#e8eaf6;">缺少房间号，请通过房间邀请链接进入。</div>';
    return;
  }
  window.currentRoomId = roomId;
  const roomName = decodeURIComponent(params.get('name') || '星空房间');
  window.currentRoomName = roomName;
  const titleEl = document.getElementById('roomTitle');
  if (titleEl) titleEl.textContent = '🔴 ' + roomName;

  // 直播画面自适应：视频元数据/分辨率变化（含屏幕共享切摄像头）与窗口缩放时重算大屏宽度
  const liveVideoEl = document.getElementById('lrScreenVideo');
  if (liveVideoEl) {
    liveVideoEl.addEventListener('loadedmetadata', fitLiveScreen);
    liveVideoEl.addEventListener('resize', fitLiveScreen);
  }
  window.addEventListener('resize', fitLiveScreen);

  nickname = localStorage.getItem('skyNickname') || '光之子';
  window.nickname = nickname;
  window.myUserId = null;

  // 同步头像（localStorage 缺失时回填）
  if (!localStorage.getItem('skyAvatar') && getToken()) {
    fetch((window.API_BASE || '/sky/api') + '/auth/me', { headers: { Authorization: 'Bearer ' + getToken() } })
      .then(r => r.json())
      .then(res => { if (res.code === 200 && res.data && res.data.avatar) localStorage.setItem('skyAvatar', res.data.avatar); })
      .catch(() => {});
  }

  loadAvatarConfig();
  loadVipLevelConfigs();
  renderSeats();

  if (window.SoundManager) SoundManager.init();
  if (window.RoomInfo && RoomInfo.init) RoomInfo.init();
  if (window.VrMedia) VrMedia.init();
  if (typeof updateTurnStatusUI === 'function') updateTurnStatusUI('checking');

  await ensureLogin();
  myUserId = readUserIdFromToken();
  window.myUserId = myUserId;
  currentUserId = myUserId;
  if (window.CurrencySystem && myUserId && CurrencySystem.init) CurrencySystem.init(myUserId);
  loadMyLevel();

  if (typeof startTurnMonitor === 'function') startTurnMonitor();
  if (window.FeaturePricing && FeaturePricing.startCandleRefresh) FeaturePricing.startCandleRefresh(15000);

  fetchClientIP().finally(() => connectWebSocket());

  // 礼物面板常驻展开：进房即加载礼物与赠送对象
  setTimeout(() => {
    try {
      loadGiftUserList();
      renderGiftQtyPresets();
      loadGiftCatalog();
    } catch (e) { /* ignore */ }
  }, 300);
}

window.addEventListener('beforeunload', () => {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'leave' }));
    const token = localStorage.getItem('skyToken');
    if (token) {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', (window.API_BASE || '/sky/api') + '/offline', false);
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      xhr.send();
    }
  } catch (e) { /* ignore */ }
});

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

/* ==================== 刷新房间（与 room.html 一致） ==================== */
// 房主直播中：把仍然有效的视频轨重新挂到刷新后新建的视频 sender 上，并重新广播直播形态
function lrReapplyLiveVideo() {
  if (!liveMode || !liveVideoTrack) return;
  videoSenders.forEach(sender => { try { sender.replaceTrack(liveVideoTrack); } catch (e) {} });
  send({ type: liveMode === 'screen' ? 'screen_share' : 'camera_share', enabled: true });
}

// 只关闭自己对外推流的连接（send_*）；保留正在接收他人共享的连接（recv_*）
function lrCloseLocalMusicSenders() {
  if (typeof localMusicPCs === 'undefined' || !localMusicPCs) return;
  Array.from(localMusicPCs.keys()).forEach(key => {
    if (String(key).indexOf('send_') !== 0) return;
    const pc = localMusicPCs.get(key);
    if (pc) { try { pc.close(); } catch (e) {} }
    localMusicPCs.delete(key);
  });
}

async function lrSoftRefreshCleanup(setStep) {
  await setStep('停止字幕识别…');
  if (window.Subtitle) {
    Subtitle._started = false;
    try { Subtitle.stop(); } catch (e) {}
    try { Subtitle.pause('soft-refresh'); } catch (e) {}
  }

  await setStep('清理语音连接…');
  pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
  pcs.clear();
  if (typeof videoSenders !== 'undefined' && videoSenders) videoSenders.clear();
  lrCloseLocalMusicSenders();
  audioDetectorManager.destroy();
  document.querySelectorAll('audio[data-peer]').forEach(el => el.remove());
}

// 快速刷新：不重连 WebSocket —— 重建语音连接 + 刷新界面，其他用户无感知
async function lrSoftRefreshQuick(setStep) {
  await lrSoftRefreshCleanup(setStep);

  // 直播间只有房主需要麦克风（观众只收流）
  if (isRoomOwner()) {
    await setStep('重新获取麦克风…');
    if (localStream) localStream.getTracks().forEach(t => t.stop());
    localStream = null;
    await acquireOwnerMedia();
  }

  await setStep('重建语音连接…');
  const peerIds = [];
  peersData.forEach((_, pid) => peerIds.push(pid));
  for (let i = 0; i < peerIds.length; i++) {
    try { await createOffer(peerIds[i]); } catch (e) {}
    await new Promise(r => setTimeout(r, 50));
  }
  // 仍在共享本地音乐时重建推流连接
  if (typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing &&
      typeof localMusicStream !== 'undefined' && localMusicStream) {
    peersData.forEach((_, pid) => {
      if (pid !== myId) { try { createLocalMusicOffer(pid); } catch (e) {} }
    });
  }
  // 房主直播中：恢复直播画面
  lrReapplyLiveVideo();

  await setStep('刷新界面…');
  renderSeats();
  renderControlsBar();
  if (typeof updateLiveStateUI === 'function') { try { updateLiveStateUI(); } catch (e) {} }

  await setStep('初始化模块…');
  if (window.SoundManager) { try { SoundManager.init(); } catch (e) {} }
  if (window.TTS && window.TTS.init) { try { TTS.init(); } catch (e) {} }
  if (window.Subtitle && window.Subtitle.supported !== false) {
    Subtitle._started = false;
    const wantSubtitle = window.RoomPrefs ? RoomPrefs.get('subtitle') : true;
    if (wantSubtitle && !isMuted) {
      try { Subtitle.start(nickname, myId); Subtitle._started = true; } catch (e) {}
    }
  }
  if (window.RoomPrefs) { try { RoomPrefs.applyAll({ withSubtitle: false }); } catch (e) {} }
  if (window.RoomBgm) { try { RoomBgm.init(); } catch (e) {} }
  if (typeof VrMedia !== 'undefined' && VrMedia.refreshEntryStates) {
    try { VrMedia.refreshEntryStates(); } catch (e) {}
  }
}

// 深度重连：重连 WebSocket，其他用户会看到你短暂离开后重新加入
async function lrSoftRefreshDeep(setStep) {
  await lrSoftRefreshCleanup(setStep);

  await setStep('重新连接服务器…');
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }
  if (roomPingTimer) { clearInterval(roomPingTimer); roomPingTimer = null; }
  const oldWs = ws;
  ws = null;
  if (oldWs) {
    try { oldWs.onclose = null; oldWs.onerror = null; } catch (e) {}
    try { oldWs.close(1000, 'soft-refresh'); } catch (e) {}
  }
  pendingRejoin = false;
  connectWebSocket();

  let waited = 0;
  while ((!ws || ws.readyState !== WebSocket.OPEN) && waited < 50) {
    await new Promise(r => setTimeout(r, 100));
    waited++;
  }
  await setStep('等待房间同步…');
  await new Promise(r => setTimeout(r, 1200));
  // 重连后（joined 已重建连接）恢复仍在进行的本地音乐共享与直播画面
  if (typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing &&
      typeof localMusicStream !== 'undefined' && localMusicStream) {
    peersData.forEach((_, pid) => {
      if (pid !== myId) { try { createLocalMusicOffer(pid); } catch (e) {} }
    });
  }
  lrReapplyLiveVideo();
}

function softRefreshRoom(opts) {
  opts = opts || {};
  return window.SkyRoomRefresh.run(opts.reconnectWS ? 'deep' : 'quick', {
    quick: lrSoftRefreshQuick,
    deep: lrSoftRefreshDeep
  });
}

window.showSoftRefreshDialog = function () {
  if (!window.SkyRoomRefresh) return;
  window.SkyRoomRefresh.showDialog(function (mode) {
    if (mode) softRefreshRoom({ reconnectWS: mode === 'deep' });
  });
};

/* ==================== 大屏底部控制条自动隐藏 ==================== */
// 大屏区域内 3 秒无操作 → 控制条淡出隐藏；移动鼠标/触摸 → 立即重新显示
// 悬停在控制条上、或任意抽屉（声音/更多/用户面板）打开时暂不隐藏
(function initScreenBarAutoHide() {
  const screenEl = document.getElementById('lrScreen');
  const bar = document.querySelector('.lr-screen-bar');
  if (!screenEl || !bar) return;
  const HIDE_DELAY = 3000;
  let hideTimer = null;

  function hasOpenSheet() {
    return !!document.querySelector('.vr-sheet.active');
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function check() {
      if (hasOpenSheet()) { hideTimer = setTimeout(check, HIDE_DELAY); return; }
      try { if (bar.matches(':hover')) { hideTimer = setTimeout(check, HIDE_DELAY); return; } } catch (e) {}
      bar.classList.add('bar-auto-hidden');
    }, HIDE_DELAY);
  }

  function showBar() {
    bar.classList.remove('bar-auto-hidden');
    scheduleHide();
  }

  screenEl.addEventListener('mousemove', showBar);
  screenEl.addEventListener('mousedown', showBar);
  screenEl.addEventListener('touchstart', showBar, { passive: true });
  // 鼠标移出大屏区域后，同样按延时隐藏
  screenEl.addEventListener('mouseleave', scheduleHide);
  showBar();
})();
