const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('venproxRecovery',Object.freeze({command:value=>ipcRenderer.invoke('venprox:portable-recovery',value)}));
