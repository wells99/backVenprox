const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('terminalSetup',Object.freeze({configure:(origin,storeId)=>ipcRenderer.invoke('venprox:setup',{origin,storeId})}));
