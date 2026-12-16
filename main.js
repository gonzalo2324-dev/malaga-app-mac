const { app, BrowserWindow, ipcMain, screen, systemPreferences, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { uIOhook, UiohookKey } = require('uiohook-napi');

// electron-updater se carga bajo demanda (ver initUpdater): evita ~varios MB y
// ms de arranque en cada inicio, y en modo dev no se carga nunca.
let autoUpdater = null;

app.setName('Malaga Radio');

// --- Ahorro de recursos ---
// Una sola instancia: dos radios abiertas = doble consumo y doble hook de teclado.
if (app.isPackaged && !app.requestSingleInstanceLock()) { app.exit(0); }
// La radio solo pinta una UI pequeña: sin servicios de Chromium que no usa.
app.commandLine.appendSwitch('disable-features',
  'CalculateNativeWinOcclusion,MediaRouter,OptimizationHints,Translate,AutofillServerCommunication,InterestFeedContentSuggestions');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('no-pings');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('js-flags', '--max-lazy --optimize-for-size');
// Pruebas de consumo: $env:RADIO_GPU='off' (sin GPU) o 'inproc' (GPU dentro del proceso principal)
if (process.env.RADIO_GPU === 'off') app.disableHardwareAcceleration();
if (process.env.RADIO_GPU === 'inproc') app.commandLine.appendSwitch('in-process-gpu');

const iconPath = path.join(__dirname, 'icon.png');   // pon aquí tu icono (PNG 256x256 o mayor)

// La URL del feed se genera en app-update.yml a partir de build.publish.url de
// package.json. RADIO_UPDATE_URL permite sobrescribirla sin recompilar (pruebas).
const UPDATE_URL = process.env.RADIO_UPDATE_URL || null;
const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;   // cada 6 horas
const UPDATE_STARTUP_DELAY = 15000;                 // 15 s después de abrir

let mainWindow;

// ===== TAMAÑO GUARDADO =====
// Se guarda solo la altura (el ancho sale de la proporción del modelo de radio).
const MIN_RADIO_HEIGHT = 260;
const sizeFile = () => path.join(app.getPath('userData'), 'window-size.json');
function loadSavedHeight() {
  try {
    const h = JSON.parse(fs.readFileSync(sizeFile(), 'utf8')).height;
    return Number.isFinite(h) && h >= MIN_RADIO_HEIGHT ? Math.round(h) : null;
  } catch { return null; }
}
function saveHeight(height) {
  try { fs.writeFileSync(sizeFile(), JSON.stringify({ height: Math.round(height) })); } catch {}
}
function defaultHeight(wa) { return Math.min(900, Math.round(wa.height * 0.82)); }
let radioRatio = 0.3529;   // proporción ancho/alto del modelo de radio activo
let expandExtra = 0;
const pttKeyStates = {
  radio: { code: 'KeyF', hookKey: undefined, isDown: false, pending: false, timer: null },
  all: { code: 'KeyJ', hookKey: undefined, isDown: false, pending: false, timer: null }
};
const PTT_ACTIVATION_DELAY_MS = 140;
const TEXT_ENTRY_KEY_CODES = new Set([
  ...'0123456789'.split('').map(key => UiohookKey[key]),
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(key => UiohookKey[key]),
  UiohookKey.Space, UiohookKey.Backspace, UiohookKey.Delete, UiohookKey.Tab, UiohookKey.Enter,
  UiohookKey.Minus, UiohookKey.Equal, UiohookKey.BracketLeft, UiohookKey.BracketRight,
  UiohookKey.Backslash, UiohookKey.Semicolon, UiohookKey.Quote, UiohookKey.Comma,
  UiohookKey.Period, UiohookKey.Slash, UiohookKey.Backquote
].filter(Number.isFinite));

// ===== ACTUALIZACIONES =====
function initUpdater() {
  if (autoUpdater) return autoUpdater;
  autoUpdater = require('electron-updater').autoUpdater;
  // La app NO se distribuye con firma digital. electron-updater solo comprueba la
  // firma si app-update.yml tiene "publisherName"; al no tenerlo, no se exige.
  // Anulamos el verificador de forma explícita para que siga funcionando aunque
  // en el futuro se añada un publisherName por error.
  if ('verifyUpdateCodeSignature' in autoUpdater) {
    autoUpdater.verifyUpdateCodeSignature = async () => null;
  }
  if (UPDATE_URL) {
    autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_URL });
  }
  autoUpdater.autoDownload = true;          // descarga en segundo plano al detectarla
  autoUpdater.autoInstallOnAppQuit = true;  // instala al cerrar la app
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.disableWebInstaller = true;   // solo instalamos el NSIS completo

  // Log a consola y a userData/updates.log para poder diagnosticar fallos en la
  // app instalada (donde no hay consola visible).
  function updateLog(level, ...args) {
    const text = args.map(a => {
      if (a instanceof Error) return a.stack || a.message;
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    }).join(' ');
    const line = `[${new Date().toISOString()}] [${level}] ${text}`;
    try {
      const logPath = path.join(app.getPath('userData'), 'updates.log');
      fs.appendFileSync(logPath, line + '\n');
    } catch {}
    if (level === 'ERROR') console.error(line); else console.log(line);
  }
  autoUpdater.logger = {
    info: (...a) => updateLog('INFO', ...a),
    warn: (...a) => updateLog('WARN', ...a),
    error: (...a) => updateLog('ERROR', ...a)
  };

  // Permite probar el updater con `RADIO_DEV_UPDATE=1 npm start`.
  if (!app.isPackaged && process.env.RADIO_DEV_UPDATE === '1') {
    autoUpdater.forceDevUpdateConfig = true;
  }


  registerUpdaterEvents();
  return autoUpdater;
}

const updateState = {
  status: 'idle',        // idle | disabled | checking | available | downloading | downloaded | not-available | error
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  bytesPerSecond: 0,
  transferred: 0,
  total: 0,
  error: null,
  lastCheck: 0,
  manual: false
};

function shortError(err) {
  const msg = (err && (err.message || String(err))) || 'Error desconocido';
  return msg.length > 160 ? msg.slice(0, 157) + '…' : msg;
}

function sendUpdateState(patch = {}) {
  Object.assign(updateState, patch);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', { ...updateState });
  }
}

function updaterAvailable() {
  // En Mac el auto-update exige una app firmada con certificado de Apple.
  if (process.platform === 'darwin') return false;
  return app.isPackaged || process.env.RADIO_DEV_UPDATE === '1';
}

function checkForUpdates(manual = false) {
  if (!updaterAvailable()) {
    sendUpdateState({
      status: 'disabled',
      error: 'Las actualizaciones solo están disponibles en la app instalada'
    });
    return Promise.resolve(null);
  }
  if (updateState.status === 'checking' || updateState.status === 'downloading' || updateState.status === 'downloaded') {
    return Promise.resolve(null);
  }
  sendUpdateState({ status: 'checking', error: null, lastCheck: Date.now(), manual: !!manual });
  return initUpdater().checkForUpdates().catch(err => {
    sendUpdateState({ status: 'error', error: shortError(err) });
    return null;
  });
}

function registerUpdaterEvents() {
  autoUpdater.on('checking-for-update', () => {
    sendUpdateState({ status: 'checking', error: null });
  });
  autoUpdater.on('update-available', info => {
    sendUpdateState({ status: 'available', version: info.version, error: null });
  });
  autoUpdater.on('update-not-available', () => {
    sendUpdateState({ status: 'not-available', version: null, error: null, lastCheck: Date.now() });
  });
  autoUpdater.on('download-progress', progress => {
    sendUpdateState({
      status: 'downloading',
      percent: Math.round(progress.percent || 0),
      bytesPerSecond: progress.bytesPerSecond || 0,
      transferred: progress.transferred || 0,
      total: progress.total || 0
    });
  });
  autoUpdater.on('update-downloaded', info => {
    sendUpdateState({
      status: 'downloaded',
      version: info.version,
      percent: 100,
      error: null
    });
  });
  autoUpdater.on('error', err => {
    sendUpdateState({ status: 'error', error: shortError(err) });
  });

}

ipcMain.handle('update-get-status', () => ({ ...updateState }));
ipcMain.handle('app-version', () => app.getVersion());
ipcMain.on('update-check', () => { checkForUpdates(true); });
ipcMain.on('update-install', () => {
  if (updateState.status !== 'downloaded') return;
  // Instalador visible: si algo falla, el usuario ve el error en vez de que la
  // app desaparezca sin explicación. Tras instalar se vuelve a abrir sola.
  setImmediate(() => initUpdater().quitAndInstall(false, true));
});

function scheduleUpdateChecks() {
  if (!updaterAvailable()) {
    sendUpdateState({
      status: 'disabled',
      error: 'Las actualizaciones solo están disponibles en la app instalada'
    });
    return;
  }
  setTimeout(() => { checkForUpdates(); }, UPDATE_STARTUP_DELAY);
  setInterval(() => { checkForUpdates(); }, UPDATE_CHECK_INTERVAL);
}

function hookKeyForCode(code) {
  if (/^Key[A-Z]$/.test(code)) return UiohookKey[code.slice(3)];
  if (/^Digit[0-9]$/.test(code)) return UiohookKey[code.slice(5)];
  if (/^Numpad[0-9]$/.test(code)) return UiohookKey[code];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return UiohookKey[code];
  const map = {
    Space: 'Space', Enter: 'Enter', NumpadEnter: 'NumpadEnter', Tab: 'Tab', Escape: 'Escape',
    Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
    ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', CapsLock: 'CapsLock',
    ShiftLeft: 'Shift', ShiftRight: 'ShiftRight', ControlLeft: 'Ctrl', ControlRight: 'CtrlRight',
    AltLeft: 'Alt', AltRight: 'AltRight', MetaLeft: 'Meta', MetaRight: 'MetaRight',
    Backquote: 'Backquote', Minus: 'Minus', Equal: 'Equal', BracketLeft: 'BracketLeft',
    BracketRight: 'BracketRight', Backslash: 'Backslash', Semicolon: 'Semicolon',
    Quote: 'Quote', Comma: 'Comma', Period: 'Period', Slash: 'Slash',
    NumpadMultiply: 'NumpadMultiply', NumpadAdd: 'NumpadAdd', NumpadSubtract: 'NumpadSubtract',
    NumpadDecimal: 'NumpadDecimal', NumpadDivide: 'NumpadDivide'
  };
  return UiohookKey[map[code]];
}

function cancelPendingPtt(state) {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.pending = false;
}

function setPttKeys(config) {
  // Compatibilidad con el formato antiguo, que solo enviaba la tecla general.
  const next = typeof config === 'string'
    ? { pttKey: 'KeyF', pttAllKey: config }
    : (config || {});
  const nextCodes = {
    radio: next.pttKey || 'KeyF',
    all: next.pttAllKey || 'KeyJ'
  };
  const nextHooks = {
    radio: hookKeyForCode(nextCodes.radio),
    all: hookKeyForCode(nextCodes.all)
  };

  if (Object.keys(pttKeyStates).every(scope =>
    pttKeyStates[scope].code === nextCodes[scope] && pttKeyStates[scope].hookKey === nextHooks[scope]
  )) return;

  for (const [scope, state] of Object.entries(pttKeyStates)) {
    cancelPendingPtt(state);
    if (state.isDown && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ptt-key', { phase: 'up', allChannels: scope === 'all' });
    }
    state.code = nextCodes[scope];
    state.hookKey = nextHooks[scope];
    state.isDown = false;
  }
}

function createWindow() {
  // Tamaño adaptado a tu monitor (proporción de la imagen del TPH900 ≈ 0.3529)
  const wa = screen.getPrimaryDisplay().workArea;
  const saved = loadSavedHeight();
  const height = saved ? Math.max(MIN_RADIO_HEIGHT, Math.min(saved, wa.height)) : defaultHeight(wa);
  const width = Math.round(height * radioRatio);

  const win = new BrowserWindow({
    width,
    height,
    title: 'Malaga Radio',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    frame: false,          // sin bordes
    transparent: true,     // fondo transparente (solo se ve la radio)
    alwaysOnTop: true,     // siempre por encima de todo
    resizable: false,
    hasShadow: false,
    skipTaskbar: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, spellcheck: false, v8CacheOptions: 'bypassHeatCheck', enableWebSQL: false }
  });
  mainWindow = win;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  win.loadFile('index.html');
}

// Al ampliar la pantalla la ventana se ensancha (a la derecha, o a la izquierda si no cabe)
let expandSide = null;
ipcMain.handle('set-expanded', (_e, want, extra) => {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return null;
  const b = win.getBounds();
  if (want && !expandSide) {
    expandExtra = extra;
    const wa = screen.getDisplayMatching(b).workArea;
    const side = (b.x + b.width + extra > wa.x + wa.width) ? 'left' : 'right';
    win.setBounds({ x: side === 'left' ? b.x - extra : b.x, y: b.y, width: b.width + extra, height: b.height });
    expandSide = side;
  } else if (!want && expandSide) {
    win.setBounds({ x: expandSide === 'left' ? b.x + extra : b.x, y: b.y, width: b.width - extra, height: b.height });
    expandSide = null;
  }
  return expandSide;
});

// Cambio de modelo de radio: ajusta el ancho de la ventana a la proporción de la nueva imagen
ipcMain.handle('set-model', (_e, ratio) => {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !(ratio > 0)) return null;
  radioRatio = ratio;
  const b = win.getBounds();
  const base = Math.round(b.height * ratio);
  win.setBounds({ x: b.x, y: b.y, width: base + (expandSide ? expandExtra : 0), height: b.height });
  return true;
});

// ===== ESCALAR LA RADIO ARRASTRANDO UNA ESQUINA =====
// Se calcula con la posición global del cursor (la ventana cambia mientras se arrastra,
// así que las coordenadas del ratón dentro de la ventana no sirven).
let rz = null;
function radioRect(b) {
  const extra = expandSide ? expandExtra : 0;
  const pad = expandSide === 'left' ? expandExtra : 0;
  return { x: b.x + pad, y: b.y, w: b.width - extra, h: b.height, extra, pad };
}
function stopResize() {
  if (!rz) return;
  clearInterval(rz.timer);
  try { uIOhook.off('mouseup', onGlobalMouseUp); } catch {}
  const h = rz.lastH;
  rz = null;
  if (h) saveHeight(h);
}
ipcMain.on('resize-start', (_e, corner) => {
  const win = mainWindow;
  if (rz || !win || win.isDestroyed() || !/^[tb][lr]$/.test(corner)) return;
  const r = radioRect(win.getBounds());
  const p = screen.getCursorScreenPoint();
  const left = corner[1] === 'l', top = corner[0] === 't';
  // Se ancla la esquina opuesta; el desfase evita un salto al empezar a arrastrar.
  const cornerX = left ? r.x : r.x + r.w, cornerY = top ? r.y : r.y + r.h;
  rz = {
    left, top,
    ax: left ? r.x + r.w : r.x, ay: top ? r.y + r.h : r.y,
    ox: p.x - cornerX, oy: p.y - cornerY,
    lastH: r.h, timer: null
  };
  uIOhook.on('mouseup', onGlobalMouseUp);
  rz.timer = setInterval(() => {
    if (!rz || !mainWindow || mainWindow.isDestroyed()) { stopResize(); return; }
    const c = screen.getCursorScreenPoint();
    const dx = Math.abs(c.x - rz.ox - rz.ax), dy = Math.abs(c.y - rz.oy - rz.ay);
    const cur = mainWindow.getBounds();
    const wa = screen.getDisplayMatching(cur).workArea;
    let h = Math.round((dy + dx / radioRatio) / 2);
    h = Math.max(MIN_RADIO_HEIGHT, Math.min(h, wa.height));
    if (h === rz.lastH) return;
    const w = Math.round(h * radioRatio);
    const rx = rz.left ? rz.ax - w : rz.ax, ry = rz.top ? rz.ay - h : rz.ay;
    const ex = expandSide ? expandExtra : 0, pad = expandSide === 'left' ? expandExtra : 0;
    mainWindow.setBounds({ x: rx - pad, y: ry, width: w + ex, height: h });
    rz.lastH = h;
  }, 16);
});
ipcMain.on('resize-end', () => stopResize());
const onGlobalMouseUp = () => stopResize();   // por si la ventana no recibe el mouseup

ipcMain.handle('resize-reset', () => {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return null;
  stopResize();
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const h = defaultHeight(wa), w = Math.round(h * radioRatio);
  const r = radioRect(b), pad = r.pad, extra = r.extra;
  win.setBounds({ x: r.x - pad, y: r.y, width: w + extra, height: h });
  try { fs.unlinkSync(sizeFile()); } catch {}
  return h;
});

ipcMain.on('cerrar', () => app.quit());
ipcMain.on('ptt-key-config', (_event, config) => setPttKeys(config));

function pttScopeForKey(keycode) {
  // Si una configuración antigua asigna la misma tecla a ambas funciones,
  // se conserva el comportamiento de la tecla general.
  if (pttKeyStates.all.hookKey === keycode) return 'all';
  if (pttKeyStates.radio.hookKey === keycode) return 'radio';
  return null;
}

uIOhook.on('keydown', event => {
  const scope = pttScopeForKey(event.keycode);
  if (scope) {
    for (const [otherScope, otherState] of Object.entries(pttKeyStates)) {
      if (otherScope !== scope && otherState.pending) cancelPendingPtt(otherState);
    }
    const state = pttKeyStates[scope];
    if (state.isDown || state.pending) return;
    state.pending = true;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.pending) return;
      state.pending = false;
      state.isDown = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ptt-key', { phase: 'down', allChannels: scope === 'all' });
      }
    }, PTT_ACTIVATION_DELAY_MS);
    return;
  }

  // Una secuencia rápida de teclas imprimibles se considera escritura.
  if (TEXT_ENTRY_KEY_CODES.has(event.keycode)) {
    for (const state of Object.values(pttKeyStates)) {
      if (state.pending) cancelPendingPtt(state);
    }
  }
});
uIOhook.on('keyup', event => {
  const scope = pttScopeForKey(event.keycode);
  if (!scope) return;
  const state = pttKeyStates[scope];
  if (state.pending) { cancelPendingPtt(state); return; }
  if (!state.isDown) return;
  state.isDown = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ptt-key', { phase: 'up', allChannels: scope === 'all' });
  }
});

app.on('will-quit', () => {
  for (const state of Object.values(pttKeyStates)) cancelPendingPtt(state);
  stopResize();
  try { uIOhook.stop(); } catch {}
});

app.whenReady().then(() => {
  for (const state of Object.values(pttKeyStates)) state.hookKey = hookKeyForCode(state.code);
  createWindow();
  // En Mac el teclado global necesita permiso de Accesibilidad.
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(true)) {
    dialog.showMessageBox({ message: 'Activa Malaga Radio en Ajustes del Sistema > Privacidad y seguridad > Accesibilidad y vuelve a abrir la app.' });
  } else {
    uIOhook.start();
  }
  scheduleUpdateChecks();
});
app.on('window-all-closed', () => app.quit());