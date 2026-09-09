// Ported from mywhoosh2garmin/garmin/client.go

import fs from 'fs'
import path from 'path'
import fetch from 'node-fetch'
import FormData from 'form-data'
import { exchangeForOAuth2, login, MfaCodeProvider } from './sso'
import {
  loadTokens,
  oauth2Bearer,
  oauth2Expired,
  OAuth1Token,
  OAuth2Token,
  saveTokens,
} from './tokens'
import { log } from '../Logger'

const apiUserAgent = 'GCM-iOS-5.19.1.2'

// Manages authentication and uploads to Garmin Connect.
export class GarminClient {
  oauth1: OAuth1Token | null = null
  oauth2: OAuth2Token | null = null
  domain = 'garmin.com'

  // directory where tokens are cached
  constructor(public tokenDir: string) {}

  // Tries to load cached tokens and refresh if needed.
  // Throws if no valid session could be restored.
  async resume(): Promise<void> {
    const { oauth1, oauth2 } = loadTokens(this.tokenDir) // throws if missing

    this.oauth1 = oauth1
    this.oauth2 = oauth2
    if (oauth1.domain) this.domain = oauth1.domain

    // token still valid
    if (!oauth2Expired(oauth2)) return

    // OAuth2 expired — refresh using OAuth1 (lasts ~1 year)
    log.info('Session expired, refreshing...')
    await this.refreshOAuth2()
  }

  // Performs a fresh SSO login with the given credentials.
  // The mfaProvider is invoked when Garmin asks for a confirmation code.
  async login(
    email: string,
    password: string,
    mfaProvider?: MfaCodeProvider
  ): Promise<void> {
    const { oauth1, oauth2 } = await login(
      email,
      password,
      this.domain,
      mfaProvider
    )
    this.oauth1 = oauth1
    this.oauth2 = oauth2

    try {
      saveTokens(this.tokenDir, oauth1, oauth2)
    } catch (error) {
      log.warn('Could not cache tokens:', error)
    }
  }

  // Uploads a FIT file to Garmin Connect.
  // Automatically refreshes the OAuth2 token if expired.
  // Throws on failure; resolves with 'duplicate' if Garmin already has it.
  async uploadFIT(filePath: string): Promise<'uploaded' | 'duplicate'> {
    if (!this.oauth2) throw new Error('not authenticated')

    if (oauth2Expired(this.oauth2)) await this.refreshOAuth2()

    // first attempt
    let { status, body } = await this.doUpload(filePath)

    // retry once on 401 (token might be stale despite not being expired)
    if (status === 401) {
      log.info('Token rejected, refreshing...')
      await this.refreshOAuth2()
      ;({ status, body } = await this.doUpload(filePath))
    }

    return parseUploadResult(status, body)
  }

  // Fetches the start times (Unix seconds) of all activities already on
  // Garmin Connect, paginating through the activity list service.
  async getActivityStartTimes(
    onPage?: (fetched: number) => void
  ): Promise<number[]> {
    if (!this.oauth2) throw new Error('not authenticated')
    if (oauth2Expired(this.oauth2)) await this.refreshOAuth2()

    const startTimes: number[] = []
    const limit = 100
    for (let start = 0; ; start += limit) {
      const url =
        `https://connectapi.${this.domain}` +
        `/activitylist-service/activities/search/activities?start=${start}&limit=${limit}`
      const resp = await fetch(url, {
        headers: {
          Authorization: oauth2Bearer(this.oauth2),
          'User-Agent': apiUserAgent,
          'DI-Backend': `connectapi.${this.domain}`,
          NK: 'NT',
        },
        timeout: 60000,
      })
      if (resp.status === 401) {
        await this.refreshOAuth2()
        start -= limit // retry the same page with the fresh token
        continue
      }
      if (resp.status !== 200) {
        const body = await resp.text()
        throw new Error(
          `activity list failed (HTTP ${resp.status}): ${body.slice(0, 300)}`
        )
      }
      const activities = (await resp.json()) as Array<{
        startTimeGMT?: string
      }>
      for (const a of activities) {
        if (!a.startTimeGMT) continue
        // format is "yyyy-MM-dd HH:mm:ss" in UTC
        const epoch = Date.parse(a.startTimeGMT.replace(' ', 'T') + 'Z')
        if (!isNaN(epoch)) startTimes.push(Math.floor(epoch / 1000))
      }
      if (onPage) onPage(startTimes.length)
      if (activities.length < limit) break
    }
    return startTimes
  }

  // Exchanges the OAuth1 token for a fresh OAuth2 token.
  private async refreshOAuth2(): Promise<void> {
    if (!this.oauth1) throw new Error('not authenticated')
    this.oauth2 = await exchangeForOAuth2(this.oauth1)
    try {
      saveTokens(this.tokenDir, null, this.oauth2)
    } catch (error) {
      log.warn('Could not cache refreshed token:', error)
    }
  }

  // Performs the actual multipart upload and returns status + body.
  private async doUpload(
    filePath: string
  ): Promise<{ status: number; body: string }> {
    const form = new FormData()
    form.append('file', fs.createReadStream(filePath), {
      filename: path.basename(filePath),
    })

    const uploadUrl = `https://connectapi.${this.domain}/upload-service/upload`
    const resp = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: oauth2Bearer(this.oauth2!),
        'User-Agent': apiUserAgent,
        'DI-Backend': `connectapi.${this.domain}`,
        NK: 'NT',
        ...form.getHeaders(),
      },
      body: form,
      timeout: 60000,
    })

    return { status: resp.status, body: await resp.text() }
  }
}

// Checks the upload response for errors.
function parseUploadResult(status: number, body: string): 'uploaded' | 'duplicate' {
  if (status === 409) return 'duplicate'
  if (status >= 400) {
    throw new Error(`upload failed (HTTP ${status}): ${body.slice(0, 300)}`)
  }

  // check for failures in the detailed result
  try {
    const result = JSON.parse(body)
    const failures = result?.detailedImportResult?.failures
    if (Array.isArray(failures) && failures.length > 0) {
      throw new Error(`upload reported failures: ${JSON.stringify(failures)}`)
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      // non-JSON success body is fine
    } else {
      throw error
    }
  }

  return 'uploaded'
}
