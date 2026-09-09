// Puppeteer-based StravaDriver used by the CLI.

import { Browser, CDPSession, launch, Page } from 'puppeteer'
import { StravaDriver } from './Pipeline'

function parseCookies(cookie: string) {
  return cookie
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const idx = part.indexOf('=')
      return {
        name: part.slice(0, idx),
        value: part.slice(idx + 1),
        domain: '.strava.com',
      }
    })
}

// Waits for a download to complete via CDP events. Returns the suggested
// filename, or null on timeout/cancel.
function waitForCDPDownload(
  client: CDPSession,
  timeoutMs = 60000
): Promise<string | null> {
  return new Promise(resolve => {
    let guid: string | null = null
    let suggestedFilename: string | null = null

    const timer = setTimeout(() => {
      cleanup()
      resolve(null)
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      client.off('Browser.downloadWillBegin', onBegin)
      client.off('Browser.downloadProgress', onProgress)
    }

    function onBegin(event: any) {
      guid = event.guid
      suggestedFilename = event.suggestedFilename
    }

    function onProgress(event: any) {
      if (event.guid !== guid) return
      if (event.state === 'completed') {
        cleanup()
        resolve(suggestedFilename)
      } else if (event.state === 'canceled') {
        cleanup()
        resolve(null)
      }
    }

    client.on('Browser.downloadWillBegin', onBegin)
    client.on('Browser.downloadProgress', onProgress)
  })
}

export class PuppeteerStravaDriver implements StravaDriver {
  private browser: Browser | null = null
  private page: Page | null = null
  private client: CDPSession | null = null

  async login(loginUrl: string, redirectUrl: string): Promise<string> {
    const browser = await launch({
      headless: false,
      timeout: 0,
      defaultViewport: null,
    })
    try {
      const page = await browser.newPage()
      await page.goto(loginUrl, {
        timeout: 0,
        waitUntil: ['domcontentloaded'],
      })

      while (page.url() != redirectUrl) {
        await page.waitForNavigation({ timeout: 0 })
      }

      const cookies = await page.cookies()
      return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    } finally {
      await browser.close()
    }
  }

  async startExport(cookie: string, downloadDir: string): Promise<void> {
    // set to headless: false to watch the export and debug selector issues
    this.browser = await launch({
      headless: true,
      timeout: 0,
      defaultViewport: null,
    })
    this.page = await this.browser.newPage()

    // set up download behaviour via the page's internal CDP client
    this.client = await this.page.createCDPSession()
    await this.client.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    })

    await this.page.setCookie(...parseCookies(cookie))
  }

  async getActivityName(activityUrl: string): Promise<string> {
    if (!this.page) throw new Error('startExport must be called first')

    await this.page.goto(activityUrl, {
      timeout: 0,
      waitUntil: 'domcontentloaded',
    })

    // the activity name is in the page title: "<name> | <sport> | Strava"
    try {
      await this.page.waitForFunction(() => /\| Strava/.test(document.title), {
        timeout: 30000,
      })
    } catch (error) {}
    return (await this.page.title()).split('|')[0].trim()
  }

  async download(activityUrl: string, timeoutMs = 60000): Promise<string | null> {
    if (!this.page || !this.client)
      throw new Error('startExport must be called first')

    // Start listening for CDP download events before triggering navigation
    const downloadPromise = waitForCDPDownload(this.client, timeoutMs)

    await this.page
      .goto(`${activityUrl}/export_original`, { timeout: 0 })
      .catch(() => {}) // ERR_ABORTED is expected when a download is triggered

    return downloadPromise
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close()
      this.browser = null
      this.page = null
      this.client = null
    }
  }
}
