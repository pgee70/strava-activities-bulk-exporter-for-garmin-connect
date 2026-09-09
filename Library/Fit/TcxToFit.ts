// TCX -> FIT conversion, ported from Coxswain2Fit/FITpreparator.py and
// CoxswainToFit.py. Produces a FIT activity file whose sport/sub_sport
// come from the selected SportType (default: fitness_equipment (4) /
// indoor_rowing (14)).

import {
  activityMessage,
  appendCrc,
  eventMessage,
  fileIdMessage,
  fitMainHeader,
  FIT_EPOCH_OFFSET,
  FitLap,
  FitRecord,
  FitSession,
  lapMessage,
  patchDataSize,
  recordMessage,
  sessionMessage,
  sportMessage,
  userProfileMessage,
  zonesTargetMessage,
} from './FitWriter'
import {
  extractLaps,
  LapKpi,
  parseTcxFile,
  RawRecord,
  AGE,
  TZ,
  DEFAULT_LATITUDE,
  DEFAULT_LONGITUDE,
} from './TcxParser'
import { SportType } from '../SportTypes'

function timezoneOffsetSeconds(date: Date, timeZone: string): number {
  const offsetText =
    new Intl.DateTimeFormat('en-US', {
      timeZone,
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

  const match = offsetText.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/)
  if (!match) return 0

  const sign = match[1] === '-' ? -1 : 1
  const hours = Number(match[2] || 0)
  const minutes = Number(match[3] || 0)
  return sign * (hours * 3600 + minutes * 60)
}

function epochCalcSec(iso: string): number {
  return Math.trunc(new Date(iso).getTime() / 1000) - FIT_EPOCH_OFFSET
}

function degreeToSemicircle(degree: number): number {
  return Math.trunc(degree * (2 ** 31 / 180))
}

const trunc = (value: number) => Math.trunc(value)

// record_preperator
// speeds derived from distance deltas can be negative (the source TCX has
// occasional distance drops between trackpoints); clamp them to 0 so they
// fit into the unsigned FIT fields
function prepareRecords(recordLaps: RawRecord[][]): FitRecord[][] {
  // Determine each trackpoint's position without overwriting real GPS data:
  // a position counts as missing only when it parses to (0, 0) — the parser
  // emits '0'/'0' for absent Position elements, and a genuine fix at exactly
  // 0°N 0°E ("Null Island") is not a plausible rowing location. Missing
  // points inherit the nearest recorded position (GPS dropouts mid-activity
  // must not jump to the indoor fallback); only when the whole activity has
  // no position at all is the configured indoor fallback used.
  const rawPositions = recordLaps.map(records =>
    records.map(record => {
      const lat = parseFloat(record[1])
      const lon = parseFloat(record[2])
      const missing =
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        (lat === 0 && lon === 0)
      return missing ? null : { lat, lon }
    })
  )

  // forward fill, then backward fill for leading gaps (both across laps)
  let last: { lat: number; lon: number } | null = null
  for (const positions of rawPositions) {
    for (let i = 0; i < positions.length; i++) {
      if (positions[i]) last = positions[i]
      else if (last) positions[i] = last
    }
  }
  let next: { lat: number; lon: number } | null = null
  for (const positions of [...rawPositions].reverse()) {
    for (let i = positions.length - 1; i >= 0; i--) {
      if (positions[i]) next = positions[i]
      else if (next) positions[i] = next
    }
  }

  return recordLaps.map((records, lapIndex) =>
    records.map((record, recordIndex) => {
      const position = rawPositions[lapIndex][recordIndex]
      return {
        timestamp: epochCalcSec(record[0]),
        positionLat: degreeToSemicircle(
          position ? position.lat : DEFAULT_LATITUDE
        ),
        positionLong: degreeToSemicircle(
          position ? position.lon : DEFAULT_LONGITUDE
        ),
        heartRate: Math.max(0, trunc(parseFloat(record[3]) || 0)),
        cadence: Math.max(0, trunc(parseFloat(record[4]) || 0)),
        distance: Math.max(0, trunc(parseFloat(record[5]) || 0)) * 100,
        speed: Math.max(0, trunc((parseFloat(record[6]) || 0) * 1000)),
        power: Math.max(0, trunc(parseFloat(record[7]) || 0)),
      }
    })
  )
}

// lap_preperator
function prepareLaps(lapTotals: LapKpi[], fitRecords: FitRecord[][]): FitLap[] {
  return lapTotals.map((lap, index) => {
    const records = fitRecords[index]
    const first = records[0]
    const last = records[records.length - 1]
    const elapsed = (last.timestamp - first.timestamp) * 1000
    return {
      messageIndex: index,
      timestamp: last.timestamp,
      startTime: index === 0 ? first.timestamp : first.timestamp + 1,
      startPositionLat: first.positionLat,
      startPositionLong: first.positionLong,
      endPositionLat: last.positionLat,
      endPositionLong: last.positionLong,
      totalElapsedTime: Math.max(0, trunc(elapsed)),
      totalTimerTime: Math.max(0, trunc(elapsed)),
      totalDistance: Math.max(0, trunc(lap.distanceMeters * 100)),
      totalCalories: Math.max(0, trunc(lap.calories)),
      avgSpeed: Math.max(0, trunc(lap.avgSpeed * 1000)),
      maxSpeed: Math.max(0, trunc(lap.maximumSpeed * 1000)),
      avgHeartRate: Math.max(0, trunc(lap.averageHeartRateBpm)),
      maxHeartRate: Math.max(0, trunc(lap.maximumHeartRateBpm)),
      avgCadence: Math.max(0, trunc(lap.meanCadence)),
      maxCadence: Math.max(0, trunc(lap.maxCadence)),
      avgPower: Math.max(0, trunc(lap.avgWatts)),
      maxPower: Math.max(0, trunc(lap.maxWatts)),
    }
  })
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length
}

// session_preparator
function prepareSession(
  fitLaps: FitLap[],
  fitRecords: FitRecord[][],
  totalStrokes: number,
  sport: SportType
): FitSession {
  const flat = fitRecords.reduce<FitRecord[]>((acc, r) => acc.concat(r), [])
  const first = flat[0]
  const last = flat[flat.length - 1]
  const durationSeconds = last.timestamp - first.timestamp

  const avgHeartRate = trunc(mean(flat.map(r => r.heartRate)))
  const avgCadence = trunc(mean(flat.map(r => r.cadence)))
  const avgPower = trunc(mean(flat.map(r => r.power)))

  return {
    timestamp: last.timestamp + 1,
    startTime: first.timestamp,
    startPositionLat: first.positionLat,
    startPositionLong: first.positionLong,
    sport: sport.fitSport,
    subSport: sport.fitSubSport,
    totalElapsedTime: trunc(durationSeconds * 1000),
    totalTimerTime: trunc(durationSeconds * 1000),
    totalDistance: trunc(last.distance - first.distance),
    totalCalories: trunc(fitLaps.reduce((sum, l) => sum + l.totalCalories, 0)),
    avgSpeed: trunc(mean(flat.map(r => r.speed))),
    maxSpeed: trunc(Math.max(...flat.map(r => r.speed))),
    avgHeartRate,
    maxHeartRate: trunc(Math.max(...flat.map(r => r.heartRate))),
    avgCadence,
    maxCadence: trunc(Math.max(...flat.map(r => r.cadence))),
    avgPower,
    maxPower: trunc(Math.max(...flat.map(r => r.power))),
    numLaps: fitLaps.length,
    totalWork: trunc(avgPower * durationSeconds),
    minHeartRate: 60,
    strokeCount: trunc(totalStrokes),
  }
}

export interface FitConversion {
  fit: Buffer
  startTimestamp: string
}

export function convertTcxToFit(
  tcxPath: string,
  sport: SportType
): FitConversion {
  const parsed = parseTcxFile(tcxPath)
  if (parsed.trackpoints.length === 0) {
    throw new Error(`${tcxPath} contains no trackpoints`)
  }

  const { laps, records } = extractLaps(parsed)
  const fitRecords = prepareRecords(records)
  const fitLaps = prepareLaps(laps, fitRecords)

  const flat = fitRecords.reduce<FitRecord[]>((acc, r) => acc.concat(r), [])
  const startTimestamp = flat[0].timestamp
  const endTimestamp = flat[flat.length - 1].timestamp

  // FIT date_time fields are UTC-like values, but Garmin Connect uses the
  // localTimestamp value to place the activity in the athlete's timezone.
  // Use the activity's target timezone instead of the machine's local timezone.
  const endLocalTimestamp =
    flat[flat.length - 1].timestamp +
    timezoneOffsetSeconds(
      new Date((flat[flat.length - 1].timestamp + FIT_EPOCH_OFFSET) * 1000),
      TZ
    )

  const session = prepareSession(fitLaps, fitRecords, parsed.totalStrokes, sport)

  const parts: Buffer[] = [fitMainHeader()]
  parts.push(fileIdMessage(startTimestamp))
  // timer start event (manual trigger)
  parts.push(eventMessage(startTimestamp, 0, 0, 1))
  parts.push(userProfileMessage())
  parts.push(zonesTargetMessage(AGE))
  parts.push(sportMessage(sport.fitSport, sport.fitSubSport))

  // records of each lap followed by the lap message itself
  fitLaps.forEach((lap, index) => {
    for (const record of fitRecords[index]) {
      parts.push(recordMessage(record))
    }
    parts.push(lapMessage(lap))
  })

  // timer stop event
  parts.push(eventMessage(endTimestamp, 0, 4, 0))
  parts.push(sessionMessage(session))
  parts.push(
    activityMessage(
      endTimestamp + 1,
      endLocalTimestamp + 1,
      (endTimestamp - startTimestamp) * 100,
      1
    )
  )

  let output = Buffer.concat(parts)
  output = patchDataSize(output)
  output = appendCrc(output)

  return { fit: output, startTimestamp: parsed.trackpoints[0].time }
}
