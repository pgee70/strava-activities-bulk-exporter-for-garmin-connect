// Ported from mywhoosh2garmin/garmin/sso.go

import crypto from 'crypto'
import fetch, { Response } from 'node-fetch'
import OAuth from 'oauth-1.0a'
import { CookieJar } from 'tough-cookie'
import { OAuth1Token, OAuth2Token } from './tokens'

const oauthConsumerURL = 'https://thegarth.s3.amazonaws.com/oauth_consumer.json'
const ssoUserAgent = 'com.garmin.android.apps.connectmobile'

const csrfRe = /name="_csrf"\s+value="(.+?)"/
const titleRe = /<title>(.+?)<\/title>/
const ticketRe = /embed\?ticket=([^"]+)"/

interface OAuthConsumer {
  consumer_key: string
  consumer_secret: string
}

export type MfaCodeProvider = (message: string) => Promise<string>

// ssoSession tracks cookies and the last response URL (for Referer headers)
// across the multi-step Garmin SSO flow.
class SsoSession {
  private jar = new CookieJar()
  private lastUrl = ''

  private async request(
    method: 'GET' | 'POST',
    reqUrl: string,
    form: URLSearchParams | null,
    useReferer: boolean
  ): Promise<string> {
    const headers: Record<string, string> = {
      'User-Agent': ssoUserAgent,
    }
    const cookie = this.jar.getCookieStringSync(reqUrl)
    if (cookie) headers['Cookie'] = cookie
    if (useReferer && this.lastUrl) headers['Referer'] = this.lastUrl
    if (form)
      headers['Content-Type'] = 'application/x-www-form-urlencoded'

    const resp: Response = await fetch(reqUrl, {
      method,
      headers,
      body: form ? form.toString() : undefined,
      redirect: 'follow',
    })

    // persist any cookies set along the way
    const setCookies = resp.headers.raw()['set-cookie'] || []
    for (const c of setCookies) {
      this.jar.setCookieSync(c, resp.url || reqUrl)
    }
    this.lastUrl = resp.url || reqUrl

    const body = await resp.text()
    if (resp.status >= 400) {
      throw new Error(`HTTP ${resp.status}: ${body.slice(0, 300)}`)
    }
    return body
  }

  get(reqUrl: string, useReferer: boolean): Promise<string> {
    return this.request('GET', reqUrl, null, useReferer)
  }

  post(reqUrl: string, form: URLSearchParams, useReferer: boolean): Promise<string> {
    return this.request('POST', reqUrl, form, useReferer)
  }
}

// Performs the full Garmin SSO login flow and returns OAuth tokens.
export async function login(
  email: string,
  password: string,
  domain: string,
  mfaProvider?: MfaCodeProvider
): Promise<{ oauth1: OAuth1Token; oauth2: OAuth2Token }> {
  if (!domain) domain = 'garmin.com'

  // 1. Fetch OAuth consumer credentials from Garmin's S3 bucket
  const consumer = await fetchConsumer()

  // 2. Start SSO session with cookie jar
  const sess = new SsoSession()

  const ssoBase = `https://sso.${domain}`
  const ssoEmbed = `${ssoBase}/sso/embed`

  const embedParams = new URLSearchParams({
    id: 'gauth-widget',
    embedWidget: 'true',
    gauthHost: `${ssoBase}/sso`,
  })
  const signinParams = new URLSearchParams({
    id: 'gauth-widget',
    embedWidget: 'true',
    gauthHost: ssoEmbed,
    service: ssoEmbed,
    source: ssoEmbed,
    redirectAfterAccountLoginUrl: ssoEmbed,
    redirectAfterAccountCreationUrl: ssoEmbed,
  })

  // 3. GET /sso/embed — set cookies
  await sess.get(`${ssoEmbed}?${embedParams}`, false)

  // 4. GET /sso/signin — extract CSRF token
  let body = await sess.get(`${ssoBase}/sso/signin?${signinParams}`, true)

  const csrf = csrfRe.exec(body)
  if (!csrf) throw new Error('CSRF token not found in signin page')

  // 5. POST /sso/signin — submit credentials
  const formData = new URLSearchParams({
    username: email,
    password: password,
    embed: 'true',
    _csrf: csrf[1],
  })
  body = await sess.post(`${ssoBase}/sso/signin?${signinParams}`, formData, true)

  // 6. Check result title
  let titleMatch = titleRe.exec(body)
  if (!titleMatch)
    throw new Error('no title in response — login may have failed')

  let title = titleMatch[1]
  if (title.includes('MFA')) {
    if (!mfaProvider)
      throw new Error('MFA is required but no MFA code provider is configured')
    body = await completeMFA(sess, ssoBase, signinParams, mfaProvider)
    titleMatch = titleRe.exec(body)
    if (!titleMatch) throw new Error('no title after MFA confirmation')
    title = titleMatch[1]
  }
  if (title !== 'Success') {
    throw new Error(`login failed: ${JSON.stringify(title)} (check credentials)`)
  }

  // 7. Parse ticket from response
  const ticketMatch = ticketRe.exec(body)
  if (!ticketMatch) throw new Error('ticket not found in response')
  const ticket = ticketMatch[1]

  // 8. Get OAuth1 token via OAuth1-signed request
  const oauth1 = await getOAuth1Token(consumer, ticket, domain)

  // 9. Exchange OAuth1 for OAuth2
  const oauth2 = await exchangeOAuth2(consumer, oauth1, domain)

  return { oauth1, oauth2 }
}

async function completeMFA(
  sess: SsoSession,
  ssoBase: string,
  signinParams: URLSearchParams,
  provider: MfaCodeProvider
): Promise<string> {
  const raw = await provider(
    'Garmin sent a 6-digit code to your email. Enter it to continue.'
  )
  const code = raw.trim()
  if (!code) throw new Error('MFA code is empty')

  const formData = new URLSearchParams({
    'mfa-code': code,
    embed: 'true',
    fromPage: 'setupEnterMFA',
    rememberMe: 'on',
  })
  return sess.post(
    `${ssoBase}/sso/verifyMFA/loginEnterMfaCode?${signinParams}`,
    formData,
    true
  )
}

// Refreshes the OAuth2 token using an existing OAuth1 token.
export async function exchangeForOAuth2(
  oauth1Token: OAuth1Token
): Promise<OAuth2Token> {
  const consumer = await fetchConsumer()
  const domain = oauth1Token.domain || 'garmin.com'
  return exchangeOAuth2(consumer, oauth1Token, domain)
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function fetchConsumer(): Promise<OAuthConsumer> {
  const resp = await fetch(oauthConsumerURL)
  if (resp.status !== 200)
    throw new Error(`consumer fetch HTTP ${resp.status}`)
  return (await resp.json()) as OAuthConsumer
}

function oauth1Signer(consumer: OAuthConsumer): OAuth {
  return new OAuth({
    consumer: { key: consumer.consumer_key, secret: consumer.consumer_secret },
    signature_method: 'HMAC-SHA1',
    hash_function: (base, key) =>
      crypto.createHmac('sha1', key).update(base).digest('base64'),
  })
}

async function getOAuth1Token(
  consumer: OAuthConsumer,
  ticket: string,
  domain: string
): Promise<OAuth1Token> {
  const oauth = oauth1Signer(consumer)

  const apiBase = `https://connectapi.${domain}`
  const loginUrl = `https://sso.${domain}/sso/embed`
  const reqUrl = `${apiBase}/oauth-service/oauth/preauthorized?ticket=${encodeURIComponent(
    ticket
  )}&login-url=${encodeURIComponent(loginUrl)}&accepts-mfa-tokens=true`

  // signed with consumer only (empty token)
  const authHeader = oauth.toHeader(oauth.authorize({ url: reqUrl, method: 'GET' }))

  const resp = await fetch(reqUrl, {
    method: 'GET',
    headers: { 'User-Agent': ssoUserAgent, ...authHeader },
  })
  const body = await resp.text()
  if (resp.status !== 200) {
    throw new Error(`preauthorized HTTP ${resp.status}: ${body.slice(0, 300)}`)
  }

  const values = new URLSearchParams(body)
  return {
    oauth_token: values.get('oauth_token') || '',
    oauth_token_secret: values.get('oauth_token_secret') || '',
    mfa_token: values.get('mfa_token') || undefined,
    mfa_expiration_timestamp:
      values.get('mfa_expiration_timestamp') || undefined,
    domain,
  }
}

async function exchangeOAuth2(
  consumer: OAuthConsumer,
  oauth1Token: OAuth1Token,
  domain: string
): Promise<OAuth2Token> {
  const oauth = oauth1Signer(consumer)

  const apiBase = `https://connectapi.${domain}`
  const reqUrl = `${apiBase}/oauth-service/oauth/exchange/user/2.0`

  const bodyContent = oauth1Token.mfa_token
    ? `mfa_token=${encodeURIComponent(oauth1Token.mfa_token)}`
    : ''

  // signed with consumer + token; form body params must be included in the
  // signature (per OAuth 1.0), which is what the Go dghubble/oauth1 client
  // does transparently for urlencoded bodies
  const authHeader = oauth.toHeader(
    oauth.authorize(
      {
        url: reqUrl,
        method: 'POST',
        data: oauth1Token.mfa_token
          ? { mfa_token: oauth1Token.mfa_token }
          : undefined,
      },
      {
        key: oauth1Token.oauth_token,
        secret: oauth1Token.oauth_token_secret,
      }
    )
  )

  const resp = await fetch(reqUrl, {
    method: 'POST',
    headers: {
      'User-Agent': ssoUserAgent,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...authHeader,
    },
    body: bodyContent || undefined,
  })
  const respBody = await resp.text()
  if (resp.status !== 200) {
    throw new Error(`exchange HTTP ${resp.status}: ${respBody.slice(0, 300)}`)
  }

  const raw = JSON.parse(respBody)
  const now = Math.floor(Date.now() / 1000)
  return {
    scope: raw.scope,
    jti: raw.jti,
    token_type: raw.token_type,
    access_token: raw.access_token,
    refresh_token: raw.refresh_token,
    expires_in: raw.expires_in,
    expires_at: now + raw.expires_in,
    refresh_token_expires_in: raw.refresh_token_expires_in,
    refresh_token_expires_at: now + raw.refresh_token_expires_in,
  }
}
