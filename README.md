# Strava indoor rowing bulk exporter for Garmin Connect

**[⬇ Download the app from the Releases page](https://github.com/pgee70/strava-activities-bulk-exporter-for-garmin-connect/releases)**

The app is unsigned, so macOS may report it as *"damaged and can't be opened"* after downloading — this is Gatekeeper's quarantine, not actual damage. After copying the app to Applications, run:

```bash
xattr -dr com.apple.quarantine "/Applications/Strava Garmin Exporter.app"
```

Then open it normally (or allow it under System Settings → Privacy & Security). On Windows, click **More info → Run anyway** on the SmartScreen prompt.

## What is this?

This tool exports all your **indoor rowing** activities from Strava into FIT files, which can then be uploaded into your Garmin Connect account.

Strava's regular TCX exports import into Garmin Connect with the activity type "Other". This tool instead downloads each activity's original TCX file via Strava's "Export Original" endpoint and converts it into a FIT file with the correct sport type, so activities import into Garmin Connect as that sport. The sport type defaults to indoor rowing and can be changed via the `SPORT_TYPE` setting (see [Parameters](#parameters)).

## Why?

Importing your training activities from Garmin to Strava is easy, but not the other way around. According to [Garmin's support site](https://support.garmin.com/en-AU/?faq=Ht3ZP52Kju075uKvqTqu99),

> For a GPX file to successfully upload to Garmin Connect, the file must include time information. If you are exporting activities from Strava with the intent of importing them to Garmin Connect, you will need to export the activities as single activities rather than a bulk export.

I had hundreds of indoor rowing training activities in Strava, and didn't want to export them one by one. So I wrote this tool to export all my Strava rowing activities into files that's compatible with Garmin Connect.

## How does it work ?

This tool first lancuhes a pupputeer.js chromium instance, which it uses to allow you to interactivtely authenticate with the real Strava website. Once logged in, it'll save your cookies into a separate file (`cookie.txt`) in order to authenticate further API requests.

It then runs a second command against the Strava API to get the ids of all your activities of the selected sport type (the `get-activity-ids` command filters by the `sport_type` search parameter, `Rowing` by default — see `Library/SportTypes.ts`). The third command downloads the original TCX file for each activity via Strava's "Export Original" endpoint, and converts it into a FIT file named `<activity name>-<activity id>.fit` in `data/files`. Activities whose id already has a file are skipped without being downloaded again. Activities that fail to export (download timeout, conversion failure, or unsupported file type) are recorded in `data/bad-ids.txt` and are skipped on subsequent runs; remove an id from that file to retry it.

The `garmin-login` command performs the Garmin SSO flow (including MFA: it prompts for the 6-digit code Garmin emails you) and caches OAuth tokens in `data/garmin/`. The OAuth1 token lasts about a year; the short-lived OAuth2 token is refreshed automatically. `push-to-garmin` resumes that session (logging in fresh if needed) and uploads every `.fit` file in `data/files`; uploaded file names are tracked in `data/garmin-uploaded.txt` so re-runs only push new files, and duplicates reported by Garmin are handled gracefully. Before uploading, it fetches your existing Garmin activity list and matches local FIT files by their session start time, so activities that are already on Garmin Connect are never attempted again.

## Desktop App (Electron)

The same pipeline is available as a cross-platform desktop app (macOS, Windows, Linux). It drives Electron's own Chromium for the Strava login/export steps, so no separate browser download is needed.

```bash
# Run the app in development
npm run app

# Build installers into release/ (macOS dmg/zip, Windows nsis, Linux AppImage)
npm run dist
```

A GitHub Actions workflow (`.github/workflows/build.yml`) builds the unsigned installers for macOS (`.dmg`), Windows (NSIS) and Linux (AppImage) on a build matrix. It runs on every push to `main` (installers available as workflow artifacts) and on version tags (`git tag v0.10.0 && git push --tags`), which additionally attaches the installers to the tag's GitHub Release.

The app has buttons for each pipeline step, a live log, and a Settings panel (sport type, Garmin credentials, age/weight/VO2max, timezone, fallback coordinates). MFA codes and missing credentials are prompted in-app. Data (cookies, ids, FIT files, Garmin tokens) is stored in `data/` when run from this repo, and in the per-user application data directory when running a packaged build. The CLI commands below remain fully supported.

## Usage

```bash
# 1. Clone the repo
git clone git@github.com:pgee70/strava-activities-bulk-exporter-for-garmin-connect.git

# 2. Install dependencies
npm install

# 3. Configure fallback GPS coordinates (optional)
cp sample.env .env  # then edit .env with coordinates near where you train

# 4. Build
npm run build

# 5. Login
npm run login

# 6. Get ids for all activities
npm run get-activity-ids

# 7. Download and convert all activities to FIT files
npm run export-activities

# 8. Login to Garmin Connect (prompts for the MFA email code if enabled)
npm run garmin-login

# 9. Upload all FIT files to Garmin Connect
npm run push-to-garmin
```

## Parameters

The following values can be tuned in the source (then run `npm run build`):

| Parameter | File | Default | Description |
|---|---|---|---|
| `waitRandomly(min, max)` in `get-activity-ids` | `index.ts` | `200, 2000` | Random delay (ms) between Strava API page requests |
| `waitRandomly(min, max)` in `export-activities` | `index.ts` | `1000, 5000` | Random delay (ms) before downloading each activity |
| `headless` | `index.ts` | `true` | Set to `false` to watch the browser and debug issues |
| `AGE`, `WEIGHT_KG`, `VO2MAX` | `.env` (see `sample.env`) | `56`, `86`, `44` | Your age, weight (kg) and VO2max, used by the calorie formula embedded in the generated FIT files. Age also sets the max heart rate (`208 - 0.7 * age`, Mayo Clinic formula) in the zones_target message |
| `DEFAULT_LATITUDE`, `DEFAULT_LONGITUDE` | `.env` (see `sample.env`) | unset | Fallback GPS coordinates (decimal degrees) used only when a TCX file has no position data at all (indoor activities). Real GPS trackpoints are always preserved, and gaps (GPS dropouts) inherit the nearest recorded position. Without coordinates Garmin Connect geolocates the activity to 0,0 and displays its time in GMT. The `.env` file is gitignored, so your coordinates stay private |
| `TIMEZONE` | `.env` (see `sample.env`) | `Australia/Hobart` | Your IANA timezone (e.g. `Australia/Sydney`), used to set the FIT activity's local timestamp so Garmin Connect displays the activity in local time rather than GMT |
| `LAP_DISTANCE_METERS` | `Library/Fit/TcxParser.ts` | `500` | Lap length (m) the FIT records are split into |
| `SPORT_TYPE` | `.env` / app Settings | `Rowing` | Strava sport type to export. Used both to filter Strava activities (the `sport_type` search parameter) and as the sport recorded in the generated FIT files. One of the [supported Strava sport types](https://support.strava.com/en-us/articles/15402005-supported-sport-types-on-strava), mapped to FIT sport ids in `Library/SportTypes.ts`; in the app this is a combo select box |
| user profile (gender, age, height, weight, resting/max hr) | `Library/Fit/FitWriter.ts` | `1, 30, 170, 700, 60, 200` | Defaults for the FIT user_profile message |

You can then bulk upload these fit files into your Garmin Connect account via their web UI.

![Import to Garmin Connect](./import-screen.png)

## Is this against Strava's Terms of Service?

I don't know, and I don't think so.

## Detection evasion

I feel like most companies have some kind of detection for web scrapping. Therefore this tool adds a random delay between 1 - 5 seconds before sending most requests.

## Known issues

This tool is developed/tested on macOS. And it doesn't work on Windows Subsystem for Linux (pupputeer doesn't work well on WSL). I haven't tested it on other platforms yet.

If you fetch a lot of activities in one run (roughly 500+ requests), Strava may return HTTP 429 (Too Many Requests). If that happens, wait and retry later, and/or increase the request delay settings in `index.ts`.

I put together this tool really quickly, and most of the code is pulled from a different project I'm building. Therefore it includes some unneccessary files. Let me know if you have any questions at `dev@zean.be`.
