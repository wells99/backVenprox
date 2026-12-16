const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('terminalSetup',Object.freeze({configure:(origin,storeId)=>ipcRenderer.invoke('venprox:setup',{origin,storeId}),activate:code=>ipcRenderer.invoke('venprox:setup',{code}),recover:()=>ipcRenderer.invoke('venprox:open-recovery')}));
