import './env'
import './Library/String.extension'
import yargs from 'yargs'
import path from 'path'
import readline from 'readline'
import {
  exportActivities,
  garminLogin,
  getActivityIds,
  PipelineContext,
  pushToGarmin,
  stravaLogin,
} from './Library/Pipeline'
import { PuppeteerStravaDriver } from './Library/PuppeteerStravaDriver'

// Prompts for a line of input on stdin (used for credentials/MFA codes).
function promptUser(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  return new Promise(resolve =>
    rl.question(question, answer => {
      rl.close()
      resolve(answer)
    })
  )
}

async function run() {
  const ctx: PipelineContext = {
    dataPath: path.join(__dirname, '../data'),
    prompt: promptUser,
  }

  // handle commands
  yargs
    .showHelpOnFail(true)
    .command(
      'login',
      'Login to your strava account.',
      yargs => yargs,
      async argv => {
        await stravaLogin(ctx, new PuppeteerStravaDriver())
      }
    )
    .command(
      'get-activity-ids',
      'Get the ids for all activities.',
      yargs => yargs,
      async argv => {
        await getActivityIds(ctx)
      }
    )
    .command(
      'export-activities',
      'Export all activities as FIT files (indoor rowing).',
      yargs => yargs,
      async argv => {
        await exportActivities(ctx, new PuppeteerStravaDriver())
      }
    )
    .command(
      'garmin-login',
      'Login to Garmin Connect (supports MFA) and cache the session tokens.',
      yargs => yargs,
      async argv => {
        await garminLogin(ctx)
      }
    )
    .command(
      'push-to-garmin',
      'Upload all exported FIT files to Garmin Connect.',
      yargs => yargs,
      async argv => {
        await pushToGarmin(ctx)
      }
    )
    .demandCommand().argv
}

run()
