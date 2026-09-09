// TCX parsing and lap/record extraction, ported from Coxswain2Fit/TCXextractor.py.

import { XMLParser } from 'fast-xml-parser'
import fs from 'fs'

// defaults used by the calorie formula in the Python original; override
// via .env (see sample.env)
export const AGE = parseInt(process.env.AGE ?? '', 10) || 56
const WEIGHT_KG = parseFloat(process.env.WEIGHT_KG ?? '') || 86
const VO2MAX = parseFloat(process.env.VO2MAX ?? '') || 44
// IANA timezone used to set the FIT activity's local timestamp, which
// Garmin Connect uses to place the activity in your timezone. Override
// via .env (see sample.env).
export const TZ = process.env.TIMEZONE || 'Australia/Hobart'
// Fallback GPS coordinates for TCX files with no Position data at all
// (indoor activities). Trackpoints with a missing Position (e.g. GPS
// dropout) inherit the nearest recorded position instead; real TCX
// positions are always preserved. Without any position, Garmin Connect
// geolocates the activity to 0,0 ("Null Island") and displays its time
// in GMT. Configure via .env (see sample.env).
export const DEFAULT_LATITUDE =
  parseFloat(process.env.DEFAULT_LATITUDE ?? '') || 0
export const DEFAULT_LONGITUDE =
  parseFloat(process.env.DEFAULT_LONGITUDE ?? '') || 0

export const LAP_DISTANCE_METERS = 500

// [time, lat, lon, heartRate, cadence, distanceMeters, speed, watts] as strings
export type RawRecord = [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string
]

export interface LapKpi {
  startTime: string
  totalTimeSeconds: number
  distanceMeters: number
  maximumSpeed: number
  calories: number
  averageHeartRateBpm: number
  maximumHeartRateBpm: number
  avgSpeed: number
  maxCadence: number
  meanCadence: number
  avgWatts: number
  maxWatts: number
}

interface RawTrackpoint {
  time: string
  lat: string
  lon: string
  heartRate: string
  cadence: string
  distance: string
  watts: string
}

// Finds a child by local name, ignoring any namespace prefix.
function childByLocalName(node: any, localName: string): any {
  if (!node || typeof node !== 'object') return undefined
  for (const key of Object.keys(node)) {
    const stripped = key.includes(':') ? key.split(':').pop()! : key
    if (stripped === localName) return node[key]
  }
  return undefined
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function textOf(value: any, fallback: string): string {
  if (value === undefined || value === null) return fallback
  const text = typeof value === 'object' ? value['#text'] : value
  if (text === undefined || text === null) return fallback
  return String(text).trim()
}

// Recursively searches the document for an element by local name.
function findByLocalName(node: any, localName: string): string | null {
  if (!node || typeof node !== 'object') return null
  for (const key of Object.keys(node)) {
    const stripped = key.includes(':') ? key.split(':').pop()! : key
    if (stripped === localName) {
      const value = node[key]
      if (typeof value !== 'object') return String(value).trim()
    }
  }
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (typeof value === 'object') {
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = findByLocalName(item, localName)
          if (found !== null) return found
        }
      } else {
        const found = findByLocalName(value, localName)
        if (found !== null) return found
      }
    }
  }
  return null
}

export interface ParsedTcx {
  root: any
  trackpoints: RawTrackpoint[]
  totalDistanceMeters: number
  totalStrokes: number
}
const convertUtcToTZIso = (utcTimestamp: string): string => {
  const date = new Date(utcTimestamp)

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  const offsetSeconds =
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      timeZoneName: 'shortOffset',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .find(part => part.type === 'timeZoneName')?.value ?? 'GMT'

  const offsetMatch = offsetSeconds.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/)
  const sign = offsetMatch?.[1] === '-' ? -1 : 1
  const hours = Number(offsetMatch?.[2] ?? 0)
  const minutes = Number(offsetMatch?.[3] ?? 0)
  const totalOffsetSeconds = sign * (hours * 3600 + minutes * 60)
  const offsetSign = totalOffsetSeconds >= 0 ? '+' : '-'
  const offsetAbs = Math.abs(totalOffsetSeconds)
  const offsetHours = String(Math.floor(offsetAbs / 3600)).padStart(2, '0')
  const offsetMinutes = String(Math.floor((offsetAbs % 3600) / 60)).padStart(
    2,
    '0'
  )

  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get(
    'minute'
  )}:${get('second')}${offsetSign}${offsetHours}:${offsetMinutes}`
}

export function parseTcxFile(tcxPath: string): ParsedTcx {
  const xml = fs.readFileSync(tcxPath, 'utf8')
  const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    trimValues: true,
  })
  const root = parser.parse(xml)

  const database = childByLocalName(root, 'TrainingCenterDatabase')
  if (!database) {
    throw new Error(`${tcxPath} is not a TrainingCenterDatabase (TCX) file`)
  }
  const activities = childByLocalName(database, 'Activities')
  const activity = asArray(childByLocalName(activities, 'Activity'))[0]
  if (!activity) {
    throw new Error(`${tcxPath} contains no Activity`)
  }

  // total distance of the first Lap drives the 500m lap splitting
  const laps = asArray(childByLocalName(activity, 'Lap'))
  const totalDistanceMeters = Math.trunc(
    parseFloat(textOf(childByLocalName(laps[0], 'DistanceMeters'), '0')) || 0
  )

  // flatten all trackpoints in document order
  const trackpoints: RawTrackpoint[] = []
  for (const lap of laps) {
    for (const track of asArray(childByLocalName(lap, 'Track'))) {
      for (const tp of asArray(childByLocalName(track, 'Trackpoint'))) {
        const extensions = childByLocalName(tp, 'Extensions')
        const tpx = childByLocalName(extensions, 'TPX')
        const utcTimestamp = textOf(childByLocalName(tp, 'Time'), '')
        trackpoints.push({
          time: convertUtcToTZIso(utcTimestamp),
          lat: textOf(
            childByLocalName(
              childByLocalName(tp, 'Position'),
              'LatitudeDegrees'
            ),
            '0'
          ),
          lon: textOf(
            childByLocalName(
              childByLocalName(tp, 'Position'),
              'LongitudeDegrees'
            ),
            '0'
          ),
          heartRate: textOf(
            childByLocalName(childByLocalName(tp, 'HeartRateBpm'), 'Value'),
            '0'
          ),
          cadence: textOf(childByLocalName(tpx, 'RunCadence'), '0'),
          distance: textOf(childByLocalName(tp, 'DistanceMeters'), '0'),
          watts: textOf(childByLocalName(tpx, 'Watts'), '0'),
        })
      }
    }
  }

  // total strokes: <Steps> element if present, else integrate cadence
  let totalStrokes = 0
  const steps = findByLocalName(root, 'Steps')
  if (steps !== null) {
    totalStrokes = Math.trunc(parseFloat(steps) || 0)
  } else if (trackpoints.length >= 2) {
    let strokeCount = 0
    for (let i = 1; i < trackpoints.length; i++) {
      const deltaSeconds =
        (new Date(trackpoints[i].time).getTime() -
          new Date(trackpoints[i - 1].time).getTime()) /
        1000
      if (deltaSeconds <= 0) continue
      const cadenceSpm = parseFloat(trackpoints[i].cadence)
      if (isNaN(cadenceSpm)) continue
      strokeCount += cadenceSpm * (deltaSeconds / 60)
    }
    totalStrokes = Math.round(strokeCount)
  }

  return { root, trackpoints, totalDistanceMeters, totalStrokes }
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length
}

// Computes the KPIs and derived-speed records for one bucket of trackpoints,
// mirroring lapcreator.lapcreatorfunc in the Python original.
function buildLap(
  trackpoints: RawTrackpoint[]
): {
  kpi: LapKpi
  records: RawRecord[]
} {
  const records: RawRecord[] = trackpoints.map((tp, x) => {
    // No speed field is present in many TCX exports; approximate from
    // the distance delta to the previous trackpoint within this lap.
    let speed = '0'
    if (x > 0) {
      const prev = trackpoints[x - 1]
      const deltaSeconds =
        (new Date(tp.time).getTime() - new Date(prev.time).getTime()) / 1000
      if (deltaSeconds > 0) {
        speed = String(
          (parseFloat(tp.distance) - parseFloat(prev.distance)) / deltaSeconds
        )
      }
    }
    return [
      tp.time,
      tp.lat,
      tp.lon,
      tp.heartRate,
      tp.cadence,
      tp.distance,
      speed,
      tp.watts,
    ]
  })

  // burned calories per trackpoint, then summed for the lap
  // (same formula as the Python original)
  let calories = 0
  for (const tp of trackpoints) {
    const hr = parseFloat(tp.heartRate) || 0
    calories +=
      ((-95.7735 +
        0.271 * AGE +
        0.394 * WEIGHT_KG +
        0.404 * VO2MAX +
        0.634 * hr) *
        (1 / 60)) /
      4.184
  }

  const numeric = trackpoints.map(tp => ({
    hr: parseFloat(tp.heartRate) || 0,
    cadence: parseFloat(tp.cadence) || 0,
    distance: parseFloat(tp.distance) || 0,
    speed: 0,
    watts: parseFloat(tp.watts) || 0,
  }))
  records.forEach((r, i) => {
    numeric[i].speed = parseFloat(r[6]) || 0
  })

  const startMs = new Date(trackpoints[0].time).getTime()
  const endMs = new Date(trackpoints[trackpoints.length - 1].time).getTime()

  const kpi: LapKpi = {
    startTime: trackpoints[0].time,
    totalTimeSeconds: (endMs - startMs) / 1000,
    distanceMeters: numeric[numeric.length - 1].distance - numeric[0].distance,
    maximumSpeed: Math.max(...numeric.map(n => n.speed)),
    calories,
    averageHeartRateBpm: mean(numeric.map(n => n.hr)),
    maximumHeartRateBpm: Math.max(...numeric.map(n => n.hr)),
    avgSpeed: mean(numeric.map(n => n.speed)),
    maxCadence: Math.max(...numeric.map(n => n.cadence)),
    meanCadence: mean(numeric.map(n => n.cadence)),
    avgWatts: mean(numeric.map(n => n.watts)),
    maxWatts: Math.max(...numeric.map(n => n.watts)),
  }

  return { kpi, records }
}

// Splits the trackpoints into 500m laps like Lap_record_extractor.
export function extractLaps(
  parsed: ParsedTcx
): {
  laps: LapKpi[]
  records: RawRecord[][]
} {
  const { trackpoints, totalDistanceMeters } = parsed
  const lapCount =
    totalDistanceMeters % LAP_DISTANCE_METERS === 0
      ? totalDistanceMeters / LAP_DISTANCE_METERS
      : Math.floor(totalDistanceMeters / LAP_DISTANCE_METERS) + 1

  const laps: LapKpi[] = []
  const records: RawRecord[][] = []
  for (let x = 0; x < lapCount; x++) {
    const lower = LAP_DISTANCE_METERS * x
    const upper = LAP_DISTANCE_METERS * (x + 1)
    const bucket = trackpoints.filter(tp => {
      const d = parseFloat(tp.distance) || 0
      return d >= lower && d < upper
    })
    if (bucket.length === 0) continue
    const lap = buildLap(bucket)
    laps.push(lap.kpi)
    records.push(lap.records)
  }
  return { laps, records }
}
