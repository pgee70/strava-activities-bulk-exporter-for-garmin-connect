// Minimal FIT binary reader that extracts the session start_time
// (global message 18, field 2), returned as Unix epoch seconds.
// FIT timestamps are seconds since 1989-12-31T00:00:00Z.

import fs from 'fs'

const FIT_EPOCH_OFFSET = 631065600 // seconds between Unix epoch and FIT epoch
const SESSION_MSG = 18
const START_TIME_FIELD = 2

interface FieldDef {
  num: number
  size: number
}

interface MsgDef {
  globalMsgNum: number
  littleEndian: boolean
  fields: FieldDef[]
  totalSize: number
}

// Returns the session start time as Unix seconds, or null if the file
// cannot be parsed or has no session message.
export function readFitStartTime(filePath: string): number | null {
  let buf: Buffer
  try {
    buf = fs.readFileSync(filePath)
  } catch {
    return null
  }

  if (buf.length < 12) return null
  const headerSize = buf[0]
  if (buf.toString('ascii', 8, 12) !== '.FIT') return null
  const dataSize = buf.readUInt32LE(4)
  const dataEnd = Math.min(headerSize + dataSize, buf.length)

  const defs: (MsgDef | undefined)[] = new Array(16)
  let pos = headerSize

  while (pos < dataEnd) {
    const header = buf[pos++]

    if (header & 0x40) {
      // definition message
      const localType = header & 0x0f
      const hasDevData = (header & 0x20) !== 0
      pos++ // reserved
      const littleEndian = buf[pos++] === 0
      const readU16 = littleEndian ? buf.readUInt16LE : buf.readUInt16BE
      const globalMsgNum = readU16.call(buf, pos)
      pos += 2
      const numFields = buf[pos++]
      const fields: FieldDef[] = []
      let totalSize = 0
      for (let i = 0; i < numFields; i++) {
        const num = buf[pos]
        const size = buf[pos + 1]
        pos += 3 // field num, size, base type
        fields.push({ num, size })
        totalSize += size
      }
      if (hasDevData) {
        const numDevFields = buf[pos++]
        for (let i = 0; i < numDevFields; i++) {
          const size = buf[pos + 1]
          pos += 3
          totalSize += size
        }
      }
      defs[localType] = { globalMsgNum, littleEndian, fields, totalSize }
      continue
    }

    // data message (normal or compressed-timestamp header)
    const localType = header & 0x80 ? (header >> 5) & 0x03 : header & 0x0f
    const def = defs[localType]
    if (!def) return null // data before definition — malformed

    if (def.globalMsgNum === SESSION_MSG) {
      let offset = pos
      for (const field of def.fields) {
        if (field.num === START_TIME_FIELD && field.size >= 4) {
          const fitTime = def.littleEndian
            ? buf.readUInt32LE(offset)
            : buf.readUInt32BE(offset)
          return fitTime + FIT_EPOCH_OFFSET
        }
        offset += field.size
      }
    }

    pos += def.totalSize
  }

  return null
}
