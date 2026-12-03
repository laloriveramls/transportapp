// src/weather.js
// Clima de Ciudad Victoria y Llera con datos de MET Norway (https://api.met.no/doc/TermsOfService).
// Lo consulta el servidor: así no salen datos de los visitantes y puedo respetar su caché.
"use strict";

const { renderIcon } = require("./icons");

const API_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact";
// MET Norway exige identificar al sitio; sin esto responde 403
const USER_AGENT = "TransportApp/1.0 https://serviciodetransportevic.com";

const MIN_TTL_MS = 30 * 60 * 1000;     // no repito la misma consulta antes de esto
const RETRY_MS = 10 * 60 * 1000;       // espera después de un error
const MAX_STALE_MS = 12 * 60 * 60 * 1000;
const TIMEOUT_MS = 4000;

// Máximo 4 decimales en las coordenadas (requisito de MET Norway)
const PLACES = [
    { key: "victoria", name: "Victoria", lat: 23.7375, lon: -99.131 },
    { key: "llera", name: "Llera", lat: 23.3175, lon: -99.024 },
];

const cache = new Map();

// symbol_code de MET Norway -> icono Lucide y texto
function describe(symbolCode) {
    const [code, period] = String(symbolCode || "").split("_");
    const night = period === "night";
    const showers = !!code && code.includes("showers");

    if (!code) return { icon: "cloud", label: "Clima" };
    // El orden importa: "rainandthunder" es tormenta y "heavyrain" no es lluvia común
    if (code.includes("thunder")) return { icon: "cloud-lightning", label: "Tormenta" };
    if (code.includes("sleet")) return { icon: "cloud-hail", label: "Aguanieve" };
    if (code.includes("snow")) return { icon: "cloud-snow", label: "Nieve" };
    if (code.startsWith("heavyrain")) return { icon: "cloud-rain-wind", label: "Lluvia fuerte" };
    if (showers && code.includes("rain")) {
        return { icon: night ? "cloud-moon-rain" : "cloud-sun-rain", label: "Chubascos" };
    }
    if (code.includes("lightrain")) return { icon: "cloud-drizzle", label: "Llovizna" };
    if (code.includes("rain")) return { icon: "cloud-rain", label: "Lluvia" };
    if (code === "fog") return { icon: "cloud-fog", label: "Niebla" };
    if (code === "cloudy") return { icon: "cloudy", label: "Nublado" };
    if (code === "partlycloudy") return { icon: night ? "cloud-moon" : "cloud-sun", label: "Medio nublado" };
    if (code === "fair") return { icon: night ? "moon-star" : "sun-medium", label: "Casi despejado" };
    if (code === "clearsky") return { icon: night ? "moon" : "sun", label: "Despejado" };
    return { icon: "cloud", label: "Clima" };
}

// La serie es un pronóstico por horas: tomo el último punto que ya empezó
function currentEntry(series, now = Date.now()) {
    if (!Array.isArray(series) || !series.length) return null;
    let found = null;
    for (const entry of series) {
        const time = Date.parse(entry.time);
        if (time > now) break;
        found = { entry, time };
    }
    if (!found) found = { entry: series[0], time: Date.parse(series[0].time) };
    return Math.abs(now - found.time) <= MAX_STALE_MS ? found.entry : null;
}

async function refresh(place, state) {
    const headers = { "User-Agent": USER_AGENT, Accept: "application/json" };
    if (state.lastModified && state.series) headers["If-Modified-Since"] = state.lastModified;

    try {
        const res = await fetch(`${API_URL}?lat=${place.lat}&lon=${place.lon}`, {
            headers,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        if (res.status !== 304) {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            state.series = data?.properties?.timeseries || null;
            state.lastModified = res.headers.get("last-modified");
        }

        const expires = Date.parse(res.headers.get("expires") || "");
        state.nextFetch = Math.max(Date.now() + MIN_TTL_MS, Number.isFinite(expires) ? expires : 0);
    } catch (e) {
        state.nextFetch = Date.now() + RETRY_MS;
        console.warn(`[clima] No pude consultar ${place.name}:`, e.message || e);
    }
}

async function placeWeather(place) {
    let state = cache.get(place.key);
    if (!state) {
        state = { series: null, lastModified: null, nextFetch: 0, pending: null };
        cache.set(place.key, state);
    }

    // Una sola consulta a la vez aunque lleguen muchas visitas
    if (Date.now() >= state.nextFetch && !state.pending) {
        state.pending = refresh(place, state).finally(() => { state.pending = null; });
    }
    if (state.pending) await state.pending;

    const data = currentEntry(state.series)?.data;
    const temp = data?.instant?.details?.air_temperature;
    if (!Number.isFinite(temp)) return null;

    const summary = data.next_1_hours?.summary || data.next_6_hours?.summary;
    const { icon, label } = describe(summary?.symbol_code);

    return {
        key: place.key,
        name: place.name,
        temp: Math.round(temp),
        label,
        iconSvg: renderIcon(icon, { size: 31 }),
    };
}

async function getRouteWeather() {
    const results = await Promise.all(PLACES.map(placeWeather));
    return results.filter(Boolean);
}

module.exports = { getRouteWeather, describe, currentEntry };
