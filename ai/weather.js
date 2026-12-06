const {config} = require('./config');
const {roundGps} = require('./geo');

/**
 * 7-day forecast by GPS from Open-Meteo, summarised for the prompt.
 *  - Free endpoint: no key, NON-COMMERCIAL use only. For production set OPEN_METEO_API_KEY (paid plan): the key switches
 *    the request to the customer endpoint, nothing else changes.
 *  - Only the GPS rounded to 2 decimals leaves the backend.
 *  - Results are cached per rounded location, which also keeps the calls far below the free limits.
 *  - A failure never stops a mission: the prompt then says no forecast is available.
 */

const cache = new Map();

const buildUrl = (gps) => {
    const {lat, long} = roundGps(gps, config.gpsDecimals);
    const key = config.weather.apiKey;
    const host = key ? 'https://customer-api.open-meteo.com' : 'https://api.open-meteo.com';
    const query = new URLSearchParams({
        latitude: String(lat),
        longitude: String(long),
        daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,et0_fao_evapotranspiration',
        forecast_days: '7',
        timezone: 'auto',
    });
    if (key) query.set('apikey', key);
    return `${host}/v1/forecast?${query.toString()}`;
};

// Open-Meteo's daily arrays -> one small object per day
const summarizeForecast = (data) => {
    const daily = data && data.daily;
    if (!daily || !Array.isArray(daily.time)) return null;

    const pick = (name, index) => {
        const value = daily[name] && daily[name][index];
        return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
    };

    return daily.time.map((date, index) => ({
        date,
        maxTempC: pick('temperature_2m_max', index),
        minTempC: pick('temperature_2m_min', index),
        rainMm: pick('precipitation_sum', index),
        rainChancePercent: pick('precipitation_probability_max', index),
        et0Mm: pick('et0_fao_evapotranspiration', index),
    }));
};

// `fetchJson` can be replaced in tests
const getForecast = async (gps, {fetchJson = defaultFetchJson, now = Date.now()} = {}) => {
    try {
        const {lat, long} = roundGps(gps, config.gpsDecimals);
        const cacheKey = `${lat},${long}`;
        const cached = cache.get(cacheKey);
        if (cached && now - cached.at < config.weather.cacheHours * 3600 * 1000) return cached.forecast;

        const forecast = summarizeForecast(await fetchJson(buildUrl(gps)));
        if (forecast) cache.set(cacheKey, {at: now, forecast});
        return forecast;
    }
    catch (err) {
        console.log('AI weather: forecast not available,', err.message);
        return null;
    }
};

const defaultFetchJson = async (url) => {
    const axios = require('axios');
    const response = await axios.get(url, {timeout: config.weather.timeoutMs});
    return response.data;
};

const clearWeatherCache = () => cache.clear();

module.exports = {getForecast, summarizeForecast, buildUrl, clearWeatherCache};
