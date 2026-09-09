// App settings stored in the Electron userData directory. Values are
// applied to process.env before any Library modules are loaded, because
// Library/Fit/TcxParser.ts reads them as module-level constants.

import { app } from 'electron'
import fs from 'fs'
import path from 'path'

export const SETTING_KEYS = [
  'SPORT_TYPE',
  'GARMIN_EMAIL',
  'GARMIN_PASSWORD',
  'AGE',
  'WEIGHT_KG',
  'VO2MAX',
  'TIMEZONE',
  'DEFAULT_LATITUDE',
  'DEFAULT_LONGITUDE',
] as const

export type Settings = Partial<Record<(typeof SETTING_KEYS)[number], string>>

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json')
}

export function loadSettings(): Settings {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))
  } catch {
    return {}
  }
}

export function saveSettings(settings: Settings): void {
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), {
    mode: 0o600,
  })
  applySettings(settings)
}

// Copies non-empty settings into process.env. Note: FIT conversion settings
// (AGE, TIMEZONE, ...) are captured by TcxParser at module load time, so
// changes only take full effect after an app restart.
export function applySettings(settings: Settings): void {
  for (const key of SETTING_KEYS) {
    const value = settings[key]
    if (value) process.env[key] = value
  }
}
