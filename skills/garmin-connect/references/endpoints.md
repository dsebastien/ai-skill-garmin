# Garmin Connect endpoints used by this skill

All endpoints are GET unless stated otherwise. Host: `connectapi.garmin.com`. Authentication: OAuth2 bearer via `Authorization: Bearer <access_token>`. The User-Agent `GCM-iOS-5.22.1.4` is required — desktop browser UAs are rejected on these endpoints.

Placeholders:
- `{name}` — the user's `displayName` (a UUID string, not the email)
- `{date}` — `YYYY-MM-DD`

## Identity

### `GET /userprofile-service/socialProfile`

Returns `{ displayName, fullName, id, profileId, ... }`. Called once after login to cache the displayName used by other endpoints.

## Daily

### `GET /usersummary-service/usersummary/daily/{name}?calendarDate={date}`

Daily totals. Key fields:

- `totalSteps`, `dailyStepGoal`
- `totalDistanceMeters`
- `totalKilocalories`, `activeKilocalories`, `bmrKilocalories`
- `floorsAscended` / `floorsAscendedInMeters`
- `moderateIntensityMinutes`, `vigorousIntensityMinutes`
- `restingHeartRate`, `minHeartRate`, `maxHeartRate`
- `averageStressLevel`, `maxStressLevel`, `stressDuration`
- `bodyBatteryChargedValue`, `bodyBatteryDrainedValue`, `bodyBatteryHighestValue`, `bodyBatteryLowestValue`
- `avgWakingRespirationValue`

## Sleep

### `GET /wellness-service/wellness/dailySleepData/{name}?date={date}&nonSleepBufferMinutes=60`

Sleep data for the night ending on `{date}`. Key fields:

- `dailySleepDTO.sleepTimeSeconds`
- `dailySleepDTO.deepSleepSeconds`, `lightSleepSeconds`, `remSleepSeconds`, `awakeSleepSeconds`
- `dailySleepDTO.sleepStartTimestampGMT`, `sleepEndTimestampGMT`
- `dailySleepDTO.sleepScores` (overall + per-stage breakdown with qualifier ratings)
- `hrvData` (intra-sleep HRV samples)
- `restingHeartRate`

## HRV

### `GET /hrv-service/hrv/{date}`

Heart-rate variability. Returns `null` (empty body) when no data for that date. Key fields:

- `hrvSummary.status` — one of `BALANCED`, `UNBALANCED`, `LOW`, `NONE`
- `hrvSummary.weeklyAvg`, `lastNightAvg`, `lastNight5MinHigh`
- `hrvSummary.baseline` (`lowUpper`, `balancedLow`, `balancedUpper`)

## Training readiness

### `GET /metrics-service/metrics/trainingreadiness/{date}`

Returns an array (usually length 1). The single element contains:

- `score` (0–100)
- `level` — `LOW`, `MODERATE`, `HIGH`
- Contributors: `sleepScore`, `recoveryTime`, `acuteLoad`, `stressHistory`, `hrvFactor`, `sleepHistoryFactor`

## Training status

### `GET /metrics-service/metrics/trainingstatus/aggregated/{date}`

Aggregated training status with VO2max, load balance, and trend. Key fields:

- `mostRecentVO2Max.generic.vo2MaxValue`
- `mostRecentTrainingStatus.latestTrainingStatusData[*].trainingStatus`
- `mostRecentTrainingLoadBalance.metricsTrainingLoadBalanceDTOMap[*].monthlyLoadAerobicLow/High/Anaerobic`

## Activities

### `GET /activitylist-service/activities/search/activities?startDate={from}&endDate={to}&limit={n}`

List of activities in a date range (inclusive). Each entry includes:

- `activityId`, `activityName`
- `activityType.typeKey` (e.g. `running`, `walking`, `strength_training`, `cycling`)
- `startTimeLocal`, `startTimeGMT`
- `duration`, `distance`, `elevationGain`, `calories`
- `averageHR`, `maxHR`, `averageSpeed`, `averageRunningCadenceInStepsPerMinute`
- Running-specific: `averagePaceInMinutesPerKilometer` (derived from `averageSpeed`)

Common `typeKey` values:

| Category | `typeKey` values |
|---|---|
| Running | `running`, `treadmill_running`, `trail_running`, `track_running`, `indoor_running` |
| Walking / hiking | `walking`, `hiking`, `casual_walking` |
| Cycling | `cycling`, `road_biking`, `mountain_biking`, `indoor_cycling`, `virtual_ride` |
| Strength / gym | `strength_training`, `fitness_equipment`, `indoor_cardio` |
| Swimming | `swimming`, `lap_swimming`, `open_water_swimming` |
| Mobility / recovery | `yoga`, `pilates`, `stretching` |

## Auth endpoints (sso.garmin.com)

Not API endpoints proper, but documented here for completeness. User-Agent for these must be the iPhone Safari UA (not `GCM-iOS-5.22.1.4`).

- `GET /mobile/sso/en/sign-in?clientId=GCM_ANDROID_DARK` — warms up session cookies.
- `POST /mobile/api/login?clientId=GCM_ANDROID_DARK&locale=en-US&service=https://mobile.integration.garmin.com/gcm/android` with JSON `{username, password, rememberMe, captchaToken}` — login. Response:
  - `responseStatus.type === "SUCCESSFUL"` → `serviceTicketId` in the body.
  - `responseStatus.type === "MFA_REQUIRED"` → `customerMfaInfo.mfaLastMethodUsed` is `email`, `sms`, or `authenticator`.
- `POST /mobile/api/mfa/verifyCode?...` with JSON `{mfaMethod, mfaVerificationCode, rememberMyBrowser, reconsentList, mfaSetup}` — completes MFA. Returns `serviceTicketId`.
- `GET /portal/sso/embed` — best-effort cookie pinning after ticket issuance. Skippable, but improves OAuth1 exchange success rate.
- `GET /oauth-service/oauth/preauthorized?ticket={t}&login-url=https://mobile.integration.garmin.com/gcm/android&accepts-mfa-tokens=true` (on connectapi) — exchanges the SSO ticket for an OAuth1 token. Signed with the shared consumer key/secret.
- `POST /oauth-service/oauth/exchange/user/2.0` (on connectapi) — exchanges the OAuth1 token for an OAuth2 bearer. First call must include `audience=GARMIN_CONNECT_MOBILE_ANDROID_DI` in the form body; subsequent refreshes must NOT.
