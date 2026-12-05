"use strict";

// Datos reales del negocio que Bole usa para responder. Se leen de la misma fuente que la portada
// y se guardan un minuto para no consultar la base en cada mensaje.

const {pool, hasDb} = require("../db");
const {getVicLocations, getCityLabels, pricingForVicLocation, LOCAL_PACKAGE_DEFAULT_MXN} = require("../locations");
const {isPreviewMode, previewTemplates, previewPricing} = require("../dev/previewData");
const {MAX_PASSENGERS_PER_BOOKING, CHILD_AGE_MIN, CHILD_AGE_MAX} = require("../capacity");
const seo = require("../seo");
const {loadPlaces} = require("./places");
const durations = require("./durations.json");

const TTL_MS = 60 * 1000;
let cache = null;

async function readFromDb() {
    const [templates] = await pool.query(
        `SELECT direction, depart_time
         FROM transporte_departure_templates
         WHERE active = 1 AND special_event_id = 0
         ORDER BY depart_time`
    );
    let pricing = {passenger_price_mxn: 120, child_price_mxn: 60, package_price_mxn: 120};
    try {
        const [[row]] = await pool.query(
            `SELECT passenger_price_mxn, package_price_mxn, child_price_mxn FROM transporte_settings WHERE id = 1`
        );
        if (row) {
            const passenger = Number(row.passenger_price_mxn ?? 120);
            pricing = {
                passenger_price_mxn: passenger,
                package_price_mxn: Number(row.package_price_mxn ?? 120),
                child_price_mxn: row.child_price_mxn != null && row.child_price_mxn !== "" ? Number(row.child_price_mxn) : Math.round(passenger / 2),
            };
        }
    } catch (e) {
        // se queda con las tarifas por omisión
    }
    try {
        const [[row]] = await pool.query(`SELECT local_package_price_mxn FROM transporte_settings WHERE id = 1`);
        if (row && row.local_package_price_mxn != null) pricing.local_package_price_mxn = Number(row.local_package_price_mxn);
    } catch (e) {
        // columna pendiente de migrar: se usa el valor por omisión
    }
    return {templates, pricing};
}

async function loadFacts() {
    if (cache && Date.now() - cache.at < TTL_MS) return cache.value;

    let base;
    if (isPreviewMode() || !hasDb) {
        base = {templates: previewTemplates(), pricing: previewPricing()};
    } else {
        base = await readFromDb();
    }

    const times = (dir) => Array.from(new Set(
        base.templates.filter((t) => t.direction === dir).map((t) => String(t.depart_time || "").slice(0, 5))
    )).filter(Boolean).sort();

    const stops = getVicLocations().filter((s) => s && s.label && Number(s.active ?? 1) !== 0);
    // Tarifa de cada parada con la misma regla del sitio (niño y paquete salen de pricingForVicLocation)
    const fareFor = (code, counterpart) => {
        const p = pricingForVicLocation(base.pricing, code, counterpart);
        return {adult: Number(p.passenger_price_mxn), child: Number(p.child_price_mxn), pack: Number(p.package_price_mxn)};
    };

    // Coordenadas de los puntos de salida (las mismas del mapa de la portada)
    const at = (p) => `${p.latitude},${p.longitude}`;

    const value = {
        points: {VIC: {at: at(seo.VICTORIA)}, LLE: {at: at(seo.LLERA)}},
        places: loadPlaces(),
        fares: stops.map((s) => ({code: s.code, label: s.label, toVic: fareFor(s.code, "VIC"), toLle: fareFor(s.code, "LLE")})),
        localPack: Number(base.pricing.local_package_price_mxn ?? LOCAL_PACKAGE_DEFAULT_MXN),
        adult: Number(base.pricing.passenger_price_mxn),
        child: Number(base.pricing.child_price_mxn),
        pack: Number(base.pricing.package_price_mxn),
        times: {VIC_TO_LLE: times("VIC_TO_LLE"), LLE_TO_VIC: times("LLE_TO_VIC")},
        stops,
        labels: getCityLabels(),
        maxPassengers: MAX_PASSENGERS_PER_BOOKING,
        childMin: CHILD_AGE_MIN,
        childMax: CHILD_AGE_MAX,
        durations,
        phone: seo.PHONE_DISPLAY,
        whatsapp: seo.WHATSAPP_URL,
    };
    cache = {at: Date.now(), value};
    return value;
}

module.exports = {loadFacts};
