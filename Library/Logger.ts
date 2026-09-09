// Console logger with ANSI colors and UTF-8 icons.
// turquoise = info, green = success, yellow/brown = warning, red = error.
//
// The output sink can be replaced (e.g. by the Electron main process) to
// stream log lines somewhere other than the console.

import { format } from 'util'

const RESET = '\x1b[0m'
const TURQUOISE = '\x1b[96m' // bright cyan
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m' // rendered as brown in classic terminal palettes
const RED = '\x1b[31m'

export type LogLevel = 'info' | 'fetch' | 'success' | 'warn' | 'error'
export type LogSink = (level: LogLevel, message: string) => void

const icons: Record<LogLevel, string> = {
  info: 'ℹ',
  fetch: '🌐',
  success: '✔',
  warn: '⚠',
  error: '✖',
}

const colors: Record<LogLevel, string> = {
  info: TURQUOISE,
  fetch: TURQUOISE,
  success: GREEN,
  warn: YELLOW,
  error: RED,
}

const consoleSink: LogSink = (level, message) =>
  console.log(`${colors[level]}${icons[level]} ${message}${RESET}`)

let sink: LogSink = consoleSink

// Replaces where log lines go. Call with no argument to restore the console.
export function setLogSink(custom?: LogSink) {
  sink = custom ?? consoleSink
}

function emit(level: LogLevel, args: any[]) {
  sink(level, format(...args))
}

export const log = {
  info: (...args: any[]) => emit('info', args),
  fetch: (...args: any[]) => emit('fetch', args),
  success: (...args: any[]) => emit('success', args),
  warn: (...args: any[]) => emit('warn', args),
  error: (...args: any[]) => emit('error', args),
}
