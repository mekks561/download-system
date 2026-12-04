import { BrowserWindow, shell, app } from 'electron';
import path from 'path';
import { createRendererServer } from './renderer-server.js';
import { getWindowState, saveWindowState } from './store.js';
import { logger } from './logger.js';
import { config, isDev } from './config.js';

// 生产环境下，使用 electron-serve 托管静态资源
const rendererServers = new Map<string, Promise<Awaited<ReturnType<typeof createRendererServer>>>>();

async function rendererUrl(name: 'web' | 'admin') {
  if (isDev) return name === 'web' ? config.web.url : config.admin.url;
  let server = rendererServers.get(name);
  if (!server) {
    server = createRendererServer(path.join(process.resourcesPath, 'renderer', name), config.api.port, name === 'web' ? config.web.port : config.admin.port);
    rendererServers.set(name, server);
    void server.catch(() => rendererServers.delete(name));
  }
  return (await server).url;
}

export function stopRendererServers() {
  for (const server of rendererServers.values()) void server.then((item) => item.close(), () => {});
  rendererServers.clear();
}

// 加载等待页面（Splash Screen）
async function loadSplashScreen(window: BrowserWindow) {
  const splashPath = path.join(app.getAppPath(), 'out/renderer/index.html');
  await window.loadFile(splashPath);
}

let mainWindow: BrowserWindow | null = null;
let adminWindow: BrowserWindow | null = null;

function setupWindowRetry(window: BrowserWindow, url: string, name: string) {
  let retryCount = 0;
  const maxRetries = config.shell.maxRetries;

  window.webContents.on('did-fail-load', () => {
    if (retryCount < maxRetries) {
      retryCount++;
      logger.warn(`[${name}] 加载失败，正在尝试第 ${retryCount} 次重试: ${url}`);
      setTimeout(() => {
        if (!window.isDestroyed()) {
          window.loadURL(url);
        }
      }, config.shell.retryInterval);
    } else {
      logger.error(`[${name}] 最终加载失败: ${url}`);
    }
  });

  window.webContents.on('did-finish-load', () => {
    retryCount = 0;
  });
}

export async function createMainWindow() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return mainWindow;
  }

  const state = getWindowState('main');
  const url = await rendererUrl('web');

  mainWindow = new BrowserWindow({
    x: state?.x,
    y: state?.y,
    width: state?.width || 1200,
    height: state?.height || 800,
    minWidth: config.web.minWidth,
    minHeight: config.web.minHeight,
    title: config.web.title,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'out/preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--api-url=${url}/api`]
    },
  });

  const saveState = () => {
    if (!mainWindow) return;
    const bounds = mainWindow.getBounds();
    saveWindowState('main', bounds);
  };

  mainWindow.on('resize', saveState);
  mainWindow.on('move', saveState);

  setupWindowRetry(mainWindow, url, 'Main');
  
  if (!isDev) {
    await loadSplashScreen(mainWindow);
  }

  await mainWindow.loadURL(url);

  // 处理链接打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow;
}

export async function createAdminWindow() {
  if (adminWindow) {
    if (adminWindow.isMinimized()) adminWindow.restore();
    adminWindow.focus();
    return adminWindow;
  }

  const state = getWindowState('admin');
  const url = await rendererUrl('admin');

  adminWindow = new BrowserWindow({
    x: state?.x,
    y: state?.y,
    width: state?.width || 1000,
    height: state?.height || 700,
    minWidth: config.admin.minWidth,
    minHeight: config.admin.minHeight,
    title: config.admin.title,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'out/preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--api-url=${url}/api`]
    },
  });

  const saveState = () => {
    if (!adminWindow) return;
    const bounds = adminWindow.getBounds();
    saveWindowState('admin', bounds);
  };

  adminWindow.on('resize', saveState);
  adminWindow.on('move', saveState);

  setupWindowRetry(adminWindow, url, 'Admin');
  
  if (!isDev) {
    await loadSplashScreen(adminWindow);
  }

  await adminWindow.loadURL(url);

  adminWindow.on('closed', () => {
    adminWindow = null;
  });

  return adminWindow;
}

export function getMainWindow() {
  return mainWindow;
}

export function getAdminWindow() {
  return adminWindow;
}

export async function showMainWindow() {
  if (!mainWindow) {
    await createMainWindow();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

export async function showAdminWindow() {
  if (!adminWindow) {
    await createAdminWindow();
  } else {
    if (adminWindow.isMinimized()) adminWindow.restore();
    adminWindow.show();
    adminWindow.focus();
  }
}
