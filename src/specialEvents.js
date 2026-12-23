"use strict";

const {hasIcon, resolveName} = require("./icons");
const {getCityLabels} = require("./locations");
const {MAX_TRIP_CAPACITY} = require("./capacity");

const SPECIAL_MAX_CAP = MAX_TRIP_CAPACITY;
const MAX_PLACE_LEN = 40; // matches transporte_reservations.from_stop / to_stop
const ACTIVE_RESERVATION_STATUSES = "('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')";
const DEFAULT_ICON = "ferris-wheel";

// Suggested Lucide icons for the admin picker; any other valid Lucide name is accepted too.
const ICON_CHOICES = [
    {name: "ferris-wheel", label: "Feria"},
    {name: "tent", label: "Carpa"},
    {name: "party-popper", label: "Fiesta"},
    {name: "music", label: "Música"},
    {name: "mic-vocal", label: "Concierto"},
    {name: "guitar", label: "Guitarra"},
    {name: "drama", label: "Teatro"},
    {name: "trophy", label: "Torneo"},
    {name: "volleyball", label: "Deporte"},
    {name: "medal", label: "Competencia"},
    {name: "church", label: "Iglesia"},
    {name: "flower", label: "Flores"},
    {name: "sparkles", label: "Especial"},
    {name: "star", label: "Estrella"},
    {name: "heart", label: "Corazón"},
    {name: "gift", label: "Regalo"},
    {name: "cake", label: "Pastel"},
    {name: "graduation-cap", label: "Graduación"},
    {name: "ticket", label: "Boleto"},
    {name: "calendar-heart", label: "Fecha especial"},
    {name: "utensils", label: "Comida"},
    {name: "beer", label: "Bebidas"},
    {name: "store", label: "Tianguis"},
    {name: "shopping-bag", label: "Compras"},
    {name: "tractor", label: "Expo ganadera"},
    {name: "wheat", label: "Cosecha"},
    {name: "tree-pine", label: "Naturaleza"},
    {name: "mountain", label: "Montaña"},
    {name: "waves", label: "Playa / río"},
    {name: "sun", label: "Verano"},
    {name: "ghost", label: "Día de muertos"},
    {name: "snowflake", label: "Invierno"},
];

function normalizeIconName(raw) {
    const name = resolveName(String(raw || "").trim().toLowerCase());
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 40 && hasIcon(name) ? name : "";
}

const DEFAULT_EVENT = {
    slug: "feria-tamaulipas-2026",
    title: "Feria Tamaulipas 2026",
    tab_label: "Feria 2026",
    icon: DEFAULT_ICON,
    description: "Viaje redondo de Llera a la Feria Tamaulipas en Ciudad Victoria. Sales a las 5:00 PM y regresas a las 11:00 PM.",
    direction: "LLE_TO_VIC",
    depart_time: "17:00",
    return_time: "23:00",
    start_date: "2026-10-15",
    end_date: "2026-10-26",
    capacity_passengers: 14,
    price_mxn: 300,
    active: 1,
};

function todayISO_MTY() {
    return new Date().toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
}

function nowHHMM_MTY() {
    return new Date().toLocaleTimeString("en-GB", {
        timeZone: "America/Monterrey",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
}

function toISODate(v) {
    if (!v) return "";
    if (typeof v === "string") return v.slice(0, 10);
    try {
        return new Date(v).toISOString().slice(0, 10);
    } catch {
        return String(v);
    }
}

function hhmm(t) {
    return String(t || "").slice(0, 5);
}

function addDaysISO(iso, days) {
    const [y, m, d] = String(iso).split("-").map(Number);
    const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
    dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
    return dt.toISOString().slice(0, 10);
}

function isValidISODate(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}

function isValidHHMM(s) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ""));
}

function formatTime12(t) {
    const s = hhmm(t);
    if (!isValidHHMM(s)) return s;
    return require("./timeFormat").time12(s);
}

function formatDateParts(iso) {
    const [y, m, d] = String(iso).split("-").map(Number);
    const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
    const fmt = (opts) => new Intl.DateTimeFormat("es-MX", {timeZone: "UTC", ...opts}).format(dt).replace(".", "");
    const weekday = fmt({weekday: "short"});
    const month = fmt({month: "short"});
    return {
        weekday: weekday.charAt(0).toUpperCase() + weekday.slice(1),
        day: d,
        month,
        long: (() => {
            const raw = fmt({weekday: "long", day: "numeric", month: "long"});
            return raw.charAt(0).toUpperCase() + raw.slice(1);
        })(),
    };
}

function formatRangeLabel(startISO, endISO) {
    const a = formatDateParts(startISO);
    const b = formatDateParts(endISO);
    if (a.month === b.month) return `${a.day} al ${b.day} de ${b.month}`;
    return `${a.day} de ${a.month} al ${b.day} de ${b.month}`;
}

function plainKey(s) {
    return String(s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[.]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

// Victoria / Llera map to the configured city names and stop codes; any other place is kept as typed.
function resolveEndpoint(raw) {
    const text = String(raw || "").trim().slice(0, MAX_PLACE_LEN);
    if (!text) return null;
    const key = plainKey(text);
    const labels = getCityLabels();
    if (["victoria", "ciudad victoria", "cd victoria", plainKey(labels.VIC)].includes(key)) {
        return {label: labels.VIC, stop: "VIC"};
    }
    if (["llera", "llera de canales", plainKey(labels.LLE)].includes(key)) {
        return {label: labels.LLE, stop: "LLE"};
    }
    // All-lowercase input ("monterrey") is shown capitalized.
    const label = text === text.toLowerCase()
        ? text.replace(/(^|\s)(\S)/g, (_, sp, ch) => sp + ch.toUpperCase())
        : text;
    return {label, stop: label};
}

function samePlace(a, b) {
    const x = resolveEndpoint(a);
    const y = resolveEndpoint(b);
    return !!x && !!y && plainKey(x.label) === plainKey(y.label);
}

// `direction` is only an internal bucket for custom routes (template key); the visible route uses the labels.
function directionForRoute(fromLabel) {
    return resolveEndpoint(fromLabel)?.stop === "LLE" ? "LLE_TO_VIC" : "VIC_TO_LLE";
}

function endpoints(direction, fromLabel, toLabel) {
    const from = resolveEndpoint(fromLabel);
    const to = resolveEndpoint(toLabel);
    if (from && to) return {from: from.label, to: to.label, fromStop: from.stop, toStop: to.stop};

    return direction === "VIC_TO_LLE"
        ? {from: "Ciudad Victoria", to: "Llera", fromStop: "VIC", toStop: "LLE"}
        : {from: "Llera", to: "Ciudad Victoria", fromStop: "LLE", toStop: "VIC"};
}

function routeLabelsFromRow(row) {
    const ep = endpoints(row?.direction, row?.from_label, row?.to_label);
    return {from_label: ep.from, to_label: ep.to};
}

function normalizeEvent(row) {
    if (!row) return null;
    const ep = endpoints(row.direction, row.from_label, row.to_label);
    const ev = {
        id: Number(row.id),
        slug: String(row.slug || ""),
        title: String(row.title || ""),
        tab_label: String(row.tab_label || row.title || "Especial"),
        icon: normalizeIconName(row.icon) || DEFAULT_ICON,
        description: String(row.description || ""),
        direction: row.direction,
        depart_time: hhmm(row.depart_time),
        return_time: row.return_time ? hhmm(row.return_time) : "",
        start_date: toISODate(row.start_date),
        end_date: toISODate(row.end_date),
        capacity_passengers: Math.max(0, Math.min(SPECIAL_MAX_CAP, Number(row.capacity_passengers || 0))),
        price_mxn: Number(row.price_mxn || 0),
        active: Number(row.active) === 1,
        template_id: row.template_id ? Number(row.template_id) : null,
        admin_only: Number(row.admin_only || 0) === 1,
        weekdays: parseWeekdays(row.weekdays),
        via_label: row.via_label ? String(row.via_label) : "",
        via_time: row.via_time ? hhmm(row.via_time) : "",
        via_mode: String(row.via_mode || "board") === "drop" ? "drop" : "board",
        min_fill_pct: Math.max(0, Math.min(100, Number(row.min_fill_pct || 0))),
        via_price_mxn: row.via_price_mxn === null || row.via_price_mxn === undefined ? null : Number(row.via_price_mxn),
        from_label: ep.from,
        to_label: ep.to,
        from_stop: ep.fromStop,
        to_stop: ep.toStop,
    };
    ev.is_round_trip = !!ev.return_time;
    ev.depart_label = formatTime12(ev.depart_time);
    ev.return_label = ev.return_time ? formatTime12(ev.return_time) : "";
    ev.via_stop = ev.via_label ? resolveEndpoint(ev.via_label)?.stop || ev.via_label : "";
    ev.via_label_time = ev.via_time ? formatTime12(ev.via_time) : "";
    ev.range_label = ev.start_date && ev.end_date ? formatRangeLabel(ev.start_date, ev.end_date) : "";
    return ev;
}

// "5,0" -> [5, 0]; vacio = todos los dias (0 = domingo ... 6 = sabado).
function parseWeekdays(raw) {
    const out = [];
    for (const part of String(raw || "").split(",")) {
        const n = Number.parseInt(part, 10);
        if (Number.isInteger(n) && n >= 0 && n <= 6 && !out.includes(n)) out.push(n);
    }
    return out;
}

function weekdayOfISO(iso) {
    const [y, m, d] = String(iso).split("-").map(Number);
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
}

// Estado de la regla de minimo de ocupacion de una salida: {needed, missing, ok}.
function fillStatus(ev, used) {
    const cap = Number(ev?.capacity_passengers || 0);
    const pct = Number(ev?.min_fill_pct || 0);
    if (!pct || !cap) return {needed: 0, missing: 0, ok: true, pct};
    // Con el 50% o mas de la unidad ya sale (redondeo hacia arriba: 7 lugares -> 4)
    const needed = Math.ceil((cap * pct) / 100);
    const missing = Math.max(0, needed - Number(used || 0));
    return {needed, missing, ok: missing === 0, pct};
}

// Hora de salida segun donde aborda el pasajero (parada intermedia = via_time).
function departTimeForStop(ev, fromStop) {
    if (ev?.via_mode === "board" && ev?.via_time && ev.via_stop && String(fromStop || "") === ev.via_stop) return ev.via_time;
    return ev?.depart_time || "";
}

function routeNote(ev) {
    if (!ev) return "";
    if (ev.admin_only) return ev.title; // la hora depende de donde aborda; el boleto ya la muestra
    const trip = ev.is_round_trip ? `viaje redondo, regreso ${ev.return_label}` : `salida ${ev.depart_label}`;
    return `${ev.title} (${trip})`;
}

/* -----------------------------
   Queries
----------------------------- */

async function listEvents(conn) {
    const [rows] = await conn.query(
        `SELECT *
         FROM transporte_special_events
         ORDER BY start_date DESC, id DESC`
    );
    return rows.map(normalizeEvent);
}

async function listPublicEvents(conn) {
    const [rows] = await conn.query(
        `SELECT *
         FROM transporte_special_events
         WHERE active = 1
           AND admin_only = 0
           AND end_date >= ?
         ORDER BY start_date, id`,
        [todayISO_MTY()]
    );
    return rows.map(normalizeEvent);
}

async function getEventBySlug(conn, slug) {
    const [[row]] = await conn.query(
        `SELECT * FROM transporte_special_events WHERE slug = ? LIMIT 1`,
        [String(slug || "").trim().toLowerCase()]
    );
    return normalizeEvent(row);
}

async function getEventById(conn, id) {
    const [[row]] = await conn.query(
        `SELECT * FROM transporte_special_events WHERE id = ? LIMIT 1`,
        [Number(id)]
    );
    return normalizeEvent(row);
}

async function getEventByTemplateId(conn, templateId) {
    if (!templateId) return null;
    const [[row]] = await conn.query(
        `SELECT se.*
         FROM transporte_special_events se
                  JOIN transporte_departure_templates dt ON dt.special_event_id = se.id
         WHERE dt.id = ?
         LIMIT 1`,
        [Number(templateId)]
    );
    return normalizeEvent(row);
}

// I keep one dedicated departure template per event, so trips/reservations/tickets reuse the regular flow.
async function syncEventTemplate(conn, eventId) {
    const [[ev]] = await conn.query(
        `SELECT * FROM transporte_special_events WHERE id = ? LIMIT 1`,
        [Number(eventId)]
    );
    if (!ev) return null;

    let templateId = Number(ev.template_id || 0);
    if (templateId) {
        const [[tpl]] = await conn.query(
            `SELECT id FROM transporte_departure_templates WHERE id = ? AND special_event_id = ? LIMIT 1`,
            [templateId, ev.id]
        );
        if (!tpl) templateId = 0;
    }

    const capacity = Math.max(0, Math.min(SPECIAL_MAX_CAP, Number(ev.capacity_passengers || 0)));
    const active = Number(ev.active) === 1 ? 1 : 0;

    if (templateId) {
        await conn.query(
            `UPDATE transporte_departure_templates
             SET direction=?, depart_time=?, capacity_passengers=?, active=?
             WHERE id = ? LIMIT 1`,
            [ev.direction, ev.depart_time, capacity, active, templateId]
        );
    } else {
        const [ins] = await conn.query(
            `INSERT INTO transporte_departure_templates(direction, depart_time, capacity_passengers, active, special_event_id)
             VALUES (?, ?, ?, ?, ?)`,
            [ev.direction, ev.depart_time, capacity, active, ev.id]
        );
        templateId = ins.insertId;
        await conn.query(
            `UPDATE transporte_special_events SET template_id = ? WHERE id = ?`,
            [templateId, ev.id]
        );
    }

    return templateId;
}

async function tripStatsByDate(conn, templateId, fromISO, toISO) {
    const [rows] = await conn.query(
        `
            SELECT t.id                       AS trip_id,
                   t.trip_date,
                   COALESCE(t.status, 'OPEN') AS trip_status,
                   t.notes                    AS trip_notes,
                   COALESCE(SUM(
                                    CASE
                                        WHEN r.type = 'PASSENGER'
                                            AND r.status IN ${ACTIVE_RESERVATION_STATUSES}
                                            THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                        ELSE 0
                                        END
                            ), 0)             AS used_seats
            FROM transporte_trips t
                     LEFT JOIN transporte_reservations r ON r.trip_id = t.id
                     LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                FROM transporte_reservation_passengers
                                GROUP BY reservation_id) rp ON rp.reservation_id = r.id
            WHERE t.template_id = ?
              AND t.trip_date BETWEEN ? AND ?
            GROUP BY t.id, t.trip_date, t.status, t.notes
        `,
        [Number(templateId), fromISO, toISO]
    );

    const map = new Map();
    for (const row of rows) map.set(toISODate(row.trip_date), row);
    return map;
}

// I build the day-by-day board (availability + bookable flag). includePast is for admin.
async function eventDays(conn, ev, {includePast = false} = {}) {
    if (!ev || !ev.start_date || !ev.end_date || ev.end_date < ev.start_date) return [];

    const today = todayISO_MTY();
    const nowHHMM = nowHHMM_MTY();
    const from = includePast ? ev.start_date : (ev.start_date > today ? ev.start_date : today);
    if (from > ev.end_date) return [];

    const stats = ev.template_id ? await tripStatsByDate(conn, ev.template_id, from, ev.end_date) : new Map();
    const cap = ev.capacity_passengers;

    const days = [];
    for (let d = from; d <= ev.end_date; d = addDaysISO(d, 1)) {
        if (ev.weekdays.length && !ev.weekdays.includes(weekdayOfISO(d))) continue;
        const st = stats.get(d);
        const used = Number(st?.used_seats || 0);
        const available = Math.max(0, cap - used);
        const tripStatus = String(st?.trip_status || "OPEN").toUpperCase();
        const past = d < today || (d === today && ev.depart_time <= nowHHMM);
        const parts = formatDateParts(d);

        days.push({
            date: d,
            ...parts,
            trip_id: st?.trip_id || null,
            trip_status: tripStatus,
            trip_notes: st?.trip_notes || "",
            used,
            capacity: cap,
            available,
            past,
            bookable: ev.active && !past && tripStatus === "OPEN" && available > 0,
        });
    }
    return days;
}

module.exports = {
    SPECIAL_MAX_CAP,
    MAX_PLACE_LEN,
    resolveEndpoint,
    samePlace,
    directionForRoute,
    routeLabelsFromRow,
    DEFAULT_ICON,
    ICON_CHOICES,
    normalizeIconName,
    DEFAULT_EVENT,
    todayISO_MTY,
    nowHHMM_MTY,
    isValidISODate,
    isValidHHMM,
    formatTime12,
    formatDateParts,
    normalizeEvent,
    parseWeekdays,
    departTimeForStop,
    fillStatus,
    routeNote,
    listEvents,
    listPublicEvents,
    getEventBySlug,
    getEventById,
    getEventByTemplateId,
    syncEventTemplate,
    eventDays,
};
