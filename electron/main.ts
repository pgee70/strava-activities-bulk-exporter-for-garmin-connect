// Electron main process.

import { app, BrowserWindow, ipcMain, shell } from 'electron'
import path from 'path'
import fs from 'fs'
import { applySettings, loadSettings, saveSettings } from './settings'

let win: BrowserWindow | null = null
let busy = false
let currentController: AbortController | null = null
let promptResolve: ((value: string) => void) | null = null
let confirmResolve: ((value: boolean) => void) | null = null

function send(channel: string, ...args: any[]) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

function dataPath(): string {
  // in development, reuse the repo's data/ directory (existing exports,
  // cookies and tokens stay visible to the CLI); the packaged app keeps
  // its data in the per-user application data directory
  return app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(__dirname, '../../data')
}

async function runCommand(name: string): Promise<{ ok: boolean; error?: string }> {
  if (busy) return { ok: false, error: 'Another task is already running.' }
  busy = true
  currentController = new AbortController()
  send('busy', true)

  try {
    // loaded lazily, after settings have been applied to process.env
    const pipeline = require('../Library/Pipeline') as typeof import('../Library/Pipeline')
    const { ElectronStravaDriver } = require('./ElectronStravaDriver') as typeof import('./ElectronStravaDriver')

    const ctx = {
      dataPath: dataPath(),
      prompt: (question: string) =>
        new Promise<string>(resolve => {
          promptResolve = resolve
          send('prompt', question)
        }),
      signal: currentController.signal,
    }

    switch (name) {
      case 'login': {
        // confirm before replacing a working Strava session
        if (fs.existsSync(path.join(ctx.dataPath, 'cookie.txt'))) {
          const replace = await new Promise<boolean>(resolve => {
            confirmResolve = resolve
            send('confirm', 'A saved Strava session already exists. Log in again and replace it?')
          })
          if (!replace) {
            send('log', { level: 'info', message: 'Login cancelled; existing Strava session kept.' })
            return { ok: true }
          }
        }
        await pipeline.stravaLogin(ctx, new ElectronStravaDriver())
        break
      }
      case 'get-activity-ids':
        await pipeline.getActivityIds(ctx)
        break
      case 'export-activities':
        await pipeline.exportActivities(ctx, new ElectronStravaDriver())
        break
      case 'garmin-login': {
        // confirm before replacing cached Garmin tokens
        if (fs.existsSync(path.join(ctx.dataPath, 'garmin', 'oauth1_token.json'))) {
          const replace = await new Promise<boolean>(resolve => {
            confirmResolve = resolve
            send('confirm', 'Cached Garmin session tokens already exist. Log in again and replace them?')
          })
          if (!replace) {
            send('log', { level: 'info', message: 'Garmin login cancelled; existing session tokens kept.' })
            return { ok: true }
          }
        }
        await pipeline.garminLogin(ctx)
        break
      }
      case 'push-to-garmin':
        await pipeline.pushToGarmin(ctx)
        break
      default:
        return { ok: false, error: `Unknown command: ${name}` }
    }
    return { ok: true }
  } catch (error) {
    const pipeline = require('../Library/Pipeline') as typeof import('../Library/Pipeline')
    if (error instanceof pipeline.CancelledError) {
      send('log', { level: 'warn', message: 'Cancelled.' })
      return { ok: false, error: 'Cancelled.' }
    }
    const message = error instanceof Error ? error.message : String(error)
    send('log', { level: 'error', message })
    return { ok: false, error: message }
  } finally {
    busy = false
    currentController = null
    send('busy', false)
  }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 960,
    height: 720,
    autoHideMenuBar: true,
    title: 'Strava → Garmin Exporter',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.loadFile(path.join(__dirname, 'renderer/index.html'))

  // stream log lines to the renderer
  const { setLogSink } = require('../Library/Logger') as typeof import('../Library/Logger')
  setLogSink((level, message) => send('log', { level, message }))
}

app.whenReady().then(() => {
  applySettings(loadSettings())

  ipcMain.handle('run-command', (_e, name: string) => runCommand(name))
  ipcMain.handle('cancel-command', () => {
    if (currentController) {
      send('log', { level: 'warn', message: 'Cancelling…' })
      currentController.abort()
    }
    // release any pending MFA/credential prompt so the task can unwind
    const resolve = promptResolve
    promptResolve = null
    if (resolve) resolve('')
    const resolveConfirm = confirmResolve
    confirmResolve = null
    if (resolveConfirm) resolveConfirm(false)
  })
  ipcMain.handle('prompt-submit', (_e, value: string) => {
    const resolve = promptResolve
    promptResolve = null
    if (resolve) resolve(value ?? '')
  })
  ipcMain.handle('confirm-submit', (_e, value: boolean) => {
    const resolve = confirmResolve
    confirmResolve = null
    if (resolve) resolve(!!value)
  })
  ipcMain.handle('get-settings', () => {
    const { SPORT_TYPES, currentSportType } = require('../Library/SportTypes') as typeof import('../Library/SportTypes')
    return {
      settings: loadSettings(),
      dataPath: dataPath(),
      packaged: app.isPackaged,
      sportTypes: SPORT_TYPES,
      defaultSportType: currentSportType().stravaType,
    }
  })
  ipcMain.handle('save-settings', (_e, settings) => {
    saveSettings(settings)
    return { ok: true }
  })
  ipcMain.handle('open-data-folder', () => shell.openPath(dataPath()))

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
