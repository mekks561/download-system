import { app, BrowserWindow, dialog, session } from 'electron';
import { resolve } from 'path';
import { createMainWindow, stopRendererServers } from './windows.js';
import { createTray as initTray } from './tray.js';
import { initSingleInstance } from './single-instance.js';
import { initIpcHandlers } from './ipc-handlers.js';
import { createApplicationMenu } from './menu.js';
import { logger } from './logger.js';
import { startApiProcess, stopApiProcess } from './api-process.js';
import { startDbProcess, stopDbProcess } from './db-process.js';
import { initUpdater } from './updater.js';

// 注册自定义协议
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('dm', process.execPath, [resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient('dm');
}

// 初始化单实例锁
if (initSingleInstance()) {
  app.whenReady().then(async () => {
    // 设置全局 CSP
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': ["default-src 'self' 'unsafe-inline' data: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*; script-src 'self' 'unsafe-eval' 'unsafe-inline';"]
        }
      });
    });

    logger.info('Application is ready, starting initialization...');

    try {
      logger.info('Starting MariaDB process...');
      await startDbProcess();
      
      logger.info('Starting API process...');
      await startApiProcess();
      await createMainWindow();
    } catch (err) {
      logger.error(`Failed to start processes: ${err}`);
      stopApiProcess();
      stopDbProcess();
      stopRendererServers();
      dialog.showErrorBox('Download Manager 启动失败', `${err instanceof Error ? err.message : String(err)}\n\n日志位置：${app.getPath('userData')}/logs/main.log`);
      app.quit();
      return;
    }

    initTray();
    initIpcHandlers();
    createApplicationMenu();

    if (app.isPackaged) {
      initUpdater();
    }

    app.on('activate', () => {
      logger.info('App activated');
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow().catch(err => {
          logger.error(`Failed to recreate main window on activate: ${err}`);
        });
      }
    });
  });

  app.on('window-all-closed', () => {
    logger.info('All windows closed');
    if (process.platform !== 'darwin') {
      // 保持托盘运行
    }
  });

  app.on('will-quit', () => {
    logger.info('Application will quit, stopping processes...');
    stopApiProcess();
    stopDbProcess();
    stopRendererServers();
  });
}
