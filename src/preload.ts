import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('api', {
  call: async (name: string, ...args: unknown[]) => {
    const r = await ipcRenderer.invoke(name, ...args);
    if (r.error) throw new Error(r.error);
    return r.ok;
  },
  pathOf: (f: File) => webUtils.getPathForFile(f),
  onStatus: (cb: (text: string, pct?: number) => void) => ipcRenderer.on('status', (_e, text, pct) => cb(text, pct)),
});
