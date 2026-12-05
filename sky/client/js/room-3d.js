/* ============================================================
 *  Sky Voice - 3D 星空聊天室
 *  Three.js 3D 场景 + WebRTC 语音通信
 * ============================================================ */

// ========== 全局配置 ==========
const ICE_SERVERS = [
  { urls: 'stun:lydn.qzz.io:3478' },
  { urls: 'turn:lydn.qzz.io:3478', username: '1111', credential: '1111' },
  { urls: 'turn:lydn.qzz.io:3478?transport=tcp', username: '1111', credential: '1111' }
];

// ========== 功能扣费系统 ==========
window.FeaturePricing = {
  _fallback: { music_order: 1, camera_share: 3, screen_share: 5 },

  async _fetchAllPrices() {
    try {
      const r = await fetch('/sky/api/feature/pricing');
      const d = await r.json();
      if (d.code === 200 && d.data) {
        const map = {};
        d.data.forEach(item => { map[item.feature_key] = item.price; });
        return map;
      }
      return { ...this._fallback };
    } catch (e) {
      return { ...this._fallback };
    }
  },

  async _fetchPrice(featureKey) {
    const all = await this._fetchAllPrices();
    return all[featureKey] !== undefined ? all[featureKey] : (this._fallback[featureKey] || 0);
  },

  // 付费功能统一入口：蜡烛充足走个人支付，蜡烛不足/游客走房间基金代付（礼物除外）
  async requestFeature(featureKey, featureLabel) {
    if (window.RoomFund && typeof window.RoomFund.requestFeature === 'function') {
      return await window.RoomFund.requestFeature(featureKey, featureLabel);
    }
    const price = await this._fetchPrice(featureKey);
    if (price === 0) return true;

    let candles = window.CurrencySystem ? CurrencySystem.getCandles() : 0;
    if (candles === 0) {
      try {
        const token = localStorage.getItem('skyToken') || '';
        const parts = token.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1]));
          const uid = payload.userId;
          if (uid) {
            const r = await fetch(`/sky/api/currency/info?userId=${uid}`);
            const d = await r.json();
            if (d.code === 200 && d.data) candles = d.data.candles || 0;
          }
        }
      } catch (e) {}
    }

    return new Promise((resolve) => {
      SkyConfirm.show(
        `使用「${featureLabel}」需要消耗 ${price} 根蜡烛\n当前拥有：${candles} 根`,
        '功能确认'
      ).then((confirmed) => {
        if (!confirmed) return resolve(false);
        const token = localStorage.getItem('skyToken') || '';
        fetch('/sky/api/feature/use', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token || ''}` },
          body: JSON.stringify({ featureKey })
        }).then(r => r.json()).then(data => {
          if (data.code === 200) {
            // 服务端已扣费，只需刷新本地余额显示
            if (window.FeaturePricing && window.FeaturePricing._updateCandleDisplay) {
              window.FeaturePricing._updateCandleDisplay();
            }
            resolve(true);
          } else {
            SkyToast.error(data.message || '扣费失败');
            resolve(false);
          }
        }).catch(() => { SkyToast.error('网络错误'); resolve(false); });
      });
    });
  },

  async updatePriceTags() {
    const allPrices = await this._fetchAllPrices();
    // 更新 class 方式的标签
    document.querySelectorAll('.feature-price-tag').forEach(el => {
      const fk = el.dataset.feature;
      const price = allPrices[fk] !== undefined ? allPrices[fk] : this._fallback[fk];
      if (price !== undefined) {
        el.textContent = `🕯️${price}`;
        el.title = `${price} 蜡烛/次`;
      }
    });
    // 更新 ID 方式的标签（3D工具栏）
    const idMap = {
      'shareScreenBtn3d': 'screen_share',
      'mvOrderBtn3d': 'music_order'
    };
    for (const [elId, fk] of Object.entries(idMap)) {
      const el = document.getElementById(elId);
      const price = allPrices[fk] !== undefined ? allPrices[fk] : this._fallback[fk];
      if (el && price !== undefined) {
        const tooltip = el.querySelector('.control-tooltip');
        if (tooltip) tooltip.textContent = tooltip.textContent.replace(/ 🕯️\d+/, '') + ` 🕯️${price}`;
        el.title = (el.title || '').replace(/ 🕯️\d+/, '') + ` 🕯️${price}`;
      }
    }
    this._updateCandleDisplay();
  },

  async _updateCandleDisplay() {
    let candles = window.CurrencySystem ? CurrencySystem.getCandles() : -1;
    if (candles <= 0) {
      try {
        const token = localStorage.getItem('skyToken') || '';
        const parts = token.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1]));
          const uid = payload.userId;
          if (uid) {
            const r = await fetch(`/sky/api/currency/info?userId=${uid}`);
            const d = await r.json();
            if (d.code === 200 && d.data) candles = d.data.candles || 0;
          }
        }
      } catch (e) {}
    }
    document.querySelectorAll('.candle-balance-display').forEach(el => {
      el.textContent = `🕯️${candles >= 0 ? candles : '?'}`;
    });
  },

  startCandleRefresh(intervalMs) {
    if (this._candleTimer) clearInterval(this._candleTimer);
    this._candleTimer = setInterval(() => this._updateCandleDisplay(), intervalMs || 15000);
    this._updateCandleDisplay();
  }
};

const AVATAR_COLORS = [
  0x00e5ff, // 青色
  0xffd700, // 金色
  0x7c4dff, // 紫色
  0xff6b9d, // 粉色
  0x4caf50, // 绿色
  0xff9800, // 橙色
  0x00bcd4, // 蓝绿
  0xe91e63  // 玫红
];

const MAX_PEERS = 4;
const ISLAND_RADIUS = 5;
const AVATAR_RADIUS = 0.6;

// 大屏幕配置 — 远处三个方向弧形排列
const SCREEN_Y = 9;
const SCREEN_DISTANCE = 16;
const SCREEN_CONFIG = {
  screenShare: { x: 0,     z: SCREEN_DISTANCE,      w: 10, h: 5.6, label: '屏幕共享', icon: '🖥️', color: 0x00e5ff },
  mvPlayer:    { x: -13.5, z: SCREEN_DISTANCE * 0.5, w: 7,  h: 3.9, label: 'MV 点播',  icon: '🎵', color: 0xff6b9d },
  subtitle:    { x: 13.5,  z: SCREEN_DISTANCE * 0.5, w: 7,  h: 3.9, label: '实时字幕', icon: '📝', color: 0x7c4dff }
};

// ========== 全局状态 ==========
let ws = null;
let myId = null;
let roomId = null;
let nickname = '';
let isMuted = false;
let localStream = null;
const pcs = new Map();
const peersData = new Map();
const avatarMap = new Map(); // peerId -> 3D avatar group
const audioAnalysers = new Map(); // peerId -> analyser data
let localAnalyser = null;

let scene, camera, renderer, controls;
let raycaster3d, mouse3d, hoveredPeerId3d = null;
let starField, fireflies, island;
let clock;
// 大屏幕
let bigScreens = {};
// 屏幕共享
let screenStream = null;
let isSharingScreen = false;
const screenPCs = new Map();
const remoteScreenStreams = new Map();
// MV 点播
let musicQueue = [];
let currentMvHash = null;
let currentMvRequesterId = null;
let currentMvSong = '';
let currentMvSinger = '';
let positionSyncInterval = null;
let mvProgressInterval = null;
let lastSyncTime = 0;
let mvVolume = 0.8;
let isMvDragging = false;
window.isMusicPlaying = false;

// WebSocket 地址：本地调试时连生产服务器，部署后用同域相对路径
const WS_URL = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
  ? 'ws://zilingwj.github.io/ws'
  : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;

// ========== 工具函数 ==========
function generateId() {
  return 'sky3d-' + Math.random().toString(36).slice(2, 9);
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function getColorForNickname(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash << 5) - hash) + name.charCodeAt(i);
    hash |= 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function showToast(msg, duration = 2500) {
  const toast = document.getElementById('toast3d');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove('show'), duration);
}

// ========== 创建文字精灵 ==========
function createTextSprite(text, color = '#ffffff', fontSize = 48) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = `bold ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  const metrics = ctx.measureText(text);
  canvas.width = Math.ceil(metrics.width) + 24;
  canvas.height = fontSize + 16;
  ctx.font = `bold ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // 描边
  ctx.strokeStyle = 'rgba(0,0,0,0.8)';
  ctx.lineWidth = 4;
  ctx.strokeText(text, canvas.width / 2, canvas.height / 2);
  // 填充
  ctx.fillStyle = color;
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(material);
  const scale = 0.012;
  sprite.scale.set(canvas.width * scale, canvas.height * scale, 1);
  return sprite;
}

// ========== 创建聊天气泡 ==========
function createChatBubble(text, color) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontSize = 32;
  ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;

  // 截断过长文本
  let displayText = text;
  if (displayText.length > 30) displayText = displayText.substring(0, 28) + '...';

  const metrics = ctx.measureText(displayText);
  const padX = 24, padY = 16;
  const bubW = Math.ceil(metrics.width) + padX * 2;
  const bubH = fontSize + padY * 2;
  canvas.width = bubW;
  canvas.height = bubH + 20; // 尾巴空间

  // 圆角气泡背景
  const r = 12;
  ctx.fillStyle = 'rgba(10, 14, 39, 0.85)';
  ctx.beginPath();
  ctx.moveTo(r, 0);
  ctx.lineTo(bubW - r, 0);
  ctx.quadraticCurveTo(bubW, 0, bubW, r);
  ctx.lineTo(bubW, bubH - r);
  ctx.quadraticCurveTo(bubW, bubH, bubW - r, bubH);
  // 尾巴
  ctx.lineTo(bubW / 2 + 8, bubH);
  ctx.lineTo(bubW / 2, bubH + 12);
  ctx.lineTo(bubW / 2 - 8, bubH);
  ctx.lineTo(r, bubH);
  ctx.quadraticCurveTo(0, bubH, 0, bubH - r);
  ctx.lineTo(0, r);
  ctx.quadraticCurveTo(0, 0, r, 0);
  ctx.closePath();
  ctx.fill();

  // 边框
  ctx.strokeStyle = `#${color.toString(16).padStart(6, '0')}55`;
  ctx.lineWidth = 2;
  ctx.stroke();

  // 文字
  ctx.font = `${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(displayText, bubW / 2, bubH / 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(material);
  const scale = 0.01;
  sprite.scale.set(canvas.width * scale, canvas.height * scale, 1);
  return sprite;
}

// ========== 3D 场景初始化 ==========
function init3DScene() {
  scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x050818, 0.015);

  camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 500);
  camera.position.set(0, 10, 24);
  camera.lookAt(0, 6, 0);

  // 3D头像hover射线检测
  raycaster3d = new THREE.Raycaster();
  mouse3d = new THREE.Vector2();

  renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    canvas: document.getElementById('canvas3d')
  });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x050818, 1);

  clock = new THREE.Clock();

  // 轨道控制器
  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.minDistance = 6;
  controls.maxDistance = 30;
  controls.maxPolarAngle = Math.PI / 2 + 0.2;
  controls.minPolarAngle = 0.2;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.3;
  controls.target.set(0, 1, 0);

  // 用户交互后停止自动旋转
  let autoRotateTimer = null;
  controls.addEventListener('start', () => {
    controls.autoRotate = false;
    if (autoRotateTimer) clearTimeout(autoRotateTimer);
  });
  controls.addEventListener('end', () => {
    if (autoRotateTimer) clearTimeout(autoRotateTimer);
    autoRotateTimer = setTimeout(() => { controls.autoRotate = true; }, 8000);
  });

  // ===== 灯光 =====
  const ambient = new THREE.AmbientLight(0x4a5a8a, 0.6);
  scene.add(ambient);

  const moonLight = new THREE.DirectionalLight(0xb0c4de, 0.5);
  moonLight.position.set(10, 20, 5);
  scene.add(moonLight);

  const warmLight = new THREE.PointLight(0xffd4a0, 0.8, 30);
  warmLight.position.set(0, 4, 0);
  scene.add(warmLight);

  // ===== 星空 =====
  createStarField();

  // ===== 漂浮岛 =====
  createIsland();

  // ===== 萤火虫粒子 =====
  createFireflies();

  // ===== 云海 =====
  createCloudSea();

  // ===== 远景星球 =====
  createDistantPlanets();

  // ===== 三个大屏幕（屏幕共享、MV点播、实时字幕） =====
  createBigScreens();

  // 窗口大小调整
  window.addEventListener('resize', onResize);

  // 开始渲染
  animate();
}

// ========== 星空粒子 ==========
function createStarField() {
  const count = 4000;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const radius = 80 + Math.random() * 120;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);

    positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = Math.abs(radius * Math.cos(phi)) * 0.6 + 5;
    positions[i * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);

    // 随机星颜色（白、蓝、黄、粉）
    const colorType = Math.random();
    if (colorType < 0.6) {
      colors[i * 3] = 1; colors[i * 3 + 1] = 1; colors[i * 3 + 2] = 1;
    } else if (colorType < 0.8) {
      colors[i * 3] = 0.7; colors[i * 3 + 1] = 0.85; colors[i * 3 + 2] = 1;
    } else if (colorType < 0.95) {
      colors[i * 3] = 1; colors[i * 3 + 1] = 0.9; colors[i * 3 + 2] = 0.6;
    } else {
      colors[i * 3] = 1; colors[i * 3 + 1] = 0.7; colors[i * 3 + 2] = 0.8;
    }

    sizes[i] = 0.3 + Math.random() * 0.7;
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));

  const material = new THREE.PointsMaterial({
    size: 0.6,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    sizeAttenuation: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  });

  starField = new THREE.Points(geometry, material);
  scene.add(starField);
}

// ========== 漂浮岛 ==========
function createIsland() {
  island = new THREE.Group();

  // 岛顶面
  const topGeo = new THREE.CylinderGeometry(ISLAND_RADIUS, ISLAND_RADIUS - 1, 0.8, 48);
  const topMat = new THREE.MeshPhongMaterial({
    color: 0x1a2a4a,
    emissive: 0x0a1a3a,
    emissiveIntensity: 0.3,
    shininess: 20
  });
  const top = new THREE.Mesh(topGeo, topMat);
  top.position.y = 0;
  island.add(top);

  // 岛边缘发光环
  const ringGeo = new THREE.TorusGeometry(ISLAND_RADIUS, 0.08, 8, 64);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    transparent: true,
    opacity: 0.4
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = 0.4;
  island.add(ring);

  // 岛底部（锥形）
  const bottomGeo = new THREE.ConeGeometry(ISLAND_RADIUS - 1, 5, 48);
  const bottomMat = new THREE.MeshPhongMaterial({
    color: 0x0a1020,
    emissive: 0x05080f,
    shininess: 10
  });
  const bottom = new THREE.Mesh(bottomGeo, bottomMat);
  bottom.position.y = -2.9;
  bottom.rotation.x = Math.PI;
  island.add(bottom);

  // 岛底发光点
  for (let i = 0; i < 5; i++) {
    const angle = (i / 5) * Math.PI * 2;
    const r = ISLAND_RADIUS - 2;
    const dotGeo = new THREE.SphereGeometry(0.1, 8, 8);
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      transparent: true,
      opacity: 0.6
    });
    const dot = new THREE.Mesh(dotGeo, dotMat);
    dot.position.set(Math.cos(angle) * r, -1, Math.sin(angle) * r);
    island.add(dot);
  }

  // 蜡烛装饰（光遇元素）
  for (let i = 0; i < 6; i++) {
    const angle = (i / 6) * Math.PI * 2;
    const r = ISLAND_RADIUS - 0.8;
    createCandle(Math.cos(angle) * r, 0.4, Math.sin(angle) * r);
  }

  scene.add(island);
}

function createCandle(x, y, z) {
  const group = new THREE.Group();

  // 蜡烛体
  const bodyGeo = new THREE.CylinderGeometry(0.08, 0.1, 0.4, 8);
  const bodyMat = new THREE.MeshPhongMaterial({ color: 0xe8d4a0 });
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  body.position.y = 0.2;
  group.add(body);

  // 火焰
  const flameGeo = new THREE.ConeGeometry(0.06, 0.2, 8);
  const flameMat = new THREE.MeshBasicMaterial({
    color: 0xffaa44,
    transparent: true,
    opacity: 0.9
  });
  const flame = new THREE.Mesh(flameGeo, flameMat);
  flame.position.y = 0.5;
  group.add(flame);

  // 火焰光
  const flameLight = new THREE.PointLight(0xffaa44, 0.4, 4);
  flameLight.position.y = 0.5;
  group.add(flameLight);

  group.position.set(x, y, z);
  group.userData = { flame, flameLight, baseY: 0.5, flickerOffset: Math.random() * Math.PI * 2 };
  island.add(group);

  // 存储引用用于动画
  if (!island.userData.candles) island.userData.candles = [];
  island.userData.candles.push(group);
}

// ========== 萤火虫粒子 ==========
function createFireflies() {
  const count = 80;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const velocities = [];
  const phases = [];

  for (let i = 0; i < count; i++) {
    const r = 3 + Math.random() * 10;
    const angle = Math.random() * Math.PI * 2;
    positions[i * 3] = Math.cos(angle) * r;
    positions[i * 3 + 1] = 1 + Math.random() * 6;
    positions[i * 3 + 2] = Math.sin(angle) * r;

    velocities.push({
      x: (Math.random() - 0.5) * 0.01,
      y: (Math.random() - 0.5) * 0.008,
      z: (Math.random() - 0.5) * 0.01
    });
    phases.push(Math.random() * Math.PI * 2);
  }

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

  // 发光纹理
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255, 230, 150, 1)');
  grad.addColorStop(0.3, 'rgba(255, 200, 100, 0.6)');
  grad.addColorStop(1, 'rgba(255, 180, 80, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);

  const material = new THREE.PointsMaterial({
    size: 0.3,
    map: texture,
    transparent: true,
    opacity: 0.8,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    sizeAttenuation: true
  });

  fireflies = new THREE.Points(geometry, material);
  fireflies.userData = { velocities, phases };
  scene.add(fireflies);
}

// ========== 云海 ==========
function createCloudSea() {
  const count = 50;
  const group = new THREE.Group();

  for (let i = 0; i < count; i++) {
    const r = 15 + Math.random() * 30;
    const angle = Math.random() * Math.PI * 2;
    const x = Math.cos(angle) * r;
    const z = Math.sin(angle) * r;
    const y = -3 - Math.random() * 4;

    const cloudGeo = new THREE.SphereGeometry(2 + Math.random() * 3, 8, 6);
    const cloudMat = new THREE.MeshBasicMaterial({
      color: 0x1a2a4a,
      transparent: true,
      opacity: 0.15 + Math.random() * 0.1
    });
    const cloud = new THREE.Mesh(cloudGeo, cloudMat);
    cloud.position.set(x, y, z);
    cloud.scale.y = 0.3;
    group.add(cloud);
  }

  scene.add(group);
}

// ========== 远景星球 ==========
function createDistantPlanets() {
  const planets = [
    { color: 0x4a6fa5, size: 2, pos: [30, 15, -40], opacity: 0.4 },
    { color: 0x7c4dff, size: 1.5, pos: [-35, 10, -30], opacity: 0.3 },
    { color: 0x00e5ff, size: 1, pos: [25, 20, 35], opacity: 0.35 }
  ];

  planets.forEach(p => {
    const geo = new THREE.SphereGeometry(p.size, 16, 16);
    const mat = new THREE.MeshBasicMaterial({
      color: p.color,
      transparent: true,
      opacity: p.opacity
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(...p.pos);
    scene.add(mesh);

    // 光环
    const haloGeo = new THREE.SphereGeometry(p.size * 1.4, 16, 16);
    const haloMat = new THREE.MeshBasicMaterial({
      color: p.color,
      transparent: true,
      opacity: p.opacity * 0.2,
      side: THREE.BackSide
    });
    const halo = new THREE.Mesh(haloGeo, haloMat);
    halo.position.copy(mesh.position);
    scene.add(halo);
  });
}

// ========== 三个大屏幕（屏幕共享 / MV点播 / 实时字幕） ==========
function createBigScreens() {
  var screenNames = ['screenShare', 'mvPlayer', 'subtitle'];

  screenNames.forEach(function(name) {
    var cfg = SCREEN_CONFIG[name];
    var group = new THREE.Group();
    group.position.set(cfg.x, SCREEN_Y, cfg.z);
    // 让屏幕面向岛屿中心
    group.lookAt(0, SCREEN_Y, 0);

    // 屏幕主体
    var screenGeo = new THREE.PlaneGeometry(cfg.w, cfg.h);
    var screenMat = new THREE.MeshBasicMaterial({
      color: 0x0a0a1e,
      side: THREE.DoubleSide
    });
    var screenMesh = new THREE.Mesh(screenGeo, screenMat);
    group.add(screenMesh);

    // 发光边框
    var frameGeo = new THREE.EdgesGeometry(screenGeo);
    var frameMat = new THREE.LineBasicMaterial({
      color: cfg.color,
      transparent: true,
      opacity: 0.8
    });
    var frame = new THREE.LineSegments(frameGeo, frameMat);
    group.add(frame);

    // 外发光环（比屏幕稍大）
    var glowGeo = new THREE.PlaneGeometry(cfg.w + 0.3, cfg.h + 0.3);
    var glowMat = new THREE.MeshBasicMaterial({
      color: cfg.color,
      transparent: true,
      opacity: 0.15,
      side: THREE.DoubleSide
    });
    var glow = new THREE.Mesh(glowGeo, glowMat);
    glow.position.z = -0.02;
    group.add(glow);

    // 顶部小灯
    var dotGeo = new THREE.SphereGeometry(0.08, 8, 8);
    var dotMat = new THREE.MeshBasicMaterial({ color: cfg.color });
    var dot = new THREE.Mesh(dotGeo, dotMat);
    dot.position.y = cfg.h / 2 + 0.2;
    group.add(dot);

    // 屏幕标签（文字精灵）
    var labelText = cfg.icon + ' ' + cfg.label;
    var labelSprite = createTextSprite(labelText, '#' + cfg.color.toString(16).padStart(6, '0'), 36);
    labelSprite.position.y = -(cfg.h / 2 + 0.6);
    labelSprite.scale.set(2.2, 0.85, 1);
    group.add(labelSprite);

    // 暂无内容占位（canvas纹理）
    var placeholderTex = createPlaceholderTex(cfg);
    screenMesh.userData.placeholderTex = placeholderTex;
    screenMat.map = placeholderTex;
    screenMat.needsUpdate = true;

    scene.add(group);
    bigScreens[name] = { group: group, screenMesh: screenMesh, screenMat: screenMat, frame: frame, glow: glow, dot: dot, cfg: cfg };
  });
}

// 创建占位纹理（"暂无信号"雪花屏效果）
function createPlaceholderTex(cfg) {
  var canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 288;
  var ctx = canvas.getContext('2d');

  // 深色背景
  ctx.fillStyle = '#0a0a1e';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // 雪花噪点
  var imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (var i = 0; i < imageData.data.length; i += 4) {
    var noise = Math.floor(Math.random() * 30);
    imageData.data[i] = noise;
    imageData.data[i + 1] = noise;
    imageData.data[i + 2] = noise;
    imageData.data[i + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);

  // 半透明覆盖层
  ctx.fillStyle = 'rgba(10, 10, 30, 0.6)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // 图标
  ctx.font = '80px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(cfg.icon, canvas.width / 2, canvas.height / 2 - 30);

  // 文字
  ctx.font = '28px "Microsoft YaHei", "PingFang SC", sans-serif';
  ctx.fillStyle = '#555';
  ctx.fillText(cfg.label, canvas.width / 2, canvas.height / 2 + 45);
  ctx.fillStyle = '#333';
  ctx.font = '18px "Microsoft YaHei", "PingFang SC", sans-serif';
  ctx.fillText('暂无信号', canvas.width / 2, canvas.height / 2 + 80);

  var tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

// ========== 大屏幕内容更新 ==========

// 设置屏幕共享视频流
function setScreenShareStream(stream) {
  var video = document.getElementById('screenShareVideo3d');
  if (!video) return;
  var screen = bigScreens.screenShare;
  if (!screen) return;
  if (stream) {
    video.srcObject = stream;
    video.play().catch(function(){});
    var tex = new THREE.VideoTexture(video);
    tex.minFilter = THREE.LinearFilter;
    screen.screenMat.map = tex;
    screen.screenMat.color.set(0xffffff);
    screen.screenMat.needsUpdate = true;
    screen.glow.material.opacity = 0.4;
  } else {
    video.srcObject = null;
    screen.screenMat.map = screen.screenMesh.userData.placeholderTex;
    screen.screenMat.color.set(0x0a0a1e);
    screen.screenMat.needsUpdate = true;
    screen.glow.material.opacity = 0.15;
  }
}

// 设置MV播放视频流
function setMvPlayerStream(stream) {
  var video = document.getElementById('mvPlayerVideo3d');
  if (!video) return;
  var screen = bigScreens.mvPlayer;
  if (!screen) return;
  if (stream) {
    video.srcObject = stream;
    video.play().catch(function(){});
    var tex = new THREE.VideoTexture(video);
    tex.minFilter = THREE.LinearFilter;
    screen.screenMat.map = tex;
    screen.screenMat.color.set(0xffffff);
    screen.screenMat.needsUpdate = true;
    screen.glow.material.opacity = 0.4;
  } else {
    video.srcObject = null;
    screen.screenMat.map = screen.screenMesh.userData.placeholderTex;
    screen.screenMat.color.set(0x0a0a1e);
    screen.screenMat.needsUpdate = true;
    screen.glow.material.opacity = 0.15;
  }
}

// 更新字幕屏幕
function updateSubtitleScreen(text, speaker) {
  var canvas = document.getElementById('subtitleCanvas3d');
  if (!canvas) return;
  var ctx = canvas.getContext('2d');

  // 背景
  ctx.fillStyle = '#0a0a1e';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (text) {
    // 说话人
    ctx.font = 'bold 22px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillStyle = '#7c4dff';
    ctx.textAlign = 'left';
    ctx.fillText(speaker || '字幕', 40, 50);

    // 分割线
    ctx.strokeStyle = 'rgba(124, 77, 255, 0.3)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(40, 70);
    ctx.lineTo(canvas.width - 40, 70);
    ctx.stroke();

    // 字幕文本（自动换行）
    ctx.font = '28px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    var maxWidth = canvas.width - 80;
    var words = text.split('');
    var line = '';
    var y = 120;
    for (var i = 0; i < words.length; i++) {
      var testLine = line + words[i];
      if (ctx.measureText(testLine).width > maxWidth && line !== '') {
        ctx.fillText(line, 40, y);
        line = words[i];
        y += 42;
        if (y > canvas.height - 30) break;
      } else {
        line = testLine;
      }
    }
    if (line && y < canvas.height - 30) ctx.fillText(line, 40, y);
  } else {
    // 空状态
    ctx.font = '50px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('📝', canvas.width / 2, canvas.height / 2 - 20);
    ctx.font = '22px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillStyle = '#555';
    ctx.fillText('等待语音输入...', canvas.width / 2, canvas.height / 2 + 45);
  }

  // 更新纹理
  var screen = bigScreens.subtitle;
  if (screen) {
    if (screen.screenMat.map && screen.screenMat.map.image === canvas) {
      screen.screenMat.map.needsUpdate = true;
    } else {
      var tex = new THREE.CanvasTexture(canvas);
      tex.minFilter = THREE.LinearFilter;
      screen.screenMat.map = tex;
      screen.screenMat.color.set(0xffffff);
      screen.screenMat.needsUpdate = true;
    }
    screen.glow.material.opacity = text ? 0.4 : 0.15;
  }
}

// ========== 创建用户3D头像 ==========
function createAvatar(peerId, name, isMe = false, userId = null) {
  const group = new THREE.Group();
  const color = getColorForNickname(name);

  // 主体发光球
  const bodyGeo = new THREE.SphereGeometry(AVATAR_RADIUS, 32, 32);
  const bodyMat = new THREE.MeshPhongMaterial({
    color: color,
    emissive: color,
    emissiveIntensity: 0.7,
    transparent: true,
    opacity: 0.92,
    shininess: 80
  });
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  group.add(body);

  // 外层光晕
  const glowGeo = new THREE.SphereGeometry(AVATAR_RADIUS * 1.5, 16, 16);
  const glowMat = new THREE.MeshBasicMaterial({
    color: color,
    transparent: true,
    opacity: 0.12,
    side: THREE.BackSide
  });
  const glow = new THREE.Mesh(glowGeo, glowMat);
  group.add(glow);

  // 底部光环
  const haloGeo = new THREE.RingGeometry(AVATAR_RADIUS * 1.1, AVATAR_RADIUS * 1.5, 32);
  const haloMat = new THREE.MeshBasicMaterial({
    color: color,
    transparent: true,
    opacity: 0.4,
    side: THREE.DoubleSide
  });
  const halo = new THREE.Mesh(haloGeo, haloMat);
  halo.rotation.x = Math.PI / 2;
  halo.position.y = -AVATAR_RADIUS - 0.05;
  group.add(halo);

  // 点光源
  const light = new THREE.PointLight(color, 0.8, 6);
  light.position.y = 0;
  group.add(light);

  // 名字标签
  const nameLabel = createTextSprite(name + (isMe ? ' (我)' : ''), '#' + color.toString(16).padStart(6, '0'));
  nameLabel.position.y = AVATAR_RADIUS + 0.7;
  group.add(nameLabel);

  // 状态徽章（放在名字下方）
  const badgeSprite = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false }));
  badgeSprite.position.y = AVATAR_RADIUS + 0.35;
  badgeSprite.visible = false;
  group.add(badgeSprite);

  // 静音指示器
  const muteIcon = createTextSprite('🔇', '#ff6b6b', 36);
  muteIcon.position.y = AVATAR_RADIUS + 1.4;
  muteIcon.visible = false;
  group.add(muteIcon);

  // 浮动动画参数
  group.userData = {
    body, glow, halo, light, nameLabel, muteIcon, badgeSprite,
    peerId, userId,
    color,
    isMe,
    speaking: false,
    muted: false,
    floatOffset: Math.random() * Math.PI * 2,
    baseY: 1.5,
    currentBubble: null,
    bubbleTimer: null
  };

  return group;
}

// ========== 更新头像状态徽章 ==========
function updateAvatarBadges(peerId) {
  const avatar = avatarMap.get(peerId);
  if (!avatar) return;

  let data;
  if (peerId === myId) {
    const ri = window.roomInfo || {};
    data = {
      isOwner: ri.isOwner || false,
      isAdmin: ri.isAdmin || false,
      isChatMuted: ri.isChatMuted || false,
      noMusic: ri.noMusic || false,
      noScreen: ri.noScreen || false,
      noCamera: ri.noCamera || false
    };
  } else {
    data = peersData.get(peerId);
  }
  if (!data) return;

  // 构建徽章列表
  const badges = [];
  if (data.isOwner) {
    badges.push({ text: '房主', bg: '#f59e0b', fg: '#fff' });
  } else if (data.isAdmin) {
    badges.push({ text: '管理', bg: '#3b82f6', fg: '#fff' });
  }
  if (data.isChatMuted) {
    badges.push({ text: '禁言', bg: '#ef4444', fg: '#fff' });
  }
  if (data.noMusic) {
    badges.push({ text: '禁歌', bg: '#f97316', fg: '#fff' });
  }
  if (data.noScreen) {
    badges.push({ text: '禁屏', bg: '#f97316', fg: '#fff' });
  }
  if (data.noCamera) {
    badges.push({ text: '禁摄', bg: '#f97316', fg: '#fff' });
  }

  const badgeSprite = avatar.userData.badgeSprite;
  if (!badgeSprite) return;

  if (badges.length === 0) {
    badgeSprite.visible = false;
    return;
  }

  // 用 canvas 绘制徽章
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontSize = 22;
  const padX = 8;
  const padY = 6;
  const gap = 6;

  // 先测量总宽度
  ctx.font = `bold ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  let totalW = 0;
  badges.forEach(b => { totalW += ctx.measureText(b.text).width + padX * 2; });
  totalW += gap * (badges.length - 1);

  const h = fontSize + padY * 2;
  canvas.width = Math.ceil(totalW) + 4;
  canvas.height = h + 4;

  // 重新设置 font（resize canvas 后 context 重置）
  ctx.font = `bold ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  let x = 2;
  badges.forEach(b => {
    const w = ctx.measureText(b.text).width + padX * 2;
    // 圆角矩形
    const r = 6;
    ctx.fillStyle = b.bg;
    ctx.beginPath();
    ctx.moveTo(x + r, 2);
    ctx.lineTo(x + w - r, 2);
    ctx.quadraticCurveTo(x + w, 2, x + w, 2 + r);
    ctx.lineTo(x + w, 2 + h - r);
    ctx.quadraticCurveTo(x + w, 2 + h, x + w - r, 2 + h);
    ctx.lineTo(x + r, 2 + h);
    ctx.quadraticCurveTo(x, 2 + h, x, 2 + h - r);
    ctx.lineTo(x, 2 + r);
    ctx.quadraticCurveTo(x, 2, x + r, 2);
    ctx.closePath();
    ctx.fill();

    // 文字
    ctx.fillStyle = b.fg;
    ctx.fillText(b.text, x + w / 2, 2 + h / 2);

    x += w + gap;
  });

  // 更新 sprite
  if (badgeSprite.material.map) badgeSprite.material.map.dispose();
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  badgeSprite.material.map = texture;
  badgeSprite.material.needsUpdate = true;

  const scale = 0.012;
  badgeSprite.scale.set(canvas.width * scale, canvas.height * scale, 1);
  badgeSprite.visible = true;
}

// ========== 定位头像到座位位置 ==========
function positionAvatar(avatar, seatIndex) {
  const angle = (seatIndex / MAX_PEERS) * Math.PI * 2 - Math.PI / 2;
  const r = ISLAND_RADIUS - 2;
  avatar.position.x = Math.cos(angle) * r;
  avatar.position.z = Math.sin(angle) * r;
  avatar.userData.seatAngle = angle;
}

// ========== 更新所有座位位置 ==========
function updateSeatPositions() {
  const seats = [];
  seats.push({ id: myId || 'me', name: nickname, isMe: true });

  peersData.forEach((data, pid) => {
    seats.push({ id: pid, name: data.nickname, isMe: false });
  });

  seats.forEach((seat, i) => {
    const avatar = avatarMap.get(seat.id);
    if (avatar) {
      positionAvatar(avatar, i);
    }
  });
}

// ========== 添加/移除头像 ==========
function addAvatar(peerId, name, isMe = false, userId = null) {
  if (avatarMap.has(peerId)) return;
  const avatar = createAvatar(peerId, name, isMe, userId);
  scene.add(avatar);
  avatarMap.set(peerId, avatar);
  updateSeatPositions();
}

function removeAvatar(peerId) {
  const avatar = avatarMap.get(peerId);
  if (avatar) {
    // 淡出动画
    avatar.userData.fadingOut = true;
    avatar.userData.fadeStartTime = clock.getElapsedTime();
  }
}

// ========== 显示聊天气泡 ==========
function showChatBubble(peerId, text) {
  const avatar = avatarMap.get(peerId);
  if (!avatar) return;

  // 移除旧气泡
  if (avatar.userData.currentBubble) {
    avatar.remove(avatar.userData.currentBubble);
    if (avatar.userData.bubbleTimer) clearTimeout(avatar.userData.bubbleTimer);
  }

  const bubble = createChatBubble(text, avatar.userData.color);
  bubble.position.y = AVATAR_RADIUS + 1.5;
  avatar.add(bubble);
  avatar.userData.currentBubble = bubble;

  // 5秒后消失
  avatar.userData.bubbleTimer = setTimeout(() => {
    if (avatar.userData.currentBubble) {
      avatar.userData.fadingBubble = true;
      avatar.userData.bubbleFadeStart = clock.getElapsedTime();
    }
  }, 4000);
}

// ========== 音频检测 ==========
function setupAudioDetection(stream, peerId) {
  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const dataArray = new Uint8Array(analyser.frequencyBinCount);

    audioAnalysers.set(peerId, { analyser, dataArray, audioCtx });

    function checkVolume() {
      const data = audioAnalysers.get(peerId);
      if (!data) return;

      data.analyser.getByteFrequencyData(data.dataArray);
      let sum = 0;
      for (let i = 0; i < data.dataArray.length; i++) sum += data.dataArray[i];
      const avg = sum / data.dataArray.length;

      const avatar = avatarMap.get(peerId);
      if (avatar && !avatar.userData.muted) {
        avatar.userData.speaking = avg > 12;
      }
      requestAnimationFrame(checkVolume);
    }
    checkVolume();
  } catch (e) {
  }
}

function setupLocalAudioDetection(stream) {
  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    localAnalyser = { analyser, dataArray, audioCtx };

    function checkLocalVolume() {
      if (!localAnalyser) return;
      localAnalyser.analyser.getByteFrequencyData(localAnalyser.dataArray);
      let sum = 0;
      for (let i = 0; i < localAnalyser.dataArray.length; i++) sum += localAnalyser.dataArray[i];
      const avg = sum / localAnalyser.dataArray.length;

      const avatar = avatarMap.get(myId);
      if (avatar && !isMuted) {
        avatar.userData.speaking = avg > 12;
      }
      requestAnimationFrame(checkLocalVolume);
    }
    checkLocalVolume();
  } catch (e) {
  }
}

// ========== 渲染循环 ==========
function animate() {
  requestAnimationFrame(animate);
  
  if (!clock) return;  // 安全保护
  const elapsed = clock.getElapsedTime();
  const delta = clock.getDelta();

  try {

  // 星空缓慢旋转
  if (starField) {
    starField.rotation.y = elapsed * 0.005;
  }

  // 萤火虫飘动
  if (fireflies) {
    const positions = fireflies.geometry.attributes.position.array;
    const { velocities, phases } = fireflies.userData;
    for (let i = 0; i < velocities.length; i++) {
      positions[i * 3] += velocities[i].x;
      positions[i * 3 + 1] += velocities[i].y + Math.sin(elapsed + phases[i]) * 0.003;
      positions[i * 3 + 2] += velocities[i].z;

      // 边界检查
      const dist = Math.sqrt(positions[i * 3] ** 2 + positions[i * 3 + 2] ** 2);
      if (dist > 15 || dist < 2) {
        velocities[i].x *= -1;
        velocities[i].z *= -1;
      }
      if (positions[i * 3 + 1] > 8 || positions[i * 3 + 1] < 0.5) {
        velocities[i].y *= -1;
      }
    }
    fireflies.geometry.attributes.position.needsUpdate = true;
    // 闪烁
    fireflies.material.opacity = 0.5 + Math.sin(elapsed * 2) * 0.3;
  }

  // 蜡烛火焰闪烁
  if (island && island.userData.candles) {
    island.userData.candles.forEach(candle => {
      const flicker = 0.8 + Math.sin(elapsed * 8 + candle.userData.flickerOffset) * 0.2;
      candle.userData.flame.scale.set(flicker, 0.9 + Math.random() * 0.2, flicker);
      candle.userData.flameLight.intensity = 0.3 + flicker * 0.3;
    });
  }

  // 头像动画
  avatarMap.forEach((avatar, peerId) => {
    const ud = avatar.userData;

    // 浮动
    avatar.position.y = ud.baseY + Math.sin(elapsed * 0.8 + ud.floatOffset) * 0.15;

    // 说话时放大 + 光环脉冲
    if (ud.speaking) {
      const pulse = 1 + Math.sin(elapsed * 8) * 0.08;
      ud.body.scale.setScalar(pulse);
      ud.glow.scale.setScalar(1.2 + Math.sin(elapsed * 6) * 0.15);
      ud.glow.material.opacity = 0.15 + Math.sin(elapsed * 5) * 0.08;
      ud.light.intensity = 1.2;
    } else {
      ud.body.scale.lerp(new THREE.Vector3(1, 1, 1), 0.1);
      ud.glow.scale.lerp(new THREE.Vector3(1, 1, 1), 0.1);
      ud.glow.material.opacity = 0.12;
      ud.light.intensity = 0.8;
    }

    // 光环旋转
    ud.halo.rotation.z = elapsed * 0.5;

    // 静音指示
    ud.muteIcon.visible = ud.muted;
    if (ud.muted) {
      ud.body.material.emissiveIntensity = 0.2;
    } else {
      ud.body.material.emissiveIntensity = 0.7;
    }

    // 淡出动画
    if (ud.fadingOut) {
      const fadeProgress = (elapsed - ud.fadeStartTime) / 0.5;
      if (fadeProgress >= 1) {
        scene.remove(avatar);
        avatarMap.delete(peerId);
      } else {
        avatar.scale.setScalar(1 - fadeProgress);
        avatar.position.y += 0.05;
      }
    }

    // 气泡淡出
    if (ud.fadingBubble && ud.currentBubble) {
      const fadeProgress = (elapsed - ud.bubbleFadeStart) / 0.5;
      if (fadeProgress >= 1) {
        avatar.remove(ud.currentBubble);
        ud.currentBubble = null;
        ud.fadingBubble = false;
      } else {
        ud.currentBubble.material.opacity = 1 - fadeProgress;
      }
    }
  });

  // 大屏幕脉冲动画 + 顶部指示灯闪烁
  var screenNames = ['screenShare', 'mvPlayer', 'subtitle'];
  screenNames.forEach(function(name) {
    var s = bigScreens[name];
    if (!s) return;
    var pulse = 0.5 + Math.sin(elapsed * 1.5) * 0.2;
    s.frame.material.opacity = 0.5 + pulse;
    s.dot.material.opacity = 0.5 + Math.sin(elapsed * 3 + s.cfg.x) * 0.5;
    s.dot.scale.setScalar(0.8 + Math.sin(elapsed * 4 + s.cfg.x) * 0.4);
  });

  controls.update();
  renderer.render(scene, camera);
  } catch (e) {
    // 静默处理渲染循环中的非致命错误
  }
}

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}

// ========== WebSocket 通信 ==========
let wsRetryCount = 0;
const WS_MAX_RETRIES = 5;

function connectWebSocket() {
  ws = new WebSocket(WS_URL);

  ws.onopen = async () => {
    wsRetryCount = 0;
    document.getElementById('connStatus').classList.add('show');
    document.querySelector('.status-dot').classList.add('connected');
    document.querySelector('#connStatus span:last-child').textContent = '已连接';
    showToast('已连接到星空 🌌', 2000);

    try {
      const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        sampleRate: 48000
      };
      localStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
      
      // 语音变声处理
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
      
      localStream.getAudioTracks().forEach(t => { t.enabled = true; });
      isMuted = false;
      setupLocalAudioDetection(localStream);
    } catch (err) {
      console.error('[麦克风] 获取失败:', err);
      showToast('无法获取麦克风权限，请检查设置');
    }

    send({
      type: 'join',
      roomId: roomId,
      peerId: generateId(),
      nickname: nickname,
      token: localStorage.getItem('skyToken') || '',
      password: sessionStorage.getItem('roomPassword') || ''
    });
  };

  ws.onmessage = async (e) => {
    const msg = JSON.parse(e.data);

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
          // 断开连接前先解除本页的断线兜底，避免被 onclose 里的「跳回大厅 / 重连」抢占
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

      case 'kicked_by_login':
        localStorage.removeItem('skyToken');
        localStorage.removeItem('skyUserId');
        SkyAlert.show(msg.message || '您的账号在其他地方登录').then(() => {
          window.location.href = '/sky/login.html';
        });
        return;

      case 'joined':
        myId = msg.peerId;
        // 尝试获取自己的userId
        let myUid = null;
        try {
          const tk = localStorage.getItem('skyToken') || '';
          const parts = tk.split('.');
          if (parts.length === 3) {
            const payload = JSON.parse(atob(parts[1]));
            myUid = payload.userId;
          }
        } catch(e) {}
        addAvatar(myId, nickname, true, myUid);
        if (msg.peers) {
          msg.peers.forEach(p => {
            peersData.set(p.peerId, {
              userId: p.userId,
              nickname: p.nickname,
              isMuted: p.isMuted,
              isOwner: p.isOwner || false,
              isAdmin: p.isAdmin || false,
              isChatMuted: p.isChatMuted || false,
              noMusic: p.noMusic || false,
              noScreen: p.noScreen || false,
              noCamera: p.noCamera || false
            });
            addAvatar(p.peerId, p.nickname, false, p.userId);
            const avatar = avatarMap.get(p.peerId);
            if (avatar) avatar.userData.muted = p.isMuted;
            updateAvatarBadges(p.peerId);
            if (myId < p.peerId) createOffer(p.peerId);
          });
        }
        if (msg.roomInfo) {
          window.roomInfo = msg.roomInfo;
          // 进房/重连时仍处于房主禁言态：同步禁用输入框
          if (msg.roomInfo.isChatMuted) {
            set3dChatMuted(0, true, '🔇 你已被禁言，无法发送消息');
          }
          // 启动背景音乐
          if (msg.roomInfo.bgmMusicId && msg.roomInfo.bgmMusicInfo) {
            startBgm3d(msg.roomInfo.bgmMusicInfo);
          }
          // 显示/隐藏锁门按钮
          const lockBtn = document.getElementById('lockBtn3d');
          if (lockBtn && (msg.roomInfo.isOwner || msg.roomInfo.isAdmin)) {
            lockBtn.style.display = '';
            const iconEl = lockBtn.querySelector('.btn-icon');
            const tooltip = lockBtn.querySelector('.control-tooltip');
            var svgLock = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>';
            var svgUnlock = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
            if (msg.roomInfo.isLocked) {
              if (iconEl) iconEl.innerHTML = svgLock;
              if (tooltip) tooltip.textContent = '开门';
              lockBtn.style.background = 'rgba(239,68,68,0.3)';
            } else {
              if (iconEl) iconEl.innerHTML = svgUnlock;
              if (tooltip) tooltip.textContent = '锁门';
              lockBtn.style.background = '';
            }
          }
        }
        updateAvatarBadges(myId);
        updatePeerCount();
        hideLoading();
        break;

      case 'peer_joined':
        peersData.set(msg.peerId, {
          userId: msg.userId,
          nickname: msg.nickname,
          isMuted: msg.isMuted,
          isOwner: msg.isOwner || false,
          isAdmin: msg.isAdmin || false,
          isChatMuted: msg.isChatMuted || false,
          noMusic: msg.noMusic || false,
          noScreen: msg.noScreen || false,
          noCamera: msg.noCamera || false
        });
        addAvatar(msg.peerId, msg.nickname, false, msg.userId);
        updateAvatarBadges(msg.peerId);
        updatePeerCount();
        appendChatMessage('', `${msg.nickname} 加入了星空`, true);
        showToast(msg.nickname + ' 来了');
        if (myId < msg.peerId) createOffer(msg.peerId);
        if (isSharingScreen && screenStream) {
          createScreenOffer(msg.peerId);
        }
        break;

      case 'peer_left':
        const leftData = peersData.get(msg.peerId);
        const leftName = leftData ? leftData.nickname : '旅人';
        peersData.delete(msg.peerId);
        removeAvatar(msg.peerId);
        // 清理音频检测
        const analyserData = audioAnalysers.get(msg.peerId);
        if (analyserData) {
          try { analyserData.audioCtx.close(); } catch (e) {}
          audioAnalysers.delete(msg.peerId);
        }
        cleanupPeer(msg.peerId);
        cleanupScreenRecv(msg.peerId);
        updatePeerCount();
        updateSeatPositions();
        // 被踢出的用户已在 tts_announce 中播报，不再重复
        if (!msg.wasBanned) {
          appendChatMessage('', `${leftName} 离开了星空`, true);
        }
        break;

      case 'peer_mute':
        if (msg.peerId === myId) {
          isMuted = msg.isMuted;
          if (localStream) {
            localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
          }
          updateMuteButton();
          const myAvatar = avatarMap.get(myId);
          if (myAvatar) myAvatar.userData.muted = isMuted;
        } else {
          const data = peersData.get(msg.peerId);
          if (data) {
            data.isMuted = msg.isMuted;
            const avatar = avatarMap.get(msg.peerId);
            if (avatar) avatar.userData.muted = msg.isMuted;
          }
        }
        break;

      case 'offer':
        if (msg.mediaType === 'screen') {
          await handleScreenOffer(msg);
        } else {
          await handleOffer(msg);
        }
        break;
      case 'answer':
        if (msg.mediaType === 'screen') {
          await handleScreenAnswer(msg);
        } else {
          await handleAnswer(msg);
        }
        break;
      case 'ice_candidate':
        if (msg.mediaType === 'screen') {
          await handleScreenIceCandidate(msg);
        } else {
          await handleIceCandidate(msg);
        }
        break;

      case 'chat':
        // 跳过自己发送的消息回显（sendChat 中已本地显示，避免重复）
        if (msg.from === myId) break;
        appendChatMessage(msg.nickname, msg.message, false, false, msg.isImage === true, msg.image);
        showChatBubble(msg.from, msg.isImage === true ? '[图片]' : msg.message);
        break;

      case 'room_lock_changed':
        if (window.roomInfo) window.roomInfo.isLocked = msg.isLocked;
        appendChatMessage('', msg.message, true);
        showToast(msg.message);
        if (window.TTS && window.TTS.play) TTS.play(msg.message);
        // 更新锁门按钮
        const lockBtn3d = document.getElementById('lockBtn3d');
        if (lockBtn3d) {
          const iconEl = lockBtn3d.querySelector('.btn-icon');
          const tooltip = lockBtn3d.querySelector('.control-tooltip');
          if (msg.isLocked) {
            if (iconEl) iconEl.innerHTML = window.icon ? window.icon('ban', {size:18}) : '🔒';
            if (tooltip) tooltip.textContent = '开门';
            lockBtn3d.style.background = 'rgba(239,68,68,0.3)';
          } else {
            if (iconEl) iconEl.innerHTML = window.icon ? window.icon('shield', {size:18}) : '🔓';
            if (tooltip) tooltip.textContent = '锁门';
            lockBtn3d.style.background = '';
          }
        }
        break;

      case 'room_you_muted':
        if (window.roomInfo) window.roomInfo.isChatMuted = msg.isMuted;
        showToast(msg.message);
        if (window.TTS && window.TTS.play) TTS.play(msg.message);
        // 房主/管理员禁言：禁用输入框（无倒计时）；解禁：恢复
        if (msg.isMuted) {
          set3dChatMuted(0, true, '🔇 你已被禁言，无法发送消息');
        } else {
          clear3dChatMuted();
        }
        updateAvatarBadges(myId);
        break;

      case 'moderation_mute':
        // 聊天审核全局禁言状态同步（进房/切换房间/解封时服务端主动推送，无需先发言）
        if (msg.muted) {
          set3dChatMuted(msg.remainSec || 0, !!msg.permanent);
        } else if (!(window.roomInfo && window.roomInfo.isChatMuted)) {
          // 仅当房主禁言也解除时才恢复输入框
          clear3dChatMuted();
        }
        updateAvatarBadges(myId);
        break;

      case 'room_you_admin':
        if (window.roomInfo) window.roomInfo.isAdmin = msg.isAdmin;
        showToast(msg.message);
        if (window.TTS && window.TTS.play) TTS.play(msg.message);
        updateAvatarBadges(myId);
        break;

      case 'room_you_restricted':
        if (window.roomInfo) {
          if (msg.restrictType === 'music') window.roomInfo.noMusic = msg.restricted;
          if (msg.restrictType === 'screen') window.roomInfo.noScreen = msg.restricted;
          if (msg.restrictType === 'camera') window.roomInfo.noCamera = msg.restricted;
        }
        showToast(msg.message);
        if (window.TTS && window.TTS.play) TTS.play(msg.message);
        updateAvatarBadges(myId);
        break;

      case 'room_info_update':
        if (msg.roomInfo) {
          window.roomInfo = Object.assign(window.roomInfo || {}, msg.roomInfo);
          updateAvatarBadges(myId);
          // 更新锁门按钮可见性
          const lockBtn = document.getElementById('lockBtn3d');
          if (lockBtn) {
            if (window.roomInfo.isOwner || window.roomInfo.isAdmin) {
              lockBtn.style.display = '';
            } else {
              lockBtn.style.display = 'none';
            }
          }
        }
        break;

      case 'tts_announce':
        if (window.TTS && window.TTS.play) TTS.play(msg.message);
        appendChatMessage('', msg.message, true);
        showToast(msg.message);
        break;

      case 'peer_permission_update': {
        const pp = peersData.get(msg.peerId);
        if (pp) {
          if (msg.isChatMuted !== undefined) pp.isChatMuted = msg.isChatMuted;
          if (msg.isAdmin !== undefined) pp.isAdmin = msg.isAdmin;
          if (msg.isOwner !== undefined) pp.isOwner = msg.isOwner;
          if (msg.noMusic !== undefined) pp.noMusic = msg.noMusic;
          if (msg.noScreen !== undefined) pp.noScreen = msg.noScreen;
          if (msg.noCamera !== undefined) pp.noCamera = msg.noCamera;
          updateAvatarBadges(msg.peerId);
        }
        if (msg.peerId === myId) {
          window.roomInfo = window.roomInfo || {};
          if (msg.isOwner !== undefined) window.roomInfo.isOwner = msg.isOwner;
          if (msg.isAdmin !== undefined) window.roomInfo.isAdmin = msg.isAdmin;
          if (msg.isChatMuted !== undefined) window.roomInfo.isChatMuted = msg.isChatMuted;
          if (msg.noMusic !== undefined) window.roomInfo.noMusic = msg.noMusic;
          if (msg.noScreen !== undefined) window.roomInfo.noScreen = msg.noScreen;
          if (msg.noCamera !== undefined) window.roomInfo.noCamera = msg.noCamera;
          updateAvatarBadges(myId);
        }
        break;
      }

      case 'room_announcement':
        if (window.roomInfo) window.roomInfo.announcement = msg.announcement;
        showToast(msg.message);
        if (msg.announcement) appendChatMessage('', '📢 ' + msg.announcement, true);
        break;

      case 'room_password_set':
        if (window.roomInfo) window.roomInfo.hasPassword = msg.hasPassword;
        showToast(msg.hasPassword ? '房间密码已设置' : '房间密码已取消');
        break;

      case 'room_banned_list':
        handleBannedList3d(msg.bannedUsers);
        break;

      case 'room_unban_success':
        appendChatMessage('', '已成功解除拉黑，该用户可以重新进入房间', true);
        break;

      case 'room_cooldown_changed':
        if (window.roomInfo) window.roomInfo.chatCooldown = msg.cooldown;
        showToast(msg.message);
        break;

      case 'room_bgm_changed':
        if (window.roomInfo) { window.roomInfo.bgmMusicId = msg.musicId; window.roomInfo.bgmMusicInfo = msg.musicInfo; }
        if (msg.musicId && msg.musicInfo) {
          startBgm3d(msg.musicInfo);
        } else {
          stopBgm3d();
        }
        break;

      case 'room_closed':
        // 房间被管理员关闭
        if (window.SkyAlert) {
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
        } else {
          SkyAlert.show('该房间已被管理员关闭').then(() => {
            location.href = '/sky/';
          });
        }
        break;

      case 'error':
        if (msg.code === 'ROOM_LOCKED' || msg.code === 'ROOM_BANNED' || msg.code === 'FRIENDS_ONLY') {
          showToast(msg.message);
          setTimeout(() => goBack(), 2000);
          break;
        }
        if (msg.code === 'ROOM_PASSWORD') {
          SkyPrompt.show('该房间需要密码，请输入：', '', '房间密码').then((pwd) => {
            if (pwd) {
              sessionStorage.setItem('roomPassword', pwd);
              location.reload();
            } else {
              goBack();
            }
          });
          break;
        }
        if (msg.code === 'CHAT_MUTED' || msg.code === 'CHAT_COOLDOWN' || msg.code === 'CHAT_FLOOD' || msg.code === 'NO_MUSIC' || msg.code === 'NO_SCREEN' || msg.code === 'NO_CAMERA') {
          showToast(msg.message);
          if (window.TTS && window.TTS.play) TTS.play(msg.message);
          // 刷屏禁言：禁用 3D 输入框并显示倒计时，到期自动恢复；房主禁言：禁用至解禁
          if (msg.code === 'CHAT_FLOOD' && msg.muted) {
            set3dChatMuted(msg.remainSec || 0, !!msg.permanent);
          } else if (msg.code === 'CHAT_MUTED' && msg.muted) {
            set3dChatMuted(0, true, '🔇 ' + (msg.message || '你已被禁言，无法发送消息'));
          }
          break;
        }
        showToast(msg.message || '发生错误');
        if (msg.code === 'ROOM_FULL') {
          setTimeout(() => goBack(), 2000);
        }
        break;

      case 'force_kick':
        showToast('你已被管理员移出房间');
        setTimeout(() => goBack(), 1500);
        break;

      // ===== 大屏幕相关消息（与 room.html 协议对齐）=====
      case 'peer_screen':
        if (msg.peerId === myId) {
          // 别人通知我的屏幕状态（通常是管理员操作）
          if (!msg.enabled && isSharingScreen) {
            isSharingScreen = false;
            if (screenStream) {
              screenStream.getTracks().forEach(function(t) { t.stop(); });
              screenStream = null;
            }
            setScreenShareStream(null);
          }
        } else {
          var screenData = peersData.get(msg.peerId);
          if (screenData) screenData.hasScreen = msg.enabled;
          if (msg.enabled && peersData.has(msg.peerId)) {
            appendChatMessage('', '🖥️ ' + (screenData ? screenData.nickname : '有人') + ' 开始共享屏幕', true);
          }
          if (!msg.enabled) {
            cleanupScreenRecv(msg.peerId);
            appendChatMessage('', '🖥️ ' + (screenData ? screenData.nickname : '有人') + ' 停止共享屏幕', true);
          }
        }
        break;

      case 'screen_share':
        // 兼容旧协议
        if (msg.peerId !== myId) {
          var sd = peersData.get(msg.peerId);
          if (sd) sd.hasScreen = msg.enabled;
          if (!msg.enabled) cleanupScreenRecv(msg.peerId);
        }
        break;

      // ===== MV 点播消息（与 room.html 协议对齐）=====
      case 'music_order':
        musicQueue = msg.queue || [];
        renderMusicQueue3d();
        if (msg.currentMusic && msg.isPlaying && !currentMvHash) {
          playMv3d(msg.currentMusic);
        }
        break;

      case 'music_remove':
        musicQueue = Array.isArray(msg.queue) ? msg.queue : [];
        renderMusicQueue3d();
        if (msg.currentMusic && msg.isPlaying) {
          playMv3d(msg.currentMusic);
        } else if (musicQueue.length === 0) {
          stopMv3d();
        }
        break;

      case 'music_play':
        musicQueue = msg.queue || [];
        renderMusicQueue3d();
        if (msg.currentMusic) {
          // 更新歌曲信息显示
          if (msg.currentMusic.song) {
            currentMvSong = msg.currentMusic.song;
            currentMvSinger = msg.currentMusic.singer || '';
            var infoEl = document.getElementById('mvCtrlInfo');
            if (infoEl) infoEl.textContent = currentMvSong + (currentMvSinger ? ' - ' + currentMvSinger : '');
            var ctrl = document.getElementById('mvControls3d');
            if (ctrl) ctrl.classList.add('show');
          }
          var v = document.getElementById('mvPlayerVideo3d');
          if (currentMvHash === msg.currentMusic.hash && v && v.src) {
            currentMvRequesterId = msg.currentMusic.requesterId || null;
            v.play().then(function() {
              if (msg.playPosition !== undefined && msg.playPosition > 0) v.currentTime = msg.playPosition;
            }).catch(function() {});
          } else {
            playMv3d(msg.currentMusic);
            if (msg.playPosition !== undefined && msg.playPosition > 0) {
              setTimeout(function() {
                var v2 = document.getElementById('mvPlayerVideo3d');
                if (v2) v2.currentTime = msg.playPosition;
              }, 1000);
            }
          }
        }
        window.isMusicPlaying = true;
        updateMvPlayBtn();
        updateMvProgressPermission();
        startMvProgressSync3d();
        break;

      case 'music_pause':
        var pv = document.getElementById('mvPlayerVideo3d');
        if (pv) {
          pv.pause();
          if (msg.position !== undefined) pv.currentTime = msg.position;
        }
        stopMvProgressSync3d();
        window.isMusicPlaying = false;
        updateMvPlayBtn();
        updateMvProgressPermission();
        break;

      case 'music_seek':
        var sv = document.getElementById('mvPlayerVideo3d');
        if (sv && msg.position !== undefined) {
          sv.currentTime = msg.position;
        }
        break;

      case 'music_next':
        musicQueue = msg.queue || [];
        renderMusicQueue3d();
        if (msg.currentMusic) {
          playMv3d(msg.currentMusic);
        } else {
          stopMv3d();
        }
        break;

      case 'mv_play':
      case 'mv_stop':
        // 兼容旧协议：忽略，由 music_* 系列消息处理
        break;

      case 'subtitle':
        updateSubtitleScreen(msg.text, msg.speaker);
        break;
    }
  };

  ws.onclose = (e) => {
    document.querySelector('.status-dot').classList.remove('connected');
    document.querySelector('#connStatus span:last-child').textContent = '连接断开';
    
    if (e.code !== 1000 && e.code !== 1001 && wsRetryCount < WS_MAX_RETRIES) {
      wsRetryCount++;
      const delay = Math.min(1000 * wsRetryCount, 5000);
      showToast(`连接断开，${Math.round(delay/1000)}秒后重试...`, 3000);
      setTimeout(connectWebSocket, delay);
    } else if (wsRetryCount >= WS_MAX_RETRIES) {
      showToast('连接失败次数过多，请刷新页面重试');
    }
  };

  ws.onerror = (err) => {
    console.error('[WS] 连接错误:', WS_URL);
    if (wsRetryCount === 0) {
      showToast('正在连接星空服务器...');
    }
  };
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

// ========== WebRTC ==========
function createPC(targetId) {
  // 同一 peer 若已有连接先清理，避免刷新/重协商后旧连接泄漏
  const existing = pcs.get(targetId);
  if (existing) { try { existing.close(); } catch (e) {} pcs.delete(targetId); }

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      send({ type: 'ice_candidate', to: targetId, candidate: e.candidate, mediaType: 'audio' });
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
    document.body.appendChild(audio);
    audio.play().catch(() => {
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
    send({ type: 'offer', to: targetId, sdp: offer.sdp, mediaType: 'audio' });
  } catch (err) {
    console.error('[Offer] 失败:', err);
  }
}

async function handleOffer(msg) {
  const pc = createPC(msg.from);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: msg.sdp }));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'answer', to: msg.from, sdp: answer.sdp, mediaType: 'audio' });
  } catch (err) {
    console.error('[Answer] 失败:', err);
  }
}

async function handleAnswer(msg) {
  const pc = pcs.get(msg.from);
  if (!pc) return;
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp }));
  } catch (err) {
    console.error('[SetAnswer] 失败:', err);
  }
}

async function handleIceCandidate(msg) {
  const pc = pcs.get(msg.from);
  if (!pc) return;
  try {
    await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
  } catch (err) {
  }
}

function cleanupPeer(peerId) {
  const pc = pcs.get(peerId);
  if (pc) { pc.close(); pcs.delete(peerId); }
  // 清理该peer的屏幕共享连接
  var screenSendKey = 'send_' + peerId;
  var screenRecvKey = 'recv_' + peerId;
  if (screenPCs.has(screenSendKey)) {
    screenPCs.get(screenSendKey).close();
    screenPCs.delete(screenSendKey);
  }
  if (screenPCs.has(screenRecvKey)) {
    screenPCs.get(screenRecvKey).close();
    screenPCs.delete(screenRecvKey);
  }
  remoteScreenStreams.delete(peerId);
}

// ========== 屏幕共享 WebRTC ==========
function createScreenSendPC(targetId) {
  var key = 'send_' + targetId;
  var oldPc = screenPCs.get(key);
  if (oldPc) { oldPc.close(); screenPCs.delete(key); }

  var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  if (screenStream) {
    screenStream.getTracks().forEach(function(track) {
      pc.addTrack(track, screenStream);
    });
  }

  pc.onicecandidate = function(e) {
    if (e.candidate) {
      send({ type: 'ice_candidate', to: targetId, candidate: e.candidate, mediaType: 'screen' });
    }
  };

  screenPCs.set(key, pc);
  return pc;
}

function createScreenRecvPC(fromId) {
  var key = 'recv_' + fromId;
  var oldPc = screenPCs.get(key);
  if (oldPc) { oldPc.close(); screenPCs.delete(key); }

  var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  pc.onicecandidate = function(e) {
    if (e.candidate) {
      send({ type: 'ice_candidate', to: fromId, candidate: e.candidate, mediaType: 'screen' });
    }
  };

  pc.ontrack = function(e) {
    var stream = e.streams[0];
    remoteScreenStreams.set(fromId, stream);
    displayRemoteScreen(fromId, stream);
  };

  screenPCs.set(key, pc);
  return pc;
}

async function createScreenOffer(targetId) {
  if (!screenStream) {
    console.error('[屏幕共享] 没有屏幕流');
    return;
  }
  var pc = createScreenSendPC(targetId);
  try {
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'offer', to: targetId, sdp: offer.sdp, mediaType: 'screen' });
  } catch (err) {
    console.error('[屏幕共享] 创建 offer 失败:', err);
  }
}

async function handleScreenOffer(msg) {
  var pc = createScreenRecvPC(msg.from);
  try {
    await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: msg.sdp }));
    var answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'answer', to: msg.from, sdp: answer.sdp, mediaType: 'screen' });
  } catch (err) {
    console.error('[屏幕共享] 处理 offer 失败:', err);
  }
}

async function handleScreenAnswer(msg) {
  var key = 'send_' + msg.from;
  var pc = screenPCs.get(key);
  if (pc) {
    try {
      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp }));
    } catch (err) {
      console.error('[屏幕共享] 设置 answer 失败:', err);
    }
  }
}

async function handleScreenIceCandidate(msg) {
  var key = 'send_' + msg.from;
  var pc = screenPCs.get(key);
  if (!pc) {
    key = 'recv_' + msg.from;
    pc = screenPCs.get(key);
  }
  if (pc) {
    try {
      await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
    } catch (err) {
    }
  }
}

function displayRemoteScreen(peerId, stream) {
  var data = peersData.get(peerId);
  if (!isSharingScreen) {
    showRemoteScreen(peerId, stream, data ? data.nickname : '');
    appendChatMessage('', '🖥️ ' + (data ? data.nickname : '有人') + ' 开始共享屏幕', true);
  }
}

function showRemoteScreen(peerId, stream, label) {
  var video = document.getElementById('screenShareVideo3d');
  if (!video) return;
  var screen = bigScreens.screenShare;
  if (!screen) return;
  video.srcObject = stream;
  video.play().catch(function() {});
  var tex = new THREE.VideoTexture(video);
  tex.minFilter = THREE.LinearFilter;
  screen.screenMat.map = tex;
  screen.screenMat.color.set(0xffffff);
  screen.screenMat.needsUpdate = true;
  screen.glow.material.opacity = 0.4;
}

async function startScreenShare() {
  const ok = await FeaturePricing.requestFeature('screen_share', '屏幕共享');
  if (!ok) return;

  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 15 } },
      audio: false
    });
    isSharingScreen = true;
    setScreenShareStream(screenStream);
    send({ type: 'screen_share', enabled: true });

    // 向所有已连接的peer发送screen offer
    peersData.forEach(function(_, peerId) {
      createScreenOffer(peerId);
    });

    screenStream.getVideoTracks()[0].onended = function() {
      stopScreenShare();
    };

    showToast('屏幕共享已开启 🖥️');
  } catch (err) {
    console.error('[屏幕共享] 失败:', err);
    if (err.name !== 'AbortError') showToast('无法获取屏幕权限');
  }
}

function stopScreenShare() {
  isSharingScreen = false;
  if (screenStream) {
    screenStream.getTracks().forEach(function(t) { t.stop(); });
    screenStream = null;
  }
  // 关闭发送方的连接
  screenPCs.forEach(function(pc, key) {
    if (key.startsWith('send_')) { pc.close(); screenPCs.delete(key); }
  });
  // 如果有其他人正在共享，显示他们的画面
  if (bigScreens.screenShare && bigScreens.screenShare.screenMat.map instanceof THREE.VideoTexture) {
    var otherEntries = Array.from(remoteScreenStreams.entries());
    if (otherEntries.length === 0) {
      setScreenShareStream(null);
    }
  } else {
    setScreenShareStream(null);
  }
  send({ type: 'screen_share', enabled: false });
  showToast('屏幕共享已停止');
}

function cleanupScreenRecv(fromId) {
  var key = 'recv_' + fromId;
  var pc = screenPCs.get(key);
  if (pc) { pc.close(); screenPCs.delete(key); }
  remoteScreenStreams.delete(fromId);
  // 如果当前显示的是该peer的屏幕，检查是否有其他人的
  if (isSharingScreen) return; // 我自己在共享，保持我的画面
  if (remoteScreenStreams.size === 0) {
    setScreenShareStream(null);
  } else {
    var first = Array.from(remoteScreenStreams.entries())[0];
    showRemoteScreen(first[0], first[1], '');
  }
}

// ========== UI 逻辑 ==========
function updatePeerCount() {
  const count = 1 + peersData.size;
  const el = document.getElementById('peerCount3d');
  if (el) el.textContent = `${count} / ${MAX_PEERS} 人`;
}

function updateMuteButton() {
  const btn = document.getElementById('muteBtn3d');
  if (!btn) return;
  btn.classList.toggle('muted', isMuted);
  btn.querySelector('.btn-icon').textContent = isMuted ? '🔇' : '🎤';
  btn.querySelector('.control-tooltip').textContent = isMuted ? '取消静音' : '静音';
}

function toggleMute() {
  isMuted = !isMuted;
  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  }
  send({ type: 'mute', isMuted });
  updateMuteButton();
  const myAvatar = avatarMap.get(myId);
  if (myAvatar) myAvatar.userData.muted = isMuted;
  showToast(isMuted ? '已静音' : '已开启麦克风');
}

// ===== 3D 聊天输入框禁言状态管理（只禁用输入框与发送按钮，不禁用其他入口）=====
let chat3dMuteTimer = null;

function _formatMuteRemain3d(sec) {
  sec = Math.max(0, Math.floor(sec));
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
    return m ? (h + ' 小时 ' + m + ' 分') : (h + ' 小时');
  }
  if (sec >= 60) {
    const m = Math.floor(sec / 60), s = sec % 60;
    return s ? (m + ' 分 ' + s + ' 秒') : (m + ' 分钟');
  }
  return sec + ' 秒';
}

function _clear3dMuteTimer() {
  if (chat3dMuteTimer) { clearInterval(chat3dMuteTimer); chat3dMuteTimer = null; }
}

/** 3D 房间禁言：禁用 #chatInput3d + #chatSend3d，placeholder 倒计时，到期自动恢复 */
function set3dChatMuted(remainSec, permanent, customText) {
  const input = document.getElementById('chatInput3d');
  const btn = document.getElementById('chatSend3d');
  if (!input) return;
  _clear3dMuteTimer();
  if (!input.dataset.normalPlaceholder) {
    input.dataset.normalPlaceholder = input.getAttribute('placeholder') || '发送消息...';
  }
  input.disabled = true;
  try { input.blur(); } catch (e) {}
  if (btn) btn.disabled = true;
  input.classList.add('chat-input-muted');
  if (btn) btn.classList.add('chat-input-muted');

  if (permanent) {
    input.placeholder = customText || '🔇 你已被永久禁言';
    return;
  }
  let remain = Math.max(1, Math.floor(Number(remainSec) || 0));
  const tick = () => {
    if (remain <= 0) { clear3dChatMuted(); return; }
    input.placeholder = '🔇 已被禁言，剩余 ' + _formatMuteRemain3d(remain);
    remain--;
  };
  tick();
  chat3dMuteTimer = setInterval(tick, 1000);
}

/** 3D 房间解除禁言 */
function clear3dChatMuted() {
  _clear3dMuteTimer();
  const input = document.getElementById('chatInput3d');
  const btn = document.getElementById('chatSend3d');
  if (!input) return;
  input.disabled = false;
  if (btn) btn.disabled = false;
  input.classList.remove('chat-input-muted');
  if (btn) btn.classList.remove('chat-input-muted');
  input.setAttribute('placeholder', input.dataset.normalPlaceholder || '发送消息...');
}

function sendChat() {
  const input = document.getElementById('chatInput3d');
  if (!input) return;
  // 禁言双保险：UI 已 disabled，发送入口再拦一层
  if (input.disabled) return;
  const text = input.value.trim();
  if (!text) return;
  
  if (ws && ws.readyState === WebSocket.OPEN) {
    send({ type: 'chat', message: text, nickname: nickname });
    appendChatMessage(nickname, text, false, true);
    showChatBubble(myId || 'me', text);
  } else {
    // 离线模式：本地显示消息
    appendChatMessage(nickname, text, false, true);
    showChatBubble(myId || 'me', text);
    if (!ws || ws.readyState > WebSocket.OPEN) {
      showToast('离线模式：消息仅本地可见');
    }
  }
  input.value = '';
}

// ==================== 3D 房间图片发送 ====================
function ensureChatImageStyles3d() {
  if (document.getElementById('chatImageStyles')) return;
  const style = document.createElement('style');
  style.id = 'chatImageStyles';
  style.textContent = ''
    + '.chat-image-btn{background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);color:#fff;border-radius:8px;cursor:pointer;font-size:18px;padding:0 10px;line-height:1;display:flex;align-items:center;justify-content:center;flex-shrink:0;}'
    + '.chat-image-btn:active{background:rgba(255,255,255,0.22);}'
    + '.chat-image-btn svg{display:block;width:18px;height:18px;}'
    + '.msg-text .chat-image{display:block;max-width:min(220px,55vw);max-height:260px;width:auto;height:auto;border-radius:8px;margin:2px 0 0;cursor:zoom-in;border:1px solid rgba(255,255,255,0.2);object-fit:cover;}'
    + '.chat-image-lightbox{position:fixed;inset:0;background:rgba(0,0,0,0.88);display:none;align-items:center;justify-content:center;z-index:99999;padding:20px;}'
    + '.chat-image-lightbox.open{display:flex;}'
    + '.chat-image-lightbox img{max-width:92vw;max-height:92vh;border-radius:10px;box-shadow:0 10px 50px rgba(0,0,0,0.7);cursor:default;}'
    + '.chat-image-lightbox .lb-close{position:absolute;top:18px;right:22px;width:36px;height:36px;border:none;border-radius:50%;background:rgba(255,255,255,0.15);color:#fff;font-size:18px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;}'
    + '.chat-image-lightbox .lb-close:hover{background:rgba(255,255,255,0.3);}';
  document.head.appendChild(style);
}

function fileToCompressedDataURL3d(file, maxDim, quality) {
  maxDim = maxDim || 1024;
  quality = (typeof quality === 'number') ? quality : 0.82;
  return new Promise(function(resolve, reject) {
    const reader = new FileReader();
    reader.onerror = function(){ reject(new Error('读取文件失败')); };
    reader.onload = function() {
      const img = new Image();
      img.onerror = function(){ reject(new Error('图片解析失败')); };
      img.onload = function() {
        let w = img.width, h = img.height;
        if (w > maxDim || h > maxDim) { const scale = Math.min(maxDim/w, maxDim/h); w = Math.round(w*scale); h = Math.round(h*scale); }
        const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, w, h);
        let dataUrl;
        try { dataUrl = canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', quality); }
        catch (e) { dataUrl = canvas.toDataURL('image/jpeg', quality); }
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function chatImageError(msgText) {
  if (window.SkyAlert && typeof SkyAlert.show === 'function') SkyAlert.show(msgText, '提示');
  else if (window.showToast) showToast(msgText);
  else alert(msgText);
}

function sendChatImage3d(file) {
  ensureChatImageStyles3d();
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) { chatImageError('只能发送图片文件'); return; }
  if (file.size > 10 * 1024 * 1024) { chatImageError('图片太大，请选择 10MB 以内的图片'); return; }
  let dataUrl;
  try { dataUrl = fileToCompressedDataURL3d(file); }
  catch (e) { chatImageError('图片处理失败：' + e.message); return; }
  if (!dataUrl || dataUrl.length > 2500000) { chatImageError('图片压缩后仍然过大，请换一张较小的图片'); return; }
  if (ws && ws.readyState === WebSocket.OPEN) {
    send({ type: 'chat', isImage: true, image: dataUrl, message: '' });
    appendChatMessage(nickname, '', false, true, true, dataUrl);
    showChatBubble(myId || 'me', '📷 图片');
  } else {
    appendChatMessage(nickname, '', false, true, true, dataUrl);
    showChatBubble(myId || 'me', '📷 图片');
    showToast('离线模式：图片仅本地可见');
  }
}

function openChatImagePicker() {
  ensureChatImageStyles3d();
  const input = document.getElementById('chatImageInput');
  if (input) input.click();
}

function handleChatImageSelect(event) {
  const input = event.target;
  if (input.files && input.files[0]) sendChatImage3d(input.files[0]);
  input.value = '';
}

let _chatImgLb3d = null, _chatImgLb3dBound = false;
function bindChatImageLightbox3d(container) {
  if (_chatImgLb3dBound || !container) return;
  _chatImgLb3dBound = true;
  container.addEventListener('click', function(e) {
    const t = e.target;
    if (t && t.classList && t.classList.contains('chat-image')) openChatImageLightbox3d(t.getAttribute('src'));
  });
}
function openChatImageLightbox3d(src) {
  ensureChatImageStyles3d();
  if (!_chatImgLb3d) {
    _chatImgLb3d = document.createElement('div');
    _chatImgLb3d.id = 'chatImageLightbox';
    _chatImgLb3d.className = 'chat-image-lightbox';
    _chatImgLb3d.innerHTML = '<button class="lb-close" title="关闭">✕</button><img alt="图片预览">';
    // 灯箱仅通过右上角 ✕ 按钮关闭，不再支持点击任意处关闭
    _chatImgLb3d.querySelector('.lb-close').addEventListener('click', function(){ _chatImgLb3d.classList.remove('open'); });
    document.body.appendChild(_chatImgLb3d);
  }
  const img = _chatImgLb3d.querySelector('img');
  if (img) img.src = src || '';
  _chatImgLb3d.classList.add('open');
}

function appendChatMessage(nick, text, isSystem = false, isMe = false, isImage, imageUrl) {
  const container = document.getElementById('chatMessages3d');
  if (!container) return;
  const isImageMsg = isImage === true && !!imageUrl;
  const imgHtml = isImageMsg ? `<img class="chat-image" src="${imageUrl}" alt="图片">` : '';
  const textHtml = isImageMsg ? imgHtml : escapeHtml(text);
  const div = document.createElement('div');
  div.className = 'chat-msg-3d' + (isSystem ? ' system' : '') + (isMe ? ' me' : '');
  if (!isSystem) {
    div.innerHTML = `<span class="msg-nick">${escapeHtml(nick)}：</span><span class="msg-text">${textHtml}</span>`;
  } else {
    div.innerHTML = `<span class="msg-text">${textHtml}</span>`;
  }
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  bindChatImageLightbox3d(container);

  // 限制消息数量
  while (container.children.length > 50) {
    container.removeChild(container.firstChild);
  }
}

function leaveRoom() {
  send({ type: 'leave' });
  if (ws) ws.close();
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  pcs.forEach(pc => pc.close());
  pcs.clear();
  audioAnalysers.forEach(d => { try { d.audioCtx.close(); } catch (e) {} });
  audioAnalysers.clear();
  if (localAnalyser) { try { localAnalyser.audioCtx.close(); } catch (e) {} }
  // 清理屏幕共享
  if (screenStream) { screenStream.getTracks().forEach(t => t.stop()); screenStream = null; }
  screenPCs.forEach(pc => pc.close());
  screenPCs.clear();
  // 清理MV
  stopMvProgressSync3d();
  var mvVideo = document.getElementById('mvPlayerVideo3d');
  if (mvVideo) { mvVideo.pause(); mvVideo.src = ''; }
  goBack();
}

function goBack() {
  const lobby = 'https://lydn.qzz.io:72/sky/';
  if (document.referrer) {
    window.history.back();
    setTimeout(() => { window.location.href = lobby; }, 1000);
  } else {
    window.location.href = lobby;
  }
}

// ========== 仅对我静音 ==========
window.locallyMutedPeers3d = window.locallyMutedPeers3d || new Set();

function toggleLocalMute3d(peerId) {
  if (window.locallyMutedPeers3d.has(peerId)) {
    window.locallyMutedPeers3d.delete(peerId);
    const audio = document.querySelector('audio[data-peer="' + peerId + '"]');
    if (audio) audio.volume = audio.dataset.originalVolume || 1;
    showToast('已恢复收听');
  } else {
    window.locallyMutedPeers3d.add(peerId);
    const audio = document.querySelector('audio[data-peer="' + peerId + '"]');
    if (audio) { audio.dataset.originalVolume = audio.volume; audio.volume = 0; }
    showToast('已仅对你静音');
  }
}

// ========== 房间背景音乐 ==========
let bgmAudio3d = null;

function showBgmPicker3d() {
  SkyPrompt.show('输入歌曲名搜索背景音乐：', '', '搜索BGM').then((keyword) => {
    if (!keyword) return;
    const API_BASE = location.protocol + '//' + location.host;
    fetch(API_BASE + '/api/search?s=' + encodeURIComponent(keyword))
      .then(r => r.json())
      .then(data => {
        if (!data.success || !data.data || data.data.length === 0) { SkyToast.warning('未找到歌曲'); return; }
        const list = data.data.slice(0, 10).map((s, i) => (i + 1) + '. ' + (s.name || s.song_name) + ' - ' + (s.singer || s.singername || '')).join('\n');
        SkyPrompt.show('搜索结果:\n' + list + '\n输入序号选择：', '', '选择BGM').then((choice) => {
          if (!choice) return;
          const idx = parseInt(choice) - 1;
          if (idx >= 0 && idx < data.data.length) {
            const song = data.data[idx];
            wsSend({ type: 'room_set_bgm', musicId: song.hash, musicInfo: { name: song.name || song.song_name, singer: song.singer || song.singername, hash: song.hash } });
          }
        });
      }).catch(() => SkyToast.error('搜索失败'));
  });
}

function startBgm3d(musicInfo) {
  stopBgm3d();
  if (!musicInfo) return;
  const hash = musicInfo.hash || musicInfo.id;
  const apiUrl = location.protocol + '//' + location.host + '/kg/api/mv-url?hash=' + hash;
  fetch(apiUrl)
    .then(r => r.json())
    .then(data => {
      if (!data.url) return;
      bgmAudio3d = new Audio(data.url);
      bgmAudio3d.loop = true;
      bgmAudio3d.volume = 0.1;
      bgmAudio3d.play().catch(() => {});
      appendChatMessage('', '🎵 房间背景音乐: ' + (musicInfo.name || '') + ' - ' + (musicInfo.singer || ''), true);
    }).catch(() => {});
}

function stopBgm3d() {
  if (bgmAudio3d) { bgmAudio3d.pause(); bgmAudio3d = null; }
}

// ========== 房间权限管理 ==========

function toggleRoomLock3d() {
  if (!window.roomInfo) return;
  const newLocked = !window.roomInfo.isLocked;
  wsSend({ type: 'room_lock', locked: newLocked });
}

function toggleMuteUser3d(peerId) {
  const peer = peersData.get(peerId);
  if (!peer) return;
  wsSend({ type: 'room_mute_user', targetPeerId: peerId, muted: !peer.isChatMuted });
}

function kickUser3d(peerId) {
  SkyConfirm.show('确定要踢出并拉黑该用户吗？', '确认', { danger: true }).then((ok) => {
    if (!ok) return;
    wsSend({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
  });
}

// ========== 黑名单管理（3D房间） ==========

function showBannedListDialog3d() {
  wsSend({ type: 'room_get_banned_list' });
}

function handleBannedList3d(bannedUsers) {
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
        img.src = (window.getAvatarUrl ? window.getAvatarUrl(user.avatar) : '/sky/face/' + user.avatar + '.bmp');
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
        SkyConfirm.show('确定要解除对「' + user.nickname + '」的拉黑吗？解除后该用户可以重新进入房间。', '解除拉黑').then((ok) => {
          if (ok) {
            wsSend({ type: 'room_unban_user', targetUserId: user.userId });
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

  // 动画入场
  requestAnimationFrame(() => overlay.classList.add('show'));
}

// ========== 右键管理员菜单（3D房间） ==========

function showUserContextMenu3d(e, peerId, isMe) {
  hideUserContextMenu3d();
  
  const peer = peersData.get(peerId);
  const myInfo = window.roomInfo || {};
  const isOwner = myInfo.isOwner;
  const isAdmin = myInfo.isAdmin;
  const canManage = (isOwner || isAdmin) && !isMe;
  
  const targetIsOwner = peer ? peer.isOwner : false;
  const targetIsAdmin = peer ? peer.isAdmin : false;
  const targetIsChatMuted = peer ? peer.isChatMuted : false;
  const targetNoMusic = peer ? peer.noMusic : false;
  const targetNoScreen = peer ? peer.noScreen : false;
  const targetNoCamera = peer ? peer.noCamera : false;
  const targetName = peer ? peer.nickname : nickname;
  
  const iconFn = window.icon || function(name) { return ''; };
  const items = [];

  // === 查看用户信息（始终可用：自己或他人）===
  var targetUserId = null;
  if (peer && peer.userId) {
    targetUserId = peer.userId;
  } else {
    var av = avatarMap.get(peerId);
    if (av && av.userData && av.userData.userId) targetUserId = av.userData.userId;
  }
  if (targetUserId) {
    items.push({
      icon: iconFn('person', {size:16}),
      label: '查看用户信息',
      onClick: function() { showUserInfoDialog(targetUserId, targetName); }
    });
    items.push({ divider: true });
  }
  
  if (canManage) {
    items.push({
      icon: targetIsChatMuted ? iconFn('chatOff', {size:16}) : iconFn('megaphone', {size:16}),
      label: targetIsChatMuted ? '解除禁言' : '禁言',
      onClick: () => { wsSend({ type: 'room_mute_user', targetPeerId: peerId, muted: !targetIsChatMuted }); }
    });
    
    items.push({
      icon: targetNoMusic ? iconFn('music', {size:16}) : iconFn('musicOff', {size:16}),
      label: targetNoMusic ? '允许点歌' : '禁止点歌',
      onClick: () => { wsSend({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'music', restricted: !targetNoMusic }); }
    });
    
    items.push({
      icon: targetNoScreen ? iconFn('monitor', {size:16}) : iconFn('monitorOff', {size:16}),
      label: targetNoScreen ? '允许屏幕共享' : '禁止屏幕共享',
      onClick: () => { wsSend({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'screen', restricted: !targetNoScreen }); }
    });
    
    items.push({
      icon: targetNoCamera ? iconFn('camera', {size:16}) : iconFn('cameraOff', {size:16}),
      label: targetNoCamera ? '允许摄像头' : '禁止摄像头',
      onClick: () => { wsSend({ type: 'room_restrict_user', targetPeerId: peerId, restrictType: 'camera', restricted: !targetNoCamera }); }
    });
    
    items.push({ divider: true });
    
    if (isOwner && !targetIsOwner) {
      items.push({
        icon: targetIsAdmin ? iconFn('userMinus', {size:16}) : iconFn('userPlus', {size:16}),
        label: targetIsAdmin ? '取消管理员' : '设为管理员',
        onClick: () => { wsSend({ type: 'room_set_admin', targetPeerId: peerId, isAdmin: !targetIsAdmin }); }
      });
      
      items.push({
        icon: iconFn('transfer', {size:16}),
        label: '转让房主',
        danger: true,
        onClick: () => {
          SkyConfirm.show('确定将房主转让给 ' + targetName + ' 吗？', '转让房主', { danger: true }).then((ok) => {
            if (ok) wsSend({ type: 'room_transfer_owner', targetPeerId: peerId });
          });
        }
      });
    }
    
    if (!targetIsOwner) {
      items.push({ divider: true });
      items.push({
        icon: iconFn('ban', {size:16}),
        label: '踢出并拉黑',
        danger: true,
        onClick: () => {
          SkyConfirm.show('确定要踢出并拉黑 ' + targetName + ' 吗？', '确认', { danger: true }).then((ok) => {
            if (ok) wsSend({ type: 'room_ban_user', targetPeerId: peerId, banned: true });
          });
        }
      });
    }
  }
  
  // 房间管理（右键自己）
  if (isMe && (isOwner || isAdmin)) {
    items.push({ divider: true });
    
    items.push({
      icon: iconFn('megaphone', {size:16}),
      label: '设置公告',
      onClick: () => {
        const current = (window.roomInfo && window.roomInfo.announcement) || '';
        SkyPrompt.show('请输入房间公告（留空清除）：', current, '房间公告').then((text) => {
          if (text !== null) wsSend({ type: 'room_set_announcement', announcement: text.trim() });
        });
      }
    });
    
    if (isOwner) {
      items.push({
        icon: iconFn('lock', {size:16}),
        label: (window.roomInfo && window.roomInfo.hasPassword) ? '修改密码' : '设置密码',
        onClick: () => {
          SkyPrompt.show('请输入房间密码（留空取消密码）：', '', '房间密码').then((pwd) => {
            if (pwd !== null) wsSend({ type: 'room_set_password', password: pwd.trim() });
          });
        }
      });
      
      const friendsOnly = (window.roomInfo && window.roomInfo.friendsOnly) || false;
      items.push({
        icon: iconFn('userPlus', {size:16}),
        label: friendsOnly ? '取消仅好友可进' : '仅好友可进',
        onClick: () => { wsSend({ type: 'room_set_friends_only', enabled: !friendsOnly }); }
      });
    }
    
    const cooldown = (window.roomInfo && window.roomInfo.chatCooldown) || 0;
    items.push({
      icon: iconFn('clock', {size:16}),
      label: cooldown > 0 ? '发言冷却: ' + cooldown + '秒' : '设置发言冷却',
      onClick: () => {
        SkyPrompt.show('请输入发言冷却秒数（0-60，0=关闭）：', String(cooldown), '发言冷却').then((val) => {
          if (val !== null) wsSend({ type: 'room_set_cooldown', cooldown: parseInt(val) || 0 });
        });
      }
    });
    
    const bgmId = (window.roomInfo && window.roomInfo.bgmMusicId) || null;
    items.push({
      icon: iconFn('music', {size:16}),
      label: bgmId ? '更换背景音乐' : '设置背景音乐',
      onClick: () => { showBgmPicker3d(); }
    });
    if (bgmId) {
      items.push({
        icon: iconFn('musicOff', {size:16}),
        label: '关闭背景音乐',
        onClick: () => { wsSend({ type: 'room_set_bgm', musicId: null }); }
      });
    }
    
    // 黑名单管理
    items.push({
      icon: iconFn('shield', {size:16}),
      label: '黑名单管理',
      onClick: () => { showBannedListDialog3d(); }
    });
  }
  
  // === 右键自己：刷新房间（与 room.html 一致）===
  if (isMe) {
    items.push({ divider: true });
    items.push({
      icon: iconFn('refresh', {size:16}),
      label: '刷新房间',
      onClick: function() { if (window.showSoftRefreshDialog) window.showSoftRefreshDialog(); }
    });
  }
  
  // 右键别人：仅对我静音 + 举报
  if (!isMe) {
    if (items.length > 0) items.push({ divider: true });
    
    const locallyMuted = window.locallyMutedPeers3d && window.locallyMutedPeers3d.has(peerId);
    items.push({
      icon: locallyMuted ? iconFn('mic', {size:16}) : iconFn('micOff', {size:16}),
      label: locallyMuted ? '恢复收听' : '仅对我静音',
      onClick: () => { toggleLocalMute3d(peerId); }
    });
  }
  
  if (items.length === 0) return;
  
  const menu = document.createElement('div');
  menu.id = 'userContextMenu3d';
  menu.style.cssText = 'position:fixed;z-index:9999;background:rgba(20,20,30,0.95);backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:6px 0;min-width:180px;max-height:80vh;overflow-y:auto;box-shadow:0 8px 32px rgba(0,0,0,0.5);font-size:14px;color:#fff;';
  
  const title = document.createElement('div');
  title.style.cssText = 'padding:8px 16px 6px;font-size:12px;color:rgba(255,255,255,0.5);border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:4px;';
  title.textContent = isMe ? '房间管理' : targetName;
  menu.appendChild(title);
  
  var _lastWasDivider3d = true; // 用于跳过相邻/开头的分隔线
  items.forEach(function(item) {
    if (item.divider) {
      if (_lastWasDivider3d) return;
      _lastWasDivider3d = true;
      var div = document.createElement('div');
      div.style.cssText = 'height:1px;background:rgba(255,255,255,0.08);margin:4px 0;';
      menu.appendChild(div);
      return;
    }
    _lastWasDivider3d = false;
    var btn = document.createElement('div');
    btn.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 16px;cursor:pointer;transition:background 0.15s;color:' + (item.danger ? '#ef4444' : 'rgba(255,255,255,0.9)') + ';';
    btn.innerHTML = '<span style="display:inline-flex;width:18px;height:18px;align-items:center;justify-content:center;flex-shrink:0;">' + (item.icon || '') + '</span><span>' + item.label + '</span>';
    btn.onmouseenter = function() { btn.style.background = item.danger ? 'rgba(239,68,68,0.15)' : 'rgba(255,255,255,0.08)'; };
    btn.onmouseleave = function() { btn.style.background = 'transparent'; };
    btn.onclick = function() { item.onClick(); hideUserContextMenu3d(); };
    menu.appendChild(btn);
  });
  
  document.body.appendChild(menu);
  
  var menuRect = menu.getBoundingClientRect();
  var x = e.clientX;
  var y = e.clientY;
  if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width - 8;
  if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height - 8;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  
  e.preventDefault();
  e.stopPropagation();
}

function hideUserContextMenu3d() {
  var menu = document.getElementById('userContextMenu3d');
  if (menu) menu.remove();
}

// 3D房间：右键落在头像上 -> 弹出菜单（查看用户信息 / 管理）
function pickPeerAvatarAt(cx, cy) {
  if (!renderer || !renderer.domElement || !raycaster3d || !camera) return null;
  var rect = renderer.domElement.getBoundingClientRect();
  if (!mouse3d) mouse3d = new THREE.Vector2();
  mouse3d.x = ((cx - rect.left) / rect.width) * 2 - 1;
  mouse3d.y = -((cy - rect.top) / rect.height) * 2 + 1;
  raycaster3d.setFromCamera(mouse3d, camera);
  var avatars = [];
  avatarMap.forEach(function (g) { avatars.push(g); });
  var intersects = raycaster3d.intersectObjects(avatars, true);
  for (var i = 0; i < intersects.length; i++) {
    var obj = intersects[i].object;
    while (obj) {
      if (obj.userData && obj.userData.peerId) return obj;
      obj = obj.parent;
    }
  }
  return null;
}

document.addEventListener('contextmenu', function(e) {
  // 仅当右键落在3D画布区域时才接管，避免影响页面其它区域
  if (!renderer || !renderer.domElement) return;
  var rect = renderer.domElement.getBoundingClientRect();
  var inside = e.clientX >= rect.left && e.clientX <= rect.right &&
               e.clientY >= rect.top && e.clientY <= rect.bottom;
  if (!inside) return;
  var avatar = pickPeerAvatarAt(e.clientX, e.clientY);
  if (avatar) {
    e.preventDefault();
    showUserContextMenu3d(e, avatar.userData.peerId, !!avatar.userData.isMe);
  }
});

// 右键菜单点击菜单项后自行关闭；滚动时关闭；不再支持点击外部关闭
document.addEventListener('scroll', hideUserContextMenu3d, true);

function wsSend(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

// ========== MV 点播 ==========
function doMvSearch3d() {
  var keyword = document.getElementById('mvSearchInput3d').value.trim();
  if (!keyword) return;
  var resultsEl = document.getElementById('mvSearchResults3d');
  resultsEl.innerHTML = '<div style="padding:20px;text-align:center;color:rgba(255,255,255,0.5);">⏳ 搜索中...</div>';

  fetch('https://zilingwj.github.io/kg/api/search?s=' + encodeURIComponent(keyword))
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success && data.data) {
        renderMvSearchResults3d(data.data);
      } else {
        resultsEl.innerHTML = '<div style="padding:20px;text-align:center;color:rgba(255,255,255,0.5);">未找到相关MV</div>';
      }
    })
    .catch(function() {
      resultsEl.innerHTML = '<div style="padding:20px;text-align:center;color:#ff6b6b;">搜索失败，请检查网络</div>';
    });
}

function renderMvSearchResults3d(data) {
  var results = [];
  var seen = new Set();
  data.forEach(function(item) {
    if (item.mvhash !== undefined) {
      var hash = String(item.mvhash).trim();
      var key = (item.singername || '') + '-' + (item.songname || '') + '-' + hash;
      if (!seen.has(key) && hash.length > 0) {
        seen.add(key);
        results.push({
          hash: hash,
          song: item.songname || '未知歌曲',
          singer: item.singername || '未知歌手',
          duration: item.duration || 0
        });
      }
    }
  });

  var container = document.getElementById('mvSearchResults3d');
  if (results.length === 0) {
    container.innerHTML = '<div style="padding:20px;text-align:center;color:rgba(255,255,255,0.5);">未找到有效MV</div>';
    return;
  }

  container.innerHTML = results.map(function(r) {
    return '<div class="mv-result-item" onclick="orderMv3d(\'' + r.hash + '\',\'' + escapeHtml(r.song).replace(/'/g, "\\'") + '\',\'' + escapeHtml(r.singer).replace(/'/g, "\\'") + '\')">' +
      '<div class="mv-result-info">' +
      '<div class="mv-result-title">' + escapeHtml(r.song) + '</div>' +
      '<div class="mv-result-meta">🎤 ' + escapeHtml(r.singer) + '</div>' +
      '</div>' +
      '<button class="mv-order-btn">点歌</button>' +
      '</div>';
  }).join('');
}

async function orderMv3d(hash, song, singer) {
  if (musicQueue.find(function(item) { return item.hash === hash; })) {
    showToast('已在点歌队列中');
    return;
  }

  const ok = await FeaturePricing.requestFeature('music_order', '点歌');
  if (!ok) return;

  document.getElementById('mvSearchModal3d').classList.remove('show');
  showToast('点歌成功: ' + song + ' 🎵', 2000);

  // 获取视频地址
  fetch('https://zilingwj.github.io/kg/api/mv-url?hash=' + hash)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      var videoUrl = data.url || null;
      send({
        type: 'music_order',
        hash: hash,
        song: song,
        singer: singer,
        videoUrl: videoUrl
      });
      appendChatMessage('', '🎵 点歌: ' + song + ' - ' + singer, true);
    })
    .catch(function() {
      send({
        type: 'music_order',
        hash: hash,
        song: song,
        singer: singer,
        videoUrl: null
      });
      appendChatMessage('', '🎵 点歌: ' + song + ' - ' + singer, true);
    });
}

function playMv3d(item) {
  currentMvHash = item.hash;
  currentMvRequesterId = item.requesterId || null;

  var video = document.getElementById('mvPlayerVideo3d');
  if (!video) return;

  video.pause();
  video.src = '';

  var videoUrl = item.videoUrl;
  if (!videoUrl) {
    // 尝试获取
    fetch('https://zilingwj.github.io/kg/api/mv-url?hash=' + item.hash)
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.url) {
          playVideoUrl3d(data.url, item);
        }
      })
      .catch(function() {});
  } else {
    playVideoUrl3d(videoUrl, item);
  }
}

function playVideoUrl3d(url, item) {
  var video = document.getElementById('mvPlayerVideo3d');
  if (!video) return;
  video.src = url;
  video.style.display = 'block';
  video.loop = false;
  video.volume = mvVolume;

  // 保存歌曲信息
  currentMvSong = item.song || '';
  currentMvSinger = item.singer || '';

  // 显示MV控制条
  var ctrl = document.getElementById('mvControls3d');
  if (ctrl) ctrl.classList.add('show');
  var info = document.getElementById('mvCtrlInfo');
  if (info) info.textContent = currentMvSong + (currentMvSinger ? ' - ' + currentMvSinger : '');

  video.play().then(function() {
    window.isMusicPlaying = true;
    updateMvPlayBtn();
    updateMvProgressPermission();

    var screen = bigScreens.mvPlayer;
    if (screen && video.srcObject === null) {
      var tex = new THREE.VideoTexture(video);
      tex.minFilter = THREE.LinearFilter;
      screen.screenMat.map = tex;
      screen.screenMat.color.set(0xffffff);
      screen.screenMat.needsUpdate = true;
      screen.glow.material.opacity = 0.4;
    }
  }).catch(function(e) {
  });

  video.onended = function() {
    window.isMusicPlaying = false;
    updateMvPlayBtn();
    send({ type: 'music_next' });
  };
  video.onerror = function() {
    window.isMusicPlaying = false;
    updateMvPlayBtn();
    if (musicQueue.length > 0) {
      send({ type: 'music_next' });
    } else {
      stopMv3d();
    }
  };
}

function stopMv3d() {
  currentMvHash = null;
  currentMvRequesterId = null;
  currentMvSong = '';
  currentMvSinger = '';
  window.isMusicPlaying = false;
  var video = document.getElementById('mvPlayerVideo3d');
  if (video) { video.pause(); video.src = ''; video.onerror = null; video.onended = null; }
  setMvPlayerStream(null);
  stopMvProgressSync3d();
  // 隐藏控制条
  var ctrl = document.getElementById('mvControls3d');
  if (ctrl) ctrl.classList.remove('show');
  // 重置进度条
  var pb = document.getElementById('mvCtrlProgressBar');
  var pt = document.getElementById('mvCtrlTime');
  if (pb) pb.style.width = '0%';
  if (pt) pt.textContent = '0:00 / 0:00';
  updateMvPlayBtn();
}

// ========== MV 播放/暂停 ==========
function toggleMvPlay3d() {
  var video = document.getElementById('mvPlayerVideo3d');
  if (!video || !video.src) return;

  // 只有点歌者才能控制
  if (currentMvRequesterId && currentMvRequesterId !== myId) {
    showToast('只有点歌者才能控制播放', 2000);
    return;
  }

  if (video.paused) {
    video.play().then(function() {
      window.isMusicPlaying = true;
      updateMvPlayBtn();
      updateMvProgressPermission();
      send({ type: 'music_play', position: video.currentTime });
    }).catch(function(e) {});
  } else {
    video.pause();
    window.isMusicPlaying = false;
    updateMvPlayBtn();
    updateMvProgressPermission();
    send({ type: 'music_pause', position: video.currentTime });
  }
}

// ========== MV 静音 ==========
function toggleMvMute3d() {
  var video = document.getElementById('mvPlayerVideo3d');
  if (!video) return;
  if (mvVolume === 0) {
    mvVolume = 0.8;
  } else {
    mvVolume = 0;
  }
  video.volume = mvVolume;
  updateMvMuteBtn();
}

function updateMvPlayBtn() {
  var btn = document.getElementById('mvPlayBtn3d');
  if (btn) btn.textContent = window.isMusicPlaying ? '⏸️' : '▶️';
}

function updateMvMuteBtn() {
  var btn = document.getElementById('mvMuteBtn3d');
  if (!btn) return;
  if (mvVolume === 0) {
    btn.textContent = '🔇';
    btn.classList.add('muted');
  } else {
    btn.textContent = '🔊';
    btn.classList.remove('muted');
  }
}

// ========== MV 切歌 ==========
function nextMv3d() {
  send({ type: 'music_next' });
}

// ========== 从队列删除 ==========
function removeFromQueue3d(index) {
  var idx = parseInt(index, 10);
  if (isNaN(idx) || idx < 0 || idx >= musicQueue.length) return;
  send({ type: 'music_remove', index: idx });
}

// ========== MV 进度条 ==========
function startMvProgressSync3d() {
  stopMvProgressSync3d();
  mvProgressInterval = setInterval(function() {
    var video = document.getElementById('mvPlayerVideo3d');
    if (video && video.duration && !video.paused) {
      updateMvProgress3d();
    }
    // 位置同步
    if (video && !video.paused && video.currentTime > 0) {
      var now = Date.now();
      if (now - lastSyncTime > 3000) {
        send({ type: 'music_position', position: video.currentTime });
        lastSyncTime = now;
      }
    }
  }, 250);
}

function stopMvProgressSync3d() {
  if (mvProgressInterval) { clearInterval(mvProgressInterval); mvProgressInterval = null; }
  if (positionSyncInterval) { clearInterval(positionSyncInterval); positionSyncInterval = null; }
}

function updateMvProgress3d() {
  var video = document.getElementById('mvPlayerVideo3d');
  var pb = document.getElementById('mvCtrlProgressBar');
  var pt = document.getElementById('mvCtrlTime');
  if (!video || !pb) return;
  if (video.duration) {
    pb.style.width = (video.currentTime / video.duration * 100) + '%';
    if (pt) pt.textContent = formatTime3d(video.currentTime) + ' / ' + formatTime3d(video.duration);
  }
}

function formatTime3d(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  var m = Math.floor(sec / 60);
  var s = Math.floor(sec % 60);
  return m + ':' + (s < 10 ? '0' : '') + s;
}

// ========== 进度条权限（只有点歌者可拖动） ==========
function updateMvProgressPermission() {
  var progress = document.getElementById('mvCtrlProgress');
  if (!progress) return;
  var canSeek = myId === currentMvRequesterId;
  if (canSeek) {
    progress.classList.add('can-seek');
  } else {
    progress.classList.remove('can-seek');
  }
}

// 进度条点击
function handleMvProgressClick(e) {
  if (myId !== currentMvRequesterId) return;
  var progress = document.getElementById('mvCtrlProgress');
  var video = document.getElementById('mvPlayerVideo3d');
  if (!progress || !video || !video.duration) return;
  var rect = progress.getBoundingClientRect();
  var pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  var newTime = pct * video.duration;
  video.currentTime = newTime;
  updateMvProgress3d();
  send({ type: 'music_seek', hash: currentMvHash, position: newTime });
  // pause→play 同步
  video.pause();
  send({ type: 'music_pause', position: newTime });
  video.play().then(function() {
    send({ type: 'music_play', position: newTime });
  });
}

// 进度条拖动
function startMvDrag(e) {
  if (myId !== currentMvRequesterId) return;
  var video = document.getElementById('mvPlayerVideo3d');
  if (!video || !video.duration) return;
  isMvDragging = true;
  e.preventDefault();
  doMvDrag(e);
  document.addEventListener('mousemove', onMvDrag);
  document.addEventListener('mouseup', endMvDrag);
  document.addEventListener('touchmove', onMvDragTouch, { passive: false });
  document.addEventListener('touchend', endMvDragTouch);
}

function doMvDrag(e) {
  var progress = document.getElementById('mvCtrlProgress');
  var video = document.getElementById('mvPlayerVideo3d');
  if (!progress || !video || !video.duration) return;
  var cx = e.clientX || (e.touches && e.touches[0].clientX);
  if (!cx) return;
  var rect = progress.getBoundingClientRect();
  var pct = Math.max(0, Math.min(1, (cx - rect.left) / rect.width));
  var pb = document.getElementById('mvCtrlProgressBar');
  var pt = document.getElementById('mvCtrlTime');
  if (pb) pb.style.width = (pct * 100) + '%';
  if (pt) pt.textContent = formatTime3d(pct * video.duration) + ' / ' + formatTime3d(video.duration);
}

function onMvDrag(e) { if (isMvDragging) doMvDrag(e); }
function onMvDragTouch(e) { if (isMvDragging) { e.preventDefault(); doMvDrag(e); } }

function endMvDrag(e) {
  if (!isMvDragging) return;
  isMvDragging = false;
  document.removeEventListener('mousemove', onMvDrag);
  document.removeEventListener('mouseup', endMvDrag);
  document.removeEventListener('touchmove', onMvDragTouch);
  document.removeEventListener('touchend', endMvDragTouch);

  var progress = document.getElementById('mvCtrlProgress');
  var video = document.getElementById('mvPlayerVideo3d');
  if (!progress || !video || !video.duration) return;
  var cx = e.clientX || (e.changedTouches && e.changedTouches[0].clientX);
  var rect = progress.getBoundingClientRect();
  var pct = Math.max(0, Math.min(1, (cx - rect.left) / rect.width));
  var newTime = pct * video.duration;
  video.currentTime = newTime;
  updateMvProgress3d();
  video.pause();
  send({ type: 'music_pause', position: newTime });
  video.play().then(function() {
    send({ type: 'music_play', position: newTime });
  });
}

function endMvDragTouch(e) {
  if (!isMvDragging) return;
  isMvDragging = false;
  document.removeEventListener('mousemove', onMvDrag);
  document.removeEventListener('mouseup', endMvDrag);
  document.removeEventListener('touchmove', onMvDragTouch);
  document.removeEventListener('touchend', endMvDragTouch);

  var touch = e.changedTouches[0];
  var progress = document.getElementById('mvCtrlProgress');
  var video = document.getElementById('mvPlayerVideo3d');
  if (!progress || !video || !video.duration || !touch) return;
  var rect = progress.getBoundingClientRect();
  var pct = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
  var newTime = pct * video.duration;
  video.currentTime = newTime;
  updateMvProgress3d();
  video.pause();
  send({ type: 'music_pause', position: newTime });
  video.play().then(function() {
    send({ type: 'music_play', position: newTime });
  });
}

function renderMusicQueue3d() {
  var container = document.getElementById('mvQueueList3d');
  var countEl = document.querySelector('.mv-queue-count');
  if (countEl) countEl.textContent = musicQueue.length;
  if (!container) return;
  if (musicQueue.length === 0) {
    container.innerHTML = '<div class="mv-queue-empty">暂无已点歌曲</div>';
    return;
  }
  container.innerHTML = musicQueue.map(function(item, index) {
    var isPlaying = index === 0;
    var title = escapeHtml(item.song);
    var name = escapeHtml(item.requesterName || '');
    var isRequester = item.requesterId === myId;
    var canRemove = isRequester;
    return '<div class="mv-queue-item' + (isPlaying ? ' playing' : '') + '">' +
      '<span class="mv-queue-icon">' + (isPlaying ? '🎵' : '📋') + '</span>' +
      '<span class="mv-queue-title" title="' + title + ' - ' + name + '">' + title + '</span>' +
      '<span class="mv-queue-requester">' + name + '</span>' +
      (canRemove ? '<button class="mv-queue-remove" onclick="removeFromQueue3d(' + index + ')" title="取消">×</button>' : '') +
      '</div>';
  }).join('');
}

function hideLoading(immediate) {
  // 交给共享加载模块淡出（尊重最短展示时间，immediate=true 立即淡出）
  if (window.SkyLoading && window.SkyLoading.hide) { window.SkyLoading.hide(immediate === true); return; }
  const loading = document.getElementById('loadingScreen');
  if (loading) {
    loading.classList.add('hidden');
    setTimeout(() => { loading.style.display = 'none'; }, 800);
  }
}

// 强制隐藏loading（超时保护，确保用户总能看见3D场景）
let _loadingTimedOut = false;
function ensureLoadingHidden() {
  if (_loadingTimedOut) return;
  _loadingTimedOut = true;
  if (window.SkyLoading && window.SkyLoading.hide) {
    window.SkyLoading.setStatus('星空已就绪，正在同步连接…');
    window.SkyLoading.hide(true);
    return;
  }
  const loading = document.getElementById('loadingScreen');
  if (loading && !loading.classList.contains('hidden')) {
    loading.classList.add('hidden');
    setTimeout(() => { loading.style.display = 'none'; }, 800);
  }
}

// ========== 初始化 ==========
function init() {
  // 检查 Three.js 是否加载成功
  if (typeof THREE === 'undefined') {
    if (window.SkyLoading) window.SkyLoading.fail('3D引擎加载失败，请检查网络后刷新页面');
    console.error('[3D] THREE.js 未加载！');
    return;
  }
  if (typeof THREE.OrbitControls === 'undefined') {
    if (window.SkyLoading) window.SkyLoading.fail('3D控制器加载失败，请检查网络后刷新页面');
    console.error('[3D] OrbitControls 未加载！');
    return;
  }


  // 解析 URL 参数
  const params = new URLSearchParams(location.search);
  roomId = params.get('room') || params.get('name');
  if (!roomId) {
    roomId = 'default';
  }
  const displayName = params.get('name');
  nickname = localStorage.getItem('skyNickname') || displayName || '光之子';

  // 更新房间名显示
  const roomNameEl = document.getElementById('roomName3d');
  if (roomNameEl) roomNameEl.textContent = roomId;

  // 初始化3D场景
  try {
    init3DScene();
    // 场景初始化成功，更新加载文案（加载动画继续保持到连接就绪）
    setTimeout(() => {
      if (window.SkyLoading) window.SkyLoading.setStatus('正在连接星空…');
    }, 2000);
  } catch (err) {
    console.error('[3D] 场景初始化失败:', err);
    if (window.SkyLoading) window.SkyLoading.fail('3D场景渲染失败：' + err.message);
    return;
  }

  // 添加自己的头像（占位，等 WebSocket 连上后用真实 ID）
  // 尝试获取自己的userId
  let myUid = null;
  try {
    const tk = localStorage.getItem('skyToken') || '';
    const parts = tk.split('.');
    if (parts.length === 3) { const p = JSON.parse(atob(parts[1])); myUid = p.userId; }
  } catch(e) {}
  addAvatar('me', nickname, true, myUid);

  // 连接 WebSocket（带重试）
  connectWebSocket();

  // 绑定按钮事件
  document.getElementById('muteBtn3d').addEventListener('click', toggleMute);
  document.getElementById('leaveBtn3d').addEventListener('click', leaveRoom);
  
  // 锁门按钮（仅房主/管理员可见）
  const lockBtn = document.getElementById('lockBtn3d');
  if (lockBtn) {
    lockBtn.addEventListener('click', toggleRoomLock3d);
  }
  
  // 语音变声按钮 - 循环切换
  const voiceEffectBtn3d = document.getElementById('voiceEffectBtn3d');
  if (voiceEffectBtn3d) {
    voiceEffectBtn3d.addEventListener('click', () => {
      if (!window.voiceEffects || !window.VOICE_EFFECTS_LIST) return;
      const current = voiceEffects.getCurrentEffect();
      const idx = VOICE_EFFECTS_LIST.findIndex(e => e.id === current);
      const next = VOICE_EFFECTS_LIST[(idx + 1) % VOICE_EFFECTS_LIST.length];
      voiceEffects.applyEffect(next.id);
      showToast(`变声: ${next.icon} ${next.name}`);
      // SVG图标保持不变，仅更新tooltip显示当前特效名
      const tooltip = voiceEffectBtn3d.querySelector('.control-tooltip');
      if (tooltip) tooltip.textContent = next.name;
      // 非默认特效时按钮高亮
      voiceEffectBtn3d.classList.toggle('speaking', next.id !== 'normal');
    });
  }
  document.getElementById('chatToggle3d').addEventListener('click', () => {
    document.getElementById('chatPanel3d').classList.toggle('hidden');
  });
  document.getElementById('chatSend3d').addEventListener('click', sendChat);
  document.getElementById('chatInput3d').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') sendChat();
  });
  document.getElementById('autoRotateBtn').addEventListener('click', (e) => {
    if (!controls) return;
    controls.autoRotate = !controls.autoRotate;
    e.currentTarget.classList.toggle('active', controls.autoRotate);
    showToast(controls.autoRotate ? '自动旋转已开启' : '自动旋转已关闭');
  });

  // 大屏幕按钮：屏幕共享
  document.getElementById('shareScreenBtn3d').addEventListener('click', () => {
    if (isSharingScreen) {
      stopScreenShare();
    } else {
      startScreenShare();
    }
  });

  // 大屏幕按钮：MV 点播（搜索 + 队列）
  document.getElementById('playMvBtn3d').addEventListener('click', () => {
    document.getElementById('mvSearchModal3d').classList.add('show');
  });

  // MV 弹窗关闭
  document.getElementById('mvSearchClose3d').addEventListener('click', () => {
    document.getElementById('mvSearchModal3d').classList.remove('show');
  });

  // MV 搜索
  document.getElementById('mvSearchBtn3d').addEventListener('click', doMvSearch3d);
  document.getElementById('mvSearchInput3d').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') doMvSearch3d();
  });

  // MV 控制条按钮
  document.getElementById('mvPlayBtn3d').addEventListener('click', toggleMvPlay3d);
  document.getElementById('mvNextBtn3d').addEventListener('click', nextMv3d);
  document.getElementById('mvMuteBtn3d').addEventListener('click', toggleMvMute3d);
  document.getElementById('mvOrderBtn3d').addEventListener('click', function() {
    document.getElementById('mvSearchModal3d').classList.add('show');
  });

  // MV 进度条交互
  var mvProgress = document.getElementById('mvCtrlProgress');
  if (mvProgress) {
    mvProgress.addEventListener('click', handleMvProgressClick);
    mvProgress.addEventListener('mousedown', startMvDrag);
    mvProgress.addEventListener('touchstart', startMvDrag, { passive: false });
  }

  // 触摸解锁音频
  const unlockAudio = () => {
    document.querySelectorAll('audio').forEach(el => {
      if (el.paused && el.srcObject) el.play().catch(() => {});
    });
  };
  document.body.addEventListener('click', unlockAudio, { once: true });
  document.body.addEventListener('touchstart', unlockAudio, { once: true });

  // 离开页面清理
  window.addEventListener('beforeunload', () => {
    if (ws && ws.readyState === WebSocket.OPEN) send({ type: 'leave' });
  });

  // 摄像头提示自动淡出
  setTimeout(() => {
    const hint = document.getElementById('cameraHint');
    if (hint) hint.classList.add('fade-out');
  }, 8000);

  // 超时保护：8秒后强制显示3D场景
  setTimeout(ensureLoadingHidden, 8000);

  // 悬浮提示已改为「右键 → 查看用户信息」（showUserContextMenu3d），此处不再显示悬浮窗。

  // 初始化房间到期计时器 & 价格标签
  if (window.RoomExpire) window.RoomExpire.init();
  if (window.FeaturePricing) {
    if (window.FeaturePricing.updatePriceTags) {
      setTimeout(() => FeaturePricing.updatePriceTags(), 700);
    }
    if (window.FeaturePricing.startCandleRefresh) {
      FeaturePricing.startCandleRefresh(15000);
    }
  }

}

// 启动
window.addEventListener('DOMContentLoaded', init);

/* ==================== 刷新房间（与 room.html 一致） ==================== */
// 3D 房间：重建语音 / 屏幕共享的 P2P 连接；3D 场景与头像保持不变
async function s3dAcquireMic() {
  const audioConstraints = { echoCancellation: true, noiseSuppression: true, sampleRate: 48000 };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
  if (window.voiceEffects) {
    try {
      const processed = await voiceEffects.processStream(stream);
      if (processed) {
        stream.getAudioTracks().forEach(t => stream.removeTrack(t));
        processed.getAudioTracks().forEach(t => stream.addTrack(t));
      }
    } catch (e) { /* ignore */ }
  }
  stream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  setupLocalAudioDetection(stream);
  return stream;
}

// 仍在共享屏幕时，为新连接重新发起屏幕共享
function s3dReofferScreen() {
  if (typeof isSharingScreen === 'undefined' || !isSharingScreen || !screenStream) return;
  peersData.forEach(function (_, pid) {
    if (pid !== myId) { try { createScreenOffer(pid); } catch (e) {} }
  });
}

async function s3dSoftRefreshCleanup(setStep) {
  await setStep('清理语音连接…');
  pcs.forEach(function (pc) { try { pc.close(); } catch (e) {} });
  pcs.clear();
  screenPCs.forEach(function (pc) { try { pc.close(); } catch (e) {} });
  screenPCs.clear();
  remoteScreenStreams.clear();
  audioAnalysers.forEach(function (d) { try { d.audioCtx.close(); } catch (e) {} });
  audioAnalysers.clear();
}

// 快速刷新：不重连 WebSocket —— 重建语音连接 + 刷新界面，其他用户无感知
async function s3dSoftRefreshQuick(setStep) {
  await s3dSoftRefreshCleanup(setStep);

  await setStep('重新获取麦克风…');
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  localStream = null;
  try {
    localStream = await s3dAcquireMic();
  } catch (err) {
    console.error('[刷新房间] 麦克风获取失败:', err);
  }

  await setStep('重建语音连接…');
  const peerIds = [];
  peersData.forEach(function (_, pid) { peerIds.push(pid); });
  for (let i = 0; i < peerIds.length; i++) {
    try { await createOffer(peerIds[i]); } catch (e) {}
    await new Promise(function (r) { setTimeout(r, 50); });
  }
  s3dReofferScreen();

  await setStep('刷新界面…');
  try { updatePeerCount(); } catch (e) {}
  try { updateAvatarBadges(myId); } catch (e) {}
  peersData.forEach(function (_, pid) { try { updateAvatarBadges(pid); } catch (e) {} });
}

// 深度重连：重连 WebSocket，其他用户会看到你短暂离开后重新加入
async function s3dSoftRefreshDeep(setStep) {
  await s3dSoftRefreshCleanup(setStep);

  await setStep('重新连接服务器…');
  if (localStream) {
    localStream.getTracks().forEach(function (t) { t.stop(); });
    localStream = null;
  }
  const oldWs = ws;
  ws = null;
  if (oldWs) {
    try { oldWs.onclose = null; oldWs.onerror = null; } catch (e) {}
    try { oldWs.close(1000, 'soft-refresh'); } catch (e) {}
  }
  connectWebSocket();

  let waited = 0;
  while ((!ws || ws.readyState !== WebSocket.OPEN) && waited < 50) {
    await new Promise(function (r) { setTimeout(r, 100); });
    waited++;
  }
  await setStep('等待房间同步…');
  await new Promise(function (r) { setTimeout(r, 1200); });
  // joined 会重新获取麦克风、重建连接并复用已有头像；此处仅恢复仍在进行的屏幕共享
  s3dReofferScreen();
}

function softRefreshRoom(opts) {
  opts = opts || {};
  return window.SkyRoomRefresh.run(opts.reconnectWS ? 'deep' : 'quick', {
    quick: s3dSoftRefreshQuick,
    deep: s3dSoftRefreshDeep
  });
}

window.showSoftRefreshDialog = function () {
  if (!window.SkyRoomRefresh) return;
  window.SkyRoomRefresh.showDialog(function (mode) {
    if (mode) softRefreshRoom({ reconnectWS: mode === 'deep' });
  });
};
