import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('api', {
  runCommand: (name: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('run-command', name),
  submitPrompt: (value: string): Promise<void> =>
    ipcRenderer.invoke('prompt-submit', value),
  submitConfirm: (value: boolean): Promise<void> =>
    ipcRenderer.invoke('confirm-submit', value),
  cancelCommand: (): Promise<void> => ipcRenderer.invoke('cancel-command'),
  getSettings: (): Promise<{
    settings: Record<string, string>
    dataPath: string
    packaged: boolean
    sportTypes: Array<{
      stravaType: string
      label: string
      fitSport: number
      fitSubSport: number
    }>
    defaultSportType: string
  }> => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings: Record<string, string>): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('save-settings', settings),
  openDataFolder: (): Promise<string> =>
    ipcRenderer.invoke('open-data-folder'),
  onLog: (callback: (entry: { level: string; message: string }) => void) => {
    const listener = (_e: any, entry: { level: string; message: string }) =>
      callback(entry)
    ipcRenderer.on('log', listener)
    return () => ipcRenderer.off('log', listener)
  },
  onBusy: (callback: (busy: boolean) => void) => {
    const listener = (_e: any, busy: boolean) => callback(busy)
    ipcRenderer.on('busy', listener)
    return () => ipcRenderer.off('busy', listener)
  },
  onPrompt: (callback: (question: string) => void) => {
    const listener = (_e: any, question: string) => callback(question)
    ipcRenderer.on('prompt', listener)
    return () => ipcRenderer.off('prompt', listener)
  },
  onConfirm: (callback: (question: string) => void) => {
    const listener = (_e: any, question: string) => callback(question)
    ipcRenderer.on('confirm', listener)
    return () => ipcRenderer.off('confirm', listener)
  },
})
