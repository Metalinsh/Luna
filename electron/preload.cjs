/**
 * 渲染进程桥：只暴露窗口控制，不开 Node / ipcRenderer 全量接口。
 * 仅在 Windows 自绘标题栏时使用（main.cjs 里 frame:false）。
 */
const { contextBridge, ipcRenderer } = require('electron');

if (process.platform === 'win32') {
  contextBridge.exposeInMainWorld('lunaWindow', {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    onMaximized: (callback) => {
      const handler = (_event, maximized) => callback(Boolean(maximized));
      ipcRenderer.on('window:maximized', handler);
      return () => ipcRenderer.removeListener('window:maximized', handler);
    },
  });
}
