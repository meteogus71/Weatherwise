const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const FEED_URL = 'https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-greece';
const CACHE_MS = 5 * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');

let cachedFeed = null;
let cachedAt = 0;
let lastGoodFeed = null;

const webcamCache = new Map();
const WEBCAM_CACHE_MS = 10 * 60 * 1000;

const weatherCache = new Map();
const weatherInflight = new Map();
const WEATHER_CACHE_MS = 30 * 60 * 1000;
const WEATHER_STALE_MAX_MS = 24 * 60 * 60 * 1000;
const WEATHER_DISK_CACHE_DIR = '/tmp/weatherwise-api-cache';

try {
  fs.mkdirSync(WEATHER_DISK_CACHE_DIR, { recursive: true });
} catch {}

function weatherDiskPath(cacheKey) {
  const hash = require('node:crypto')
    .createHash('sha256')
    .update(cacheKey)
    .digest('hex');

  return path.join(WEATHER_DISK_CACHE_DIR, `${hash}.json`);
}

async function readWeatherDiskCache(cacheKey) {
  try {
    const raw = await fs.promises.readFile(
      weatherDiskPath(cacheKey),
      'utf8'
    );

    const item = JSON.parse(raw);

    if (item && item.data && Number.isFinite(item.at)) {
      weatherCache.set(cacheKey, item);
      return item;
    }
  } catch {}

  return null;
}

async function writeWeatherDiskCache(cacheKey, item) {
  try {
    await fs.promises.writeFile(
      weatherDiskPath(cacheKey),
      JSON.stringify(item)
    );
  } catch (err) {
    console.warn(
      '[Weather cache] Could not persist cache:',
      err.message
    );
  }
}

async function cachedOpenMeteoJson(
  cacheKey,
  url,
  ttl = WEATHER_CACHE_MS
) {
  const now = Date.now();

  let hit = weatherCache.get(cacheKey);

  if (!hit) {
    hit = await readWeatherDiskCache(cacheKey);
  }

  if (hit && now - hit.at < ttl) {
    return { data: hit.data, cache: 'HIT' };
  }

  if (weatherInflight.has(cacheKey)) {
    const result = await weatherInflight.get(cacheKey);

    return {
      data: result.data || result,
      cache: 'COALESCED'
    };
  }

  const task = (async () => {
    try {
      const upstream = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'WeatherWise/1.0'
        },
        signal: AbortSignal.timeout(25000)
      });

      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 300);

        const err = new Error(
          `Open-Meteo HTTP ${upstream.status}: ${detail}`
        );

        err.status = upstream.status;
        throw err;
      }

      const data = await upstream.json();

      if (data && data.error) {
        throw new Error(
          data.reason || 'Open-Meteo API error'
        );
      }

      const item = {
        data,
        at: Date.now()
      };

      weatherCache.set(cacheKey, item);

      await writeWeatherDiskCache(cacheKey, item);

      return {
        data,
        cache: 'MISS'
      };

    } catch (err) {
      if (hit && now - hit.at <= WEATHER_STALE_MAX_MS) {
        console.warn(
          `[Weather cache] Serving stale data after upstream error: ${err.message}`
        );

        return {
          data: hit.data,
          cache: 'STALE',
          staleReason: err.message
        };
      }

      throw err;
    }
  })();

  weatherInflight.set(cacheKey, task);

  try {
    return await task;
  } finally {
    weatherInflight.delete(cacheKey);
  }
}

function safeForecastQuery(url) {
  const allowed = new Set([
    'latitude',
    'longitude',
    'current',
    'hourly',
    'daily',
    'forecast_days',
    'forecast_hours',
    'past_hours',
    'timezone',
    'wind_speed_unit',
    'models',
    'temporal_resolution',
    'cell_selection'
  ]);

  const params = new URLSearchParams();

  for (const [key, value] of url.searchParams.entries()) {
    if (allowed.has(key)) {
      params.set(key, value);
    }
  }

  if (
    !params.has('latitude') ||
    !params.has('longitude')
  ) {
    throw new Error(
      'latitude and longitude are required'
    );
  }

  return params.toString();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8'
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...headers
  });

  res.end(body);
}

function runEcmwfWorker(payload) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timeoutMs = Math.max(10000, Number(process.env.ECMWF_WORKER_TIMEOUT_MS || 25000));
    console.info('[ECMWF] Starting worker', {
      points: payload.latitudes?.length || 0,
      fields: payload.fields,
      step: payload.step,
      timeoutMs
    });

    const worker = spawn(
      process.env.PYTHON_BIN || 'python3',
      [path.join(__dirname, 'ecmwf_worker.py')],
      { stdio: ['pipe', 'pipe', 'pipe'], env: process.env }
    );

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    worker.stdout.setEncoding('utf8');
    worker.stderr.setEncoding('utf8');
    worker.stdout.on('data', chunk => { stdout += chunk; });
    worker.stderr.on('data', chunk => {
      stderr += chunk;
      // Keep logs bounded while exposing progress from the Python worker.
      const lines = stderr.split(/\r?\n/).filter(Boolean);
      if (lines.length) console.info('[ECMWF worker]', lines.slice(-3).join(' | '));
      if (stderr.length > 12000) stderr = stderr.slice(-8000);
    });

    const timer = setTimeout(() => {
      console.error(`[ECMWF] Worker timed out after ${timeoutMs}ms; terminating process`);
      worker.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) worker.kill('SIGKILL');
      }, 1500).unref();
      finish(reject, new Error(`ECMWF worker timeout after ${timeoutMs}ms${stderr ? ': ' + stderr.slice(-1200) : ''}`));
    }, timeoutMs);
    timer.unref();

    worker.on('error', err => {
      console.error('[ECMWF] Worker spawn error:', err);
      finish(reject, err);
    });
    worker.on('close', (code, signal) => {
      console.info(`[ECMWF] Worker closed code=${code} signal=${signal || 'none'} duration=${Date.now() - startedAt}ms`);
      if (code !== 0) {
        return finish(reject, new Error(stderr.slice(-1800) || `ECMWF worker exited ${code}`));
      }
      try {
        finish(resolve, JSON.parse(stdout));
      } catch (err) {
        finish(reject, new Error(`Invalid ECMWF worker response: ${err.message}; ${stderr.slice(-500)}`));
      }
    });

    worker.stdin.on('error', err => {
      console.error('[ECMWF] Worker stdin error:', err.message);
    });
    worker.stdin.end(JSON.stringify(payload));
  });
}

async function getEcmwfGrid(url) {
  const latitudeParam = url.searchParams.get('latitude');
  const longitudeParam = url.searchParams.get('longitude');

  if (!latitudeParam || !longitudeParam) {
    throw new Error(
      'latitude and longitude are required'
    );
  }

  const latitudes = latitudeParam.split(',').map(Number);
  const longitudes = longitudeParam.split(',').map(Number);

  const fields = (
    url.searchParams.get('hourly') || ''
  ).split(',').filter(Boolean);

  if (
    !latitudes.length ||
    latitudes.length !== longitudes.length ||
    latitudes.some(v => !Number.isFinite(v) || Math.abs(v) > 90) ||
    longitudes.some(v => !Number.isFinite(v) || Math.abs(v) > 180)
  ) {
    throw new Error(
      'Invalid latitude/longitude coordinates'
    );
  }

  if (latitudes.length > 400) {
    throw new Error(
      'Maximum 400 coordinates per request'
    );
  }

  const allowed = new Set([
    'temperature_2m',
    'precipitation',
    'rain',
    'pressure_msl',
    'cloud_cover',
    'wind_speed_10m',
    'wind_direction_10m',
    'wind_gusts_10m',
    'cape',
    'temperature_850hPa',
    'temperature_500hPa'
  ]);

  if (
    !fields.length ||
    fields.some(f => !allowed.has(f))
  ) {
    throw new Error(
      'Unsupported ECMWF variable'
    );
  }

  const step = Math.max(
    0,
    Math.min(
      240,
      Number(url.searchParams.get('step') || 24)
    )
  );

  if (!Number.isFinite(step)) {
    throw new Error('Invalid forecast step');
  }

  return runEcmwfWorker({
    latitudes,
    longitudes,
    fields,
    step
  });
}
async function getMeteoAlarmFeed() {
  const now = Date.now();

  if (cachedFeed && now - cachedAt < CACHE_MS) {
    return {
      body: cachedFeed,
      cache: 'HIT',
      stale: false
    };
  }

  const upstream = await fetch(FEED_URL, {
    headers: {
      'Accept': 'application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      'User-Agent': 'WeatherWise-MeteoAlarm-Proxy/1.0'
    },
    signal: AbortSignal.timeout(30000)
  });

  if (!upstream.ok) {
    throw new Error(
      `MeteoAlarm HTTP ${upstream.status}`
    );
  }

  const body = await upstream.text();

  if (!body.trim() || !body.includes('<')) {
    throw new Error(
      'Empty or invalid MeteoAlarm feed'
    );
  }

  cachedFeed = body;
  cachedAt = now;
  lastGoodFeed = body;

  return {
    body,
    cache: 'MISS',
    stale: false
  };
}


// --------------------------------------------------
// MET NORWAY LOCATIONFORECAST ADAPTER
// --------------------------------------------------

const METNORWAY_URL =
  'https://api.met.no/weatherapi/locationforecast/2.0/complete';

const METNORWAY_USER_AGENT =
  'WeatherWise/1.0 (https://weatherwise-mkfx.onrender.com)';

const METNORWAY_CACHE_MS = 3 * 60 * 60 * 1000;

function metCacheKey(lat, lon) {
  // MET Norway recommends no more than four decimal places for coordinates.
  return `metno:${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
}

function metSymbolToWmo(symbol = '') {
  const s = String(symbol)
    .toLowerCase()
    .replace(/_day|_night|_polartwilight/g, '');

  if (s.startsWith('thunder')) return thunderCode(s);
  if (s.startsWith('heavyrain')) return 65;

  if (s.startsWith('rainshowers')) {
    return s.includes('heavy')
      ? 82
      : (s.includes('light') ? 80 : 81);
  }

  if (s.startsWith('rain')) {
    return s.includes('heavy')
      ? heavyRainCode(s)
      : (s.includes('light') ? 61 : 63);
  }

  if (s.startsWith('sleet')) return sleetCode(s);

  if (s.startsWith('snowshowers')) {
    return s.includes('heavy')
      ? 86
      : (s.includes('light') ? 85 : 85);
  }

  if (s.startsWith('snow')) {
    return s.includes('heavy')
      ? 75
      : (s.includes('light') ? 71 : 73);
  }

  if (s.startsWith('fog')) return 45;
  if (s === 'clearsky') return 0;
  if (s === 'fair') return 1;
  if (s === 'partlycloudy') return 2;
  if (s === 'cloudy') return 3;

  return 3;
}

function thunderCode(s) {
  return s.includes('heavy') ? 99 : 95;
}

function heavyRainCode(s) {
  return s.includes('heavy') ? 65 : 63;
}

function sleetCode(s) {
  return s.includes('heavy') ? 67 : 66;
}

function metDetails(entry) {
  return entry?.data?.instant?.details || {};
}

function metPeriod(entry) {
  return (
    entry?.data?.next_1_hours ||
    entry?.data?.next_6_hours ||
    entry?.data?.next_12_hours ||
    null
  );
}

// Read precipitation probability independently from the selected
// precipitation/symbol period. A period may exist without this field.
function metPrecipitationProbability(entry) {
  const periods = [
    entry?.data?.next_1_hours,
    entry?.data?.next_6_hours,
    entry?.data?.next_12_hours
  ];

  for (const period of periods) {
    const value = period?.details?.probability_of_precipitation;

    if (
      value !== null &&
      value !== undefined &&
      Number.isFinite(Number(value))
    ) {
      return Math.max(0, Math.min(100, Number(value)));
    }
  }

  return null;
}

function buildMetNorwayOpenMeteoShape(raw, requested) {
  const series = raw?.properties?.timeseries || [];

  if (!series.length) {
    throw new Error(
      'MET Norway returned an empty forecast'
    );
  }

  const times = series.map(x => x.time);
  const currentEntry = series[0];
  const cur = metDetails(currentEntry);
  const currentPeriod = metPeriod(currentEntry);

  const symbol =
    currentPeriod?.summary?.symbol_code ||
    currentEntry?.data?.next_6_hours?.summary?.symbol_code ||
    '';

  const current = {
    time: currentEntry.time,
    temperature_2m: cur.air_temperature ?? null,
    relative_humidity_2m: cur.relative_humidity ?? null,
    apparent_temperature: cur.air_temperature ?? null,
    is_day: 1,
    precipitation:
      currentPeriod?.details?.precipitation_amount ?? 0,
    weather_code: metSymbolToWmo(symbol),
    wind_speed_10m:
      cur.wind_speed != null ? cur.wind_speed * 3.6 : null,
    wind_direction_10m:
      cur.wind_from_direction ?? null,
    surface_pressure:
      cur.air_pressure_at_sea_level ?? null
  };

  const hourly = {
    time: [],
    temperature_2m: [],
    apparent_temperature: [],
    relative_humidity_2m: [],
    dew_point_2m: [],
    cloud_cover: [],
    precipitation: [],
    precipitation_probability: [],
    wind_speed_10m: [],
    wind_direction_10m: [],
    wind_gusts_10m: [],
    surface_pressure: []
  };

  for (const entry of series) {
    const d = metDetails(entry);
    const period = metPeriod(entry);

    hourly.time.push(entry.time);
    hourly.temperature_2m.push(
      d.air_temperature ?? null
    );
    hourly.apparent_temperature.push(
      d.air_temperature ?? null
    );
    hourly.relative_humidity_2m.push(
      d.relative_humidity ?? null
    );
    hourly.dew_point_2m.push(
      d.dew_point_temperature ?? null
    );
    hourly.cloud_cover.push(
      d.cloud_area_fraction ?? null
    );
    hourly.precipitation.push(
      period?.details?.precipitation_amount ?? 0
    );
    hourly.precipitation_probability.push(
      metPrecipitationProbability(entry)
    );
    hourly.wind_speed_10m.push(
      d.wind_speed != null ? d.wind_speed * 3.6 : null
    );
    hourly.wind_direction_10m.push(
      d.wind_from_direction ?? null
    );
    hourly.wind_gusts_10m.push(
      d.wind_speed_of_gust != null
        ? d.wind_speed_of_gust * 3.6
        : null
    );
    // MET Norway supplies sea-level pressure in each forecast time step.
    hourly.surface_pressure.push(
      d.air_pressure_at_sea_level ?? null
    );
  }

  const dayMap = new Map();

  for (let i = 0; i < series.length; i++) {
    const entry = series[i];
    const date = entry.time.slice(0, 10);
    const d = metDetails(entry);
    const period = metPeriod(entry);

    if (!dayMap.has(date)) {
      dayMap.set(date, {
        temps: [],
        rain: 0,
        rainProb: [],
        winds: [],
        gusts: [],
        directions: [],
        weather_code: metSymbolToWmo(
          period?.summary?.symbol_code || ''
        )
      });
    }

    const day = dayMap.get(date);

    if (Number.isFinite(d.air_temperature)) {
      day.temps.push(d.air_temperature);
    }

    if (
      Number.isFinite(
        period?.details?.precipitation_amount
      )
    ) {
      day.rain += period.details.precipitation_amount;
    }

    const precipitationProbability =
      metPrecipitationProbability(entry);

    if (precipitationProbability !== null) {
      day.rainProb.push(precipitationProbability);
    }

    if (Number.isFinite(d.wind_speed)) {
      day.winds.push(d.wind_speed * 3.6);
    }

    if (Number.isFinite(d.wind_speed_of_gust)) {
      day.gusts.push(d.wind_speed_of_gust * 3.6);
    }

    if (Number.isFinite(d.wind_from_direction)) {
      day.directions.push(d.wind_from_direction);
    }
  }

  const dailyEntries = [...dayMap.entries()].slice(0, 7);

  const daily = {
    time: [],
    weather_code: [],
    temperature_2m_max: [],
    temperature_2m_min: [],
    precipitation_probability_max: [],
    precipitation_sum: [],
    wind_speed_10m_max: [],
    wind_gusts_10m_max: [],
    wind_direction_10m_dominant: [],
    uv_index_max: []
  };

  for (const [date, day] of dailyEntries) {
    daily.time.push(date);
    daily.weather_code.push(day.weather_code);

    daily.temperature_2m_max.push(
      day.temps.length ? Math.max(...day.temps) : null
    );

    daily.temperature_2m_min.push(
      day.temps.length ? Math.min(...day.temps) : null
    );

    daily.precipitation_probability_max.push(
      day.rainProb.length ? Math.max(...day.rainProb) : null
    );

    daily.precipitation_sum.push(
      Number(day.rain.toFixed(2))
    );

    daily.wind_speed_10m_max.push(
      day.winds.length ? Math.max(...day.winds) : null
    );

    daily.wind_gusts_10m_max.push(
      day.gusts.length ? Math.max(...day.gusts) : null
    );

    daily.wind_direction_10m_dominant.push(
      day.directions.length ? day.directions[0] : null
    );

    daily.uv_index_max.push(null);
  }

  return {
    latitude: raw.geometry?.coordinates?.[1] ?? null,
    longitude: raw.geometry?.coordinates?.[0] ?? null,
    timezone: 'UTC',
    timezone_abbreviation: 'UTC',
    utc_offset_seconds: 0,
    current,
    hourly,
    daily,
    _provider: 'MET Norway Locationforecast',
    _updated_at: raw.properties?.meta?.updated_at || null
  };
}
// --------------------------------------------------
// WEATHERAPI.COM OBSERVED HOURLY PRESSURE TENDENCY
// Uses hourly historical pressure from WeatherAPI's history endpoint.
// This is kept separate from the MET Norway forecast provider.
// --------------------------------------------------
async function enrichWithWeatherApiPressureTendency(data, lat, lon, forecast) {
  const apiKey = process.env.WEATHERAPI_KEY;
  if (!apiKey) return data;

  const location = forecast?.location || {};
  const localTime = String(location.localtime || '');
  const localEpoch = Number(location.localtime_epoch);
  if (!Number.isFinite(localEpoch) || !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(localTime)) {
    console.warn('[WeatherAPI pressure] Local time metadata unavailable; skipping tendency.');
    return data;
  }

  const localDate = localTime.slice(0, 10);
  const localHour = Number(localTime.slice(11, 13));
  const dates = [localDate];

  // Include yesterday when the three-hour comparison crosses local midnight.
  if (localHour < 3) {
    const [year, month, day] = localDate.split('-').map(Number);
    const previousDate = new Date(Date.UTC(year, month - 1, day - 1))
      .toISOString().slice(0, 10);
    dates.push(previousDate);
  }

  try {
    const historyPayloads = await Promise.all(dates.map(async date => {
      const params = new URLSearchParams({
        key: apiKey,
        q: `${Number(lat)},${Number(lon)}`,
        dt: date
      });
      const response = await fetch(
        `https://api.weatherapi.com/v1/history.json?${params}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12000)
        }
      );
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 240);
        throw new Error(`WeatherAPI history HTTP ${response.status}: ${detail}`);
      }
      return response.json();
    }));

    const samples = [];
    for (const payload of historyPayloads) {
      for (const day of payload?.forecast?.forecastday || []) {
        for (const hour of day?.hour || []) {
          const epoch = Number(hour?.time_epoch);
          const pressure = Number(hour?.pressure_mb);
          if (Number.isFinite(epoch) && Number.isFinite(pressure)) {
            samples.push({ epoch, pressure });
          }
        }
      }
    }
    samples.sort((a, b) => a.epoch - b.epoch);

    const latestAtOrBefore = target => {
      let best = null;
      for (const sample of samples) {
        if (sample.epoch <= target + 300 &&
            (!best || Math.abs(sample.epoch - target) < Math.abs(best.epoch - target))) {
          best = sample;
        }
      }
      return best && Math.abs(best.epoch - target) <= 75 * 60 ? best : null;
    };

    const currentSample = latestAtOrBefore(localEpoch);
    const previousSample = latestAtOrBefore(localEpoch - 3 * 3600);

    if (!currentSample || !previousSample) {
      console.warn(`[WeatherAPI pressure] Not enough hourly observations for ${lat},${lon}.`);
      return data;
    }

    const intervalHours = (currentSample.epoch - previousSample.epoch) / 3600;
    if (intervalHours < 2 || intervalHours > 4) {
      console.warn(`[WeatherAPI pressure] Invalid comparison interval (${intervalHours.toFixed(2)}h) for ${lat},${lon}.`);
      return data;
    }

    data.pressure_tendency = {
      change_hpa: Number((currentSample.pressure - previousSample.pressure).toFixed(2)),
      period_hours: Number(intervalHours.toFixed(1)),
      source: 'WeatherAPI hourly historical data',
      current_time: new Date(currentSample.epoch * 1000).toISOString(),
      previous_time: new Date(previousSample.epoch * 1000).toISOString()
    };
    console.log(`[WeatherAPI pressure] ${lat},${lon}: ${data.pressure_tendency.change_hpa} hPa / ${intervalHours.toFixed(1)}h`);
  } catch (err) {
    console.warn(`[WeatherAPI pressure] Historical pressure unavailable: ${err.message}`);
  }

  return data;
}

// --------------------------------------------------
// WEATHERAPI.COM PRECIPITATION PROBABILITY ENRICHMENT
// Uses WeatherAPI only for precipitation probability;
// all other forecast fields continue to come from MET Norway.
// --------------------------------------------------
async function enrichWithWeatherApiPrecipitation(data, lat, lon) {
  const apiKey = process.env.WEATHERAPI_KEY;

  if (!apiKey) {
    console.warn('[WeatherAPI] WEATHERAPI_KEY is not configured; days 1-3 probability remain null.');
    return data;
  }

  const params = new URLSearchParams({
    key: apiKey,
    q: `${Number(lat)},${Number(lon)}`,
    days: '3',
    aqi: 'no',
    alerts: 'no'
  });

  try {
    const response = await fetch(
      `https://api.weatherapi.com/v1/forecast.json?${params}`,
      {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`WeatherAPI HTTP ${response.status}: ${detail}`);
    }

    const forecast = await response.json();
    data = await enrichWithWeatherApiPressureTendency(data, lat, lon, forecast);
    const forecastDays = forecast?.forecast?.forecastday || [];
    const hourlyProbability = new Map();
    const dailyProbability = new Map();

    for (const forecastDay of forecastDays) {
      const date = forecastDay?.date;
      const dayChance = forecastDay?.day?.daily_chance_of_rain;

      if (date && dayChance !== null && dayChance !== undefined &&
          Number.isFinite(Number(dayChance))) {
        dailyProbability.set(date, Number(dayChance));
      }

      for (const hour of forecastDay?.hour || []) {
        const epoch = Number(hour?.time_epoch);
        const chance = hour?.chance_of_rain;
        if (Number.isFinite(epoch) && chance !== null && chance !== undefined &&
            Number.isFinite(Number(chance))) {
          hourlyProbability.set(Math.floor(epoch / 3600), Number(chance));
        }
      }
    }

    if (Array.isArray(data.hourly?.time)) {
      data.hourly.precipitation_probability = data.hourly.time.map(time => {
        const epoch = Math.floor(new Date(time).getTime() / 3600000);
        return Number.isFinite(epoch) && hourlyProbability.has(epoch)
          ? hourlyProbability.get(epoch)
          : null;
      });
    }

    if (Array.isArray(data.daily?.time)) {
      data.daily.precipitation_probability_max = data.daily.time.map(date =>
        dailyProbability.has(date) ? dailyProbability.get(date) : null
      );
    }

    data._precipitation_probability_provider = 'WeatherAPI.com (days 1-3)';
    data._precipitation_probability_updated_at = new Date().toISOString();
    console.log(
      `[WeatherAPI] Probability enrichment: ${hourlyProbability.size} hourly values, ${dailyProbability.size} daily values for ${lat},${lon}`
    );
  } catch (err) {
    console.warn(`[WeatherAPI] Probability enrichment failed: ${err.message}`);
  }

  return data;
}

// Open-Meteo probability enrichment with a dedicated long-lived cache.
// The probability feed is independent from the main MET Norway cache so page
// refreshes do not trigger another Open-Meteo request.
const OPEN_METEO_PROBABILITY_CACHE_MS = 12 * 60 * 60 * 1000;
const OPEN_METEO_PROBABILITY_RETRY_MS = 24 * 60 * 60 * 1000;
const openMeteoProbabilityRetryAfter = new Map();
// Open-Meteo's daily quota is account-wide, not per coordinate. Once any
// location receives HTTP 429, pause all locations for this process.
let openMeteoGlobalRetryAfter = 0;

async function enrichWithOpenMeteoPrecipitation(data, lat, lon) {
  if (!Array.isArray(data.daily?.time) || data.daily.time.length === 0) {
    console.warn('[Open-Meteo probability] No daily forecast timeline; skipping.');
    return data;
  }

  const latKey = Number(lat).toFixed(3);
  const lonKey = Number(lon).toFixed(3);
  const cacheKey = `openmeteo-probability:${latKey},${lonKey}`;
  const now = Date.now();

  let cached = weatherCache.get(cacheKey);
  if (!cached) cached = await readWeatherDiskCache(cacheKey);

  let forecast = null;
  let cacheStatus = 'MISS';
  const retryAfter = openMeteoProbabilityRetryAfter.get(cacheKey) || 0;
  const globalRetryActive = openMeteoGlobalRetryAfter > now;

  // Use the dedicated cache for 12 hours. This cache survives ordinary page
  // refreshes and is separate from the 30-minute MET Norway forecast cache.
  if (cached?.data && now - cached.at < OPEN_METEO_PROBABILITY_CACHE_MS) {
    forecast = cached.data;
    cacheStatus = 'HIT';
  } else if (globalRetryActive && cached?.data) {
    // The provider's daily quota is shared across all requested coordinates.
    forecast = cached.data;
    cacheStatus = 'STALE-GLOBAL-429-COOLDOWN';
    console.warn('[Open-Meteo probability] Global 429 cooldown active; using cached data for this location.');
  } else if (globalRetryActive && !cached?.data) {
    console.warn('[Open-Meteo probability] Skipping all-location request during global 429 cooldown; no cached probability data for this location.');
    return data;
  } else if (retryAfter > now && cached?.data) {
    // Per-location cooldown is retained as an additional safeguard.
    forecast = cached.data;
    cacheStatus = 'STALE-429-COOLDOWN';
  } else if (retryAfter > now && !cached?.data) {
    console.warn('[Open-Meteo probability] Skipping request during location 429 cooldown; no cached probability data available.');
    return data;
  } else {
    const params = new URLSearchParams({
      latitude: latKey,
      longitude: lonKey,
      daily: 'precipitation_probability_max',
      hourly: 'precipitation_probability',
      forecast_days: '7',
      timezone: 'auto'
    });

    try {
      const response = await fetch(
        `https://api.open-meteo.com/v1/forecast?${params}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        }
      );

      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        const err = new Error(`Open-Meteo HTTP ${response.status}: ${detail}`);
        err.status = response.status;
        throw err;
      }

      forecast = await response.json();
      if (forecast?.error) {
        throw new Error(forecast.reason || 'Open-Meteo API error');
      }

      const item = { data: forecast, at: Date.now() };
      weatherCache.set(cacheKey, item);
      await writeWeatherDiskCache(cacheKey, item);
      openMeteoProbabilityRetryAfter.delete(cacheKey);
      cacheStatus = 'REFRESHED';
    } catch (err) {
      if (err.status === 429) {
        // A 429 indicates the shared daily quota may be exhausted for all cities.
        openMeteoGlobalRetryAfter = Date.now() + OPEN_METEO_PROBABILITY_RETRY_MS;
        openMeteoProbabilityRetryAfter.set(
          cacheKey,
          Date.now() + OPEN_METEO_PROBABILITY_RETRY_MS
        );
        console.warn('[Open-Meteo probability] HTTP 429; pausing requests for ALL locations for 24 hours.');
      }

      if (cached?.data) {
        forecast = cached.data;
        cacheStatus = 'STALE-FALLBACK';
        console.warn(`[Open-Meteo probability] Using cached forecast after request failure: ${err.message}`);
      } else {
        console.warn(`[Open-Meteo probability] Enrichment failed; preserving existing values: ${err.message}`);
        return data;
      }
    }
  }

  const dailyTimes = forecast?.daily?.time || [];
  const dailyValues = forecast?.daily?.precipitation_probability_max || [];
  const dailyMap = new Map();

  for (let i = 0; i < dailyTimes.length; i++) {
    const value = dailyValues[i];
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) {
      dailyMap.set(dailyTimes[i], Number(value));
    }
  }

  // Keep WeatherAPI as the source for the first three days.
  // Fill only missing days 4-7 with Open-Meteo values.
  let dailyFilled = 0;
  if (Array.isArray(data.daily?.time)) {
    data.daily.precipitation_probability_max =
      data.daily.time.map((date, index) => {
        const existing = data.daily.precipitation_probability_max?.[index];
        if (index < 3 && existing !== null && existing !== undefined &&
            Number.isFinite(Number(existing))) {
          return Number(existing);
        }

        if (index >= 3 && dailyMap.has(date)) {
          dailyFilled++;
          return dailyMap.get(date);
        }

        return existing ?? null;
      });
  }

  // Merge hourly values only where WeatherAPI did not provide a value,
  // and only for dates from day 4 onward.
  const hourlyTimes = forecast?.hourly?.time || [];
  const hourlyValues = forecast?.hourly?.precipitation_probability || [];
  const hourlyMap = new Map();

  for (let i = 0; i < hourlyTimes.length; i++) {
    const value = hourlyValues[i];
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) {
      const epoch = Math.floor(new Date(hourlyTimes[i]).getTime() / 3600000);
      if (Number.isFinite(epoch)) hourlyMap.set(epoch, Number(value));
    }
  }

  let hourlyFilled = 0;
  if (Array.isArray(data.hourly?.time)) {
    data.hourly.precipitation_probability =
      data.hourly.time.map((time, index) => {
        const existing = data.hourly.precipitation_probability?.[index];
        const date = String(time).slice(0, 10);
        const forecastDateIndex = data.daily?.time?.indexOf(date) ?? -1;

        if (existing !== null && existing !== undefined &&
            Number.isFinite(Number(existing))) {
          return Number(existing);
        }

        if (forecastDateIndex >= 3) {
          const epoch = Math.floor(new Date(time).getTime() / 3600000);
          if (hourlyMap.has(epoch)) {
            hourlyFilled++;
            return hourlyMap.get(epoch);
          }
        }

        return existing ?? null;
      });
  }

  data._precipitation_probability_provider =
    'WeatherAPI.com (days 1-3) + Open-Meteo (days 4-7)';
  data._precipitation_probability_updated_at =
    cached?.at && cacheStatus !== 'REFRESHED'
      ? new Date(cached.at).toISOString()
      : new Date().toISOString();

  console.log(
    `[Open-Meteo probability] ${cacheStatus}; filled ${dailyFilled} daily and ${hourlyFilled} hourly values for days 4-7 at ${lat},${lon}`
  );

  return data;
}

async function getMetNorwayPoint(lat, lon) {
  const key = metCacheKey(lat, lon);

  let hit = weatherCache.get(key);

  if (!hit) {
    hit = await readWeatherDiskCache(key);
  }

  if (
    hit &&
    Date.now() - hit.at < METNORWAY_CACHE_MS
  ) {
    return hit.data;
  }

  if (weatherInflight.has(key)) {
    return weatherInflight.get(key);
  }

  const task = (async () => {
    const params = new URLSearchParams({
      lat: Number(lat).toFixed(4),
      lon: Number(lon).toFixed(4)
    });

    const response = await fetch(
      `${METNORWAY_URL}?${params}`,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': METNORWAY_USER_AGENT
        },
        signal: AbortSignal.timeout(20000)
      }
    );

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 400);

      const err = new Error(
        `MET Norway HTTP ${response.status}: ${detail}`
      );

      err.status = response.status;
      throw err;
    }

    const raw = await response.json();

    // TEMPORARY MET Norway precipitation diagnostic
    const diagnosticSeries =
      raw?.properties?.timeseries || [];

    console.log(
      '[MET Norway precipitation diagnostic]',
      JSON.stringify(
        diagnosticSeries.slice(0, 8).map(entry => ({
          time: entry.time,
          next_1_hours:
            entry.data?.next_1_hours?.details || null,
          next_6_hours:
            entry.data?.next_6_hours?.details || null,
          next_12_hours:
            entry.data?.next_12_hours?.details || null,
          probability_of_precipitation: {
            next_1_hours: entry.data?.next_1_hours?.details?.probability_of_precipitation ?? null,
            next_6_hours: entry.data?.next_6_hours?.details?.probability_of_precipitation ?? null,
            next_12_hours: entry.data?.next_12_hours?.details?.probability_of_precipitation ?? null
          }
        }))
      )
    );

    let data = buildMetNorwayOpenMeteoShape(raw);
    data = await enrichWithWeatherApiPrecipitation(data, lat, lon);
    data = await enrichWithOpenMeteoPrecipitation(data, lat, lon);

    const item = {
      data,
      at: Date.now()
    };

    weatherCache.set(key, item);

    await writeWeatherDiskCache(key, item);

    return data;
  })();

  weatherInflight.set(key, task);

  try {
    return await task;
  } catch (err) {
    if (
      hit &&
      Date.now() - hit.at <= WEATHER_STALE_MAX_MS
    ) {
      console.warn(
        `[MET Norway] Serving stale forecast: ${err.message}`
      );

      return hit.data;
    }

    throw err;
  } finally {
    weatherInflight.delete(key);
  }
}

async function getMetNorwayWeather(url) {
  const latitudeParam =
    url.searchParams.get('latitude');

  const longitudeParam =
    url.searchParams.get('longitude');

  if (!latitudeParam || !longitudeParam) {
    throw new Error(
      'latitude and longitude are required'
    );
  }

  const latitudes = latitudeParam.split(',').map(Number);
  const longitudes = longitudeParam.split(',').map(Number);

  if (
    !latitudes.length ||
    latitudes.length !== longitudes.length ||
    latitudes.some(v => !Number.isFinite(v) || Math.abs(v) > 90) ||
    longitudes.some(v => !Number.isFinite(v) || Math.abs(v) > 180)
  ) {
    throw new Error(
      'Invalid latitude/longitude coordinates'
    );
  }

  if (latitudes.length > 40) {
    throw new Error(
      'Maximum 40 coordinates per request'
    );
  }

  // Keep upstream requests bounded.
  const results = new Array(latitudes.length);

  let nextIndex = 0;

  const workerCount = Math.min(3, latitudes.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = nextIndex++;

        if (i >= latitudes.length) return;

        results[i] = await getMetNorwayPoint(
          latitudes[i],
          longitudes[i]
        );
      }
    })
  );

  return latitudes.length === 1
    ? results[0]
    : results;
}


// --------------------------------------------------
// COPERNICUS DATA SPACE / SENTINEL HUB WMS PROXY
// OAuth credentials stay on the server; never expose them to the browser.
// --------------------------------------------------
let cdseTokenCache = { accessToken: null, expiresAt: 0 };
let cdseTokenPromise = null;

async function getCdseAccessToken() {
  const clientId = process.env.CDSE_CLIENT_ID;
  const clientSecret = process.env.CDSE_CLIENT_SECRET;
  const tokenUrl = process.env.CDSE_TOKEN_URL ||
    'https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token';

  if (!clientId || !clientSecret) {
    const err = new Error('Copernicus OAuth credentials are not configured');
    err.status = 503;
    throw err;
  }

  if (cdseTokenCache.accessToken && Date.now() < cdseTokenCache.expiresAt - 60000) {
    return cdseTokenCache.accessToken;
  }
  if (cdseTokenPromise) return cdseTokenPromise;

  cdseTokenPromise = (async () => {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    });
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(20000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.access_token) {
      const err = new Error(`Copernicus OAuth token request failed (HTTP ${response.status})`);
      err.status = 502;
      throw err;
    }
    cdseTokenCache = {
      accessToken: payload.access_token,
      expiresAt: Date.now() + Math.max(60, Number(payload.expires_in || 3600)) * 1000
    };
    return cdseTokenCache.accessToken;
  })();

  try {
    return await cdseTokenPromise;
  } finally {
    cdseTokenPromise = null;
  }
}

async function proxyCdseWms(url, res) {
  const instanceId = process.env.CDSE_INSTANCE_ID;
  if (!instanceId) {
    return send(res, 503, JSON.stringify({ error: 'CDSE_INSTANCE_ID is not configured' }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
  }

  const allowed = new Set([
    'service','request','version','layers','styles','format','transparent',
    'width','height','crs','srs','bbox','exceptions','time','bgcolor',
    'maxcc','preview','resx','resy'
  ]);
  const params = new URLSearchParams();
  for (const [key, value] of url.searchParams.entries()) {
    if (allowed.has(key.toLowerCase())) params.set(key, value);
  }
  const requestType = String(params.get('REQUEST') || params.get('request') || '').toLowerCase();
  if (!['getmap', 'getcapabilities'].includes(requestType)) {
    return send(res, 400, JSON.stringify({ error: 'Only WMS GetMap and GetCapabilities are allowed' }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
  }

  try {
    const token = await getCdseAccessToken();
    const upstreamUrl = `https://sh.dataspace.copernicus.eu/ogc/wms/${encodeURIComponent(instanceId)}?${params}`;
    const upstream = await fetch(upstreamUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'image/png, application/xml, text/xml, */*'
      },
      signal: AbortSignal.timeout(30000)
    });
    const data = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    return send(res, upstream.status, data, {
      'Content-Type': contentType,
      'Cache-Control': upstream.ok && contentType.includes('image/') ? 'public, max-age=300' : 'no-store'
    });
  } catch (err) {
    console.error('[CDSE WMS]', err.message);
    return send(res, err.status || 502, JSON.stringify({
      error: 'Copernicus Sentinel Hub request failed',
      detail: err.message
    }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(
    req.url,
    `http://${req.headers.host || 'localhost'}`
  );



  if (req.method === 'GET' && url.pathname === '/api/aviation/nearest-airport') {
    const cityInput = String(url.searchParams.get('city') || '').trim();
    if (!cityInput || cityInput.length > 120) {
      return send(res, 400, JSON.stringify({ error: 'Δώσε έγκυρο όνομα πόλης.' }), {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'
      });
    }
    const normalizeCity = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('el').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
    const cityAliases = {
      'αθηνα': { name:'Αθήνα',lat:37.9838,lon:23.7275,airports:[['LGAV','Athens International',37.9364,23.9445]] },
      'athens': { name:'Athens',lat:37.9838,lon:23.7275,airports:[['LGAV','Athens International',37.9364,23.9445]] },
      'θεσσαλονικη': { name:'Θεσσαλονίκη',lat:40.6401,lon:22.9444,airports:[['LGTS','Thessaloniki Airport',40.5197,22.9709]] },
      'thessaloniki': { name:'Thessaloniki',lat:40.6401,lon:22.9444,airports:[['LGTS','Thessaloniki Airport',40.5197,22.9709]] },
      'ρωμη': { name:'Ρώμη',lat:41.9028,lon:12.4964,airports:[['LIRA','Rome Ciampino',41.7994,12.5949],['LIRF','Rome Fiumicino',41.8003,12.2389]] },
      'rome': { name:'Rome',lat:41.9028,lon:12.4964,airports:[['LIRA','Rome Ciampino',41.7994,12.5949],['LIRF','Rome Fiumicino',41.8003,12.2389]] },
      'λονδινο': { name:'Λονδίνο',lat:51.5072,lon:-0.1276,airports:[['EGLL','London Heathrow',51.4700,-0.4543],['EGKK','London Gatwick',51.1537,-0.1821],['EGLC','London City',51.5053,0.0553]] },
      'london': { name:'London',lat:51.5072,lon:-0.1276,airports:[['EGLC','London City',51.5053,0.0553],['EGLL','London Heathrow',51.4700,-0.4543],['EGKK','London Gatwick',51.1537,-0.1821]] },
      'νεα υορκη': { name:'Νέα Υόρκη',lat:40.7128,lon:-74.0060,airports:[['KJFK','John F. Kennedy',40.6413,-73.7781],['KLGA','LaGuardia',40.7769,-73.8740],['KEWR','Newark',40.6895,-74.1745]] },
      'new york': { name:'New York',lat:40.7128,lon:-74.0060,airports:[['KLGA','LaGuardia',40.7769,-73.8740],['KJFK','John F. Kennedy',40.6413,-73.7781],['KEWR','Newark',40.6895,-74.1745]] },
      'παρισι': { name:'Παρίσι',lat:48.8566,lon:2.3522,airports:[['LFPO','Paris Orly',48.7233,2.3794],['LFPG','Paris Charles de Gaulle',49.0097,2.5479]] },
      'paris': { name:'Paris',lat:48.8566,lon:2.3522,airports:[['LFPO','Paris Orly',48.7233,2.3794],['LFPG','Paris Charles de Gaulle',49.0097,2.5479]] },
      'βερολινο': { name:'Βερολίνο',lat:52.5200,lon:13.4050,airports:[['EDDB','Berlin Brandenburg',52.3667,13.5033]] },
      'berlin': { name:'Berlin',lat:52.5200,lon:13.4050,airports:[['EDDB','Berlin Brandenburg',52.3667,13.5033]] },
      'μαδριτη': { name:'Μαδρίτη',lat:40.4168,lon:-3.7038,airports:[['LEMD','Madrid Barajas',40.4719,-3.5626]] },
      'madrid': { name:'Madrid',lat:40.4168,lon:-3.7038,airports:[['LEMD','Madrid Barajas',40.4719,-3.5626]] }
    };
    const knownCity = cityAliases[normalizeCity(cityInput)];
    const distanceKm = (lat1,lon1,lat2,lon2) => {
      const rad=v=>v*Math.PI/180, dLat=rad(lat2-lat1), dLon=rad(lon2-lon1);
      const h=Math.sin(dLat/2)**2+Math.cos(rad(lat1))*Math.cos(rad(lat2))*Math.sin(dLon/2)**2;
      return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
    };
    try {
      let cityName=knownCity?.name || cityInput, lat=knownCity?.lat, lon=knownCity?.lon;
      let candidates=[];
      if (knownCity) {
        candidates=knownCity.airports.map(a=>({icao:a[0],name:a[1],lat:a[2],lon:a[3]}));
      } else {
        // Try Nominatim, then Photon. Both run server-side to avoid browser CORS restrictions.
        const geocoders=[
          'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&q='+encodeURIComponent(cityInput),
          'https://photon.komoot.io/api/?limit=1&q='+encodeURIComponent(cityInput)
        ];
        let located=false, geoError=null;
        for (let index=0; index<geocoders.length; index++) {
          try {
            const response=await fetch(geocoders[index],{
              headers:{'User-Agent':'WeatherWise/1.0 (nearest airport lookup)','Accept':'application/json','Accept-Language':'el,en'},
              signal:AbortSignal.timeout(9000)
            });
            if(!response.ok)throw new Error('Geocoding HTTP '+response.status);
            const data=await response.json();
            if(index===0 && Array.isArray(data) && data.length){
              lat=Number(data[0].lat);lon=Number(data[0].lon);cityName=data[0].display_name||cityInput;located=true;
            } else if(index===1 && data?.features?.length){
              const feature=data.features[0];[lon,lat]=feature.geometry.coordinates;cityName=feature.properties?.name||cityInput;located=true;
            }
            if(located)break;
          } catch(e){geoError=e;}
        }
        if(!located)throw new Error('Δεν ήταν διαθέσιμη καμία υπηρεσία εντοπισμού πόλης. Δοκίμασε ξανά ή χρησιμοποίησε κωδικό ICAO.');
        if(!Number.isFinite(lat)||!Number.isFinite(lon))throw new Error('Οι συντεταγμένες της πόλης δεν είναι έγκυρες.');
        const query=`[out:json][timeout:20];(nwr(around:150000,${lat},${lon})["aeroway"="aerodrome"];);out center tags;`;
        for(const endpoint of ['https://overpass-api.de/api/interpreter','https://overpass.kumi.systems/api/interpreter']){
          try{
            const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded;charset=UTF-8','User-Agent':'WeatherWise/1.0'},body:'data='+encodeURIComponent(query),signal:AbortSignal.timeout(18000)});
            if(!r.ok)throw new Error('Airport lookup HTTP '+r.status);
            const data=await r.json();
            candidates=(data.elements||[]).map(el=>{
              const tags=el.tags||{},point=el.center||el;
              return {icao:String(tags.icao||tags['icao:code']||'').toUpperCase().trim(),name:tags.name||tags['name:en']||'Airport',lat:Number(point.lat),lon:Number(point.lon)};
            }).filter(a=>/^[A-Z0-9]{4}$/.test(a.icao)&&Number.isFinite(a.lat)&&Number.isFinite(a.lon));
            if(candidates.length)break;
          }catch(e){geoError=e;}
        }
      }
      const ranked=candidates.map(a=>({...a,distanceKm:distanceKm(lat,lon,a.lat,a.lon)}))
        .filter(a=>Number.isFinite(a.distanceKm)&&a.distanceKm<=150).sort((a,b)=>a.distanceKm-b.distanceKm);
      if(!ranked.length)return send(res,404,JSON.stringify({error:'Δεν βρέθηκε κοντινό αεροδρόμιο με κωδικό ICAO σε ακτίνα 150 km.'}),{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
      return send(res,200,JSON.stringify({city:cityName,airport:ranked[0],alternatives:ranked.slice(1,5)}),{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    } catch(error) {
      console.error('[Nearest airport]',error.message);
      return send(res,502,JSON.stringify({error:'Δεν ήταν δυνατός ο εντοπισμός πόλης/αεροδρομίου: '+error.message}),{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/aviation/ogimet') {
    const rawCodes = String(url.searchParams.get('icao') || '').toUpperCase();
    const codes = [...new Set(rawCodes.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean))];
    const type = String(url.searchParams.get('type') || 'both').toLowerCase();
    if (!codes.length || codes.length > 8 || codes.some(code => !/^[A-Z0-9]{4}$/.test(code)) || !['both','metar','taf'].includes(type)) {
      return send(res, 400, JSON.stringify({ error: 'Χρειάζονται 1–8 έγκυροι τετραψήφιοι κωδικοί ICAO και έγκυρος τύπος αναφοράς.' }), {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'
      });
    }
    const now = new Date();
    const end = now.toISOString().slice(0,16).replace(/[-T:]/g,'');
    const beginDate = new Date(now.getTime() - 12 * 60 * 60 * 1000);
    const begin = beginDate.toISOString().slice(0,16).replace(/[-T:]/g,'');
    const tafBeginDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const tafBegin = tafBeginDate.toISOString().slice(0,16).replace(/[-T:]/g,'');
    function parseOgimetCsv(text) {
      return String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const fields = line.split(',');
        if (fields.length < 7 || !/^[A-Z0-9]{4}$/.test(fields[0])) return null;
        const [icao, year, month, day, hour, minute] = fields;
        const report = fields.slice(6).join(',').replace(/^"|"$/g,'').trim();
        if (!report || /^REPORT$/i.test(report)) return null;
        const time = [year, String(month).padStart(2,'0'), String(day).padStart(2,'0')].join('-') + ' ' +
          String(hour).padStart(2,'0') + ':' + String(minute).padStart(2,'0') + ' UTC';
        return { icao, time, report };
      }).filter(Boolean);
    }
    async function fetchOgimet(kind, icao, from) {
      const endpoint = kind === 'metar' ? 'getmetar' : 'gettafor';
      const query = new URLSearchParams({ icao, begin: from, end, lang: 'eng', header: 'yes' });
      const upstream = await fetch(`https://www.ogimet.com/cgi-bin/${endpoint}?${query}`, {
        headers: { 'User-Agent': 'WeatherWise/1.0 (aviation weather viewer)', 'Accept': 'text/plain,*/*' },
        signal: AbortSignal.timeout(18000)
      });
      if (!upstream.ok) throw new Error(`OGIMET ${kind.toUpperCase()} HTTP ${upstream.status}`);
      return parseOgimetCsv(await upstream.text()).filter(item => item.icao === icao).slice(-8).reverse();
    }
    try {
      const airports = await Promise.all(codes.map(async icao => {
        const [metar, taf] = await Promise.all([
          type !== 'taf' ? fetchOgimet('metar', icao, begin) : Promise.resolve([]),
          type !== 'metar' ? fetchOgimet('taf', icao, tafBegin) : Promise.resolve([])
        ]);
        return { icao, label: '', metar, taf };
      }));
      return send(res, 200, JSON.stringify({ source: 'OGIMET', fetchedAt: new Date().toISOString(), airports }), {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'
      });
    } catch (err) {
      console.error('[OGIMET aviation]', err.message);
      return send(res, 502, JSON.stringify({ error: 'Το OGIMET δεν είναι προσωρινά διαθέσιμο.', detail: err.message }), {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'
      });
    }
  }


  if (
    req.method === 'GET' &&
    url.pathname === '/api/sentinel/status'
  ) {
    const configured = Boolean(
      process.env.CDSE_INSTANCE_ID &&
      process.env.CDSE_CLIENT_ID &&
      process.env.CDSE_CLIENT_SECRET
    );
    if (!configured) {
      return send(res, 200, JSON.stringify({
        configured: false,
        authenticated: false,
        message: 'Set CDSE_INSTANCE_ID, CDSE_CLIENT_ID and CDSE_CLIENT_SECRET in Render.'
      }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
    }
    try {
      await getCdseAccessToken();
      return send(res, 200, JSON.stringify({
        configured: true,
        authenticated: true,
        instanceId: process.env.CDSE_INSTANCE_ID,
        layers: [
          'SENTINEL-2-L2A-TRUE-COLOUR',
          'SENTINEL-3-OLCI-TRUE-COLOUR',
          'SENTINEL-3-SLSTR-THERMAL'
        ]
      }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
    } catch (err) {
      return send(res, 502, JSON.stringify({
        configured: true,
        authenticated: false,
        message: err.message
      }), {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
    }
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/sentinel/wms'
  ) {
    return proxyCdseWms(url, res);
  }


  if (
    req.method === 'GET' &&
    url.pathname === '/health'
  ) {
    return send(
      res,
      200,
      JSON.stringify({
        ok: true,
        service: 'weatherwise-api',
        weatherProvider: 'MET Norway Locationforecast',
        cacheTtlSeconds: CACHE_MS / 1000
      }),
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    );
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/weather'
  ) {
    try {
      const data = await getMetNorwayWeather(url);

      return send(
        res,
        200,
        JSON.stringify(data),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'X-WeatherWise-Provider':
            'MET Norway Locationforecast',
          'Access-Control-Allow-Origin': '*'
        }
      );
    } catch (err) {
      console.error('[MET Norway]', err);

      return send(
        res,
        err.status === 403 ? 502 : 503,
        JSON.stringify({
          error: 'MET Norway weather data temporarily unavailable',
          detail: err.message
        }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      );
    }
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/gfs'
  ) {
    try {
      const query = safeForecastQuery(url);
      const key = url.pathname + '?' + query;

      const result = await cachedOpenMeteoJson(
        key,
        'https://api.open-meteo.com/v1/gfs?' + query,
        WEATHER_CACHE_MS
      );

      return send(
        res,
        200,
        JSON.stringify(result.data),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=120',
          'X-WeatherWise-Cache': result.cache,
          'Access-Control-Allow-Origin': '*'
        }
      );
    } catch (err) {
      return send(
        res,
        err.status === 429 ? 503 : 502,
        JSON.stringify({
          error: 'GFS data temporarily unavailable',
          detail: err.message
        }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      );
    }
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/ecmwf'
  ) {
    try {
      const key =
        'ecmwf?' + url.searchParams.toString();

      const cached = weatherCache.get(key);

      let items;

      if (
        cached &&
        Date.now() - cached.at < 3 * 60 * 60 * 1000
      ) {
        items = cached.data;
      } else if (weatherInflight.has(key)) {
        items = await weatherInflight.get(key);
      } else {
        const task = getEcmwfGrid(url).then(data => {
          weatherCache.set(key, {
            data,
            at: Date.now()
          });

          return data;
        });

        weatherInflight.set(key, task);

        try {
          items = await task;
        } finally {
          weatherInflight.delete(key);
        }
      }

      return send(
        res,
        200,
        JSON.stringify(items),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=120',
          'Access-Control-Allow-Origin': '*',
          'X-WeatherWise-Provider': 'ECMWF Open Data'
        }
      );
    } catch (err) {
      console.error(
        '[ECMWF Open Data]',
        err && err.stack ? err.stack : err
      );

      return send(
        res,
        502,
        JSON.stringify({
          error: 'Direct ECMWF Open Data temporarily unavailable',
          detail: String(err && err.message || err),
          hint: 'Check Render logs for [ECMWF Open Data]'
        }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      );
    }
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/ecds/status'
  ) {
    const configured = Boolean(
      process.env.CDSAPI_URL &&
      process.env.CDSAPI_KEY
    );

    return send(
      res,
      200,
      JSON.stringify({
        configured,
        endpoint: configured
          ? process.env.CDSAPI_URL
          : null,
        service: 'ECMWF Data Store (ECDS)',
        note: configured
          ? 'Credentials detected. Dataset Terms of Use must be accepted in the ECDS website before retrieval.'
          : 'Set CDSAPI_URL and CDSAPI_KEY in the hosting environment.'
      }),
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    );
  }

  if (
    req.method === 'GET' &&
    url.pathname === '/api/webcams'
  ) {
    const apiKey = process.env.WINDY_WEBCAMS_API_KEY || process.env.WINDY_API_KEY;
    if (!apiKey) {
      return send(
        res,
        200,
        JSON.stringify({
          configured: false,
          cameras: [],
          provider: 'Windy Webcams',
          setup: 'Set WINDY_WEBCAMS_API_KEY in the hosting environment.'
        }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      );
    }

    const area = url.searchParams.get('area') === 'europe' ? 'europe' : 'greece';
    const cacheKey = `windy-webcams:${area}`;
    const cached = webcamCache.get(cacheKey);
    if (cached && Date.now() - cached.at < WEBCAM_CACHE_MS) {
      return send(
        res,
        200,
        JSON.stringify({ configured: true, cameras: cached.cameras, cached: true, provider: 'Windy Webcams' }),
        { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      );
    }

    try {
      const bbox = area === 'europe'
        ? '71,40,34,-12'
        : '42.5,30.5,34.5,19';
      const apiUrl = new URL('https://api.windy.com/webcams/api/v3/webcams');
      apiUrl.searchParams.set('bbox', bbox);
      apiUrl.searchParams.set('include', 'categories,images,location,player,urls');
      apiUrl.searchParams.set('lang', 'en');
      apiUrl.searchParams.set('limit', '50');
      apiUrl.searchParams.set('offset', '0');

      const upstream = await fetch(apiUrl, {
        headers: {
          'x-windy-api-key': apiKey,
          'Accept': 'application/json',
          'User-Agent': 'WeatherWise/1.0'
        },
        signal: AbortSignal.timeout(20000)
      });

      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 300);
        throw new Error(`Windy Webcams HTTP ${upstream.status}: ${detail}`);
      }

      const payload = await upstream.json();
      const rows = Array.isArray(payload)
        ? payload
        : (payload.webcams || payload.result?.webcams || payload.data || []);

      const cameras = rows.map(cam => {
        const loc = cam.location || {};
        const player = cam.player || {};
        const images = cam.images || cam.image || {};
        const urls = cam.urls || cam.url || {};
        const currentImage = images.current || images.daylight || {};
        const livePart = player.live;
        const liveUrl = typeof livePart === 'string'
          ? livePart
          : (livePart?.embed || livePart?.url || null);
        const dayPart = player.day;
        const dayUrl = typeof dayPart === 'string'
          ? dayPart
          : (dayPart?.embed || dayPart?.link || null);
        return {
          id: String(cam.webcamId || cam.id || ''),
          title: cam.title || cam.name || 'Weather camera',
          lat: Number(loc.latitude ?? cam.latitude),
          lon: Number(loc.longitude ?? cam.longitude),
          city: loc.city || '',
          region: loc.region || '',
          country: loc.country || '',
          status: cam.status || '',
          image: currentImage.icon || currentImage.preview || currentImage.thumbnail || '',
          liveUrl: liveUrl || '',
          detailUrl: urls.detail || urls.current?.desktop || urls.current?.mobile || cam.url || '',
          updated: cam.lastUpdatedOn || images.update || null
        };
      }).filter(cam =>
        Number.isFinite(cam.lat) &&
        Number.isFinite(cam.lon) &&
        cam.lat >= -90 && cam.lat <= 90 &&
        cam.lon >= -180 && cam.lon <= 180 &&
        cam.status !== 'inactive'
      );

      webcamCache.set(cacheKey, { cameras, at: Date.now() });
      return send(
        res,
        200,
        JSON.stringify({ configured: true, cameras, cached: false, provider: 'Windy Webcams' }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300'
        }
      );
    } catch (err) {
      console.error('[Windy Webcams]', err.message);
      if (cached?.cameras) {
        return send(
          res,
          200,
          JSON.stringify({ configured: true, cameras: cached.cameras, cached: true, warning: err.message, provider: 'Windy Webcams' }),
          { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
        );
      }
      return send(
        res,
        502,
        JSON.stringify({ error: 'Δεν ήταν δυνατή η ανάκτηση καμερών από το Windy Webcams.', detail: err.message }),
        { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      );
    }
  }


  if (
    req.method === 'GET' &&
    url.pathname === '/api/meteoalarm'
  ) {
    try {
      const result = await getMeteoAlarmFeed();

      return send(
        res,
        200,
        result.body,
        {
          'Content-Type': 'application/atom+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          'X-WeatherWise-Cache': result.cache
        }
      );
    } catch (err) {
      // Serve the last known good feed if upstream is unavailable.
      if (lastGoodFeed) {
        return send(
          res,
          200,
          lastGoodFeed,
          {
            'Content-Type': 'application/atom+xml; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-WeatherWise-Cache': 'STALE',
            'Warning': '110 - "Serving stale MeteoAlarm feed"'
          }
        );
      }

      return send(
        res,
        502,
        JSON.stringify({
          error: 'MeteoAlarm feed temporarily unavailable',
          detail: err.message
        }),
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      );
    }
  }

  if (
    req.method !== 'GET' &&
    req.method !== 'HEAD'
  ) {
    return send(
      res,
      405,
      'Method not allowed',
      { 'Allow': 'GET, HEAD' }
    );
  }

  let pathname;

  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }

  if (pathname === '/') {
    pathname = '/index.html';
  }

  const filePath = path.resolve(
    PUBLIC_DIR,
    `.${pathname}`
  );

  const relativePath = path.relative(
    PUBLIC_DIR,
    filePath
  );

  if (
    relativePath.startsWith('..') ||
    path.isAbsolute(relativePath)
  ) {
    return send(res, 403, 'Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      return send(res, 404, 'Not found');
    }

    const type =
      MIME[path.extname(filePath).toLowerCase()] ||
      'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control':
        path.extname(filePath) === '.html'
          ? 'no-cache'
          : 'public, max-age=3600'
    });

    if (req.method === 'HEAD') {
      return res.end();
    }

    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`WeatherWise listening on ${PORT}`);
});
