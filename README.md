# Strava indoor rowing bulk exporter for Garmin Connect

## What is this?

This tool exports all your **indoor rowing** activities from Strava into FIT files, which can then be uploaded into your Garmin Connect account.

Strava's regular TCX exports import into Garmin Connect with the activity type "Other". This tool instead downloads each activity's original TCX file via Strava's "Export Original" endpoint and converts it into a FIT file with the sport type set to indoor rowing, so activities import into Garmin Connect as indoor rowing.

## Why?

Importing your training activities from Garmin to Strava is easy, but not the other way around. According to [Garmin's support site](https://support.garmin.com/en-AU/?faq=Ht3ZP52Kju075uKvqTqu99),

> For a GPX file to successfully upload to Garmin Connect, the file must include time information. If you are exporting activities from Strava with the intent of importing them to Garmin Connect, you will need to export the activities as single activities rather than a bulk export.

I had hundreds of indoor rowing training activities in Strava, and didn't want to export them one by one. So I wrote this tool to export all my Strava rowing activities into files that's compatible with Garmin Connect.

## How does it work ?

This tool first lancuhes a pupputeer.js chromium instance, which it uses to allow you to interactivtely authenticate with the real Strava website. Once logged in, it'll save your cookies into a separate file (`cookie.txt`) in order to authenticate further API requests.

It then runs a second command against the Strava API to get the ids of all your rowing activties (the `get-activity-ids` command filters by `sport_type=Rowing` in `index.ts`). The third command downloads the original TCX file for each activity via Strava's "Export Original" endpoint, and converts it into a FIT file named `<activity name>-<activity id>.fit` in `data/files`. Activities whose id already has a file are skipped without being downloaded again. Activities that fail to export (download timeout, conversion failure, or unsupported file type) are recorded in `data/bad-ids.txt` and are skipped on subsequent runs; remove an id from that file to retry it.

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
```

## Parameters

The following values can be tuned in the source (then run `npm run build`):

| Parameter | File | Default | Description |
|---|---|---|---|
| `waitRandomly(min, max)` in `get-activity-ids` | `index.ts` | `200, 2000` | Random delay (ms) between Strava API page requests |
| `waitRandomly(min, max)` in `export-activities` | `index.ts` | `1000, 5000` | Random delay (ms) before downloading each activity |
| `headless` | `index.ts` | `true` | Set to `false` to watch the browser and debug issues |
| `AGE`, `WEIGHT_KG`, `VO2MAX` | `.env` (see `sample.env`) | `56`, `86`, `44` | Your age, weight (kg) and VO2max, used by the calorie formula embedded in the generated FIT files. Age also sets the max heart rate (`208 - 0.7 * age`, Mayo Clinic formula) in the zones_target message |
| `DEFAULT_LATITUDE`, `DEFAULT_LONGITUDE` | `.env` (see `sample.env`) | unset | Fallback GPS coordinates (decimal degrees) used when a TCX file has no position data (indoor activities). Without coordinates Garmin Connect geolocates the activity to 0,0 and displays its time in GMT. The `.env` file is gitignored, so your coordinates stay private |
| `TIMEZONE` | `.env` (see `sample.env`) | `Australia/Hobart` | Your IANA timezone (e.g. `Australia/Sydney`), used to set the FIT activity's local timestamp so Garmin Connect displays the activity in local time rather than GMT |
| `LAP_DISTANCE_METERS` | `Library/Fit/TcxParser.ts` | `500` | Lap length (m) the FIT records are split into |
| sport / sub_sport | `Library/Fit/FitWriter.ts` | `4` / `14` | FIT sport ids: fitness_equipment / indoor_rowing |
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
