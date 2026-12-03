import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const openMeteoForecastUrl = 'https://api.open-meteo.com/v1/forecast'
const hourMs = 3_600_000
const forecastFreshnessMs = 600_000
const minimumRainMm = 0.1
const weatherField = 'weather.rain_soon'
const sourceTokenPattern = /^kairos-src-[A-Za-z0-9_-]{43}$/u

function locationCoordinate(value, limit) {
  if (!Number.isFinite(value) || Math.abs(value) > limit) throw new Error('Invalid city coordinates')
  return value.toFixed(1)
}

function dateFromMs(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000 - 2 * hourMs) {
    throw new Error('Invalid weather observation time')
  }
  return new Date(value)
}

async function boundedJson(response, limit) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Invalid response size')
  }
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new Error('Invalid response size')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

export function parseOpenMeteoRainForecast(payload, observedAtMs) {
  const observedAt = dateFromMs(observedAtMs).toISOString()
  const { time, rain, showers } = payload?.hourly ?? {}
  const units = payload?.hourly_units
  if (payload?.utc_offset_seconds !== 0 || units?.time !== 'unixtime' || units.rain !== 'mm' || units.showers !== 'mm'
    || !Array.isArray(time) || !Array.isArray(rain) || !Array.isArray(showers)
    || time.length < 1 || time.length > 32 || rain.length !== time.length || showers.length !== time.length
    || time.some((value, index) => !Number.isSafeInteger(value) || value <= 0 || value % 3600 !== 0
      || (index > 0 && value !== time[index - 1] + 3600))) {
    throw new Error('Invalid Open-Meteo hourly forecast')
  }

  // The provider labels accumulations by their end time. A bucket already in progress
  // cannot establish how much of its forecast rain is still ahead.
  const startMs = Math.ceil(observedAtMs / hourMs) * hourMs
  const endMs = startMs + hourMs
  const index = time.indexOf(endMs / 1000)
  if (index === -1 || rain[index] === null || showers[index] === null) return
  if (!Number.isFinite(rain[index]) || rain[index] < 0 || !Number.isFinite(showers[index]) || showers[index] < 0) {
    throw new Error('Invalid Open-Meteo rain amount')
  }
  const rainMm = rain[index] + showers[index]
  if (!Number.isFinite(rainMm)) throw new Error('Invalid Open-Meteo rain amount')
  return {
    observedAt,
    forecastFrom: new Date(startMs).toISOString(),
    forecastTo: new Date(endMs).toISOString(),
    rainMm,
  }
}

/** Read the first whole future UTC hour of liquid precipitation for a city-sized grid. */
export async function readOpenMeteoRainForecast({
  latitude, longitude, fetchImpl = fetch, clock = Date.now,
}) {
  const url = new URL(openMeteoForecastUrl)
  url.search = new URLSearchParams({
    latitude: locationCoordinate(latitude, 90),
    longitude: locationCoordinate(longitude, 180),
    hourly: 'rain,showers',
    precipitation_unit: 'mm',
    forecast_hours: '4',
    timeformat: 'unixtime',
    timezone: 'GMT',
  })
  let payload
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' }, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('Invalid response')
    }
    payload = await boundedJson(response, 32 * 1024)
  } catch {
    throw new Error('Open-Meteo forecast request failed')
  }
  return parseOpenMeteoRainForecast(payload, clock())
}

function connectorEvidenceUrl(baseUrl) {
  let base
  try { base = new URL(baseUrl) } catch { throw new Error('Invalid Kairos connector URL') }
  const loopbackHttp = base.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  if ((!loopbackHttp && base.protocol !== 'https:') || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Kairos connector URL must be an HTTPS or loopback HTTP origin')
  }
  return new URL('/kairos/api/memory-v2/connector-evidence', base)
}

/** Submit one short-lived, attributed forecast through an approved connector credential. */
export function createRoomRealtimeWeather({
  baseUrl, sourceToken, latitude, longitude, fetchImpl = fetch, clock = Date.now,
}) {
  const endpoint = connectorEvidenceUrl(baseUrl)
  if (typeof sourceToken !== 'string' || !sourceTokenPattern.test(sourceToken)) {
    throw new Error('Invalid Kairos weather source credential')
  }
  const location = [locationCoordinate(latitude, 90), locationCoordinate(longitude, 180)]

  return {
    async sample() {
      // Order observations by when acquisition began. A late failure must not
      // supersede a forecast acquired by a newer sample.
      const capturedAt = clock()
      const capturedFrom = dateFromMs(capturedAt).toISOString()
      let forecast
      try {
        forecast = await readOpenMeteoRainForecast({ latitude, longitude, fetchImpl, clock: () => capturedAt })
      } catch {
        // A failed fetch or invalid provider data means the current field is unknown.
      }

      // A new observation of the same forecast can restore a field after an outage.
      const revision = createHash('sha256').update(JSON.stringify([
        location, capturedAt, forecast?.forecastFrom, forecast?.forecastTo, forecast?.rainMm,
      ])).digest('hex')
      const freshnessEnd = capturedAt + forecastFreshnessMs
      const validUntil = forecast ? Math.min(Date.parse(forecast.forecastTo), freshnessEnd) : freshnessEnd
      const event = {
        externalId: 'open-meteo-rain:' + revision,
        capturedFrom,
        validUntil: new Date(validUntil).toISOString(),
        facts: forecast ? [{ key: weatherField, value: true, truth: forecast.rainMm >= minimumRainMm }] : [],
        ...(!forecast && { unknownKeys: [weatherField] }),
      }

      let response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST', redirect: 'error',
          headers: {
            accept: 'application/json', 'content-type': 'application/json', 'x-kairos-source-token': sourceToken,
          },
          body: JSON.stringify(event),
          signal: AbortSignal.timeout(8_000),
        })
      } catch {
        throw new Error('Kairos weather submission failed')
      }
      if (response.status !== 202) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Kairos weather submission returned HTTP ${response.status}`)
      }
      let receipt
      try { receipt = await boundedJson(response, 1024) } catch { throw new Error('Invalid Kairos weather receipt') }
      if (!['recorded', 'duplicate', 'ignored'].includes(receipt?.status)) throw new Error('Invalid Kairos weather receipt')
      return forecast ? { status: receipt.status } : { status: 'unavailable', receiptStatus: receipt.status }
    },
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'base-url': { type: 'string' },
    latitude: { type: 'string' },
    longitude: { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('Set KAIROS_WEATHER_SOURCE_TOKEN to the approved weather-only credential.')
    console.log('node scripts/room-realtime-weather.mjs --base-url <Kairos-origin> --latitude <city-latitude> --longitude <city-longitude>')
    return
  }
  const coordinate = /^-?\d{1,3}(?:\.\d+)?$/u
  if (!coordinate.test(values.latitude ?? '') || !coordinate.test(values.longitude ?? '')) {
    throw new Error('Specify public city coordinates with --latitude and --longitude')
  }
  const source = createRoomRealtimeWeather({
    baseUrl: values['base-url'], sourceToken: process.env.KAIROS_WEATHER_SOURCE_TOKEN,
    latitude: Number(values.latitude), longitude: Number(values.longitude),
  })
  console.log(JSON.stringify(await source.sample()))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
