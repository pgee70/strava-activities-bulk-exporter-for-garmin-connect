// Shared pipeline logic used by both the CLI (index.ts, puppeteer driver)
// and the Electron app (electron/main.ts, BrowserWindow driver).
//
// Browser-dependent operations are abstracted behind StravaDriver so each
// host can provide its own browser implementation.

import path from 'path'
import fs from 'fs'
import _ from 'lodash'
import fetch from 'node-fetch'
import { IStorage } from './Storage/IStorage'
import { LocalhostFileStorage } from './Storage/LocalhostFileStorage'
import { waitRandomly } from './Wait'
import { convertTcxToFit } from './Fit/TcxToFit'
import { readFitStartTime } from './Fit/FitStartTime'
import { GarminClient } from './Garmin/client'
import { currentSportType } from './SportTypes'
import { log } from './Logger'

export const waitMinTime = 200
export const waitMaxTime = 2000

export interface PipelineContext {
  // root data directory (contains cookie.txt, ids.txt, files/, garmin/, ...)
  dataPath: string
  // prompts the user for a line of input (MFA code, credentials)
  prompt: (question: string) => Promise<string>
  // optional cancellation signal (Electron app; the CLI relies on Ctrl+C)
  signal?: AbortSignal
}

// Thrown when the user cancels a running operation.
export class CancelledError extends Error {
  constructor() {
    super('Cancelled by user.')
    this.name = 'CancelledError'
  }
}

function checkCancelled(ctx: PipelineContext): void {
  if (ctx.signal?.aborted) throw new CancelledError()
}

// Browser implementation provided by the host (puppeteer or Electron).
export interface StravaDriver {
  // Interactive login; resolves with the cookie header once the browser
  // reaches redirectUrl.
  login(loginUrl: string, redirectUrl: string): Promise<string>

  // Must be called before export* methods; sets up the session cookies.
  startExport(cookie: string, downloadDir: string): Promise<void>

  // Loads the activity page and returns its name (from the page title).
  getActivityName(activityUrl: string): Promise<string>

  // Triggers the /export_original download; resolves with the downloaded
  // file name, or null on timeout/cancel.
  download(activityUrl: string, timeoutMs?: number): Promise<string | null>

  close(): Promise<void>
}

export const COOKIE_FILE = 'cookie.txt'
export const IDS_FILE = 'ids.txt'
export const BAD_IDS_FILE = 'bad-ids.txt'
export const GARMIN_UPLOADED_FILE = 'garmin-uploaded.txt'

export function filesPath(ctx: PipelineContext): string {
  return path.join(ctx.dataPath, 'files')
}

export function garminPath(ctx: PipelineContext): string {
  return path.join(ctx.dataPath, 'garmin')
}

function storage(ctx: PipelineContext): IStorage {
  return new LocalhostFileStorage(ctx.dataPath)
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
}

function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: any[] = []
  return new Promise((resolve, reject) => {
    stream.on('data', chunk => chunks.push(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

// ---------------------------------------------------------------------------
// Strava
// ---------------------------------------------------------------------------

export async function stravaLogin(
  ctx: PipelineContext,
  driver: StravaDriver
): Promise<void> {
  const cookie = await driver.login(
    'https://www.strava.com/login',
    'https://www.strava.com/dashboard'
  )
  storage(ctx).save(COOKIE_FILE, cookie)
  log.success('Strava login successful, cookie saved.')
}

export async function getActivityIds(ctx: PipelineContext): Promise<void> {
  const dataStorage = storage(ctx)
  const sport = currentSportType()
  log.info(`Filtering activities by sport type "${sport.label}" (${sport.stravaType}).`)

  // get cookie
  let cookie = dataStorage.read(COOKIE_FILE)

  // load existing ids (activities are returned newest-first, so once
  // we see a known id we can stop paginating)
  let existingIds: string[] = []
  try {
    existingIds = JSON.parse(dataStorage.read(IDS_FILE))
    log.info(`Loaded ${existingIds.length} existing activity ids.`)
  } catch (error) {}

  // get ids
  let ids: string[] = [],
    page = 1,
    total = -1,
    foundKnownId = false

  do {
    checkCancelled(ctx)
    log.info(
      `Delaying request for ${await waitRandomly(
        waitMinTime,
        waitMaxTime
      )} milliseconds ...`
    )

    let url = `https://www.strava.com/athlete/training_activities?keywords=&sport_type=${encodeURIComponent(sport.stravaType)}&tags=&commute=&private_activities=&trainer=&gear=&search_session_id=b5b77c40-2fbc-44a8-803b-d34caafb5917&new_activity_only=false&order=&page=${page++}&per_page=20`
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        cookie,
        'x-requested-with': 'XMLHttpRequest',
      },
    })

    const jsonStr = await streamToString(response.body)

    if (response.status === 429) {
      throw new Error(
        'Strava rate limit hit (HTTP 429). Wait a few minutes, then try again.'
      )
    }
    if (response.status !== 200) {
      throw new Error(
        `Strava activity list failed (HTTP ${response.status}): ${jsonStr.slice(0, 200)}`
      )
    }

    let jsonObj: any
    try {
      jsonObj = JSON.parse(jsonStr)
    } catch (error) {
      throw new Error(
        'Strava returned a web page instead of activity data — your saved session has expired. Run the Strava Login step again.'
      )
    }
    for (const id of jsonObj.models.map((m: any) => m.id.toString())) {
      if (existingIds.includes(id)) {
        foundKnownId = true
        break
      }
      ids.push(id)
    }
    total = jsonObj.total
  } while (!foundKnownId && ids.length + existingIds.length < total)

  ids = _.uniq(ids)

  // merge new ids ahead of the existing ones
  log.info(`Found ${ids.length} new activity ids.`)
  ids = _.uniq([...ids, ...existingIds])

  // store ids
  dataStorage.save(IDS_FILE, JSON.stringify(ids))
  log.success(`Saved ${ids.length} activity ids.`)
}

export async function exportActivities(
  ctx: PipelineContext,
  driver: StravaDriver
): Promise<void> {
  const dataStorage = storage(ctx)
  const filesDir = filesPath(ctx)

  // get activity ids
  let activityIds = JSON.parse(dataStorage.read(IDS_FILE))
  log.info(`Loaded ${activityIds.length} activity ids.`)

  // load ids that previously failed to export, so they are skipped
  let badIds: string[] = []
  try {
    badIds = JSON.parse(dataStorage.read(BAD_IDS_FILE))
    log.info(`Loaded ${badIds.length} bad activity ids.`)
  } catch (error) {}
  const markAsBad = (activityId: string) => {
    if (!badIds.includes(activityId)) {
      badIds.push(activityId)
      dataStorage.save(BAD_IDS_FILE, JSON.stringify(badIds))
    }
  }

  // get cookie
  let cookie = dataStorage.read(COOKIE_FILE)

  fs.mkdirSync(filesDir, { recursive: true })

  await driver.startExport(cookie, filesDir)

  try {
    // download files
    let n_url = 1,
      max_url = activityIds.length
    for (const activityId of activityIds) {
      checkCancelled(ctx)
      const currentIndex = n_url++
      log.info(
        `${currentIndex} of ${activityIds.length}. Exporting activity ${activityId}`
      )

      // skip ids that previously failed to export
      if (badIds.includes(activityId)) {
        log.warn(`Skipping activity ${activityId}, previously marked as bad.`)
        if (currentIndex >= max_url) break
        continue
      }

      // skip if this activity was already exported, without loading
      // the activity page: files are named <activity name>-<id>.fit
      if (fs.readdirSync(filesDir).some(f => f.endsWith(`-${activityId}.fit`))) {
        log.warn(`Skipping activity ${activityId}, already exported.`)
        if (currentIndex >= max_url) break
        continue
      }

      const activityUrl = `https://www.strava.com/activities/${activityId}`

      const activityName = await driver.getActivityName(activityUrl)
      checkCancelled(ctx)

      // an expired session renders the Strava login page instead of the
      // activity — abort before any downloads get marked as bad
      if (/^Log In\b/i.test(activityName)) {
        throw new Error(
          'Strava returned its login page — your saved session has expired. Run the Strava Login step again.'
        )
      }
      const baseName = sanitizeFileName(activityName) || activityId
      const fileName = `${baseName}-${activityId}.fit`

      let wait = await waitRandomly(waitMinTime, waitMaxTime)
      log.info(`Waited for ${wait}.`)

      // the export endpoint serves the original file (TCX) as an
      // attachment, which the browser downloads into filesDir
      log.fetch(`Fetching ${activityUrl}/export_original.`)

      const downloaded = await driver.download(activityUrl)
      checkCancelled(ctx)
      if (!downloaded) {
        log.error(`Timed out waiting for the download of activity ${activityId}.`)
        markAsBad(activityId)
        if (currentIndex >= max_url) break
        continue
      }

      // convert downloaded TCX to FIT; if Strava already gives FIT,
      // keep it as-is.
      const downloadedPath = path.join(filesDir, downloaded)
      const targetPath = path.join(filesDir, fileName)
      const extension = path.extname(downloadedPath).toLowerCase()

      if (extension === '.fit') {
        fs.copyFileSync(downloadedPath, targetPath)
      } else if (extension === '.tcx') {
        let conversion
        try {
          conversion = convertTcxToFit(downloadedPath, currentSportType())
        } catch (error) {
          log.error(
            `Could not convert activity ${activityId} (${downloaded}) to FIT:`,
            error instanceof Error ? error.message : error
          )
          markAsBad(activityId)
          fs.unlinkSync(downloadedPath)
          if (currentIndex >= max_url) break
          continue
        }
        fs.writeFileSync(targetPath, conversion.fit)
      } else {
        log.warn(
          `Skipping activity ${activityId} (${downloaded}): unsupported extension "${extension || '(none)'}".`
        )
        markAsBad(activityId)
        fs.unlinkSync(downloadedPath)
        if (currentIndex >= max_url) break
        continue
      }
      fs.unlinkSync(downloadedPath)
      log.success(`Saved ${fileName}.`)

      if (currentIndex >= max_url) break
    }
  } finally {
    await driver.close()
  }
}

// ---------------------------------------------------------------------------
// Garmin
// ---------------------------------------------------------------------------

async function garminCredentials(ctx: PipelineContext): Promise<{
  email: string
  password: string
}> {
  let email = process.env.GARMIN_EMAIL
  let password = process.env.GARMIN_PASSWORD
  if (!email) email = (await ctx.prompt('Garmin email: ')).trim()
  if (!password) password = (await ctx.prompt('Garmin password: ')).trim()
  if (!email || !password) {
    throw new Error('Garmin email and password are required.')
  }
  return { email, password }
}

export async function garminLogin(ctx: PipelineContext): Promise<void> {
  const client = new GarminClient(garminPath(ctx))
  const { email, password } = await garminCredentials(ctx)
  await client.login(email, password, message => ctx.prompt(message))
  log.success('Garmin login successful, tokens cached.')
}

// Logs in to Garmin: resumes the cached session when possible, otherwise
// performs a fresh login (prompting for credentials/MFA as needed).
export async function garminSession(ctx: PipelineContext): Promise<GarminClient> {
  const client = new GarminClient(garminPath(ctx))
  try {
    await client.resume()
    log.info('Resumed cached Garmin session.')
  } catch (error) {
    log.warn(
      `No usable cached session (${error instanceof Error ? error.message : error}).`
    )
    const { email, password } = await garminCredentials(ctx)
    await client.login(email, password, message => ctx.prompt(message))
    log.success('Garmin login successful, tokens cached.')
  }
  return client
}

export async function pushToGarmin(ctx: PipelineContext): Promise<void> {
  const dataStorage = storage(ctx)
  const filesDir = filesPath(ctx)
  const client = await garminSession(ctx)

  // load names of files already pushed
  let uploaded: string[] = []
  try {
    uploaded = JSON.parse(dataStorage.read(GARMIN_UPLOADED_FILE))
    log.info(`Loaded ${uploaded.length} previously uploaded files.`)
  } catch (error) {}

  const fitFiles = fs
    .readdirSync(filesDir)
    .filter(f => f.toLowerCase().endsWith('.fit'))

  // pre-mark files that are already on Garmin: match each local FIT
  // file's session start time against the Garmin activity list, so
  // they are never attempted for upload
  const pending = fitFiles.filter(f => !uploaded.includes(f))
  if (pending.length > 0) {
    log.info('Fetching existing Garmin activities to skip duplicates...')
    const garminStarts = await client.getActivityStartTimes(fetched =>
      log.info(`Fetched ${fetched} Garmin activities so far...`)
    )
    log.info(`Garmin has ${garminStarts.length} activities.`)
    const garminStartSet = new Set(garminStarts)

    let matched = 0
    for (const fitFile of pending) {
      checkCancelled(ctx)
      const startTime = readFitStartTime(path.join(filesDir, fitFile))
      if (startTime === null) continue
      // allow a couple of seconds of clock drift
      let found = false
      for (let delta = -2; delta <= 2; delta++) {
        if (garminStartSet.has(startTime + delta)) {
          found = true
          break
        }
      }
      if (found) {
        matched++
        uploaded.push(fitFile)
      }
    }
    if (matched > 0) {
      uploaded = _.uniq(uploaded)
      dataStorage.save(GARMIN_UPLOADED_FILE, JSON.stringify(uploaded))
      log.success(
        `${matched} local files are already on Garmin, marked as uploaded.`
      )
    }
  }

  let n_file = 1
  for (const fitFile of fitFiles) {
    checkCancelled(ctx)
    const currentIndex = n_file++
    log.info(`${currentIndex} of ${fitFiles.length}. ${fitFile}`)

    if (uploaded.includes(fitFile)) {
      log.warn(`Skipping ${fitFile}, already uploaded.`)
      continue
    }

    let wait = await waitRandomly(waitMinTime, waitMaxTime)
    log.info(`Waited for ${wait}.`)

    try {
      const result = await client.uploadFIT(path.join(filesDir, fitFile))
      if (result === 'duplicate') {
        log.warn(`${fitFile} is a duplicate, already on Garmin.`)
      } else {
        log.success(`Uploaded ${fitFile}.`)
      }
      uploaded.push(fitFile)
      dataStorage.save(GARMIN_UPLOADED_FILE, JSON.stringify(uploaded))
    } catch (error) {
      log.error(
        `Could not upload ${fitFile}:`,
        error instanceof Error ? error.message : error
      )
    }
  }
}
