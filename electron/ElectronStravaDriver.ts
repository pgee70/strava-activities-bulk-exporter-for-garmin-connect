// StravaDriver implementation that drives Electron's own BrowserWindows,
// so the packaged app needs no bundled Chromium.

import { BrowserWindow } from 'electron'
import path from 'path'
import fetch from 'node-fetch'
import { StravaDriver } from '../Library/Pipeline'
import { log } from '../Library/Logger'

// Checks that a captured cookie string actually authenticates against the
// Strava API (the training_activities endpoint returns JSON when the
// session is valid, HTML when it is not).
async function validateCookie(cookieHeader: string): Promise<boolean> {
  try {
    const resp = await fetch(
      'https://www.strava.com/athlete/training_activities?keywords=&sport_type=&tags=&commute=&private_activities=&trainer=&gear=&new_activity_only=false&order=&page=1&per_page=1',
      {
        headers: { cookie: cookieHeader, 'x-requested-with': 'XMLHttpRequest' },
      }
    )
    const body = await resp.text()
    if (resp.status !== 200) return false
    JSON.parse(body)
    return true
  } catch {
    return false
  }
}

export class ElectronStravaDriver implements StravaDriver {
  private win: BrowserWindow | null = null
  private pendingDownload: {
    resolve: (fileName: string | null) => void
    timer: NodeJS.Timeout
  } | null = null

  async login(loginUrl: string, redirectUrl: string): Promise<string> {
    const win = new BrowserWindow({
      width: 1024,
      height: 800,
      autoHideMenuBar: true,
      title: 'Login to Strava',
      // fresh in-memory session: no stale cookies from previous logins
      webPreferences: { partition: `strava-login-${Date.now()}` },
    })

    return new Promise<string>((resolve, reject) => {
      const reached = (url: string) =>
        url === redirectUrl ||
        url.startsWith(redirectUrl + '/') ||
        url.startsWith(redirectUrl + '?')

      let checking = false
      let settled = false
      const check = async (_event: any, url: string) => {
        if (!reached(url) || win.isDestroyed() || checking || settled) return
        checking = true
        try {
          // let Set-Cookie headers settle, then collect every cookie that
          // would be sent to strava.com (host-only and domain cookies)
          await new Promise(r => setTimeout(r, 750))
          const cookies = await win.webContents.session.cookies.get({
            url: 'https://www.strava.com',
          })
          const cookieHeader = cookies
            .map(c => `${c.name}=${c.value}`)
            .join('; ')

          // the dashboard can be reached before the session cookie is
          // fully established; only finish once the cookie actually works
          if (await validateCookie(cookieHeader)) {
            settled = true
            cleanup()
            resolve(cookieHeader)
          } else {
            log.info('Waiting for the Strava session to become active...')
          }
        } catch (error) {
          if (!settled) {
            settled = true
            cleanup()
            reject(error)
          }
        } finally {
          checking = false
        }
      }
      const onClosed = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('Login window was closed before login completed.'))
      }
      const cleanup = () => {
        if (!win.isDestroyed()) {
          win.webContents.off('did-navigate', check)
          win.webContents.off('did-redirect-navigation', check)
          win.off('closed', onClosed)
          win.close()
        }
      }

      win.webContents.on('did-navigate', check)
      win.webContents.on('did-redirect-navigation', check)
      win.on('closed', onClosed)
      win.loadURL(loginUrl)
    })
  }

  async startExport(cookie: string, downloadDir: string): Promise<void> {
    this.win = new BrowserWindow({
      show: false,
      webPreferences: { partition: 'strava-export' },
    })
    const ses = this.win.webContents.session

    for (const part of cookie
      .split(';')
      .map(s => s.trim())
      .filter(Boolean)) {
      const idx = part.indexOf('=')
      await ses.cookies.set({
        url: 'https://www.strava.com',
        name: part.slice(0, idx),
        value: part.slice(idx + 1),
        domain: '.strava.com',
      })
    }

    ses.on('will-download', (_event, item) => {
      const pending = this.pendingDownload
      const fileName = item.getFilename()
      item.setSavePath(path.join(downloadDir, fileName))
      item.once('done', (_e, state) => {
        if (!pending || this.pendingDownload !== pending) return
        clearTimeout(pending.timer)
        this.pendingDownload = null
        pending.resolve(state === 'completed' ? fileName : null)
      })
    })
  }

  async getActivityName(activityUrl: string): Promise<string> {
    const win = this.requireWindow()

    const titlePromise = new Promise<string>(resolve => {
      const cleanup = () => {
        clearTimeout(timer)
        win.webContents.off('page-title-updated', onTitle)
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve(win.webContents.getTitle())
      }, 30000)
      const onTitle = (_e: any, title: string) => {
        // the activity name is in the page title: "<name> | <sport> | Strava"
        if (/\| Strava/.test(title)) {
          cleanup()
          resolve(title)
        }
      }
      win.webContents.on('page-title-updated', onTitle)
    })

    await win.loadURL(activityUrl).catch(() => {})
    const title = await titlePromise
    return title.split('|')[0].trim()
  }

  download(activityUrl: string, timeoutMs = 60000): Promise<string | null> {
    const win = this.requireWindow()

    const result = new Promise<string | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingDownload = null
        resolve(null)
      }, timeoutMs)
      this.pendingDownload = { resolve, timer }
    })
    // ERR_ABORTED is expected when a download is triggered
    win.loadURL(`${activityUrl}/export_original`).catch(() => {})
    return result
  }

  async close(): Promise<void> {
    if (this.win && !this.win.isDestroyed()) this.win.close()
    this.win = null
    this.pendingDownload = null
  }

  private requireWindow(): BrowserWindow {
    if (!this.win || this.win.isDestroyed()) {
      throw new Error('startExport must be called first')
    }
    return this.win
  }
}
