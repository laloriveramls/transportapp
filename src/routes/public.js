// src/routes/public.js

"use strict";

/* =========================
   Imports / Setup
   ========================= */

const express = require("express");
const crypto = require("crypto");
const QRCode = require("qrcode");
const PDFDocument = require("pdfkit");
const Stripe = require("stripe");

const {getRouteWeather} = require("../weather");
const {lanBaseUrl} = require("../devNetwork");
const {pool, hasDb} = require("../db");
const {requireDb} = require("../middleware/requireDb");
const {
    isPreviewMode,
    previewTemplates,
    previewPricing,
    previewAvailability,
    previewSpecialEvents,
} = require("../dev/previewData");
const specialEvents = require("../specialEvents");
const {sendTelegram, escapeHtml} = require("../notifications/telegram");
const {
    loadReservationSnapshot,
    newReservationMessage,
    paymentConfirmedMessage,
} = require("../notifications/reservationMessages");
const {
    getVicLocations,
    getCityLabels,
    resolveVicLocation,
    resolveVicLocationLabel,
    pricingForVicLocation,
    pricingForStops,
    directionFromStops,
    vicLocationFromStops,
    routeFromStops,
    formatRouteLabel,
    isValidStop,
    LLERA_CODE,
    LOCAL_PACKAGE_DEFAULT_MXN,
} = require("../locations");
const seo = require("../seo");

const router = express.Router();

const stripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY)
    : null;

/* =========================
   Constants
   ========================= */

// I keep a strict cap (also clamped by template capacity in DB).
const {MAX_TRIP_CAPACITY, MAX_PASSENGERS_PER_BOOKING, CHILD_AGE_MIN, CHILD_AGE_MAX} = require("../capacity");
const MAX_CAP = MAX_PASSENGERS_PER_BOOKING; // Max passengers per single booking (not the trip capacity).

const ALLOWED_PAYMENT_METHODS = new Set(["TAQUILLA", "TRANSFERENCIA", "ONLINE"]);
const ALLOWED_TYPES = new Set(["PASSENGER", "PACKAGE"]);

/* =========================
   Middleware / wrappers
   ========================= */

function safe(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res, next);
        } catch (e) {
            console.error(e);
            if (res.headersSent) return next(e);
            return res.status(500).render("maintenance", {
                title: "Algo salió mal",
                message: "Ocurrió un error temporal. Intenta más tarde.",
            });
        }
    };
}

/* =========================
   Basic helpers
   ========================= */

function directionLabel(direction) {
    return direction === "VIC_TO_LLE" ? "Victoria → Llera" : "Llera → Victoria";
}

// I compute folio from trip date + daily sequence (fallback to reservation id for legacy rows).
function folioFromReservation(id, dateStr, dailySeq) {
    const ymd = String(dateStr || "").replaceAll("-", "");
    const nRaw = Number(dailySeq);
    const n = Number.isFinite(nRaw) && nRaw > 0 ? nRaw : Number(id || 0);
    const seq = n > 0 ? String(n).padStart(3, "0") : "000";
    return `RES-${ymd}-${seq}`;
}

function moneyMXN(n) {
    const v = Number(n || 0);
    return Math.round(v * 100) / 100;
}

function makePublicToken() {
    return crypto.randomBytes(24).toString("base64url"); // Node 20 OK
}

/* =========================
   Public token (backfill for legacy)
   ========================= */

async function ensurePublicTokenByReservationId(reservationId) {
    reservationId = Number(reservationId);

    const [[row]] = await pool.query(
        `SELECT public_token
         FROM transporte_reservations
         WHERE id = ?
         LIMIT 1`,
        [reservationId]
    );

    if (!row) return null;

    const existing = String(row.public_token || "").trim();
    if (existing) return existing;

    // If old reservation doesn't have token yet, I generate and store one.
    // I retry a few times in case of ultra-rare unique collision.
    for (let i = 0; i < 5; i++) {
        const token = makePublicToken();
        try {
            await pool.query(
                `UPDATE transporte_reservations
                 SET public_token = ?
                 WHERE id = ?
                   AND (public_token IS NULL OR public_token = '')`,
                [token, reservationId]
            );

            // Read back to be safe (in case another request won the race).
            const [[again]] = await pool.query(
                `SELECT public_token
                 FROM transporte_reservations
                 WHERE id = ?
                 LIMIT 1`,
                [reservationId]
            );

            const finalTok = String(again?.public_token || "").trim();
            if (finalTok) return finalTok;
        } catch {
            // ignore and retry
        }
    }

    // If it still fails, I fall back to reading it (maybe another request set it).
    const [[finalRow]] = await pool.query(
        `SELECT public_token
         FROM transporte_reservations
         WHERE id = ?
         LIMIT 1`,
        [reservationId]
    );

    return String(finalRow?.public_token || "").trim() || null;
}

/* =========================
   Tickets helpers
   ========================= */

async function getTicketCodeByReservationId(reservationId) {
    const [[tk]] = await pool.query(
        `SELECT code
         FROM transporte_tickets
         WHERE reservation_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [Number(reservationId)]
    );
    return tk?.code ? String(tk.code) : "";
}

// I ensure a ticket exists (safe to call multiple times).
// Requires UNIQUE KEY on transporte_tickets.reservation_id (recommended).
async function ensureTicketForReservation(reservationId) {
    reservationId = Number(reservationId);

    const existing = await getTicketCodeByReservationId(reservationId);
    if (existing) return existing;

    const code = crypto.randomBytes(5).toString("hex").toUpperCase(); // 10 chars

    try {
        await pool.query(
            `INSERT INTO transporte_tickets(reservation_id, code, issued_at)
             VALUES (?, ?, NOW())`,
            [reservationId, code]
        );
        return code;
    } catch {
        // If race condition (two inserts), I read again.
        return await getTicketCodeByReservationId(reservationId);
    }
}

/* =========================
   Ida y vuelta (dos reservas ligadas por round_trip_group)
   ========================= */

const RESERVATION_WITH_TRIP_SQL = `
    SELECT r.*, t.trip_date, dt.direction, dt.depart_time, dt.special_event_id
    FROM transporte_reservations r
             JOIN transporte_trips t ON t.id = r.trip_id
             JOIN transporte_departure_templates dt ON dt.id = t.template_id
`;

// La otra reserva del grupo (ida si r es vuelta, y al revés). null si no es ida y vuelta.
async function loadRoundTripPartner(db, r) {
    if (!r?.round_trip_group) return null;
    const [[p]] = await db.query(
        `${RESERVATION_WITH_TRIP_SQL}
         WHERE r.round_trip_group = ?
           AND r.id <> ?
         LIMIT 1`,
        [r.round_trip_group, Number(r.id)]
    );
    return p || null;
}

// Ids de todas las reservas del grupo (incluida la propia). Sin grupo: solo la propia.
async function groupReservationIds(db, reservationId) {
    const [[row]] = await db.query(
        "SELECT round_trip_group FROM transporte_reservations WHERE id = ? LIMIT 1",
        [Number(reservationId)]
    );
    if (!row?.round_trip_group) return [Number(reservationId)];
    const [rows] = await db.query(
        "SELECT id FROM transporte_reservations WHERE round_trip_group = ? ORDER BY id",
        [row.round_trip_group]
    );
    return rows.map((x) => Number(x.id));
}

// Un solo pago en línea cubre todos los tramos: marca cada uno como pagado y emite su boleto.
// Devuelve los ids que cambiaron en esta llamada (para avisar una sola vez).
async function markGroupPaid(reservationId, session) {
    const ids = await groupReservationIds(pool, reservationId);
    const changed = [];
    for (const id of ids) {
        const [upd] = await pool.query(
            `UPDATE transporte_reservations
             SET status='PAID',
                 paid_at=NOW(),
                 stripe_session_id=COALESCE(stripe_session_id, ?),
                 stripe_payment_intent_id=?
             WHERE id = ?
               AND status <> 'PAID'
               AND UPPER(payment_method) = 'ONLINE'`,
            [session.id, session.payment_intent || null, id]
        );
        if (upd?.affectedRows === 1) changed.push(id);
        await ensureTicketForReservation(id);
    }
    return changed;
}

/* =========================
   Pricing (DB source of truth)
   ========================= */

async function getPricing(conn) {
    // I read pricing from transporte_settings (id=1). If missing, I fallback to 120.
    try {
        const [[row]] = await conn.query(
            `SELECT passenger_price_mxn, package_price_mxn, child_price_mxn
             FROM transporte_settings
             WHERE id = 1`
        );

        const passenger = Number(row?.passenger_price_mxn ?? 120);
        const pkg = Number(row?.package_price_mxn ?? 120);
        const child =
            row?.child_price_mxn != null && row?.child_price_mxn !== ""
                ? Number(row.child_price_mxn)
                : moneyMXN(passenger / 2);

        // Tarifa de paquetería local en Llera. Se lee aparte: si la columna aún no existe, uso el valor por omisión.
        let local = LOCAL_PACKAGE_DEFAULT_MXN;
        try {
            const [[lrow]] = await conn.query(
                `SELECT local_package_price_mxn FROM transporte_settings WHERE id = 1`
            );
            if (lrow?.local_package_price_mxn != null) local = Number(lrow.local_package_price_mxn);
        } catch {
            // columna pendiente de migrar
        }

        return {
            passenger_price_mxn: moneyMXN(passenger),
            package_price_mxn: moneyMXN(pkg),
            local_package_price_mxn: moneyMXN(local),
            child_price_mxn: moneyMXN(child),
        };
    } catch {
        return {passenger_price_mxn: 120, package_price_mxn: 120, local_package_price_mxn: LOCAL_PACKAGE_DEFAULT_MXN, child_price_mxn: 60};
    }
}

function computeTotalsWithPricing(type, adultSeats, pricing, childSeats = 0) {
    // PASSENGER: adults at full price, children 6-10 at child_price_mxn. PACKAGE: fixed price.
    const t = String(type || "").toUpperCase();
    const adults = Math.max(0, Number(adultSeats || 0));
    const children = Math.max(0, Number(childSeats || 0));

    const passengerUnit = moneyMXN(pricing.passenger_price_mxn);
    const packageUnit = moneyMXN(pricing.package_price_mxn);
    const childUnit = moneyMXN(
        pricing.child_price_mxn != null ? pricing.child_price_mxn : passengerUnit / 2
    );

    if (t !== "PASSENGER") {
        return {unit_price_mxn: packageUnit, amount_total_mxn: moneyMXN(packageUnit), child_seats: 0};
    }

    const totalPassengers = adults + children;
    const safeAdults = totalPassengers < 1 ? 1 : adults;
    const safeChildren = totalPassengers < 1 ? 0 : children;
    const total = moneyMXN(safeAdults * passengerUnit + safeChildren * childUnit);

    return {
        unit_price_mxn: passengerUnit,
        amount_total_mxn: total,
        child_seats: safeChildren,
    };
}

function computeTotalsFromReservation(r, pricing) {
    const totalSeats = Number(r?.seats || 1);
    const children = Number(r?.child_seats || 0);
    const adults = Math.max(0, totalSeats - children);
    const effectivePricing = r?.from_stop && r?.to_stop
        ? pricingForStops(pricing, r.from_stop, r.to_stop)
        : pricingForVicLocation(pricing, r?.vic_location);
    return computeTotalsWithPricing(r?.type, adults, effectivePricing, children);
}

function reserveViewData(extra = {}) {
    const pricing = extra.pricing || null;
    const baseUrl = extra.baseUrl || process.env.BASE_URL || "";
    return {
        vicLocations: getVicLocations(),
        cityLabels: getCityLabels(),
        // Límites de la reserva: la página los muestra y los usa para validar
        limits: {maxPassengers: MAX_PASSENGERS_PER_BOOKING, childAgeMin: CHILD_AGE_MIN, childAgeMax: CHILD_AGE_MAX},
        seoPage: "reserve",
        ...extra,
        jsonLd: extra.jsonLd || seo.reserveJsonLd({baseUrl, pricing}),
    };
}

/* =========================
   Trips helpers
   ========================= */

async function getOrCreateTrip(conn, templateId, tripDate) {
    const [rows] = await conn.query(
        "SELECT id, status FROM transporte_trips WHERE template_id=? AND trip_date=?",
        [templateId, tripDate]
    );

    if (rows.length) return {id: rows[0].id, status: rows[0].status || "OPEN"};

    try {
        const [ins] = await conn.query(
            "INSERT INTO transporte_trips(template_id, trip_date, status) VALUES (?, ?, 'OPEN')",
            [templateId, tripDate]
        );
        return {id: ins.insertId, status: "OPEN"};
    } catch {
        const [again] = await conn.query(
            "SELECT id, status FROM transporte_trips WHERE template_id=? AND trip_date=?",
            [templateId, tripDate]
        );
        return {id: again[0].id, status: again[0].status || "OPEN"};
    }
}

// I insert with a daily folio sequence + public token, retrying on unique collisions.
async function insertReservationWithFolio(conn, v) {
    for (let i = 0; i < 5; i++) {
        const publicToken = makePublicToken();
        try {
            const [[seqRow]] = await conn.query(
                `SELECT COALESCE(MAX(daily_seq), 0) + 1 AS next_seq
                 FROM transporte_reservations
                 WHERE folio_date = ?`,
                [v.trip_date]
            );
            const dailySeq = Number(seqRow?.next_seq || 1);

            const [ins] = await conn.query(
                `INSERT INTO transporte_reservations(trip_id, type, seats, child_seats, customer_name, phone,
                                                     package_details, vic_location, from_stop, to_stop,
                                                     payment_method, transfer_ref, status,
                                                     unit_price_mxn, amount_total_mxn,
                                                     public_token, folio_date, daily_seq,
                                                     round_trip_group, round_trip_leg)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    v.trip_id,
                    v.type,
                    v.seats,
                    v.child_seats,
                    v.customer_name,
                    v.phone,
                    v.package_details,
                    v.vic_location,
                    v.from_stop,
                    v.to_stop,
                    v.payment_method,
                    v.transfer_ref,
                    v.status,
                    v.unit_price_mxn,
                    v.amount_total_mxn,
                    publicToken,
                    v.trip_date,
                    dailySeq,
                    v.round_trip_group ?? null,
                    v.round_trip_leg ?? null,
                ]
            );

            return {
                reservationId: ins.insertId,
                publicToken,
                folio: folioFromReservation(ins.insertId, v.trip_date, dailySeq),
            };
        } catch (e) {
            if (String(e?.code) === "ER_DUP_ENTRY") continue;
            throw e;
        }
    }

    throw new Error("No pude generar token público. Intenta de nuevo.");
}

async function computeAvailable(conn, tripId) {
    // I compute remaining seats for a trip (only PASSENGER seats count) and clamp capacity to MAX_CAP.
    const [[row]] = await conn.query(
        `
            SELECT GREATEST(
                           LEAST(dt.capacity_passengers, ?) - COALESCE(
                                   SUM(
                                           CASE
                                               WHEN r.type = 'PASSENGER'
                                                   AND r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
                                                   THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                               ELSE 0
                                               END
                                   ),
                                   0
                                                              ),
                           0
                   ) AS available
            FROM transporte_trips t
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
                     LEFT JOIN transporte_reservations r ON r.trip_id = t.id
                     LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                FROM transporte_reservation_passengers
                                GROUP BY reservation_id) rp ON rp.reservation_id = r.id
            WHERE t.id = ?
            GROUP BY dt.capacity_passengers
        `,
        [MAX_TRIP_CAPACITY, tripId]
    );

    return Number(row?.available ?? 0);
}

/* =========================
   Time helpers (Monterrey)
   ========================= */

function todayISO_MTY() {
    return new Date().toLocaleDateString("en-CA", {timeZone: "America/Monterrey"}); // YYYY-MM-DD
}

function nowHHMM_MTY() {
    return new Date().toLocaleTimeString("en-GB", {
        timeZone: "America/Monterrey",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    }); // HH:MM 24h
}

function toHHMM_24(t) {
    const s = String(t || "").trim();

    // "6:30 AM" / "06:30 PM"
    const m = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (m) {
        let hh = Number(m[1] || 0);
        const mm = String(m[2] || "00").padStart(2, "0");
        const ap = String(m[3] || "").toUpperCase();

        if (ap === "AM") {
            if (hh === 12) hh = 0;
        } else if (ap === "PM") {
            if (hh !== 12) hh += 12;
        }
        return `${String(hh).padStart(2, "0")}:${mm}`;
    }

    // "6:30" / "06:30" / "06:30:00"
    const parts = s.split(":");
    if (parts.length >= 2) {
        const hh = String(parts[0] || "0").padStart(2, "0");
        const mm = String(parts[1] || "0").slice(0, 2).padStart(2, "0");
        return `${hh}:${mm}`;
    }

    return s; // fallback
}

/* =========================
   URL / Telegram helpers
   ========================= */

function buildBaseUrl(req) {
    return lanBaseUrl(req) || (process.env.BASE_URL || "").trim() || `${req.protocol}://${req.get("host")}`;
}

/* =========================
   Special events helpers
   ========================= */

async function loadPublicSpecialEvents(conn) {
    const events = await specialEvents.listPublicEvents(conn);
    for (const ev of events) {
        ev.days = await specialEvents.eventDays(conn, ev);
    }
    return events.filter((ev) => ev.days.length > 0);
}

// Reservation rows carry dt.special_event_id; I append the event note to the route label.
async function routeLabelForReservation(r, separator = " → ") {
    const base = formatRouteLabel(r.direction, r.vic_location, separator, r.from_stop, r.to_stop);
    if (!Number(r.special_event_id || 0)) return base;
    try {
        const ev = await specialEvents.getEventById(pool, r.special_event_id);
        return ev ? `${base}, ${specialEvents.routeNote(ev)}` : base;
    } catch {
        return base;
    }
}

// Fire-and-forget: notifications must never break the reservation/payment flow.
function notifyReservation(reservationId, buildMessage) {
    void (async () => {
        const kind = buildMessage === paymentConfirmedMessage ? "Pago confirmado" : "Nueva reserva";
        const fallback = {text: `${kind === "Pago confirmado" ? "✅" : "🆕"} <b>${kind}</b>\n<code>ID ${escapeHtml(reservationId)}</code>\n<i>Revisa el panel admin para ver los detalles.</i>`};
        let message = null;
        try {
            const snapshot = await loadReservationSnapshot(pool, reservationId);
            if (snapshot) message = buildMessage(snapshot);
        } catch (e) {
            console.error("Telegram reservation snapshot failed:", e?.message || e);
        }
        try {
            const result = await sendTelegram({...(message || fallback), disable_web_page_preview: true});
            if (message && result && !result.ok && result.status) {
                await sendTelegram({...fallback, disable_web_page_preview: true});
            }
        } catch (e) {
            console.error("Telegram reservation notify failed:", e?.message || e);
        }
    })();
}

function notifyNewReservation(reservationId) {
    notifyReservation(reservationId, newReservationMessage);
}

function notifyPaymentConfirmed(reservationId) {
    notifyReservation(reservationId, paymentConfirmedMessage);
}

/* =========================
   Routes: Home / Reserve / Availability
   ========================= */

// Clima de las dos ciudades de la ruta (no depende de la base de datos)
router.get("/clima", async (req, res) => {
    try {
        const places = await getRouteWeather();
        res.set("Cache-Control", places.length ? "public, max-age=600" : "no-store");
        res.json({ places });
    } catch (e) {
        console.error("No pude armar el clima:", e.message || e);
        res.json({ places: [] });
    }
});

// En Navidad se usa la portada navideña (en Año Nuevo la portada normal se viste con su propia decoración)
function homeView(res) {
    return res.locals.navidadSitio ? "index_navidad" : "index";
}

router.get(
    "/",
    requireDb,
    safe(async (req, res) => {
        if (isPreviewMode()) {
            const pricing = previewPricing();
            const templates = previewTemplates();
            const vicLocations = getVicLocations();
            const cityLabels = getCityLabels();
            return res.render(homeView(res), {
                templates,
                vicLocations,
                cityLabels,
                pricing,
                specialEvents: previewSpecialEvents(),
                seoPage: "home",
                faqs: seo.homeFaqs(pricing, vicLocations, {templates}),
                jsonLd: seo.homeJsonLd({
                    baseUrl: buildBaseUrl(req),
                    templates,
                    pricing,
                    vicLocations,
                }),
            });
        }

        const [templates] = await pool.query(`
            SELECT direction, depart_time
            FROM transporte_departure_templates
            WHERE active = 1
              AND special_event_id = 0
            ORDER BY depart_time
        `);

        const conn = await pool.getConnection();
        try {
            const pricing = await getPricing(conn);
            const vicLocations = getVicLocations();
            const cityLabels = getCityLabels();
            let homeSpecialEvents = [];
            try {
                homeSpecialEvents = await loadPublicSpecialEvents(conn);
            } catch (e) {
                console.error("No pude cargar viajes especiales:", e.message || e);
            }
            res.render(homeView(res), {
                templates,
                vicLocations,
                cityLabels,
                pricing,
                specialEvents: homeSpecialEvents,
                seoPage: "home",
                faqs: seo.homeFaqs(pricing, vicLocations, {templates}),
                jsonLd: seo.homeJsonLd({
                    baseUrl: buildBaseUrl(req),
                    templates,
                    pricing,
                    vicLocations,
                }),
            });
        } finally {
            conn.release();
        }
    })
);

router.get(
    "/reserve",
    requireDb,
    safe(async (req, res) => {
        if (isPreviewMode()) {
            return res.render("reserve", reserveViewData({error: null, pricing: previewPricing()}));
        }

        // I pass pricing to the UI so it can show correct totals.
        const conn = await pool.getConnection();
        try {
            const pricing = await getPricing(conn);
            res.render("reserve", reserveViewData({error: null, pricing}));
        } finally {
            conn.release();
        }
    })
);

router.get(
    "/availability",
    requireDb,
    safe(async (req, res) => {
        const {date, direction} = req.query;

        if (!date || !direction) {
            return res.status(400).json({ok: false, message: "Faltan parámetros: date, direction"});
        }

        if (isPreviewMode()) {
            const seatsWanted = Math.max(0, Math.min(MAX_CAP, Number(req.query.seats || 1)));
            return res.json({
                date,
                direction,
                seatsWanted,
                results: previewAvailability(direction),
            });
        }

        // I allow 0 for PACKAGE and clamp up to MAX_CAP.
        const seatsWanted = Math.max(0, Math.min(MAX_CAP, Number(req.query.seats || 1)));

        // I filter past dates/times using Monterrey time.
        const today = todayISO_MTY();
        const nowHHMM = nowHHMM_MTY();

        if (String(date) < today) {
            return res.json({date, direction, seatsWanted, results: []});
        }

        const isToday = String(date) === today;

        const conn = await pool.getConnection();
        try {
            // I DO NOT create trips here. I only read existing ones (if any),
            // and compute availability safely. If a trip doesn't exist, it's treated as OPEN with full capacity.
            const [rows] = await conn.query(
                `
                    SELECT dt.id                      AS template_id,
                           dt.depart_time,
                           dt.capacity_passengers,
                           t.id                       AS trip_id,
                           COALESCE(t.status, 'OPEN') AS trip_status,
                           GREATEST(
                                   LEAST(dt.capacity_passengers, ?) - COALESCE(
                                           SUM(
                                                   CASE
                                                       WHEN r.type = 'PASSENGER'
                                                           AND
                                                            r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
                                                           THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                                       ELSE 0
                                                       END
                                           ),
                                           0
                                                                      ),
                                   0
                           )                          AS available
                    FROM transporte_departure_templates dt
                             LEFT JOIN transporte_trips t
                                       ON t.template_id = dt.id
                                           AND t.trip_date = ?
                             LEFT JOIN transporte_reservations r
                                       ON r.trip_id = t.id
                             LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                        FROM transporte_reservation_passengers
                                        GROUP BY reservation_id) rp ON rp.reservation_id = r.id
                    WHERE dt.active = 1
                      AND dt.special_event_id = 0
                      AND dt.direction = ?
                    GROUP BY dt.id, dt.depart_time, dt.capacity_passengers, t.id, t.status
                    ORDER BY dt.depart_time
                `,
                [MAX_TRIP_CAPACITY, String(date), String(direction)]
            );

            const results = [];

            for (const row of rows) {
                const depHHMM = toHHMM_24(row.depart_time);

                // I hide past times only if date is today.
                if (isToday && depHHMM <= nowHHMM) continue;

                // I respect disabled trips for that date (only if a trip exists and its status is not OPEN).
                const st = String(row.trip_status || "OPEN").toUpperCase();
                if (st !== "OPEN") continue;

                const available = Number(row.available ?? 0);

                // I optionally filter by seatsWanted if needed (PASSENGER flow).
                if (seatsWanted > 0 && available < seatsWanted) continue;

                results.push({time: row.depart_time, available});
            }

            return res.json({date, direction, seatsWanted, results});
        } finally {
            conn.release();
        }
    })
);


/* =========================
   Route: Create reservation (anti-sobreventa)
   ========================= */

router.post(
    "/reserve",
    requireDb,
    safe(async (req, res) => {
        let {
            trip_date,
            depart_time,
            customer_name,
            phone,
            type,
            package_details,
            payment_method,
            transfer_ref,
            from_stop,
            to_stop,
        } = req.body;

        customer_name = String(customer_name || "").trim();
        phone = String(phone || "").trim();
        package_details = String(package_details || "").trim();
        from_stop = String(from_stop || "").trim().toUpperCase();
        to_stop = String(to_stop || "").trim().toUpperCase();

        type = String(type || "PASSENGER").trim().toUpperCase();
        // Paquetería local en Llera: es un paquete con origen y destino en Llera, sobre un horario que sale de Llera.
        const isLocalPackage = type === "PACKAGE_LOCAL";
        if (isLocalPackage) {
            type = "PACKAGE";
            from_stop = LLERA_CODE;
            to_stop = LLERA_CODE;
        }
        if (!ALLOWED_TYPES.has(type)) {
            return res.status(400).render("reserve", reserveViewData({error: "Tipo de reserva no válido."}));
        }

        payment_method = String(payment_method || "TAQUILLA").trim().toUpperCase();
        if (!ALLOWED_PAYMENT_METHODS.has(payment_method)) {
            return res.status(400).render("reserve", reserveViewData({error: "Método de pago no válido."}));
        }

        if (!isValidStop(from_stop) || !isValidStop(to_stop)) {
            return res.status(400).render("reserve", reserveViewData({error: "Origen o destino no válido."}));
        }

        const direction = isLocalPackage ? "LLE_TO_VIC" : directionFromStops(from_stop, to_stop);
        if (!direction) {
            return res.status(400).render("reserve", reserveViewData({
                error: "Ruta no válida. El viaje debe conectar Ciudad Victoria o Llera con una parada o ciudad de destino.",
            }));
        }

        const vic_location = vicLocationFromStops(from_stop, to_stop);

        transfer_ref = String(transfer_ref || "").trim();
        if (!transfer_ref) transfer_ref = null;

        const status = payment_method === "TAQUILLA" ? "PAY_AT_BOARDING" : "PENDING_PAYMENT";

        let seats = 0;
        let childSeats = 0;
        if (type === "PASSENGER") {
            const wantedAdults = Number(req.body.seats || 1);
            const wantedChildren = Number(req.body.child_seats || 0);
            const adults = Math.max(0, Math.min(MAX_CAP, wantedAdults));
            childSeats = Math.max(0, Math.min(MAX_CAP, wantedChildren));
            seats = adults + childSeats;
            if (seats < 1) seats = 1;
            if (seats > MAX_CAP) {
                return res.status(400).render("reserve", reserveViewData({
                    error: `Máximo ${MAX_CAP} pasajeros por salida (adultos + niños).`,
                }));
            }
        }

        let passengerNames = req.body.passenger_names || [];
        if (typeof passengerNames === "string") passengerNames = [passengerNames];
        passengerNames = passengerNames.map((s) => String(s).trim()).filter(Boolean);

        // ✅ I block reservations for past dates/times (Monterrey time).
        trip_date = String(trip_date || "").trim();
        depart_time = String(depart_time || "").trim();

        const today = todayISO_MTY();
        const nowHHMM = nowHHMM_MTY();

        if (!trip_date) {
            return res.status(400).render("reserve", reserveViewData({error: "Selecciona una fecha válida."}));
        }
        if (!depart_time) {
            return res.status(400).render("reserve", reserveViewData({error: "Selecciona un horario disponible."}));
        }

        if (trip_date < today) {
            return res.status(400).render("reserve", reserveViewData({error: "No puedes reservar en fechas pasadas."}));
        }

        if (trip_date === today) {
            const depHHMM = toHHMM_24(depart_time);
            if (depHHMM <= nowHHMM) {
                return res.status(400).render("reserve", reserveViewData({error: "Ese horario ya pasó. Elige otra hora."}));
            }
        }

        // Ida y vuelta: solo pasaje. La vuelta usa la ruta inversa y los mismos viajeros.
        const wantsRoundTrip = type === "PASSENGER" && String(req.body.round_trip || "") === "1";
        let returnDate = "";
        let returnTime = "";
        if (wantsRoundTrip) {
            returnDate = String(req.body.return_date || "").trim();
            returnTime = String(req.body.return_time || "").trim();
            const backError =
                !returnDate ? "Selecciona la fecha de tu regreso."
                    : !returnTime ? "Selecciona el horario de tu regreso."
                        : returnDate < trip_date ? "El regreso no puede ser antes de la ida."
                            : (returnDate === trip_date && toHHMM_24(returnTime) <= toHHMM_24(depart_time))
                                ? "El regreso debe salir después de tu ida."
                                : "";
            if (backError) return res.status(400).render("reserve", reserveViewData({error: backError}));
        }
        const roundTripGroup = wantsRoundTrip ? crypto.randomBytes(12).toString("hex") : null;

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();

            // ✅ pricing source of truth (inside TX)
            const pricing = await getPricing(conn);
            const effectivePricing = pricingForStops(pricing, from_stop, to_stop);
            const adultSeats = type === "PASSENGER" ? Math.max(0, seats - childSeats) : 0;
            const {unit_price_mxn, amount_total_mxn, child_seats: childSeatsStored} =
                computeTotalsWithPricing(type, adultSeats, effectivePricing, childSeats);
            childSeats = childSeatsStored;

            const [[template]] = await conn.query(
                `
                    SELECT id
                    FROM transporte_departure_templates
                    WHERE active = 1
                      AND special_event_id = 0
                      AND direction = ?
                      AND depart_time = ?
                `,
                [direction, depart_time]
            );
            if (!template) throw new Error("Horario no válido.");

            const trip = await getOrCreateTrip(conn, template.id, trip_date);

            const [[tr]] = await conn.query(
                "SELECT id, status FROM transporte_trips WHERE id=? FOR UPDATE",
                [trip.id]
            );

            const st = String(tr?.status || "OPEN").toUpperCase();
            if (st !== "OPEN") {
                await conn.rollback();
                const pricing2 = await getPricing(conn).catch(() => null);
                return res.status(400).render("reserve", reserveViewData({
                    error: "Ese horario está deshabilitado para esa fecha. Elige otra hora.",
                    pricing: pricing2 || undefined,
                }));
            }

            const available = await computeAvailable(conn, trip.id);

            if (type === "PASSENGER" && available < seats) {
                await conn.rollback();
                const pricing2 = await getPricing(conn).catch(() => null);
                return res.status(409).render("reserve", reserveViewData({
                    error: "Ya no hay cupo para esa salida. Elige otra hora.",
                    pricing: pricing2 || undefined,
                }));
            }

            if (!customer_name) {
                await conn.rollback();
                const pricing2 = await getPricing(conn).catch(() => null);
                return res.status(400).render("reserve", reserveViewData({
                    error: "Completa el nombre de contacto.",
                    pricing: pricing2 || undefined,
                }));
            }

            if (type === "PACKAGE") {
                if (!package_details) {
                    await conn.rollback();
                    const pricing2 = await getPricing(conn).catch(() => null);
                    return res.status(400).render("reserve", reserveViewData({
                        error: "Completa el detalle de paquetería.",
                        pricing: pricing2 || undefined,
                    }));
                }
                passengerNames = [];
            } else {
                if (passengerNames.length > 0 && passengerNames.length !== seats) {
                    await conn.rollback();
                    const pricing2 = await getPricing(conn).catch(() => null);
                    return res.status(400).render("reserve", reserveViewData({
                        error: `Si capturas nombres, deben ser ${seats} (uno por viajero). O déjalo vacío para reservar rápido.`,
                        pricing: pricing2 || undefined,
                    }));
                }
            }

            const {reservationId, publicToken, folio} = await insertReservationWithFolio(conn, {
                trip_id: trip.id,
                type,
                seats,
                child_seats: type === "PASSENGER" ? childSeats : 0,
                customer_name,
                phone,
                package_details: type === "PACKAGE" ? package_details : null,
                vic_location,
                from_stop,
                to_stop,
                payment_method,
                transfer_ref,
                status,
                unit_price_mxn,
                amount_total_mxn,
                trip_date,
                round_trip_group: roundTripGroup,
                round_trip_leg: wantsRoundTrip ? "OUT" : null,
            });

            if (type === "PASSENGER" && passengerNames.length) {
                const placeholders = passengerNames.map(() => "(?, ?)").join(",");
                const params = passengerNames.flatMap((n) => [reservationId, n]);

                await conn.query(
                    `INSERT INTO transporte_reservation_passengers(reservation_id, passenger_name)
                     VALUES ${placeholders}`,
                    params
                );
            }

            // Ida y vuelta: segundo tramo en la misma transacción (si algo falla, no queda ninguno).
            let backReservationId = null;
            if (wantsRoundTrip) {
                const backDirection = direction === "VIC_TO_LLE" ? "LLE_TO_VIC" : "VIC_TO_LLE";
                const [[backTemplate]] = await conn.query(
                    `
                        SELECT id
                        FROM transporte_departure_templates
                        WHERE active = 1
                          AND special_event_id = 0
                          AND direction = ?
                          AND depart_time = ?
                    `,
                    [backDirection, returnTime]
                );
                if (!backTemplate) throw new Error("El horario de regreso no es válido.");

                const backTrip = await getOrCreateTrip(conn, backTemplate.id, returnDate);
                const [[backRow]] = await conn.query(
                    "SELECT id, status FROM transporte_trips WHERE id=? FOR UPDATE",
                    [backTrip.id]
                );
                if (String(backRow?.status || "OPEN").toUpperCase() !== "OPEN") {
                    await conn.rollback();
                    return res.status(400).render("reserve", reserveViewData({
                        error: "El horario de regreso está deshabilitado para esa fecha. Elige otra hora.",
                    }));
                }

                const backAvailable = await computeAvailable(conn, backTrip.id);
                if (backAvailable < seats) {
                    await conn.rollback();
                    return res.status(409).render("reserve", reserveViewData({
                        error: "Ya no hay cupo para tu regreso en esa salida. Elige otra hora.",
                    }));
                }

                const backPricing = pricingForStops(pricing, to_stop, from_stop);
                const backTotals = computeTotalsWithPricing(type, adultSeats, backPricing, childSeats);

                const back = await insertReservationWithFolio(conn, {
                    trip_id: backTrip.id,
                    type,
                    seats,
                    child_seats: childSeats,
                    customer_name,
                    phone,
                    package_details: null,
                    vic_location: vicLocationFromStops(to_stop, from_stop),
                    from_stop: to_stop,
                    to_stop: from_stop,
                    payment_method,
                    transfer_ref,
                    status,
                    unit_price_mxn: backTotals.unit_price_mxn,
                    amount_total_mxn: backTotals.amount_total_mxn,
                    trip_date: returnDate,
                    round_trip_group: roundTripGroup,
                    round_trip_leg: "BACK",
                });
                backReservationId = back.reservationId;

                if (passengerNames.length) {
                    const placeholders = passengerNames.map(() => "(?, ?)").join(",");
                    const params = passengerNames.flatMap((n) => [backReservationId, n]);
                    await conn.query(
                        `INSERT INTO transporte_reservation_passengers(reservation_id, passenger_name)
                         VALUES ${placeholders}`,
                        params
                    );
                }
            }

            await conn.commit();

            // ✅ I notify the admin after commit (so I never notify on failed TX).
            notifyNewReservation(reservationId);
            if (backReservationId) notifyNewReservation(backReservationId);

            // Continue normal flow (en ida y vuelta se paga y se consulta desde el tramo de ida)
            if (payment_method === "ONLINE") {
                return res.redirect(`/checkout/t/${encodeURIComponent(publicToken)}`);
            }
            return res.redirect(`/pay/t/${encodeURIComponent(publicToken)}`);
        } catch (e) {
            await conn.rollback();

            let pricing = null;
            try {
                const conn2 = await pool.getConnection();
                try {
                    pricing = await getPricing(conn2);
                } finally {
                    conn2.release();
                }
            } catch {
            }

            return res.status(500).render("reserve", reserveViewData({error: e.message, pricing: pricing || undefined}));
        } finally {
            conn.release();
        }
    })
);

/* =========================
   Routes: Special events (ej. Feria)
   ========================= */

async function computeUsedSeats(conn, tripId) {
    const [[row]] = await conn.query(
        `
            SELECT COALESCE(SUM(
                                    CASE
                                        WHEN r.type = 'PASSENGER'
                                            AND r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
                                            THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                        ELSE 0
                                        END
                            ), 0) AS used
            FROM transporte_reservations r
                     LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                FROM transporte_reservation_passengers
                                GROUP BY reservation_id) rp ON rp.reservation_id = r.id
            WHERE r.trip_id = ?
        `,
        [tripId]
    );
    return Number(row?.used ?? 0);
}

function specialViewData(req, ev, days, extra = {}) {
    const baseUrl = buildBaseUrl(req).replace(/\/+$/, "");
    return {
        ev,
        days,
        error: null,
        values: {},
        canonicalUrl: `${baseUrl}/especial/${encodeURIComponent(ev.slug)}`,
        ...extra,
    };
}

function renderSpecialNotFound(res) {
    return res.status(404).render("maintenance", {
        title: "Viaje especial no disponible",
        message: "Este viaje especial ya no está disponible. Revisa los horarios regulares en el inicio.",
    });
}

router.get(
    "/especial/:slug",
    requireDb,
    safe(async (req, res) => {
        const slug = String(req.params.slug || "").trim().toLowerCase();

        if (isPreviewMode()) {
            const ev = previewSpecialEvents().find((x) => x.slug === slug);
            if (!ev) return renderSpecialNotFound(res);
            return res.render("special", specialViewData(req, ev, ev.days, {
                values: {trip_date: String(req.query.date || "")},
            }));
        }

        const conn = await pool.getConnection();
        try {
            const ev = await specialEvents.getEventBySlug(conn, slug);
            if (!ev || ev.admin_only || !ev.active || ev.end_date < specialEvents.todayISO_MTY()) return renderSpecialNotFound(res);

            const days = await specialEvents.eventDays(conn, ev);
            return res.render("special", specialViewData(req, ev, days, {
                values: {trip_date: String(req.query.date || "")},
            }));
        } finally {
            conn.release();
        }
    })
);

router.post(
    "/especial/:slug/reserve",
    requireDb,
    safe(async (req, res) => {
        if (isPreviewMode()) {
            return res.status(503).render("maintenance", {
                title: "Vista previa",
                message: "Las reservas no están disponibles en modo vista previa.",
            });
        }

        const slug = String(req.params.slug || "").trim().toLowerCase();
        const values = {
            trip_date: String(req.body.trip_date || "").trim(),
            seats: Number.parseInt(req.body.seats, 10) || 1,
            customer_name: String(req.body.customer_name || "").trim(),
            phone: String(req.body.phone || "").trim(),
            payment_method: String(req.body.payment_method || "TAQUILLA").trim().toUpperCase(),
            transfer_ref: String(req.body.transfer_ref || "").trim(),
            passenger_names: [].concat(req.body.passenger_names || [])
                .map((s) => String(s).trim().slice(0, 120))
                .filter(Boolean),
        };

        const conn = await pool.getConnection();
        try {
            const ev = await specialEvents.getEventBySlug(conn, slug);
            if (!ev || ev.admin_only || !ev.active || !ev.template_id || ev.end_date < specialEvents.todayISO_MTY()) {
                return renderSpecialNotFound(res);
            }

            const fail = async (status, error) => {
                const days = await specialEvents.eventDays(conn, ev);
                return res.status(status).render("special", specialViewData(req, ev, days, {error, values}));
            };

            const {trip_date, seats, customer_name, phone, payment_method, passenger_names: passengerNames} = values;
            const transfer_ref = values.transfer_ref || null;

            if (!specialEvents.isValidISODate(trip_date) || trip_date < ev.start_date || trip_date > ev.end_date) {
                return fail(400, "Selecciona una fecha válida del viaje especial.");
            }
            const today = specialEvents.todayISO_MTY();
            if (trip_date < today || (trip_date === today && ev.depart_time <= specialEvents.nowHHMM_MTY())) {
                return fail(400, "Esa salida ya pasó. Elige otra fecha.");
            }
            if (seats < 1 || seats > ev.capacity_passengers) {
                return fail(400, `Puedes reservar de 1 a ${ev.capacity_passengers} lugares.`);
            }
            if (!customer_name) return fail(400, "Completa el nombre de contacto.");
            if (phone.replace(/\D/g, "").length < 10) return fail(400, "Ingresa un teléfono válido (10 dígitos).");
            if (passengerNames.length > 0 && passengerNames.length !== seats) {
                return fail(400, `Si capturas nombres, deben ser ${seats} (uno por pasajero).`);
            }
            if (!ALLOWED_PAYMENT_METHODS.has(payment_method)) return fail(400, "Método de pago no válido.");

            const unitPrice = moneyMXN(ev.price_mxn);
            const total = moneyMXN(unitPrice * seats);
            const status = payment_method === "TAQUILLA" ? "PAY_AT_BOARDING" : "PENDING_PAYMENT";

            let created;
            await conn.beginTransaction();
            try {
                const trip = await getOrCreateTrip(conn, ev.template_id, trip_date);
                const [[tr]] = await conn.query(
                    "SELECT id, status FROM transporte_trips WHERE id=? FOR UPDATE",
                    [trip.id]
                );

                if (String(tr?.status || "OPEN").toUpperCase() !== "OPEN") {
                    await conn.rollback();
                    return fail(400, "Esa fecha está deshabilitada. Elige otra.");
                }

                const available = Math.max(0, ev.capacity_passengers - await computeUsedSeats(conn, trip.id));
                if (available < seats) {
                    await conn.rollback();
                    return fail(409, available > 0
                        ? `Solo quedan ${available} lugar${available === 1 ? "" : "es"} para esa fecha.`
                        : "Ya no hay lugares para esa fecha. Elige otra.");
                }

                created = await insertReservationWithFolio(conn, {
                    trip_id: trip.id,
                    type: "PASSENGER",
                    seats,
                    child_seats: 0,
                    customer_name,
                    phone,
                    package_details: null,
                    vic_location: null,
                    from_stop: ev.from_stop,
                    to_stop: ev.to_stop,
                    payment_method,
                    transfer_ref,
                    status,
                    unit_price_mxn: unitPrice,
                    amount_total_mxn: total,
                    trip_date,
                });

                if (passengerNames.length) {
                    await conn.query(
                        `INSERT INTO transporte_reservation_passengers(reservation_id, passenger_name)
                         VALUES ${passengerNames.map(() => "(?, ?)").join(",")}`,
                        passengerNames.flatMap((n) => [created.reservationId, n])
                    );
                }

                await conn.commit();
            } catch (e) {
                await conn.rollback();
                throw e;
            }

            notifyNewReservation(created.reservationId);

            const tokenPath = encodeURIComponent(created.publicToken);
            if (payment_method === "ONLINE") return res.redirect(`/checkout/t/${tokenPath}`);
            return res.redirect(`/pay/t/${tokenPath}`);
        } finally {
            conn.release();
        }
    })
);

/* =========================
   Routes: Checkout + Pay
   ========================= */

router.get(
    "/checkout/t/:token",
    requireDb,
    safe(async (req, res) => {
        const token = String(req.params.token || "").trim();

        const [[r]] = await pool.query(
            `
                SELECT r.*, t.trip_date, dt.direction, dt.depart_time, dt.special_event_id
                FROM transporte_reservations r
                         JOIN transporte_trips t ON t.id = r.trip_id
                         JOIN transporte_departure_templates dt ON dt.id = t.template_id
                WHERE r.public_token = ?
                LIMIT 1
            `,
            [token]
        );
        if (!r) return res.status(404).send("Reserva no encontrada.");

        // Ida y vuelta: se paga una sola vez desde el tramo de ida
        let partner = await loadRoundTripPartner(pool, r);
        if (partner && r.round_trip_leg === "BACK") {
            return res.redirect(`/checkout/t/${encodeURIComponent(partner.public_token)}`);
        }

        const pm = String(r.payment_method || "").toUpperCase();
        if (pm !== "ONLINE") return res.redirect(`/pay/t/${encodeURIComponent(token)}`);

        const folio = folioFromReservation(r.id, r.trip_date, r.daily_seq);

        let total =
            r.amount_total_mxn != null && r.amount_total_mxn !== ""
                ? Number(r.amount_total_mxn)
                : null;

        if (total == null) {
            const conn = await pool.getConnection();
            try {
                const pricing = await getPricing(conn);
                total = computeTotalsFromReservation(r, pricing).amount_total_mxn;
            } finally {
                conn.release();
            }
        }

        const stripePublishableKey = process.env.STRIPE_PUBLISHABLE_KEY || "";
        if (!stripePublishableKey) {
            return res.status(503).render("maintenance", {
                title: "Pago no disponible",
                message: "Falta STRIPE_PUBLISHABLE_KEY.",
            });
        }

        if (partner) total = moneyMXN(Number(total || 0) + Number(partner.amount_total_mxn || 0));

        return res.render("checkout", {
            r,
            folio,
            total,
            directionLabel,
            stripePublishableKey,
            publicToken: token,
            routeLabel: await routeLabelForReservation(r),
            partner,
            partnerFolio: partner ? folioFromReservation(partner.id, partner.trip_date, partner.daily_seq) : "",
            partnerRouteLabel: partner ? await routeLabelForReservation(partner) : "",
        });
    })
);

router.get(
    "/pay/t/:token",
    requireDb,
    safe(async (req, res) => {
        const token = String(req.params.token || "").trim();

        const [[r]] = await pool.query(
            `
                SELECT r.*, t.trip_date, dt.direction, dt.depart_time, dt.special_event_id
                FROM transporte_reservations r
                         JOIN transporte_trips t ON t.id = r.trip_id
                         JOIN transporte_departure_templates dt ON dt.id = t.template_id
                WHERE r.public_token = ?
                LIMIT 1
            `,
            [token]
        );
        if (!r) return res.status(404).send("Reserva no encontrada.");

        // Ida y vuelta: el pago y el resumen viven en el tramo de ida
        const partner = await loadRoundTripPartner(pool, r);
        if (partner && r.round_trip_leg === "BACK" && String(r.payment_method || "").toUpperCase() === "ONLINE" && String(r.status || "").toUpperCase() !== "PAID") {
            const qs0 = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
            return res.redirect(`/pay/t/${encodeURIComponent(partner.public_token)}${qs0}`);
        }

        let ticketCode = await getTicketCodeByReservationId(r.id);
        const routeLabel = await routeLabelForReservation(r);
        const legExtra = async () => {
            if (!partner) return {};
            let partnerTicketCode = await getTicketCodeByReservationId(partner.id);
            if (String(partner.status || "").toUpperCase() === "PAID" && !partnerTicketCode) {
                partnerTicketCode = await ensureTicketForReservation(partner.id);
            }
            return {
                partner,
                partnerTicketCode,
                partnerFolio: folioFromReservation(partner.id, partner.trip_date, partner.daily_seq),
                partnerRouteLabel: await routeLabelForReservation(partner),
            };
        };

        const pm = String(r.payment_method || "").toUpperCase();
        let st = String(r.status || "").toUpperCase();

        const sid = String(req.query.session_id || "").trim();
        if (pm === "ONLINE" && st !== "PAID" && sid && stripe) {
            try {
                const session = await stripe.checkout.sessions.retrieve(sid);
                if (session?.payment_status === "paid") {
                    const changed = await markGroupPaid(r.id, session);
                    st = "PAID";
                    r.status = "PAID";
                    if (partner) partner.status = "PAID";
                    changed.forEach((id) => notifyPaymentConfirmed(id));
                }
            } catch {
            }
        }

        // If online and no sid:
        if (pm === "ONLINE" && st !== "PAID" && !sid) {
            if (st === "EXPIRED") {
                const folio = folioFromReservation(r.id, r.trip_date, r.daily_seq);
                return res.render("pay", {
                    r,
                    folio,
                    directionLabel,
                    ticketCode,
                    publicToken: token,
                    expired: true,
                    routeLabel,
                    ...(await legExtra()),
                });
            }
            return res.redirect(`/checkout/t/${encodeURIComponent(token)}`);
        }

        if (st === "PAID" && !ticketCode) ticketCode = await ensureTicketForReservation(r.id);

        const folio = folioFromReservation(r.id, r.trip_date, r.daily_seq);
        return res.render("pay", {
            r,
            folio,
            directionLabel,
            ticketCode,
            publicToken: token,
            routeLabel,
            ...(await legExtra()),
        });
    })
);

/* =========================
   Routes: Ticket views
   ========================= */

router.get(
    "/ticket/:code",
    requireDb,
    safe(async (req, res) => {
        const {code} = req.params;

        const [[row]] = await pool.query(
            `
                SELECT tk.code,
                       tk.issued_at,
                       r.id                                                        AS reservation_id,
                       r.customer_name,
                       r.phone,
                       r.type,
                       r.seats,
                       r.package_details,
                       r.vic_location,
                       r.payment_method,
                       r.daily_seq,
                       r.unit_price_mxn,
                       r.amount_total_mxn,
                       t.trip_date,
                       dt.direction,
                       dt.depart_time,
                       GROUP_CONCAT(p.passenger_name ORDER BY p.id SEPARATOR ', ') AS passenger_names
                FROM transporte_tickets tk
                         JOIN transporte_reservations r ON r.id = tk.reservation_id
                         JOIN transporte_trips t ON t.id = r.trip_id
                         JOIN transporte_departure_templates dt ON dt.id = t.template_id
                         LEFT JOIN transporte_reservation_passengers p ON p.reservation_id = r.id
                WHERE tk.code = ?
                GROUP BY tk.code, tk.issued_at, r.id, r.customer_name, r.phone, r.type, r.seats, r.package_details,
                         r.payment_method, r.daily_seq, r.unit_price_mxn, r.amount_total_mxn,
                         t.trip_date, dt.direction, dt.depart_time
            `,
            [code]
        );

        if (!row) return res.status(404).send("Ticket no encontrado.");

        // ✅ If no passengers captured, I synthesize "Pasajero 1, Pasajero 2..."
        if (row.type === "PASSENGER") {
            const hasNames = String(row.passenger_names || "").trim();
            if (!hasNames) {
                const n = Math.max(1, Number(row.seats || 1));
                row.passenger_names = Array.from({length: n}, (_, i) => `Pasajero ${i + 1}`).join(", ");
            }
        }

        const baseUrl = process.env.BASE_URL || "";
        const url = `${baseUrl}/ticket/${row.code}`;
        const qrDataUrl = await QRCode.toDataURL(url);
        const folio = folioFromReservation(row.reservation_id, row.trip_date, row.daily_seq);

        const returnUrl =
            req.query.return && String(req.query.return).startsWith("/")
                ? String(req.query.return)
                : "/";

        res.render("ticket", {
            row,
            folio,
            qrDataUrl,
            directionLabel,
            url,
            returnUrl,
            routeLabel: formatRouteLabel(row.direction, row.vic_location, " → ", row.from_stop, row.to_stop),
        });
    })
);

router.get(
    "/ticket/:code/pdf",
    requireDb,
    safe(async (req, res) => {
        const {code} = req.params;

        const [[row]] = await pool.query(
            `
                SELECT tk.code,
                       tk.issued_at,
                       r.id AS reservation_id,
                       r.customer_name,
                       r.phone,
                       r.type,
                       r.seats,
                       r.package_details,
                       r.vic_location,
                       r.from_stop,
                       r.to_stop,
                       r.payment_method,
                       r.daily_seq,
                       r.unit_price_mxn,
                       r.amount_total_mxn,
                       t.trip_date,
                       dt.direction,
                       dt.depart_time
                FROM transporte_tickets tk
                         JOIN transporte_reservations r ON r.id = tk.reservation_id
                         JOIN transporte_trips t ON t.id = r.trip_id
                         JOIN transporte_departure_templates dt ON dt.id = t.template_id
                WHERE tk.code = ?
            `,
            [code]
        );

        if (!row) return res.status(404).send("Ticket no encontrado.");

        const [pRows] = await pool.query(
            `SELECT passenger_name
             FROM transporte_reservation_passengers
             WHERE reservation_id = ?
             ORDER BY id`,
            [row.reservation_id]
        );

        let passengers = (pRows || [])
            .map((x) => String(x.passenger_name || "").trim())
            .filter(Boolean);

        // ✅ If no passengers captured, use "Pasajero 1..n" based on seats
        if (row.type === "PASSENGER" && passengers.length === 0) {
            const n = Math.max(1, Number(row.seats || 1));
            passengers = Array.from({length: n}, (_, i) => `Pasajero ${i + 1}`);
        }

        const baseUrl = process.env.BASE_URL || "";
        const url = `${baseUrl}/ticket/${row.code}`;
        const qrPng = await QRCode.toBuffer(url);
        const folio = folioFromReservation(row.reservation_id, row.trip_date, row.daily_seq);

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="${folio}.pdf"`);

        const doc = new PDFDocument({size: "A6", margin: 20});
        doc.pipe(res);

        const WINE = "#6a0f1f";
        const INK = "#0b0b0f";
        const MUTED = "#6b7280";
        const BORDER = "#e5e7eb";

        function dirLabelSafe(direction) {
            return direction === "VIC_TO_LLE" ? "Victoria - Llera" : "Llera - Victoria";
        }

        function ellipsize(str, maxWidth, font = "Helvetica", fontSize = 9.5) {
            const s = String(str ?? "");
            doc.font(font).fontSize(fontSize);
            if (doc.widthOfString(s) <= maxWidth) return s;

            let out = s;
            while (out.length > 0 && doc.widthOfString(out + "…") > maxWidth) out = out.slice(0, -1);
            return (out.length ? out : "") + "…";
        }

        function drawHeader(pageW) {
            const headerH = 58;

            doc.save();
            doc.rect(0, 0, pageW, headerH).fill(WINE);
            doc.restore();

            doc.fillColor("#fff").font("Helvetica-Bold").fontSize(14).text("TransportApp", 20, 16);
            doc.fillColor("#f3f4f6").font("Helvetica").fontSize(9).text("Ticket de servicio", 20, 36);

            const badgeText = "PAGADO";
            doc.font("Helvetica-Bold").fontSize(9);
            const bw = doc.widthOfString(badgeText) + 18;
            const bx = pageW - 20 - bw;
            const by = 18;

            doc.roundedRect(bx, by, bw, 22, 10).fill(INK);
            doc.fillColor("#fff").text(badgeText, bx, by + 6, {width: bw, align: "center"});

            return headerH;
        }

        function hr(y, pageW) {
            doc.moveTo(20, y).lineTo(pageW - 20, y).lineWidth(1).strokeColor(BORDER).stroke();
        }

        function qrLayout(pageW, pageH, qrSize) {
            const footerH = 14;
            const labelH = 14;
            const frameExtra = 20;

            const qrX = (pageW - qrSize) / 2;

            const footerY = pageH - 20 - footerH;
            const labelY = footerY - 6 - labelH;
            const frameY = labelY - 12 - (qrSize + frameExtra);

            const safeBottomY = frameY - 12;
            return {qrX, frameY, labelY, footerY, safeBottomY};
        }

        function kvRow(label, value, y, pageW) {
            const x = 20;
            const w = pageW - 40;
            const h = 20;

            doc.roundedRect(x, y, w, h, 8)
                .lineWidth(1)
                .strokeColor(BORDER)
                .fillColor("#fafafa")
                .fillAndStroke();

            doc.fillColor(MUTED).font("Helvetica").fontSize(8.7).text(label, x + 10, y + 5.5, {
                width: w * 0.55,
            });

            const maxValueWidth = w - 20;
            const safeValue = ellipsize(value, maxValueWidth, "Helvetica", 9.5);

            doc.fillColor(INK).font("Helvetica").fontSize(9.5).text(safeValue, x + 10, y + 5.2, {
                width: w - 20,
                align: "right",
                lineBreak: false,
            });

            return y + 25;
        }

        function drawQR(pageW, pageH, qrSize) {
            const {qrX, frameY, labelY, footerY} = qrLayout(pageW, pageH, qrSize);

            doc.roundedRect(qrX - 10, frameY, qrSize + 20, qrSize + 20, 16)
                .lineWidth(1)
                .strokeColor(BORDER)
                .fillColor("#ffffff")
                .fillAndStroke();

            doc.image(qrPng, qrX, frameY + 10, {fit: [qrSize, qrSize]});

            doc.fillColor(MUTED).font("Helvetica").fontSize(9).text("Escanea para validar", 20, labelY, {
                width: pageW - 40,
                align: "center",
            });

            doc.fillColor(MUTED).font("Helvetica").fontSize(9).text("Presenta este ticket al abordar.", 20, footerY, {
                width: pageW - 40,
                align: "center",
            });
        }

        function pickQrSize(pageW, pageH, headerH, rowsCount) {
            const topBase = headerH + 12 + 18 + 14 + 12 + 16 + rowsCount * 25;

            const candidates = [110, 105, 100, 95, 90, 85, 80, 75, 70];
            for (const s of candidates) {
                const {safeBottomY} = qrLayout(pageW, pageH, s);
                if (topBase <= safeBottomY) return s;
            }
            return 70;
        }

        function drawPage(passengerName, idx, total) {
            const pageW = doc.page.width;
            const pageH = doc.page.height;

            const headerH = drawHeader(pageW);
            const rowsCount = 6;
            const qrSize = pickQrSize(pageW, pageH, headerH, rowsCount);

            drawQR(pageW, pageH, qrSize);

            let y = headerH + 12;

            doc.fillColor(INK).font("Helvetica-Bold").fontSize(12).text(`Folio: ${folio}`, 20, y);
            y += 18;

            doc.fillColor(MUTED).font("Helvetica").fontSize(9).text(`Código: ${row.code}`, 20, y);
            y += 14;

            if (row.type === "PASSENGER") {
                doc.fillColor(MUTED).font("Helvetica").fontSize(9).text(`Pasajero ${idx}/${total}`, 20, y);
                y += 12;
            }

            hr(y + 6, pageW);
            y += 16;

            y = kvRow("Ruta", formatRouteLabel(row.direction, row.vic_location, " - ", row.from_stop, row.to_stop), y, pageW);
            y = kvRow("Fecha", String(row.trip_date), y, pageW);
            y = kvRow("Hora", String(row.depart_time), y, pageW);
            y = kvRow("Contacto", String(row.customer_name || "-"), y, pageW);
            y = kvRow("Teléfono", String(row.phone || "-"), y, pageW);

            if (row.type === "PASSENGER") {
                const tight = ellipsize(String(passengerName || "-"), pageW - 80, "Helvetica", 9.5);
                y = kvRow("Pasajero", tight, y, pageW);
            } else {
                const tight = ellipsize(String(row.package_details || "-"), pageW - 80, "Helvetica", 9.5);
                y = kvRow("Detalle", tight, y, pageW);
            }
        }

        try {
            if (row.type === "PASSENGER") {
                const total = passengers.length;
                passengers.forEach((p, i) => {
                    if (i > 0) doc.addPage({size: "A6", margin: 20});
                    drawPage(p, i + 1, total);
                });
            } else {
                drawPage(null, 1, 1);
            }

            doc.end();
        } catch (e) {
            try {
                doc.end();
            } catch {
            }
            return res.status(500).send(e.message);
        }
    })
);

/* =========================
   Route: Pricing JSON
   ========================= */

router.get(
    "/pricing",
    requireDb,
    safe(async (req, res) => {
        // I return current pricing for passenger and package from DB settings.
        const conn = await pool.getConnection();
        try {
            const pricing = await getPricing(conn);
            return res.json({ok: true, ...pricing, vic_locations: getVicLocations()});
        } finally {
            conn.release();
        }
    })
);

/* =========================
   Stripe: Create embedded session
   ========================= */

router.post(
    "/checkout/t/:token/create-session",
    requireDb,
    safe(async (req, res) => {
        if (!stripe) return res.status(503).json({error: "STRIPE_NOT_CONFIGURED"});

        let token = String(req.params.token || "").trim();
        if (!token) return res.status(400).json({error: "BAD_TOKEN"});

        let [[r]] = await pool.query(
            `
                SELECT r.*, t.trip_date, dt.direction, dt.depart_time
                FROM transporte_reservations r
                         JOIN transporte_trips t ON t.id = r.trip_id
                         JOIN transporte_departure_templates dt ON dt.id = t.template_id
                WHERE r.public_token = ?
                LIMIT 1
            `,
            [token]
        );

        if (!r) return res.status(404).json({error: "NOT_FOUND"});

        // Ida y vuelta: una sola sesión cobra los dos tramos y vive en el tramo de ida
        let partner = await loadRoundTripPartner(pool, r);
        if (partner && r.round_trip_leg === "BACK") {
            r = partner;
            token = String(r.public_token || token);
            partner = await loadRoundTripPartner(pool, r);
        }

        const pm = String(r.payment_method || "").toUpperCase();
        if (pm !== "ONLINE") return res.status(409).json({error: "NOT_ONLINE_PAYMENT"});

        const st = String(r.status || "").toUpperCase();
        if (st === "PAID") return res.status(409).json({error: "ALREADY_PAID"});
        if (st === "EXPIRED") return res.status(409).json({error: "EXPIRED"});

        // I compute the total from DB snapshot if present, otherwise I recompute with current pricing.
        let totalMxn =
            r.amount_total_mxn != null && r.amount_total_mxn !== ""
                ? Number(r.amount_total_mxn)
                : null;

        if (totalMxn == null || !isFinite(totalMxn) || totalMxn <= 0) {
            const conn = await pool.getConnection();
            try {
                const pricing = await getPricing(conn);
                totalMxn = computeTotalsFromReservation(r, pricing).amount_total_mxn;
            } finally {
                conn.release();
            }
        }

        if (partner) totalMxn = moneyMXN(Number(totalMxn || 0) + Number(partner.amount_total_mxn || 0));

        // Stripe uses integer cents.
        const amountCents = Math.round(Number(totalMxn || 0) * 100);
        if (!amountCents || amountCents < 1) return res.status(400).json({error: "INVALID_AMOUNT"});

        const baseUrl = buildBaseUrl(req);
        const returnUrl = `${baseUrl}/pay/t/${encodeURIComponent(token)}?session_id={CHECKOUT_SESSION_ID}`;

        // (Optional) I try to reuse an existing open session if it exists.
        const existingSid = String(r.stripe_session_id || "").trim();
        if (existingSid) {
            try {
                const ses = await stripe.checkout.sessions.retrieve(existingSid);
                const payStatus = String(ses?.payment_status || "").toLowerCase(); // "paid" | "unpaid"
                const sesStatus = String(ses?.status || "").toLowerCase(); // "open" | "complete" | "expired"

                if (payStatus === "paid") {
                    return res.status(409).json({error: "ALREADY_PAID"});
                }

                if (sesStatus === "open" && ses?.client_secret) {
                    return res.json({sessionId: ses.id, clientSecret: ses.client_secret});
                }
            } catch {
                // ignore and create a new session
            }
        }

        const session = await stripe.checkout.sessions.create({
            ui_mode: "embedded",
            mode: "payment",
            currency: "mxn",
            line_items: [
                {
                    quantity: 1,
                    price_data: {
                        currency: "mxn",
                        unit_amount: amountCents,
                        product_data: {
                            name: partner ? "Servicio de transporte (ida y vuelta)" : "Servicio de transporte",
                            description: partner
                                ? `Folios: ${folioFromReservation(r.id, r.trip_date, r.daily_seq)} y ${folioFromReservation(partner.id, partner.trip_date, partner.daily_seq)}`
                                : `Folio: ${folioFromReservation(r.id, r.trip_date, r.daily_seq)}`,
                        },
                    },
                },
            ],
            return_url: returnUrl,
            client_reference_id: String(r.id),
            metadata: {
                reservationId: String(r.id),
                publicToken: token,
            },
        });

        // I persist the session id so I can reuse it if needed.
        try {
            await pool.query(
                `UPDATE transporte_reservations
                 SET stripe_session_id = ?
                 WHERE id = ?
                   AND UPPER(payment_method) = 'ONLINE'
                   AND status <> 'PAID'`,
                [session.id, Number(r.id)]
            );
        } catch {
            // ignore
        }

        return res.json({sessionId: session.id, clientSecret: session.client_secret});
    })
);

/* =========================
   Stripe: Webhook
   ========================= */

router.post("/stripe/webhook", async (req, res) => {
    if (!stripe) return res.status(503).send("Stripe not configured.");

    const sig = req.headers["stripe-signature"];
    let event;

    try {
        event = stripe.webhooks.constructEvent(
            req.rawBody, // <- from server.js
            sig,
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error("⚠️ Webhook signature verification failed:", err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        const type = event.type;
        const session = event.data.object;

        const reservationId =
            session?.metadata?.reservationId ||
            session?.metadata?.reservation_id ||
            session?.client_reference_id ||
            null;

        const paymentStatus = String(session?.payment_status || "").toLowerCase();
        const isPaid = paymentStatus === "paid";

        if (!reservationId) {
            return res.json({received: true, note: "No reservationId in metadata"});
        }

        if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
            if (isPaid) {
                // ✅ marks every leg of the group as paid and issues each ticket immediately
                const changed = await markGroupPaid(reservationId, session);
                changed.forEach((id) => notifyPaymentConfirmed(id));
            }

            return res.json({received: true});
        }

        if (type === "checkout.session.async_payment_failed") {
            // I keep reservation PENDING but I clear session_id to force a new session on retry.
            const failedIds = await groupReservationIds(pool, reservationId);
            await pool.query(
                `UPDATE transporte_reservations
                 SET status='PENDING_PAYMENT',
                     stripe_payment_intent_id=COALESCE(stripe_payment_intent_id, ?),
                     stripe_session_id=NULL
                 WHERE id IN (?)
                   AND UPPER(payment_method) = 'ONLINE'
                   AND status <> 'PAID'`,
                [session.payment_intent || null, failedIds]
            );

            return res.json({received: true});
        }

        if (type === "checkout.session.expired") {
            const expiredIds = await groupReservationIds(pool, reservationId);
            await pool.query(
                `UPDATE transporte_reservations
                 SET status='EXPIRED',
                     stripe_session_id=NULL
                 WHERE id IN (?)
                   AND UPPER(payment_method) = 'ONLINE'
                   AND status <> 'PAID'`,
                [expiredIds]
            );

            return res.json({received: true});
        }

        return res.json({received: true});
    } catch (e) {
        console.error("Error handling Stripe webhook:", e);
        return res.status(500).send("Webhook handler failed.");
    }
});

/* =========================
   Legacy routes
   ========================= */

router.get(
    "/pay/:reservationId",
    requireDb,
    safe(async (req, res) => {
        const {reservationId} = req.params;

        const token = await ensurePublicTokenByReservationId(reservationId);
        if (!token) return res.status(404).send("Reserva no encontrada.");

        const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
        return res.redirect(302, `/pay/t/${encodeURIComponent(token)}${qs}`);
    })
);

router.post(
    "/checkout/:reservationId/create-session",
    requireDb,
    safe(async (req, res) => {
        const {reservationId} = req.params;

        const token = await ensurePublicTokenByReservationId(reservationId);
        if (!token) return res.status(404).json({error: "NOT_FOUND"});

        // 307 preserves method + body
        return res.redirect(307, `/checkout/t/${encodeURIComponent(token)}/create-session`);
    })
);

// Los usa el asistente Bole para cotizar con la misma fórmula que la reserva
router.getPricing = getPricing;
router.adminTools = {getOrCreateTrip, insertReservationWithFolio, computeUsedSeats, moneyMXN};
router.computeTotalsWithPricing = computeTotalsWithPricing;

module.exports = router;
