// Console logger with ANSI colors and UTF-8 icons.
// turquoise = info, green = success, yellow/brown = warning, red = error.

import { format } from 'util'

const RESET = '\x1b[0m'
const TURQUOISE = '\x1b[96m' // bright cyan
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m' // rendered as brown in classic terminal palettes
const RED = '\x1b[31m'

function line(color: string, icon: string, args: any[]): string {
  return `${color}${icon} ${format(...args)}${RESET}`
}

export const log = {
  info: (...args: any[]) => console.log(line(TURQUOISE, 'ℹ', args)),
  fetch: (...args: any[]) => console.log(line(TURQUOISE, '🌐', args)),
  success: (...args: any[]) => console.log(line(GREEN, '✔', args)),
  warn: (...args: any[]) => console.log(line(YELLOW, '⚠', args)),
  error: (...args: any[]) => console.log(line(RED, '✖', args)),
}
