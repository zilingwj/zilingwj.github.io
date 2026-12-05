// voice-room.js — 纯语音房间（移动端模板）核心逻辑
// 说明：
//   - 本页是「纯语音房间」模板：只做语音 + 社交 + 房间运营，不包含任何视频功能
//     （屏幕共享 / 摄像头共享 / 本地视频 / 点歌视频画面 均已移除，点歌仅保留音频播放）。
//   - 尽量复用站点既有独立模块：icons / sky-dialog / emoji-picker / chat-toolbar /
//     audio-device / voice-effects / effects-player / connection-monitor / subtitle /
//     currency-system / room-fund / preferences / sound-manager / room-upgrade /
//     room-expire / room-friends / avatar-frame / room-info / candle-rain / room-bgm /
//     local-music-share（媒体部分见 voice-room-media.js）。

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
// 语音连接方式：'p2p' 原有 P2P 直连（默认，逻辑不变）/ 'sfu' LiveKit（见 voice-sfu.js）
let mediaMode = 'p2p';

/* ==================== 语音通道徽标（顶部栏 #voiceModeBadge） ==================== */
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
      // 关闭浏览器 ML「语音隔离」：它会把呼吸、尾音、环境底噪当成噪声掐掉，声音发干、断续
      voiceIsolation: false,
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
  setMutedState(!isMuted);
  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  }
  if (window.Subtitle && Subtitle.enabled) {
    if (isMuted) Subtitle.pause('麦克风静音');
    else Subtitle.resume('麦克风开启');
  }
  // SFU 模式同步静音状态到 LiveKit（P2P 模式仅靠 track.enabled 即可，无需额外处理）
  if (mediaMode === 'sfu' && window.SkySfu) SkySfu.setMuted(isMuted);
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
            // SFU 模式：把变声后的新轨道替换发布到 LiveKit
            if (mediaMode === 'sfu' && window.SkySfu && SkySfu.replaceAudioTrack) {
              SkySfu.replaceAudioTrack(newTrack);
            }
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
  if (typeof monitorICEConnection === 'function') monitorICEConnection(pc, 'audio-' + targetId, targetId);
  if (localStream) localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

  pc.onicecandidate = e => {
    if (e.candidate) {
      send({ type: 'ice_candidate', to: targetId, candidate: e.candidate, mediaType: 'audio' });
    } else if (typeof detectConnectionTypeForPeer === 'function') {
      setTimeout(() => detectConnectionTypeForPeer(pc, targetId), 1000);
    }
  };
  pc.ontrack = e => {
    const stream = e.streams[0];
    const audio = new Audio();
    audio.srcObject = stream;
    audio.autoplay = true;
    audio.muted = false;
    audio.volume = 1.0;
    audio.style.display = 'none';
    audio.setAttribute('data-peer', targetId);
    document.body.appendChild(audio);
    audio.play().catch(() => {
      const unlock = () => { audio.play().catch(() => {}); document.removeEventListener('click', unlock); };
      document.addEventListener('click', unlock);
    });
    setupAudioDetection(stream, targetId);
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed' && peersData.has(targetId) && ws && ws.readyState === WebSocket.OPEN) {
      setTimeout(() => { if (peersData.has(targetId)) createOffer(targetId); }, 2000);
    }
  };
  pcs.set(targetId, pc);
  return pc;
}

async function createOffer(targetId) {
  const pc = createPC(targetId);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'offer', to: targetId, sdp: offer.sdp, mediaType: 'audio' });
  } catch (e) { /* ignore */ }
}

async function handleOffer(msg) {
  // SFU 模式下人声经 LiveKit 转发，忽略 P2P 音频协商（本地音乐等其他通道各自独立，不受影响）
  if (mediaMode === 'sfu') return;
  const pc = createPC(msg.from);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: msg.sdp }));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'answer', to: msg.from, sdp: answer.sdp, mediaType: 'audio' });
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
  document.querySelectorAll('audio[data-peer="' + peerId + '"]').forEach(el => el.remove());
  audioDetectorManager.removeDetector(peerId);
}

/* ==================== 麦位渲染 ==================== */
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

/* ==================== 等级数据补全 ==================== */
// 语音厅信令不一定带 level，缺失时用 public-info 接口按 userId 补全（带缓存，避免重复请求）。
const _lvlCache = {};
const _lvlFetching = {};
function refreshSeatLevel(seat) {
  const userId = seat.userId;
  if (!userId) return;
  // 信令里已经带了真实等级（>0 的数字）-> 直接采用，不再请求
  const raw = seat.isMe ? window.myLevel : (peersData.get(seat.id) || {}).level;
  const srcLevel = Number(raw);
  if (!isNaN(srcLevel) && srcLevel > 0) { _lvlCache[userId] = srcLevel; applySeatLevel(seat, srcLevel); return; }
  // 已缓存过则直接套用
  if (_lvlCache[userId] != null) { applySeatLevel(seat, _lvlCache[userId]); return; }
  // 否则按 userId 去接口拉真实等级（带防重与缓存）
  if (_lvlFetching[userId]) return;
  _lvlFetching[userId] = true;
  fetch('/sky/api/user/public-info?userId=' + encodeURIComponent(userId))
    .then(r => r.json())
    .then(d => {
      const lv = (d && d.code === 200 && d.data && !isNaN(Number(d.data.level)) && Number(d.data.level) > 0) ? Number(d.data.level) : null;
      if (lv != null) {
        _lvlCache[userId] = lv;
        applySeatLevel(seat, lv);
      }
    })
    .catch(() => {})
    .finally(() => { _lvlFetching[userId] = false; });
}
function applySeatLevel(seat, lv) {
  if (seat.isMe) window.myLevel = lv;
  else { const s = peersData.get(seat.id); if (s) s.level = lv; }
  const badge = document.querySelector('#seat-' + (seat.isMe ? (myId || 'me') : seat.id) + ' .vr-seat-level');
  if (badge) badge.textContent = 'Lv.' + lv;
  if (currentSheetPeer === seat.id) {
    const sub = document.querySelector('#vrUserSheetBody .vr-user-sub');
    if (sub) sub.textContent = 'LV' + lv;
  }
}

function renderSeats() {
  const container = document.getElementById('seatsContainer');
  if (!container) return;

  const seats = [];
  const info = window.roomInfo || {};
  seats.push({
    id: myId || 'me',
    userId: myUserId,
    nickname: nickname,
    isMe: true,
    isOccupied: true,
    isMuted: isMuted,
    isOwner: !!info.isOwner,
    isAdmin: !!info.isAdmin,
    isChatMuted: !!info.isChatMuted,
    noMusic: !!info.noMusic,
    vipLevel: info.vipLevel || 0,
    vipTitle: info.vipTitle || '',
    equippedEffects: window.myEquippedEffects || {},
    level: window.myLevel || 1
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
      isOwner: data.isOwner || false,
      isAdmin: data.isAdmin || false,
      isChatMuted: data.isChatMuted || false,
      noMusic: data.noMusic || false,
      vipLevel: data.vipLevel || 0,
      vipTitle: data.vipTitle || '',
      equippedEffects: data.equippedEffects || {},
      level: data.level
    });
  });

  while (seats.length < maxPeers) seats.push({ isOccupied: false });
  window.seats = seats;

  container.innerHTML = seats.map((seat, index) => {
    if (!seat.isOccupied) {
      return '<div class="vr-seat is-empty"><span>＋ 等待相遇</span></div>';
    }
    const myAvatar = localStorage.getItem('skyAvatar') || '';
    const avatarId = seat.isMe ? myAvatar : (seat.avatar || '');
    const fallbackIconName = ['candle', 'star', 'butterfly', 'sparkle'][index % 4];
    const frameKey = (seat.isMe
      ? ((window.myEquippedEffects && window.myEquippedEffects.avatar_frame) || (window.AvatarFrame && AvatarFrame.getMyFrameKey()) || null)
      : (seat.equippedEffects && seat.equippedEffects.avatar_frame)) || null;

    let avatarHTML = avatarId
      ? '<img src="' + window.getAvatarUrl(avatarId) + '" class="seat-avatar-img" data-avatar-id="' + avatarId + '" data-avatar-level="' +
        (avatarLevelMap[avatarId] || 1) + '" onerror="handleAvatarError(this,\'' + fallbackIconName + '\',30)">'
      : icon(fallbackIconName, { size: 30 });
    if (window.AvatarFrame && frameKey) avatarHTML = AvatarFrame.wrap(avatarHTML, frameKey);

    const connBadge = seat.isMe
      ? (typeof getMyConnectionBadgeHTML === 'function' ? getMyConnectionBadgeHTML() : '')
      : (typeof getConnectionBadgeHTML === 'function' ? getConnectionBadgeHTML(seat.id) : '');

    const micFlag = seat.isMuted
      ? '<div class="vr-mic-flag">' + icon('micOff', { size: 10 }) + '</div>'
      : '';

    return '<div class="vr-seat' + (seat.isMe ? ' is-me' : '') + '" id="seat-' + seat.id + '" data-peer-id="' + seat.id + '" data-user-id="' + (seat.userId || '') + '" oncontextmenu="showUserContextMenu(event, \'' + seat.id + '\', ' + seat.isMe + '); return false;">' +
      micFlag +
      '<div class="avatar-glow"><div class="avatar-inner">' + avatarHTML + '</div></div>' +
      '<div class="voice-waves' + ((!seat.isMuted && !seat.isMe) ? ' active' : '') + '" id="waves-' + seat.id + '"><span></span><span></span><span></span><span></span></div>' +
      '<span class="peer-name">' + escapeHtml(seat.nickname) + (seat.isMe ? '<span class="vr-self-tag"> (我)</span>' : '') + '</span>' +
      '<span class="vr-seat-level">Lv.' + (seat.level || 1) + '</span>' +
      '<div class="vr-seat-badges">' + getRoleBadge(seat) + getVipBadge(seat) + connBadge + getRestrictBadges(seat) + '</div>' +
    '</div>';
  }).join('');

  // 补全等级（信令未带时按 userId 异步拉取）
  seats.forEach(seat => { if (seat.isOccupied && seat.userId) refreshSeatLevel(seat); });

  // 麦位点击（事件委托）
  if (!container._vrBound) {
    container._vrBound = true;
    container.addEventListener('click', e => {
      const seatEl = e.target.closest('.vr-seat');
      if (!seatEl || seatEl.classList.contains('is-empty')) return;
      const peerId = seatEl.getAttribute('data-peer-id');
      openUserSheet(peerId);
    });
  }

  updatePeerCount();
  renderControlsBar();
  if (typeof VrMedia !== 'undefined' && VrMedia.refreshEntryStates) VrMedia.refreshEntryStates();
}

function updatePeerCount() {
  const countEl = document.getElementById('peerCount');
  if (countEl) countEl.textContent = String(1 + peersData.size);
  const maxEl = document.getElementById('maxPeerCount');
  if (maxEl) maxEl.textContent = String(maxPeers);
}

function renderControlsBar() {
  const micBtn = document.getElementById('vrMicBtn');
  if (micBtn) {
    micBtn.classList.toggle('off', isMuted);
    const iconEl = micBtn.querySelector('.sky-icon');
    if (iconEl) iconEl.innerHTML = icon(isMuted ? 'micOff' : 'mic', { size: 22 });
    const label = document.getElementById('vrMicLabel');
    if (label) label.textContent = isMuted ? '已静音' : '麦克风';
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
  // 高音质采集插件：在声音抽屉内注入开关与采集源选择（仅插件在线时显示）
  if (window.HQMic && typeof HQMic.renderControls === 'function') {
    HQMic.renderControls(document.getElementById('vrAudioSheet'));
  }
  renderControlsBar();
}

// 高音质插件探测/状态变化后刷新声音抽屉
document.addEventListener('hqmic:refresh', renderAudioSheet);

/* ==================== 抽屉（聊天 / 更多） ==================== */
let chatPanelOpen = false;
let chatUnread = 0;

function toggleChatPanel() {
  const sheet = document.getElementById('vrChatSheet');
  if (!sheet) return;
  chatPanelOpen = !sheet.classList.contains('active');
  sheet.classList.toggle('active', chatPanelOpen);
  if (chatPanelOpen) {
    chatUnread = 0;
    updateChatUnread();
    const wrap = document.getElementById('chatMessagesWrapper');
    if (wrap) setTimeout(() => { wrap.scrollTop = wrap.scrollHeight; }, 60);
    const input = document.getElementById('chatInput');
    if (input && window.innerWidth > 720) setTimeout(() => input.focus(), 200);
  }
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

// 兼容「自己」：peersData 不含自己，这里合成一份用于弹出用户面板
function getSeatPeerData(peerId) {
  if (peerId === myId) {
    const info = window.roomInfo || {};
    return {
      nickname: nickname,
      userId: myUserId,
      avatar: localStorage.getItem('skyAvatar') || '',
      isMe: true,
      isMuted: isMuted,
      isOwner: !!info.isOwner,
      isAdmin: !!info.isAdmin,
      isChatMuted: !!info.isChatMuted,
      noMusic: !!info.noMusic,
      vipLevel: info.vipLevel || 0,
      vipTitle: info.vipTitle || '',
      level: window.myLevel || 1
    };
  }
  return peersData.get(peerId);
}

function openUserSheet(peerId) {
  const data = getSeatPeerData(peerId);
  if (!data) return;
  const isMe = !!data.isMe;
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
  if (data.userId && !isMe) {
    actions += '<div class="vr-list-item" data-act="friend">' + icon('userPlus', { size: 18 }) + '<span>加好友</span></div>';
    actions += '<div class="vr-list-item" data-act="chat">' + icon('effectMessage', { size: 18 }) + '<span>私聊</span></div>';
  }
  if (isMgr && !isMe) {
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

/* ==================== 用户卡片右键菜单（复用 room 页交互） ==================== */
// 与 room.js 的 showUserContextMenu 保持一致的交互：悬浮菜单 + 图标项 + 危险项红色。
// 动作映射到语音厅已有的 send(...) / handleUserAction 能力，不引入 room.js 专属弹窗。
function showUserContextMenu(e, peerId, isMe) {
  hideUserContextMenu();

  const myInfo = window.roomInfo || {};
  const isOwner = !!myInfo.isOwner;
  const isAdmin = !!myInfo.isAdmin;
  const canManage = (isOwner || isAdmin) && !isMe;

  let data;
  if (isMe) {
    data = {
      nickname: nickname,
      userId: myUserId,
      isMuted: isMuted,
      isOwner: isOwner,
      isAdmin: isAdmin,
      isChatMuted: !!myInfo.isChatMuted,
      noMusic: !!myInfo.noMusic,
      level: window.myLevel || 1
    };
  } else {
    data = peersData.get(peerId);
  }
  if (!data) return;

  const targetName = data.nickname || '用户';
  const targetUserId = isMe ? myUserId : (data.userId || null);

  const items = [];

  // 查看用户信息（始终可用：自己或他人）
  if (targetUserId) {
    items.push({
      icon: icon('person', { size: 16 }),
      label: '查看用户信息',
      onClick: () => { if (typeof showUserInfoDialog === 'function') showUserInfoDialog(targetUserId, targetName); }
    });
    items.push({ divider: true });
  }

  if (canManage) {
    const tIsMuted = !!data.isMuted;
    const tIsChatMuted = !!data.isChatMuted;
    const tNoMusic = !!data.noMusic;
    const tIsOwner = !!data.isOwner;
    const tIsAdmin = !!data.isAdmin;

    items.push({
      icon: tIsMuted ? icon('mic', { size: 16 }) : icon('micOff', { size: 16 }),
      label: tIsMuted ? '解除静音' : '强制静音',
      onClick: () => { send({ type: 'room_admin_action', action: tIsMuted ? 'force_unmute' : 'force_mute', targetPeerId: peerId }); }
    });
    items.push({
      icon: tIsChatMuted ? icon('chatOff', { size: 16 }) : icon('megaphone', { size: 16 }),
      label: tIsChatMuted ? '解除禁言' : '禁言',
      onClick: () => { send({ type: 'room_mute_user', targetPeerId: peerId, muted: !tIsChatMuted }); }
    });
    items.push({
      icon: tNoMusic ? icon('music', { size: 16 }) : icon('musicOff', { size: 16 }),
      label: tNoMusic ? '允许点歌' : '禁止点歌',
      onClick: () => { send({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'music', restricted: !tNoMusic }); }
    });
    items.push({ divider: true });
    if (isOwner && !tIsOwner) {
      items.push({
        icon: tIsAdmin ? icon('userMinus', { size: 16 }) : icon('userPlus', { size: 16 }),
        label: tIsAdmin ? '取消管理员' : '设为管理员',
        onClick: () => { send({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: !tIsAdmin }); }
      });
    }
    if (isOwner && !isMe && !tIsOwner) {
      items.push({
        icon: icon('transfer', { size: 16 }),
        label: '转让房主',
        danger: true,
        onClick: () => {
          if (typeof SkyConfirm !== 'undefined' && SkyConfirm.show) {
            SkyConfirm.show('确定把房主转让给「' + escapeHtml(targetName) + '」？', '转让房主', { danger: true }).then(ok => {
              if (ok) send({ type: 'room_transfer_owner', targetPeerId: peerId });
            });
          } else {
            send({ type: 'room_transfer_owner', targetPeerId: peerId });
          }
        }
      });
    }
    if (!tIsOwner) {
      items.push({ divider: true });
      items.push({
        icon: icon('ban', { size: 16 }),
        label: '踢出并拉黑',
        danger: true,
        onClick: () => {
          if (typeof SkyConfirm !== 'undefined' && SkyConfirm.show) {
            SkyConfirm.show('确定将「' + escapeHtml(targetName) + '」踢出并拉黑？', '确认', { danger: true }).then(ok => {
              if (ok) send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
            });
          } else {
            send({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
          }
        }
      });
    }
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

  // 所有人：非自己时的社交项
  if (!isMe) {
    if (items.length) items.push({ divider: true });
    if (targetUserId) {
      items.push({
        icon: icon('userPlus', { size: 16 }),
        label: '加好友',
        onClick: () => { if (window.addFriendById) window.addFriendById(targetUserId); }
      });
      items.push({
        icon: icon('effectMessage', { size: 16 }),
        label: '私聊',
        onClick: () => { if (window.openFloatingChat) window.openFloatingChat(targetUserId, targetName, data.avatar || ''); }
      });
    }
  }

  if (items.length === 0) return;

  const menu = document.createElement('div');
  menu.id = 'vrUserContextMenu';
  menu.style.cssText =
    'position:fixed;z-index:9999;' +
    'background:rgba(20,20,30,0.95);' +
    'backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);' +
    'border:1px solid rgba(255,255,255,0.12);' +
    'border-radius:12px;' +
    'padding:6px 0;' +
    'min-width:180px;' +
    'max-height:80vh;' +
    'overflow-y:auto;' +
    'box-shadow:0 8px 32px rgba(0,0,0,0.5);' +
    'font-size:14px;' +
    'color:#fff;';

  const title = document.createElement('div');
  title.style.cssText = 'padding:8px 16px 6px;font-size:12px;color:rgba(255,255,255,0.5);border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:4px;';
  title.textContent = isMe ? '我的操作' : targetName;
  menu.appendChild(title);

  let _lastWasDivider = true;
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
    btn.style.cssText =
      'display:flex;align-items:center;gap:10px;' +
      'padding:8px 16px;cursor:pointer;' +
      'transition:background 0.15s;' +
      'color:' + (item.danger ? '#ef4444' : 'rgba(255,255,255,0.9)') + ';';
    btn.innerHTML = '<span style="display:inline-flex;width:18px;height:18px;align-items:center;justify-content:center;flex-shrink:0;">' + item.icon + '</span><span>' + item.label + '</span>';
    btn.onmouseenter = () => { btn.style.background = item.danger ? 'rgba(239,68,68,0.15)' : 'rgba(255,255,255,0.08)'; };
    btn.onmouseleave = () => { btn.style.background = 'transparent'; };
    btn.onclick = () => { item.onClick(); hideUserContextMenu(); };
    menu.appendChild(btn);
  });

  document.body.appendChild(menu);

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
  const menu = document.getElementById('vrUserContextMenu');
  if (menu) menu.remove();
}

// 屏蔽座位区域浏览器默认右键菜单（菜单自身已 preventDefault）
document.addEventListener('contextmenu', function (e) {
  const seat = e.target.closest('.vr-seat');
  if (seat) e.preventDefault();
});
// 滚动时关闭右键菜单
document.addEventListener('scroll', hideUserContextMenu, true);
// 点击菜单以外区域自动关闭
document.addEventListener('mousedown', function (e) {
  const menu = document.getElementById('vrUserContextMenu');
  if (menu && !menu.contains(e.target)) hideUserContextMenu();
}, true);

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

/* ==================== 房间升级 / 续费 ==================== */
async function openUpgradeList() {
  if (!window.RoomUpgrade) { showWarning('', '升级功能不可用', 2500, 'warning'); return; }
  await RoomUpgrade.loadFeatures();
  const features = RoomUpgrade.features || [];
  if (!features.length) { showWarning('', '当前房间暂无可升级功能', 2500, 'info'); return; }
  const body = document.getElementById('vrManageSheet') ? document.getElementById('vrManageBody') : null;
  const sheet = document.getElementById('vrManageSheet');
  if (!body || !sheet) return;
  body.innerHTML = '<div class="vr-group-title">点击查看并开通</div>' +
    features.map(f =>
      '<div class="vr-list-item" data-feat="' + escapeHtml(f.feature_name) + '">' +
        icon('gem', { size: 18 }) +
        '<span style="flex:1;">' + escapeHtml(f.feature_label || f.feature_name) + '</span>' +
        '<span class="vr-item-sub">' + (f.isEnabled ? '已开通' : ('🕯️' + f.currentPrice)) + '</span>' +
      '</div>').join('');
  body.querySelectorAll('[data-feat]').forEach(el => {
    el.addEventListener('click', () => {
      const f = features.find(x => x.feature_name === el.getAttribute('data-feat'));
      if (f && !f.isEnabled) RoomUpgrade.showUpgradeModal(f);
    });
  });
  sheet.classList.add('active');
}

function renewRoom() {
  if (!window.RoomExpire || typeof RoomExpire.showRenewDialog !== 'function') {
    showWarning('', '续费功能不可用', 2500, 'warning');
    return;
  }
  RoomExpire.showRenewDialog();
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

/* ==================== 语音连接方式运行时切换（P2P ↔ LiveKit SFU） ==================== */
// 只替换人声通道；本地音乐等其他 P2P 媒体连接（localMusicPCs 等）一律不动。
async function switchMediaMode(nextMode) {
  const prevMode = mediaMode;
  try {
    if (nextMode === 'sfu') {
      // 1) 销毁全部 P2P 人声连接及其远端 audio 元素（data-peer 仅人声使用）
      pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
      pcs.clear();
      peersData.forEach((_d, pid) => {
        document.querySelectorAll('audio[data-peer="' + pid + '"]').forEach(el => el.remove());
        audioDetectorManager.removeDetector(pid);
      });
      mediaMode = 'sfu';
      renderVoiceModeBadge('connecting');
      if (!window.SkySfu) throw new Error('SFU 语音模块未加载');
      // 2) 建立 LiveKit 连接并发布当前麦克风轨道（复用 localStream，含已应用的变声）
      await SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted });
      appendChat('', '🔊 语音连接已切换为 SFU 模式', false, true);
    } else {
      // 切回 P2P：先置模式（leave 的状态回调据此渲染 P2P 徽标），断开 LiveKit（不停止本地麦克风），再与现有麦位重建直连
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
      // 切 SFU 失败：取消 SFU 的后台自动重连，回到 P2P
      if (window.SkySfu) { try { await SkySfu.leave(); } catch (e2) {} }
      renderVoiceModeBadge();
    } else if (window.SkySfu) {
      // 切 P2P 失败：LiveKit 已断开，尝试重新进入 SFU 恢复人声（状态由其回调驱动徽标）
      try { await SkySfu.enter({ roomId: roomId, nickname: nickname, localStream: localStream, muted: isMuted }); } catch (e2) {}
    }
    showWarning('语音通道切换失败', (e && e.message) || '请尝试刷新房间', 6000, 'error');
  }
}

/* ==================== 离开房间 ==================== */
function leaveRoom() {
  try {
    if (typeof stopTurnMonitor === 'function') stopTurnMonitor();
    if (window.RoomBgm && RoomBgm.onLeave) RoomBgm.onLeave();
    if (window.VrMedia && VrMedia.stopAll) VrMedia.stopAll();
    if (window.SkySfu && mediaMode === 'sfu') { try { SkySfu.leave(); } catch (e) {} }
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
      // 仅在「SFU 模式 + 已启用高音质插件」时跳过原生麦采集：采集已由本机 Node 接管。
      // 仅在 SFU 下跳过——P2P 模式不走插件，必须保留原生麦，否则会无声音。
      const hqActive = mediaMode === 'sfu' && window.HQMic && HQMic.isEnabled && HQMic.isEnabled();
      if (hqActive) {
        localStream = null;
      } else {
        localStream = await acquireMicrophone();
      }
      if (localStream) {
        localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
        window.localStream = localStream;
        window.isMuted = isMuted;
        window.nickname = nickname;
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
      }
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
      if (targetType === 'voiceHall') break;
      const typeName = targetType === 'live' ? '直播厅' : (targetType === 'cinema' ? '放映厅' : '星耀厅');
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

    case 'media_mode_changed': {
      // 管理员在后台切换了本房间的语音连接方式：P2P ↔ LiveKit 立即切换，无需退出重进
      const nextMode = msg.mediaMode === 'sfu' ? 'sfu' : 'p2p';
      if (nextMode === mediaMode) break;
      switchMediaMode(nextMode);
      break;
    }

    case 'kicked_by_login':
      localStorage.removeItem('skyToken');
      localStorage.removeItem('skyUserId');
      SkyAlert.show(msg.message || '您的账号在其他地方登录').then(() => { window.location.href = '/sky/login.html'; });
      return;

    case 'joined': {
      myId = msg.peerId;
      window.myId = myId;
      window.myLevel = msg.level; // 注意：不要 || 1，否则缺失等级会被污染成 1 且不拉取接口
      // 语音连接方式由后台房间配置决定（默认 p2p，保持原逻辑）
      mediaMode = (msg.roomInfo && msg.roomInfo.mediaMode === 'sfu') ? 'sfu' : 'p2p';
      renderVoiceModeBadge('connecting');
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
          level: p.level,
          vipLevel: p.vipLevel || 0,
          vipTitle: p.vipTitle || '',
          equippedEffects: p.equippedEffects || {}
        });
        // P2P 模式：按 peerId 大小决定谁发起协商；SFU 模式人声走 LiveKit，不建 P2P 音频连接
        if (myId < p.peerId && mediaMode === 'p2p') createOffer(p.peerId);
      });
      if (msg.maxPeers) maxPeers = msg.maxPeers;
      if (msg.roomInfo) {
        window.roomInfo = msg.roomInfo;
        if (msg.roomInfo.isChatMuted) {
          appendChat('', '你已被禁言', false, true);
          if (window.setChatInputMuted) setChatInputMuted(0, true, '🔇 你已被禁言，无法发送消息');
        }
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
          const seatEl = document.querySelector('.vr-seat[data-peer-id="' + myId + '"]');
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
      // SFU 语音：WebSocket 进房完成后建立 LiveKit 音频通道（人声之外的一切仍走原 WS）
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
        level: msg.level,
        vipLevel: msg.vipLevel || 0,
        vipTitle: msg.vipTitle || '',
        equippedEffects: msg.equippedEffects || {}
      });
      renderSeats();
      appendChat('', (msg.nickname || '有人') + ' 加入了房间', false, true);
      if (window.TTS && TTS.playWelcome) setTimeout(() => TTS.playWelcome(msg.nickname), 500);
      if (msg.enterEffectKey && window.EffectsPlayer) {
        setTimeout(() => {
          const seatEl = document.querySelector('.vr-seat[data-peer-id="' + msg.peerId + '"]');
          EffectsPlayer.playEnterEffect(msg.enterEffectKey, seatEl, { nickname: msg.nickname, avatar: msg.avatar });
        }, 600);
      }
      if (window.SkyFriends && window.SoundManager) {
        let isFriend = !!msg.isFriend;
        const clientCheck = window.SkyFriends.isFriend(msg.userId);
        if (clientCheck === false) isFriend = false;
        if (isFriend) SoundManager.play('friendEnterRoom');
      }
      // SFU 模式下新成员的人声经 LiveKit 订阅，不发起 P2P 音频协商
      if (myId < msg.peerId && mediaMode === 'p2p') createOffer(msg.peerId);
      if (window.RoomBgm) RoomBgm.onPeerJoined(msg.peerId);
      if (typeof createLocalMusicOffer === 'function' && typeof isLocalMusicSharing !== 'undefined' && isLocalMusicSharing) {
        createLocalMusicOffer(msg.peerId);
      }
      break;

    case 'peer_left': {
      const left = peersData.get(msg.peerId);
      const leftName = msg.nickname || (left && left.nickname) || '光之子';
      cleanupPeer(msg.peerId);
      if (window.RoomBgm) RoomBgm.onPeerLeft(msg.peerId);
      peersData.delete(msg.peerId);
      if (typeof VrMedia !== 'undefined' && VrMedia.onPeerLeft) VrMedia.onPeerLeft();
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
        window.isMuted = isMuted; // 同步给 voice-sfu.js（重发轨道时保持被强制静音的状态）
        if (localStream) localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
        if (mediaMode === 'sfu' && window.SkySfu) SkySfu.setMuted(isMuted);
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
  if (titleEl) titleEl.textContent = '✨ ' + roomName;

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

  if (typeof startTurnMonitor === 'function') startTurnMonitor();
  if (window.FeaturePricing && FeaturePricing.startCandleRefresh) FeaturePricing.startCandleRefresh(15000);

  fetchClientIP().finally(() => connectWebSocket());
}

window.addEventListener('beforeunload', () => {
  try {
    if (window.SkySfu && mediaMode === 'sfu') { try { SkySfu.leave(); } catch (e) {} }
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
// 只关闭自己对外推流的连接（send_*）；保留正在接收他人共享的连接（recv_*），避免刷新后收不到别人的本地音乐
function vrCloseLocalMusicSenders() {
  if (typeof localMusicPCs === 'undefined' || !localMusicPCs) return;
  Array.from(localMusicPCs.keys()).forEach(key => {
    if (String(key).indexOf('send_') !== 0) return;
    const pc = localMusicPCs.get(key);
    if (pc) { try { pc.close(); } catch (e) {} }
    localMusicPCs.delete(key);
  });
}

// 快速刷新：不重连 WebSocket —— 重建语音连接 + 刷新界面，其他用户无感知
async function vrSoftRefreshQuick(setStep) {
  await setStep('停止字幕识别…');
  if (window.Subtitle) {
    Subtitle._started = false;
    try { Subtitle.stop(); } catch (e) {}
    try { Subtitle.pause('soft-refresh'); } catch (e) {}
  }

  // SFU 语音：不重建 P2P，只重连 LiveKit（本地麦克风轨道保持不变，其他用户无感知）
  if (mediaMode === 'sfu' && window.SkySfu) {
    await setStep('重建 SFU 语音连接…');
    try { await SkySfu.reconnect(); } catch (e) {}
    await setStep('刷新界面…');
    renderSeats();
    renderControlsBar();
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
    return;
  }

  await setStep('清理语音连接…');
  pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
  pcs.clear();
  vrCloseLocalMusicSenders();
  audioDetectorManager.destroy();
  document.querySelectorAll('audio[data-peer]').forEach(el => el.remove());

  await setStep('重新获取麦克风…');
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  // 仅在「SFU 模式 + 已启用高音质插件」时跳过原生麦采集（由本机 Node 接管），仅回退场景才用原生麦
  const hqActive = mediaMode === 'sfu' && window.HQMic && HQMic.isEnabled && HQMic.isEnabled();
  if (hqActive) {
    localStream = null;
  } else {
    localStream = await acquireMicrophone();
  }
  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
    if (window.voiceEffects) {
      try {
        const processed = await voiceEffects.processStream(localStream);
        if (processed) {
          localStream.getAudioTracks().forEach(t => localStream.removeTrack(t));
          processed.getAudioTracks().forEach(t => localStream.addTrack(t));
        }
      } catch (e) { /* ignore */ }
    }
    setupAudioDetection(localStream, myId);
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

  await setStep('刷新界面…');
  renderSeats();
  renderControlsBar();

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
}

// 深度重连：重连 WebSocket，其他用户会看到你短暂离开后重新加入
async function vrSoftRefreshDeep(setStep) {
  await setStep('停止字幕识别…');
  if (window.Subtitle) {
    Subtitle._started = false;
    try { Subtitle.stop(); } catch (e) {}
  }

  await setStep('清理语音连接…');
  pcs.forEach(pc => { try { pc.close(); } catch (e) {} });
  pcs.clear();
  vrCloseLocalMusicSenders();
  audioDetectorManager.destroy();
  document.querySelectorAll('audio[data-peer]').forEach(el => el.remove());

  await setStep('重新连接服务器…');
  // SFU 语音随 WS 一起断开；重连后 joined 会按最新房间模式自动重新进入 LiveKit
  if (window.SkySfu && mediaMode === 'sfu') { try { await SkySfu.leave(); } catch (e) {} }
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
  await new Promise(r => setTimeout(r, 600));
}

function softRefreshRoom(opts) {
  opts = opts || {};
  return window.SkyRoomRefresh.run(opts.reconnectWS ? 'deep' : 'quick', {
    quick: vrSoftRefreshQuick,
    deep: vrSoftRefreshDeep
  });
}

window.showSoftRefreshDialog = function () {
  if (!window.SkyRoomRefresh) return;
  window.SkyRoomRefresh.showDialog(function (mode) {
    if (mode) softRefreshRoom({ reconnectWS: mode === 'deep' });
  });
};
