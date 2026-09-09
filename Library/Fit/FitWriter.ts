// FIT binary protocol writer, ported from Coxswain2Fit/ToFit.py
// (which itself is based on https://github.com/SuperTaiyaki/fitconverter).

export type FitBaseType =
  | 'enum'
  | 'sint8'
  | 'uint8'
  | 'sint16'
  | 'uint16'
  | 'sint32'
  | 'uint32'
  | 'uint8z'
  | 'uint16z'
  | 'uint32z'

// field spec: [field definition number, base type, value]
export type FitField = [number, FitBaseType, number]

// base type -> [base type byte, size in bytes]
const BASE_TYPES: Record<FitBaseType, [number, number]> = {
  enum: [0x00, 1],
  sint8: [0x01, 1],
  uint8: [0x02, 1],
  sint16: [0x83, 2],
  uint16: [0x84, 2],
  sint32: [0x85, 4],
  uint32: [0x86, 4],
  uint8z: [0x0a, 1],
  uint16z: [0x8b, 2],
  uint32z: [0x8c, 4],
}

function packValue(type: FitBaseType, value: number): Buffer {
  const [, size] = BASE_TYPES[type]
  const buf = Buffer.alloc(size)
  switch (type) {
    case 'enum':
    case 'uint8':
    case 'uint8z':
      buf.writeUInt8(value, 0)
      break
    case 'sint8':
      buf.writeInt8(value, 0)
      break
    case 'uint16':
    case 'uint16z':
      buf.writeUInt16LE(value, 0)
      break
    case 'sint16':
      buf.writeInt16LE(value, 0)
      break
    case 'uint32':
    case 'uint32z':
      buf.writeUInt32LE(value >>> 0, 0)
      break
    case 'sint32':
      buf.writeInt32LE(value | 0, 0)
      break
  }
  return buf
}

// Writes a definition message followed by its data message (little endian).
export function buildMessage(
  globalMessageNumber: number,
  fields: FitField[],
  localMessageType = 0
): Buffer {
  const def = Buffer.alloc(6)
  def.writeUInt8((localMessageType & 0x0f) | 0x40, 0) // definition header
  def.writeUInt8(0, 1) // reserved
  def.writeUInt8(0, 2) // architecture: 0 = little endian
  def.writeUInt16LE(globalMessageNumber, 3)
  def.writeUInt8(fields.length, 5)

  const defParts: Buffer[] = [def]
  const dataParts: Buffer[] = [Buffer.from([localMessageType & 0x0f])]
  for (const [fieldNumber, type, value] of fields) {
    const [baseTypeByte, size] = BASE_TYPES[type]
    defParts.push(Buffer.from([fieldNumber, size, baseTypeByte]))
    dataParts.push(packValue(type, value))
  }
  return Buffer.concat([...defParts, ...dataParts])
}

// 14-byte FIT file header; data size (offset 4) is patched later by
// patchDataSize, header CRC (offset 12) left at 0 like the Python version.
export function fitMainHeader(): Buffer {
  const header = Buffer.alloc(14)
  header.writeUInt8(14, 0) // header size
  header.writeUInt8(0x20, 1) // protocol version 2.0
  header.writeUInt16LE(2140, 2) // profile version
  header.writeUInt32LE(0, 4) // data size, patched later
  header.write('.FIT', 8, 'ascii')
  header.writeUInt16LE(0, 12) // header CRC
  return header
}

export function patchDataSize(file: Buffer): Buffer {
  file.writeUInt32LE(file.length - 14, 4)
  return file
}

const CRC_TABLE = [
  0x0,
  0xcc01,
  0xd801,
  0x1400,
  0xf001,
  0x3c00,
  0x2800,
  0xe401,
  0xa001,
  0x6c00,
  0x7800,
  0xb401,
  0x5000,
  0x9c01,
  0x8801,
  0x4400,
]

export function computeCrc(file: Buffer): number {
  let crc = 0
  for (const byte of file) {
    let tmp = CRC_TABLE[crc & 0xf]
    crc = (crc >> 4) & 0x0fff
    crc = crc ^ tmp ^ CRC_TABLE[byte & 0xf]

    tmp = CRC_TABLE[crc & 0xf]
    crc = (crc >> 4) & 0x0fff
    crc = crc ^ tmp ^ CRC_TABLE[(byte >> 4) & 0xf]
  }
  return crc
}

export function appendCrc(file: Buffer): Buffer {
  const crc = Buffer.alloc(2)
  crc.writeUInt16LE(computeCrc(file), 0)
  return Buffer.concat([file, crc])
}

// ---- message builders (global message numbers per the Garmin FIT SDK) ----

// manufacturer 118 = Waterrower, product 1 = S4 (as in the Python original)
export function fileIdMessage(
  timeCreated: number,
  type = 4,
  manufacturer = 118,
  product = 1,
  serial = 1234567891
): Buffer {
  return buildMessage(0, [
    [0, 'enum', type],
    [1, 'uint16', manufacturer],
    [2, 'uint16', product],
    [3, 'uint32z', serial],
    [4, 'uint32', timeCreated],
  ])
}

export function eventMessage(
  timestamp: number,
  event: number,
  eventType: number,
  timerTrigger: number
): Buffer {
  return buildMessage(21, [
    [253, 'uint32', timestamp],
    [0, 'enum', event],
    [1, 'enum', eventType],
    [3, 'enum', timerTrigger],
  ])
}

// gender, age, height (cm), weight (kg x 10), resting hr, max hr
export function userProfileMessage(
  attr: [number, number, number, number, number, number] = [
    1,
    30,
    170,
    700,
    60,
    200,
  ]
): Buffer {
  return buildMessage(3, [
    [1, 'enum', attr[0]],
    [2, 'uint8', attr[1]],
    [3, 'uint8', attr[2]],
    [4, 'uint16', attr[3]],
    [8, 'uint8', attr[4]],
    [11, 'uint8', attr[5]],
  ])
}

// FIT sport message. Values from the FIT profile, e.g. sport (4) =
// fitness_equipment, sub_sport (14) = indoor_rowing.
export function sportMessage(sport: number, subSport: number): Buffer {
  return buildMessage(12, [
    [0, 'enum', sport],
    [1, 'enum', subSport],
  ])
}

// Max heart rate per the Mayo Clinic formula: 208 - 0.7 * age
// https://www.mayoclinic.org/healthy-lifestyle/fitness/in-depth/exercise-intensity/art-20046887
export function zonesTargetMessage(age = 30): Buffer {
  if (age < 5 || age > 110) {
    throw new Error(`Age ${age} is out of range (must be between 5 and 110)`)
  }
  return buildMessage(7, [[1, 'uint8', Math.trunc(208 - 0.7 * age)]])
}

export interface FitRecord {
  timestamp: number
  positionLat: number
  positionLong: number
  heartRate: number
  cadence: number
  distance: number
  speed: number
  power: number
}

export function recordMessage(r: FitRecord): Buffer {
  return buildMessage(20, [
    [253, 'uint32', r.timestamp],
    [0, 'sint32', r.positionLat],
    [1, 'sint32', r.positionLong],
    [3, 'uint8', r.heartRate],
    [4, 'uint8', r.cadence],
    [5, 'uint32', r.distance],
    [6, 'uint16', r.speed],
    [7, 'uint16', r.power],
  ])
}

export interface FitLap {
  messageIndex: number
  timestamp: number
  startTime: number
  startPositionLat: number
  startPositionLong: number
  endPositionLat: number
  endPositionLong: number
  totalElapsedTime: number
  totalTimerTime: number
  totalDistance: number
  totalCalories: number
  avgSpeed: number
  maxSpeed: number
  avgHeartRate: number
  maxHeartRate: number
  avgCadence: number
  maxCadence: number
  avgPower: number
  maxPower: number
}

export function lapMessage(l: FitLap): Buffer {
  return buildMessage(19, [
    [253, 'uint32', l.timestamp],
    [2, 'uint32', l.startTime],
    [3, 'sint32', l.startPositionLat],
    [4, 'sint32', l.startPositionLong],
    [5, 'sint32', l.endPositionLat],
    [6, 'sint32', l.endPositionLong],
    [7, 'uint32', l.totalElapsedTime],
    [8, 'uint32', l.totalTimerTime],
    [9, 'uint32', l.totalDistance],
    [11, 'uint16', l.totalCalories],
    [13, 'uint16', l.avgSpeed],
    [14, 'uint16', l.maxSpeed],
    [15, 'uint8', l.avgHeartRate],
    [16, 'uint8', l.maxHeartRate],
    [17, 'uint8', l.avgCadence],
    [18, 'uint8', l.maxCadence],
    [19, 'uint16', l.avgPower],
    [20, 'uint16', l.maxPower],
    [254, 'uint16', l.messageIndex],
  ])
}

// Seconds between 1970-01-01 and the FIT epoch 1989-12-31 (UTC)
export const FIT_EPOCH_OFFSET = 631065600

export interface FitSession {
  timestamp: number
  startTime: number
  startPositionLat: number
  startPositionLong: number
  sport: number
  subSport: number
  totalElapsedTime: number
  totalTimerTime: number
  totalDistance: number
  totalCalories: number
  avgSpeed: number
  maxSpeed: number
  avgHeartRate: number
  maxHeartRate: number
  avgCadence: number
  maxCadence: number
  avgPower: number
  maxPower: number
  numLaps: number
  totalWork: number
  minHeartRate: number
  strokeCount: number
}

export function sessionMessage(s: FitSession): Buffer {
  return buildMessage(18, [
    [253, 'uint32', s.timestamp],
    [2, 'uint32', s.startTime],
    [3, 'sint32', s.startPositionLat],
    [4, 'sint32', s.startPositionLong],
    [5, 'enum', s.sport],
    [6, 'enum', s.subSport],
    [7, 'uint32', s.totalElapsedTime],
    [8, 'uint32', s.totalTimerTime],
    [9, 'uint32', s.totalDistance],
    [11, 'uint16', s.totalCalories],
    [14, 'uint16', s.avgSpeed],
    [15, 'uint16', s.maxSpeed],
    [16, 'uint8', s.avgHeartRate],
    [17, 'uint8', s.maxHeartRate],
    [18, 'uint8', s.avgCadence],
    [19, 'uint8', s.maxCadence],
    [20, 'uint16', s.avgPower],
    [21, 'uint16', s.maxPower],
    [25, 'uint16', 0], // first_lap_index
    [26, 'uint16', s.numLaps],
    [48, 'uint32', s.totalWork],
    [64, 'uint8', s.minHeartRate],
    [10, 'uint32', s.strokeCount],
  ])
}

export function activityMessage(
  timestamp: number,
  localTimestamp: number,
  totalTimerTime: number,
  numSessions = 1
): Buffer {
  return buildMessage(34, [
    [253, 'uint32', timestamp],
    [5, 'uint32', localTimestamp],
    [0, 'uint32', totalTimerTime],
    [1, 'uint16', numSessions],
  ])
}
