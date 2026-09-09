import './env'
import './Library/String.extension'
import yargs from 'yargs'
import path from 'path'
import { IStorage } from './Library/Storage/IStorage'
import { LocalhostFileStorage } from './Library/Storage/LocalhostFileStorage'
import _ from 'lodash'
import fs, { watchFile } from 'fs'
import { waitRandomly } from './Library/Wait'
import fetch from 'node-fetch'
import papaparse from 'papaparse'
import { IScraper } from './Library/Scraper/IScraper'
import { Scraper } from './Library/Scraper/Scraper'
import { launch } from 'puppeteer'
import { convertTcxToFit } from './Library/Fit/TcxToFit'
import { log } from './Library/Logger'

const waitMinTime = 200;
const waitMaxTime = 2000;

// parse csv file to JSON
function toJson(filepath: string): Promise<any> {
  const file = fs.createReadStream(filepath)
  return new Promise((resolve, reject) => {
    papaparse.parse(file, {
      header: true,
      complete(results, file) {
        resolve(results.data)
      },
      error(err, file) {
        reject(err)
      },
    })
  })
}

function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: any[] = []
  return new Promise((resolve, reject) => {
    stream.on('data', chunk => chunks.push(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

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

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
}

// Waits for a download to complete via CDP events. Returns the suggested
// filename, or null on timeout/cancel.
function waitForCDPDownload(
  client: import('puppeteer').CDPSession,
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

async function run() {
  // set up dependencies
  const dataPath = path.join(__dirname, '../data'),
    filesPath = path.join(dataPath, 'files'),
    cookieFileName = 'cookie.txt',
    idsFileName = 'ids.txt',
    badIdsFileName = 'bad-ids.txt'

  const scrapper: IScraper = new Scraper()
  const dataStorage: IStorage = new LocalhostFileStorage(dataPath)

  // handle commands
  yargs
    .showHelpOnFail(true)
    .command(
      'login',
      'Login to your strava account.',
      yargs => yargs,
      async argv => {
        let cookie = await scrapper.getCookie(
          'https://www.strava.com/login',
          'https://www.strava.com/dashboard'
        )
        dataStorage.save(cookieFileName, cookie)
      }
    )
    .command(
      'get-activity-ids',
      'Get the ids for all activities.',
      yargs => yargs,
      async argv => {
        // get cookie
        let cookie = dataStorage.read(cookieFileName)

        // load existing ids (activities are returned newest-first, so once
        // we see a known id we can stop paginating)
        let existingIds: string[] = []
        try {
          existingIds = JSON.parse(dataStorage.read(idsFileName))
          log.info(`Loaded ${existingIds.length} existing activity ids.`)
        } catch (error) {}

        // get ids
        let ids: string[] = [],
          page = 1,
          total = -1,
          foundKnownId = false

        do {
          log.info(
            `Delaying request for ${await waitRandomly(
              waitMinTime,
              waitMaxTime
            )} milliseconds ...`
          )

          let url = `https://www.strava.com/athlete/training_activities?keywords=&sport_type=Rowing&tags=&commute=&private_activities=&trainer=&gear=&search_session_id=b5b77c40-2fbc-44a8-803b-d34caafb5917&new_activity_only=false&order=&page=${page++}&per_page=20`
          const response = await fetch(url, {
            method: 'GET',
            headers: {
              cookie,
              'x-requested-with': 'XMLHttpRequest',
            },
          })

          const jsonStr = await streamToString(response.body)
          const jsonObj = JSON.parse(jsonStr)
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
        dataStorage.save(idsFileName, JSON.stringify(ids))
      }
    )
    .command(
      'export-activities',
      'Export all activities as FIT files (indoor rowing).',
      yargs => yargs,
      async argv => {
        // get activity ids
        let activityIds = JSON.parse(dataStorage.read(idsFileName))
        log.info(`Loaded ${activityIds.length} activity ids.`)

        // load ids that previously failed to export, so they are skipped
        let badIds: string[] = []
        try {
          badIds = JSON.parse(dataStorage.read(badIdsFileName))
          log.info(`Loaded ${badIds.length} bad activity ids.`)
        } catch (error) {}
        const markAsBad = (activityId: string) => {
          if (!badIds.includes(activityId)) {
            badIds.push(activityId)
            dataStorage.save(badIdsFileName, JSON.stringify(badIds))
          }
        }

        // get cookie
        let cookie = dataStorage.read(cookieFileName)

        fs.mkdirSync(filesPath, { recursive: true })

        // set to headless: false to watch the export and debug selector issues
        const browser = await launch({
          headless: true,
          timeout: 0,
          defaultViewport: null,
        })

        try {
          const page = await browser.newPage()

        // set up download behaviour via the page's internal CDP client
          const client = await page.createCDPSession()
          await client.send('Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: filesPath,
            eventsEnabled: true,
          })

          await page.setCookie(...parseCookies(cookie))

          // download files
          let n_url = 1,
            max_url = activityIds.length
          for (const activityId of activityIds) {
            const currentIndex = n_url++
            log.info(
              `${currentIndex} of ${activityIds.length}. Exporting activity ${activityId}`
            )

            // skip ids that previously failed to export
            if (badIds.includes(activityId)) {
              log.warn(
                `Skipping activity ${activityId}, previously marked as bad.`
              )
              if (currentIndex >= max_url) break
              continue
            }

            // skip if this activity was already exported, without loading
            // the activity page: files are named <activity name>-<id>.fit
            if (
              fs
                .readdirSync(filesPath)
                .some(f => f.endsWith(`-${activityId}.fit`))
            ) {
              log.warn(`Skipping activity ${activityId}, already exported.`)
              if (currentIndex >= max_url) break
              continue
            }

            const activityUrl = `https://www.strava.com/activities/${activityId}`
            await page.goto(activityUrl, {
              timeout: 0,
              waitUntil: 'domcontentloaded',
            })

            // the activity name is in the page title: "<name> | <sport> | Strava"
            try {
              await page.waitForFunction(
                () => /\| Strava/.test(document.title),
                {
                  timeout: 30000,
                }
              )
            } catch (error) {}
            const activityName = (await page.title()).split('|')[0].trim()
            const baseName = sanitizeFileName(activityName) || activityId
            const fileName = `${baseName}-${activityId}.fit`

            let wait = await waitRandomly(waitMinTime, waitMaxTime)
            log.info(`Waited for ${wait}.`)

            // the export endpoint serves the original file (TCX) as an
            // attachment, which the browser downloads into filesPath
            log.fetch(`Fetching ${activityUrl}/export_original.`)

            // Start listening for CDP download events before triggering navigation
            const downloadPromise = waitForCDPDownload(client)

            await page
              .goto(`${activityUrl}/export_original`, { timeout: 0 })
              .catch(() => {}) // ERR_ABORTED is expected when a download is triggered

            const downloaded = await downloadPromise
            if (!downloaded) {
              log.error(
                `Timed out waiting for the download of activity ${activityId}.`
              )
              markAsBad(activityId)
              if (currentIndex >= max_url) break
              continue
            }

            // convert downloaded TCX to FIT; if Strava already gives FIT,
            // keep it as-is.
            const downloadedPath = path.join(filesPath, downloaded)
            const targetPath = path.join(filesPath, fileName)
            const extension = path.extname(downloadedPath).toLowerCase()

            if (extension === '.fit') {
              fs.copyFileSync(downloadedPath, targetPath)
            } else if (extension === '.tcx') {
              let conversion
              try {
                conversion = convertTcxToFit(downloadedPath)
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
          await browser.close()
        }
      }
    )
    .demandCommand().argv
}

run()
