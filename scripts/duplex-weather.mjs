import { randomUUID } from 'node:crypto'

// WMO weather interpretation codes published at https://open-meteo.com/en/docs
const conditions = new Map([
  [0, '晴'], [1, '大致晴朗'], [2, '局部多云'], [3, '阴'], [45, '雾'], [48, '雾凇'],
  [51, '轻微毛毛雨'], [53, '毛毛雨'], [55, '密集毛毛雨'], [56, '轻微冻毛毛雨'], [57, '冻毛毛雨'],
  [61, '小雨'], [63, '中雨'], [65, '大雨'], [66, '小冻雨'], [67, '强冻雨'],
  [71, '小雪'], [73, '中雪'], [75, '大雪'], [77, '雪粒'],
  [80, '小阵雨'], [81, '中阵雨'], [82, '强阵雨'], [85, '小阵雪'], [86, '强阵雪'],
  [95, '雷暴'], [96, '雷暴伴小冰雹'], [99, '雷暴伴大冰雹'],
])

const ALIASES = new Map([
  ['纽约', 'New York'], ['伦敦', 'London'], ['东京', 'Tokyo'], ['大阪', 'Osaka'], ['京都', 'Kyoto'],
  ['首尔', 'Seoul'], ['新加坡', 'Singapore'], ['悉尼', 'Sydney'], ['墨尔本', 'Melbourne'],
  ['洛杉矶', 'Los Angeles'], ['旧金山', 'San Francisco'], ['西雅图', 'Seattle'], ['芝加哥', 'Chicago'],
  ['波士顿', 'Boston'], ['华盛顿', 'Washington'], ['多伦多', 'Toronto'], ['温哥华', 'Vancouver'],
  ['巴黎', 'Paris'], ['柏林', 'Berlin'], ['慕尼黑', 'Munich'], ['罗马', 'Rome'], ['米兰', 'Milan'],
  ['马德里', 'Madrid'], ['阿姆斯特丹', 'Amsterdam'], ['苏黎世', 'Zurich'], ['莫斯科', 'Moscow'],
  ['曼谷', 'Bangkok'], ['吉隆坡', 'Kuala Lumpur'], ['雅加达', 'Jakarta'], ['马尼拉', 'Manila'],
  ['迪拜', 'Dubai'], ['开罗', 'Cairo'], ['奥克兰', 'Auckland'],
  ['台北', 'Taipei'], ['高雄', 'Kaohsiung'], ['澳门', 'Macau'], ['香港', 'Hong Kong'],
])

const failure = error => ({ ok: false, error })
const units = { temperature: '°C', probability: '%', precipitation: 'mm', wind: 'km/h' }
const shortName = name => name?.trim().replace(/(?<=\p{Script=Han}{2})市$/u, '')
const cityScore = row => (row.population ?? 0)
  + (row.feature_code === 'PPLC' ? 500_000 : row.feature_code === 'PPLA' ? 100_000 : row.feature_code === 'PPLA2' ? 50_000 : 0)
function regionName(row) {
  return [...new Set([row.country, row.admin1, row.name].filter(Boolean))].join(' ')
}

// One geocoder cache per device. Forecasts and current conditions always come from the network.
export function createWeatherQuery({ fetcher = fetch, now = Date.now, timeoutMs = 6000 } = {}) {
  const locations = new Map()

  async function getJson(base, params, signal) {
    const url = new URL(base)
    url.search = new URLSearchParams(params)
    const response = await fetcher(url, { signal, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Weather provider unavailable')
    }
    return response.json()
  }

  async function locate(name, region, englishPlace, signal) {
    const explicitAlt = englishPlace?.trim() || undefined
    const key = JSON.stringify([name, region, explicitAlt])
    const cached = locations.get(key)
    if (cached && now() < cached.expires) return cached.value
    const filterCities = rows => rows.filter(row => row.name && row.timezone && row.feature_code?.startsWith('PPL')
      && Number.isFinite(row.latitude) && Number.isFinite(row.longitude)
      && (!region || regionName(row).includes(region) || row.country_code === region.toUpperCase()))
    const { results: primaryResults = [] } = await getJson('https://geocoding-api.open-meteo.com/v1/search', {
      name, count: '20', language: 'zh', format: 'json',
    }, signal)
    const primaryCities = filterCities(primaryResults)
    const hasMajor = list => list.some(r => (r.population ?? 0) >= 100_000 || ['PPLC', 'PPLA', 'PPLA2'].includes(r.feature_code))
    const mergeResults = (base, extra) => {
      const seen = new Set()
      return [...base, ...extra].filter(row => {
        const id = row.id ?? `${row.latitude},${row.longitude}`
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
    }
    let merged = primaryResults
    let cities = primaryCities
    if (!hasMajor(primaryCities) && /^[\p{Script=Han}]{2,4}$/u.test(name)) {
      const { results: cityResults = [] } = await getJson('https://geocoding-api.open-meteo.com/v1/search', {
        name: name + '市', count: '10', language: 'zh', format: 'json',
      }, signal)
      merged = mergeResults(merged, cityResults)
      cities = filterCities(merged)
    }
    const alt = explicitAlt || ALIASES.get(name)
    const hasStrong = cities.some(r => (r.population ?? 0) >= 1_000_000 || ['PPLC', 'PPLA'].includes(r.feature_code))
    const hasMajorCapital = cities.some(r => (r.population ?? 0) >= 1_000_000 && ['PPLC', 'PPLA'].includes(r.feature_code))
    const needsAlt = Boolean(alt && alt.toLowerCase() !== name.toLowerCase() && (!hasStrong || (explicitAlt && !hasMajorCapital)))
    if (needsAlt) {
      const { results: secondaryResults = [] } = await getJson('https://geocoding-api.open-meteo.com/v1/search', {
        name: alt, count: '10', language: 'zh', format: 'json',
      }, signal)
      merged = mergeResults(merged, secondaryResults)
      cities = filterCities(merged)
    }
    const sorted = [...cities].sort((a, b) => cityScore(b) - cityScore(a))
    const [first, other] = sorted
    if (!first) return undefined
    const ambiguous = other && (first.population ?? 0) < Math.max(1, other.population ?? 0) * 5
      && regionName(first) !== regionName(other) && !['PPLC', 'PPLA', 'PPLA2'].includes(first.feature_code)
    if (ambiguous) return { clarification: sorted.slice(0, 3).map(regionName) }
    if (locations.size >= 128) locations.delete(locations.keys().next().value)
    locations.set(key, { value: first, expires: now() + 24 * 3600_000 })
    return first
  }

  return async function weather({ place, region, englishPlace, timeRange = 'now', dayOffset = 0 }, parentSignal) {
    if (typeof place !== 'string' || !place.trim() || place.length > 80
      || (region !== undefined && (typeof region !== 'string' || region.length > 60))
      || (englishPlace !== undefined && (typeof englishPlace !== 'string' || englishPlace.length > 80))) {
      return failure('请先确认要查询的城市。')
    }
    if (!['now', 'daily'].includes(timeRange) || !Number.isInteger(dayOffset) || dayOffset < 0 || dayOffset > 7) {
      return failure('只支持当前天气与从今天起八天内的预报。')
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
    try {
      const location = await locate(shortName(place), region?.trim().replace(/[省市]$/, ''), englishPlace, signal)
      if (!location) return failure('城市无法定位，请确认城市或国家。')
      if (location.clarification) return failure('有重名地点，请确认' + location.clarification.join('、'))
      const current = timeRange === 'now' && dayOffset === 0
      const data = await getJson('https://api.open-meteo.com/v1/forecast', {
        latitude: String(location.latitude), longitude: String(location.longitude), timezone: location.timezone,
        ...(current ? { current: 'temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m' } : {
          daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max', forecast_days: String(dayOffset + 1),
        }),
      }, signal)
      signal.throwIfAborted()
      if (!Number.isFinite(data.latitude) || !Number.isFinite(data.longitude)
        || Math.abs(data.latitude - location.latitude) > 0.6 || Math.abs(data.longitude - location.longitude) > 0.6
        || !Number.isFinite(data.utc_offset_seconds)) return failure('位置或时区核验失败，无法确认天气。')
      const info = {
        ok: true, requestId: randomUUID(), source: 'Open-Meteo', place: regionName(location),
        timezone: location.timezone, units, retrievedAt: new Date(now()).toISOString(),
      }
      if (current) {
        const row = data.current
        const age = now() - (Date.parse(row?.time + 'Z') - data.utc_offset_seconds * 1000)
        if (!Number.isFinite(age) || age > 60 * 60_000 || age < -120_000) return failure('实时天气数据过期，请稍后重试。')
        if (data.current_units?.temperature_2m !== '°C' || !Number.isFinite(row.temperature_2m)
          || !conditions.has(row.weather_code)) return failure('实况数据不完整。')
        return { ...info, kind: '当前天气估计', time: row.time, temperature: row.temperature_2m,
          condition: conditions.get(row.weather_code), apparentTemperature: row.apparent_temperature,
          precipitation: row.precipitation, wind: row.wind_speed_10m }
      }
      const row = data.daily
      const date = new Intl.DateTimeFormat('sv-SE', { timeZone: location.timezone }).format(new Date(now()))
      const target = new Date(Date.parse(date + 'T00:00Z') + dayOffset * 86_400_000).toISOString().slice(0, 10)
      const index = row?.time?.indexOf(target)
      if (!(index >= 0) || !conditions.has(row.weather_code?.[index])
        || !Number.isFinite(row.temperature_2m_min?.[index]) || !Number.isFinite(row.temperature_2m_max?.[index])
        || data.daily_units?.temperature_2m_min !== '°C' || data.daily_units?.temperature_2m_max !== '°C') {
        return failure('指定日期无有效预报。')
      }
      return { ...info, kind: '预报', time: target, condition: conditions.get(row.weather_code[index]),
        min: row.temperature_2m_min[index], max: row.temperature_2m_max[index],
        precipitationProbability: row.precipitation_probability_max?.[index] }
    } catch {
      return failure(timeout.aborted ? '天气查询超时。' : '天气服务不可用。')
    }
  }
}
