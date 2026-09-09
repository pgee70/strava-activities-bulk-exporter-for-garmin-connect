// Ported from mywhoosh2garmin/garmin/tokens.go

import fs from 'fs'
import path from 'path'

// OAuth1Token represents the OAuth1 credentials obtained from Garmin SSO.
// The OAuth1 token typically lasts ~1 year.
export interface OAuth1Token {
  oauth_token: string
  oauth_token_secret: string
  mfa_token?: string
  mfa_expiration_timestamp?: string
  domain?: string
}

// OAuth2Token represents the short-lived token used for API access.
export interface OAuth2Token {
  scope: string
  jti: string
  token_type: string
  access_token: string
  refresh_token: string
  expires_in: number
  expires_at: number
  refresh_token_expires_in: number
  refresh_token_expires_at: number
}

export function oauth2Expired(t: OAuth2Token): boolean {
  return t.expires_at < Math.floor(Date.now() / 1000)
}

export function oauth2Bearer(t: OAuth2Token): string {
  return `Bearer ${t.access_token}`
}

// Saves OAuth1 and/or OAuth2 tokens to the given directory.
export function saveTokens(
  dir: string,
  oauth1: OAuth1Token | null,
  oauth2: OAuth2Token | null
): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (oauth1) {
    fs.writeFileSync(
      path.join(dir, 'oauth1_token.json'),
      JSON.stringify(oauth1, null, 4),
      { mode: 0o600 }
    )
  }
  if (oauth2) {
    fs.writeFileSync(
      path.join(dir, 'oauth2_token.json'),
      JSON.stringify(oauth2, null, 4),
      { mode: 0o600 }
    )
  }
}

// Loads OAuth1 and OAuth2 tokens from the given directory.
// Throws if either file is missing or unparseable.
export function loadTokens(dir: string): {
  oauth1: OAuth1Token
  oauth2: OAuth2Token
} {
  const oauth1: OAuth1Token = JSON.parse(
    fs.readFileSync(path.join(dir, 'oauth1_token.json'), 'utf8')
  )
  const oauth2: OAuth2Token = JSON.parse(
    fs.readFileSync(path.join(dir, 'oauth2_token.json'), 'utf8')
  )
  return { oauth1, oauth2 }
}
