'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('nativeModelsApi', {
  request: (method, route, input) => ipcRenderer.invoke('agy-lab:native-companion-request', method, route, input),
});
