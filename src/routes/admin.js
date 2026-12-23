// src/routers/admin.js

"use strict";

const express = require("express");
const bcrypt = require("bcrypt");
const {pool, hasDb} = require("../db");
const {
    resolveVicLocationLabel,
    stopLabel,
    getVicLocations,
    getCityLabels,
    setCityLabels,
    setVicLocationsCache,
    hydrateLocationsFromDb,
    normalizeLocationCode,
    isReservedStopCode,
} = require("../locations");
const {requireDb} = require("../middleware/requireDb");
const boleLog = require("../bole/log");
const specialEvents = require("../specialEvents");
const {renderIcon} = require("../icons");
const {sendTelegram} = require("../notifications/telegram");
const {loadReservationSnapshot, newReservationMessage} = require("../notifications/reservationMessages");
const {
    isPreviewMode,
    previewAgenda,
    previewTrip,
    previewRecent,
    previewHorariosRows,
    previewTemplateRows,
    previewPricing,
    previewLocations,
} = require("../dev/previewData");
const crypto = require("crypto");

const router = express.Router();

const {MAX_TRIP_CAPACITY: MAX_CAP} = require("../capacity"); // Sanity ceiling; capacity is set per template in admin.

/* -----------------------------
   Middleware
----------------------------- */
function requireAdmin(req, res, next) {
    if (req.session?.admin?.role === "ADMIN") return next();
    if (isPreviewMode()) {
        req.session.admin = {id: 0, username: "preview", role: "ADMIN"};
        return next();
    }
    return res.redirect("/admin/login");
}

/* -----------------------------
   Helpers
----------------------------- */
function directionLabel(direction) {
    return direction === "VIC_TO_LLE" ? "Victoria → Llera" : "Llera → Victoria";
}

/** Cambia un dia calendario en cadena YYYY-MM-DD (sin conversion de zona). */
function shiftISODate(isoDate, deltaDays) {
    const parts = String(isoDate || "").trim().split("-").map(Number);
    const y = parts[0];
    const m = parts[1];
    const d = parts[2];
    if (!y || !m || !d) return String(isoDate || "").trim();
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + Number(deltaDays || 0));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    return `${yy}-${mm}-${dd}`;
}

function regenSession(req) {
    return new Promise((resolve, reject) => {
        req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });
}

// Las salidas regulares solo se crean de hoy en adelante (en fechas pasadas inventaría historial)
// y con una fecha real, porque llega en la URL.
function canCreateTrips(date) {
    const today = new Date().toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && shiftISODate(date, 0) === date && date >= today;
}

async function ensureTripsForDate(tripDate) {
    // I create missing trips for all ACTIVE regular templates.
    await pool.query(
        `
            INSERT
            IGNORE INTO transporte_trips (template_id, trip_date, status)
            SELECT id, ?, 'OPEN'
            FROM transporte_departure_templates
            WHERE active = 1
              AND special_event_id = 0
        `,
        [tripDate]
    );
}

async function ensureSpecialTripsForDate(tripDate) {
    // I create trips for active special events whose range covers this date (so they show in the agenda).
    await pool.query(
        `
            INSERT
            IGNORE INTO transporte_trips (template_id, trip_date, status)
            SELECT se.template_id, ?, 'OPEN'
            FROM transporte_special_events se
                     JOIN transporte_departure_templates dt ON dt.id = se.template_id
            WHERE se.active = 1
              AND dt.active = 1
              AND ? BETWEEN se.start_date AND se.end_date
        `,
        [tripDate, tripDate]
    );
}

// Upsert trip status for a template/day. Disabling cancels unpaid reservations and rejects pending payments.
async function setTripEnabled(templateId, tripDate, enabled, notes) {
    const status = enabled ? "OPEN" : "CANCELLED";
    let cancelledReservations = 0;
    let rejectedPayments = 0;

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        // 1) Upsert del trip (requiere UNIQUE(template_id, trip_date))
        await conn.query(
            `
                INSERT INTO transporte_trips (template_id, trip_date, status, notes)
                VALUES (?, ?, ?, ?) ON DUPLICATE KEY
                UPDATE
                    status =
                VALUES (status), notes =
                VALUES (notes)
            `,
            [templateId, tripDate, status, notes]
        );

        // 2) Obtener trip_id real para este día + template
        const [[tr]] = await conn.query(
            `
                SELECT id
                FROM transporte_trips
                WHERE template_id = ?
                  AND trip_date = ? LIMIT 1
            `,
            [templateId, tripDate]
        );

        const tripId = tr?.id;
        if (!tripId) {
            throw new Error("No pude obtener trip_id tras guardar el viaje.");
        }

        // 3) Si lo deshabilito, cancelo reservas NO pagadas y rechazo pagos pendientes
        if (status === "CANCELLED") {
            const [u1] = await conn.query(
                `
                    UPDATE transporte_reservations
                    SET status = 'CANCELLED'
                    WHERE trip_id = ?
                      AND status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING')
                `,
                [tripId]
            );

            const [u2] = await conn.query(
                `
                    UPDATE transporte_payments p
                        JOIN transporte_reservations r
                    ON r.id = p.reservation_id
                        SET p.status = 'REJECTED'
                    WHERE r.trip_id = ?
                      AND p.status = 'PENDING'
                `,
                [tripId]
            );

            cancelledReservations = Number(u1.affectedRows || 0);
            rejectedPayments = Number(u2.affectedRows || 0);
        }

        await conn.commit();
        return {tripId, cancelledReservations, rejectedPayments};
    } catch (e) {
        await conn.rollback();
        throw e;
    } finally {
        conn.release();
    }
}

/* =========================================================
   LOGIN
========================================================= */
router.get("/login", (req, res) => {
    if (req.session?.admin) return res.redirect("/admin/agenda");
    res.render("admin_login", {error: null});
});

router.post("/login", requireDb, async (req, res) => {
    const username = String(req.body.user || "").trim().toLowerCase();
    const pass = String(req.body.pass || "");

    if (!username || !pass) {
        return res.render("admin_login", {error: "Captura usuario y contraseña.", lastUser: username});
    }

    const [[u]] = await pool.query(
        `
            SELECT id, username, pass_hash, role, active
            FROM transporte_admin_users
            WHERE LOWER(username) = ? LIMIT 1
        `,
        [username]
    );

    if (!u || Number(u.active) !== 1) {
        return res.render("admin_login", {error: "Usuario o contraseña incorrectos.", lastUser: username});
    }

    const ok = await bcrypt.compare(pass, u.pass_hash);
    if (!ok) {
        return res.render("admin_login", {error: "Usuario o contraseña incorrectos.", lastUser: username});
    }

    await regenSession(req);
    req.session.admin = {id: u.id, username: u.username, role: u.role};

    await pool.query(`UPDATE transporte_admin_users
                      SET last_login_at = NOW()
                      WHERE id = ?`, [u.id]);

    return res.redirect("/admin/agenda");
});

router.post("/logout", (req, res) => {
    req.session.destroy(() => res.redirect("/admin/login"));
});

/* =========================================================
   AGENDA (por día)
========================================================= */
router.get("/agenda", requireAdmin, requireDb, async (req, res) => {
    const date =
        req.query.date ||
        new Date().toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
    const onlyWithTrip = req.query.onlyWithTrip === "1";
    // Con ?estado=canceladas el tablero solo muestra las salidas que tienen algo cancelado
    const onlyCancelled = req.query.estado === "canceladas";
    const agendaPrevDate = shiftISODate(date, -1);
    const agendaNextDate = shiftISODate(date, 1);

    // Semana (lunes a domingo) que contiene la fecha elegida.
    const dateObj = new Date(`${date}T00:00:00Z`);
    const weekDates = Number.isNaN(dateObj.getTime())
        ? []
        : Array.from({length: 7}, (_, i) => shiftISODate(date, i - ((dateObj.getUTCDay() + 6) % 7)));

    if (isPreviewMode()) {
        const sample = previewAgenda(date);
        return res.render("admin_agenda", {
            ...sample,
            weekDays: weekDates.map((d) => ({
                date: d,
                passengers: sample.totalPassengers,
                packages: sample.totalPackages,
            })),
            directionLabel,
            onlyWithTrip,
            onlyCancelled,
            agendaPrevDate,
            agendaNextDate,
        });
    }

    try {
        if (canCreateTrips(date)) await ensureTripsForDate(date);
        await ensureSpecialTripsForDate(date);
    } catch (e) {
        console.error(e);
    }

    const [trips] = await pool.query(
        `
            SELECT t.id                                          AS trip_id,
                   t.trip_date,
                   t.status                                      AS trip_status,
                   dt.direction,
                   dt.depart_time,
                   se.title                                      AS special_title,
                   se.return_time                                AS special_return_time,
                   se.icon                                       AS special_icon,
                   se.from_label                                 AS special_from_label,
                   se.to_label                                   AS special_to_label,

                   IF(dt.special_event_id > 0, COALESCE(dt.capacity_passengers, 0),
                      LEAST(COALESCE(dt.capacity_passengers, 0), ?)) AS capacity_passengers,
                   IF(dt.special_event_id > 0, COALESCE(agg.used_seats, 0),
                      LEAST(COALESCE(agg.used_seats, 0), ?))         AS used_seats,
                   COALESCE(agg.packages, 0)                     AS packages,
                   COALESCE(agg.paid_mxn, 0)                     AS paid_mxn,
                   COALESCE(agg.pending_mxn, 0)                  AS pending_mxn,
                   COALESCE(agg.cancelled_pax, 0)                AS cancelled_pax,
                   COALESCE(agg.cancelled_packs, 0)              AS cancelled_packs

            FROM transporte_trips t
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
                     LEFT JOIN transporte_special_events se ON se.id = dt.special_event_id
                     LEFT JOIN (SELECT r.trip_id,

                                       SUM(
                                               CASE
                                                   WHEN r.type = 'PASSENGER' AND r.status <> 'CANCELLED'
                                                       THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                                   ELSE 0
                                                   END
                                       ) AS used_seats,

                                       SUM(
                                               CASE
                                                   WHEN r.type = 'PACKAGE' AND r.status <> 'CANCELLED'
                                                       THEN COALESCE(NULLIF(r.seats, 0), 1)
                                                   ELSE 0
                                                   END
                                       ) AS packages,

                                       SUM(CASE
                                               WHEN r.type = 'PASSENGER' AND r.status = 'CANCELLED'
                                                   THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                               ELSE 0
                                           END) AS cancelled_pax,
                                       SUM(CASE
                                               WHEN r.type = 'PACKAGE' AND r.status = 'CANCELLED'
                                                   THEN COALESCE(NULLIF(r.seats, 0), 1)
                                               ELSE 0
                                           END) AS cancelled_packs,

                                       SUM(CASE WHEN r.status = 'PAID' THEN COALESCE(r.amount_total_mxn, 0) ELSE 0 END)
                                           AS paid_mxn,

                                       SUM(CASE
                                               WHEN r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING')
                                                   THEN COALESCE(r.amount_total_mxn, 0)
                                               ELSE 0
                                           END) AS pending_mxn

                                FROM transporte_reservations r
                                         LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                                    FROM transporte_reservation_passengers
                                                    GROUP BY reservation_id) rp ON rp.reservation_id = r.id
                                GROUP BY r.trip_id) agg ON agg.trip_id = t.id

            WHERE t.trip_date = ?
            ORDER BY dt.depart_time
        `,
        [MAX_CAP, MAX_CAP, date]
    );

    for (const t of trips) {
        if (!t.special_title) continue;
        const ep = specialEvents.routeLabelsFromRow({
            direction: t.direction,
            from_label: t.special_from_label,
            to_label: t.special_to_label,
        });
        t.special_route = `${ep.from_label} → ${ep.to_label}`;
    }

    const totalPassengers = trips.reduce(
        (sum, t) => sum + Number(t.used_seats || 0),
        0
    );
    const totalPackages = trips.reduce(
        (sum, t) => sum + Number(t.packages || 0),
        0
    );

    for (const t of trips) {
        t.paid_mxn = Number(t.paid_mxn || 0);
        t.pending_mxn = Number(t.pending_mxn || 0);
    }
    const totalPaidMxn = trips.reduce((sum, t) => sum + t.paid_mxn, 0);
    const totalPendingMxn = trips.reduce((sum, t) => sum + t.pending_mxn, 0);

    const [[cancelAgg]] = await pool.query(
        `
            SELECT COALESCE(SUM(CASE
                                      WHEN r.type = 'PASSENGER' AND r.status = 'CANCELLED'
                                          THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                      ELSE 0
                END), 0) AS cancelled_passengers,
                   COALESCE(SUM(CASE
                                      WHEN r.type = 'PACKAGE' AND r.status = 'CANCELLED'
                                          THEN COALESCE(NULLIF(r.seats, 0), 1)
                                      ELSE 0
                       END), 0) AS cancelled_packages
            FROM transporte_reservations r
                     JOIN transporte_trips t ON t.id = r.trip_id
                     LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                FROM transporte_reservation_passengers
                                GROUP BY reservation_id) rp ON rp.reservation_id = r.id
            WHERE t.trip_date = ?
        `,
        [date]
    );

    const cancelledPassengers = Number(cancelAgg?.cancelled_passengers || 0);
    const cancelledPackages = Number(cancelAgg?.cancelled_packages || 0);

    // Mismas reglas que el tablero del día: sin canceladas y con el tope de cupo en salidas regulares.
    let weekRows = [];
    if (weekDates.length) {
        [weekRows] = await pool.query(
            `
                SELECT x.trip_date,
                       SUM(IF(x.special_event_id > 0, x.used_seats, LEAST(x.used_seats, ?))) AS passengers,
                       SUM(x.packages)                                                       AS packages
                FROM (SELECT t.id,
                             t.trip_date,
                             dt.special_event_id,
                             SUM(CASE
                                     WHEN r.type = 'PASSENGER' THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                     ELSE 0 END) AS used_seats,
                             SUM(CASE
                                     WHEN r.type = 'PACKAGE' THEN COALESCE(NULLIF(r.seats, 0), 1)
                                     ELSE 0 END) AS packages
                      FROM transporte_trips t
                               JOIN transporte_departure_templates dt ON dt.id = t.template_id
                               JOIN transporte_reservations r ON r.trip_id = t.id AND r.status <> 'CANCELLED'
                               LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                          FROM transporte_reservation_passengers
                                          GROUP BY reservation_id) rp ON rp.reservation_id = r.id
                      WHERE t.trip_date BETWEEN ? AND ?
                      GROUP BY t.id, t.trip_date, dt.special_event_id) x
                GROUP BY x.trip_date
            `,
            [MAX_CAP, weekDates[0], weekDates[6]]
        );
    }
    const weekByDate = new Map(weekRows.map((row) => [String(row.trip_date).slice(0, 10), row]));
    const weekDays = weekDates.map((d) => ({
        date: d,
        passengers: Number(weekByDate.get(d)?.passengers || 0),
        packages: Number(weekByDate.get(d)?.packages || 0),
    }));

    res.render("admin_agenda", {
        date,
        weekDays,
        trips,
        directionLabel,
        totalPassengers,
        totalPackages,
        cancelledPassengers,
        cancelledPackages,
        totalPaidMxn,
        totalPendingMxn,
        onlyWithTrip,
        onlyCancelled,
        agendaPrevDate,
        agendaNextDate,
    });
});

/* =========================================================
   DETALLE SALIDA
========================================================= */
router.get("/trip/:tripId", requireAdmin, requireDb, async (req, res) => {
    const {tripId} = req.params;
    const onlyPending = req.query.onlyPending === "1";

    if (isPreviewMode()) {
        const preview = previewTrip(tripId);
        let reservations = preview.reservations;
        if (onlyPending) {
            reservations = reservations.filter((x) =>
                x.status === "PENDING_PAYMENT" || x.status === "PAY_AT_BOARDING"
            );
        }
        const previewSum = (list) => list.reduce((n, x) => n + Number(x.amount_total_mxn || 0), 0);
        return res.render("admin_trip", {
            trip: preview.trip,
            adminEvent: null,
            dayLegs: [],
            pairInfo: null,
            msg: "",
            err: "",
            reservations,
            tripPaidMxn: previewSum(preview.reservations.filter((x) => x.status === "PAID")),
            tripPendingMxn: previewSum(preview.reservations.filter((x) =>
                x.status === "PENDING_PAYMENT" || x.status === "PAY_AT_BOARDING")),
            directionLabel,
            onlyPending,
            baseUrl: process.env.BASE_URL,
            resolveVicLocationLabel,
            stopLabel,
        });
    }

    const [[trip]] = await pool.query(
        `
            SELECT t.id                                          AS trip_id,
                   t.trip_date,
                   t.template_id,
                   dt.special_event_id,
                   dt.direction,
                   dt.depart_time,
                   se.title                                      AS special_title,
                   se.return_time                                AS special_return_time,
                   se.icon                                       AS special_icon,
                   IF(dt.special_event_id > 0, COALESCE(dt.capacity_passengers, 0),
                      LEAST(COALESCE(dt.capacity_passengers, 0), ?)) AS capacity_passengers
            FROM transporte_trips t
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
                     LEFT JOIN transporte_special_events se ON se.id = dt.special_event_id
            WHERE t.id = ?
        `,
        [MAX_CAP, tripId]
    );
    if (!trip) return res.status(404).send("Salida no encontrada.");

    // Viajes solo-admin (ej. Llera a Monterrey): la salida usa la ruta del evento y ofrece capturar reservas.
    let adminEvent = null;
    if (Number(trip.special_event_id || 0)) {
        const ev = await specialEvents.getEventById(pool, trip.special_event_id);
        if (ev?.admin_only) adminEvent = ev;
    }

    const [reservations] = await pool.query(
        `
            SELECT r.*,
                   (SELECT tk.code FROM transporte_tickets tk WHERE tk.reservation_id = r.id LIMIT 1) AS ticket_code,
                   (SELECT pr.trip_id FROM transporte_reservations pr
                    WHERE pr.round_trip_group = r.round_trip_group AND pr.id <> r.id LIMIT 1) AS partner_trip_id,
                   (SELECT CONCAT('RES-', DATE_FORMAT(pt.trip_date,'%Y%m%d'), '-', LPAD(COALESCE(NULLIF(pr.daily_seq,0), pr.id),3,'0'))
                    FROM transporte_reservations pr JOIN transporte_trips pt ON pt.id = pr.trip_id
                    WHERE pr.round_trip_group = r.round_trip_group AND pr.id <> r.id LIMIT 1) AS partner_folio,
                   (SELECT pr.status FROM transporte_reservations pr
                    WHERE pr.round_trip_group = r.round_trip_group AND pr.id <> r.id LIMIT 1) AS partner_status,
      GROUP_CONCAT(p.passenger_name ORDER BY p.id SEPARATOR ', ') AS passenger_names,
      COUNT(p.id) AS passenger_count
            FROM transporte_reservations r
                LEFT JOIN transporte_reservation_passengers p
            ON p.reservation_id = r.id
            WHERE r.trip_id = ?
              AND (? = 0
               OR r.status IN ('PENDING_PAYMENT'
                , 'PAY_AT_BOARDING'))
            GROUP BY r.id
            ORDER BY r.created_at
        `,
        [tripId, onlyPending ? 1 : 0]
    );

    // Totals cover the whole trip, even when the list is filtered to pending only.
    const [[money]] = await pool.query(
        `
            SELECT COALESCE(SUM(CASE WHEN status = 'PAID' THEN COALESCE(amount_total_mxn, 0) ELSE 0 END), 0) AS paid_mxn,
                   COALESCE(SUM(CASE
                                    WHEN status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING')
                                        THEN COALESCE(amount_total_mxn, 0)
                                    ELSE 0 END), 0)                                                          AS pending_mxn
            FROM transporte_reservations
            WHERE trip_id = ?
        `,
        [tripId]
    );

    res.render("admin_trip", {
        trip,
        adminEvent,
        dayLegs: adminEvent ? await adminDayLegs(toISODateLocal(trip.trip_date)) : [],
        pairInfo: adminEvent ? await pairInfoFor(adminEvent, toISODateLocal(trip.trip_date)) : null,
        msg: String(req.query.msg || ""),
        err: String(req.query.err || ""),
        reservations,
        tripPaidMxn: Number(money?.paid_mxn || 0),
        tripPendingMxn: Number(money?.pending_mxn || 0),
        directionLabel,
        onlyPending,
        baseUrl: process.env.BASE_URL,
        resolveVicLocationLabel,
        stopLabel,
    });
});

/* =========================================================
   REGISTROS: filtros compartidos por la lista y la exportación
========================================================= */
const RECENT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseRecentFilters(query) {
    const qRaw = String(query.q || "").trim();
    const pmRaw = String(query.pm || "").trim().toUpperCase();
    const stRaw = String(query.st || "").trim().toUpperCase();
    const tipoRaw = String(query.tipo || "").trim().toUpperCase();
    const rutaRaw = String(query.ruta || "").trim().toUpperCase();
    const desde = RECENT_DATE_RE.test(String(query.desde || "")) ? String(query.desde) : "";
    const hasta = RECENT_DATE_RE.test(String(query.hasta || "")) ? String(query.hasta) : "";
    return {
        qRaw,
        q: qRaw ? qRaw : null,
        // I only allow known filter values to keep queries safe and predictable.
        pm: ["TAQUILLA", "TRANSFERENCIA", "ONLINE"].includes(pmRaw) ? pmRaw : null,
        st: ["PAID", "PAY_AT_BOARDING", "PENDING_PAYMENT", "CANCELLED"].includes(stRaw) ? stRaw : null,
        tipo: ["PASSENGER", "PACKAGE"].includes(tipoRaw) ? tipoRaw : "",
        ruta: ["VIC_TO_LLE", "LLE_TO_VIC"].includes(rutaRaw) ? rutaRaw : "",
        desde,
        hasta,
        rt: String(query.rt || "") === "1" ? "1" : "",
    };
}

function buildRecentWhere(f) {
    const {q, pm, st} = f;
    const folioExpr = `CONCAT('RES-', DATE_FORMAT(t.trip_date,'%Y%m%d'), '-', LPAD(COALESCE(NULLIF(r.daily_seq,0), r.id),3,'0'))`;
    const phoneDigitsExpr =
        `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(r.phone,''),' ',''),'-',''),'(',''),')',''),'+','')`;

    const where = [];
    const params = [];

    if (q) {
        const like = `%${q}%`;
        const or = [];

        or.push(`${folioExpr} LIKE ?`);
        params.push(like);

        or.push(`EXISTS (
      SELECT 1 FROM transporte_tickets tk2
      WHERE tk2.reservation_id = r.id AND tk2.code LIKE ?
    )`);
        params.push(like);

        or.push(`r.phone LIKE ?`);
        params.push(like);

        or.push(`r.customer_name LIKE ?`);
        params.push(like);

        const digits = q.replace(/\D/g, "");
        if (digits.length >= 3) {
            or.push(`${phoneDigitsExpr} LIKE ?`);
            params.push(`%${digits}%`);
        }

        if (/^\d+$/.test(q)) {
            or.push(`r.id = ?`);
            params.push(Number(q));
        }

        where.push(`(${or.join(" OR ")})`);
    }

    if (pm) {
        where.push(`UPPER(COALESCE(r.payment_method,'')) = ?`);
        params.push(pm);
    }

    // Filtros extra: fecha del viaje, tipo, ruta y solo ida y vuelta
    if (f.desde) {
        where.push(`t.trip_date >= ?`);
        params.push(f.desde);
    }
    if (f.hasta) {
        where.push(`t.trip_date <= ?`);
        params.push(f.hasta);
    }
    if (f.tipo) {
        where.push(`r.type = ?`);
        params.push(f.tipo);
    }
    if (f.ruta) {
        where.push(`dt.direction = ?`);
        params.push(f.ruta);
    }
    if (f.rt) {
        where.push(`r.round_trip_group IS NOT NULL`);
    }

    // Los conteos por estado ignoran el filtro de estado para que cada pestaña muestre su total.
    const countsWhereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const countsParams = [...params];

    if (st) {
        where.push(`r.status = ?`);
        params.push(st);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    return {folioExpr, where, params, countsWhereSql, countsParams, whereSql};
}

/* Folio, viaje y estado del otro tramo de los boletos de ida y vuelta: una sola consulta para las filas que se muestran
   (hacerlo con subconsultas por fila en la lista principal la volvía lentísima con muchas reservas). */
async function attachRoundTripPartners(rows) {
    const groups = [...new Set((rows || []).map((r) => r.round_trip_group).filter(Boolean))];
    if (!groups.length) return rows;
    const [partners] = await pool.query(
        `SELECT pr.id, pr.round_trip_group, pr.trip_id, pr.status,
                CONCAT('RES-', DATE_FORMAT(pt.trip_date,'%Y%m%d'), '-', LPAD(COALESCE(NULLIF(pr.daily_seq,0), pr.id),3,'0')) AS folio
         FROM transporte_reservations pr
                  JOIN transporte_trips pt ON pt.id = pr.trip_id
         WHERE pr.round_trip_group IN (?)`,
        [groups]
    );
    for (const r of rows) {
        const other = r.round_trip_group ? partners.find((p) => p.round_trip_group === r.round_trip_group && Number(p.id) !== Number(r.id)) : null;
        r.partner_trip_id = other ? other.trip_id : null;
        r.partner_folio = other ? other.folio : null;
        r.partner_status = other ? other.status : null;
    }
    return rows;
}

function recentBaseSql(folioExpr) {
    return `
            SELECT r.id,
                   r.type,
                   r.status,
                   r.customer_name,
                   r.phone,
                   r.payment_method,
                   r.transfer_ref,
                   r.seats,
                   r.package_details,
                   r.amount_total_mxn,
                   r.created_at,
                   r.round_trip_group,
                   r.round_trip_leg,
                   UNIX_TIMESTAMP(r.created_at) AS created_unix,

                   t.id           AS trip_id,
                   t.trip_date,
                   dt.direction,
                   dt.depart_time,

                   (${folioExpr}) AS folio,

                   (SELECT tk.code
                    FROM transporte_tickets tk
                    WHERE tk.reservation_id = r.id
                                     LIMIT 1) AS ticket_code,

      COALESCE(rp.passenger_names, '') AS passenger_names,
      COALESCE(rp.passenger_count, 0) AS passenger_count

            FROM transporte_reservations r
                JOIN transporte_trips t
            ON t.id = r.trip_id
                JOIN transporte_departure_templates dt ON dt.id = t.template_id
                LEFT JOIN (
                SELECT
                reservation_id,
                GROUP_CONCAT(passenger_name ORDER BY id SEPARATOR ', ') AS passenger_names,
                COUNT (*) AS passenger_count
                FROM transporte_reservation_passengers
                GROUP BY reservation_id
                ) rp ON rp.reservation_id = r.id
`;
}

/* =========================================================
   ÚLTIMOS REGISTROS
========================================================= */
router.get("/recent", requireAdmin, requireDb, async (req, res) => {
    const f = parseRecentFilters(req.query);
    const {qRaw, q, pm, st} = f;

    const pageSize = Math.max(10, Math.min(200, Number(req.query.pageSize || 25)));
    const pageReq = Math.max(1, Number(req.query.page || 1));


    if (isPreviewMode()) {
        const preview = previewRecent({q: qRaw, pm: pm || "", st: st || "", page: pageReq, pageSize});
        return res.render("admin_recent", {
            q: qRaw,
            pm: pm || "",
            st: st || "",
            allCount: preview.allCount,
            recentRows: preview.recentRows,
            directionLabel,
            page: preview.page,
            pageSize: preview.pageSize,
            total: preview.total,
            totalPages: preview.totalPages,
            pages: preview.pages,
            from: preview.from,
            to: preview.to,
            statusCounts: preview.statusCounts,
        });
    }

    const {folioExpr, where, params, countsWhereSql, countsParams, whereSql} = buildRecentWhere(f);

    const [statusRows] = await pool.query(
        `
            SELECT r.status, COUNT(*) AS n
            FROM transporte_reservations r
                     JOIN transporte_trips t ON t.id = r.trip_id
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
                ${countsWhereSql}
            GROUP BY r.status
        `,
        countsParams
    );
    const statusCounts = {
        PAID: 0,
        PENDING_PAYMENT: 0,
        PAY_AT_BOARDING: 0,
        CANCELLED: 0,
    };
    let allCount = 0;
    for (const row of statusRows || []) {
        const key = String(row.status || "");
        allCount += Number(row.n || 0);
        if (Object.prototype.hasOwnProperty.call(statusCounts, key)) {
            statusCounts[key] = Number(row.n || 0);
        }
    }

    const [[countRow]] = await pool.query(
        `
            SELECT COUNT(*) AS total
            FROM transporte_reservations r
                     JOIN transporte_trips t ON t.id = r.trip_id
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
                ${whereSql}
        `,
        params
    );

    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pageReq, totalPages);
    const offset = (page - 1) * pageSize;

    const [recentRows] = await pool.query(
        `
            ${recentBaseSql(folioExpr)}
                ${whereSql}
            ORDER BY r.created_at DESC
                LIMIT ?
            OFFSET ?
        `,
        [...params, pageSize, offset]
    );
    await attachRoundTripPartners(recentRows);

    const from = total === 0 ? 0 : offset + 1;
    const to = total === 0 ? 0 : Math.min(offset + recentRows.length, total);

    return res.render("admin_recent", {
        q: qRaw,
        pm: pm || "",
        st: st || "",
        desde: f.desde,
        hasta: f.hasta,
        tipo: f.tipo,
        ruta: f.ruta,
        rt: f.rt,
        allCount,
        recentRows,
        directionLabel,
        page,
        pageSize,
        total,
        totalPages,
        pages: totalPages,
        from,
        to,
        statusCounts,
    });

});

/* Exporta a Excel (CSV) lo mismo que muestra Registros con sus filtros, sin paginar. */
const CSV_LABEL_STATUS = {PAID: "Pagado", CANCELLED: "Cancelado", PENDING_PAYMENT: "Pendiente", PAY_AT_BOARDING: "Por cobrar"};
const CSV_LABEL_METHOD = {TAQUILLA: "Taquilla", TRANSFERENCIA: "Transferencia", ONLINE: "En línea"};

function csvCell(value, {text = false} = {}) {
    let v = value == null ? "" : String(value);
    // Evita que Excel interprete texto del cliente como fórmula.
    if (text && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

router.get("/recent/export", requireAdmin, requireDb, async (req, res) => {
    if (isPreviewMode()) return res.status(404).send("Sin base de datos.");

    const f = parseRecentFilters(req.query);
    const {folioExpr, whereSql, params} = buildRecentWhere(f);

    const [rows] = await pool.query(
        `
            ${recentBaseSql(folioExpr)}
                ${whereSql}
            ORDER BY r.created_at DESC
                LIMIT 20000
        `,
        params
    );
    await attachRoundTripPartners(rows);

    const dayFmt = new Intl.DateTimeFormat("en-CA", {timeZone: "America/Monterrey"});
    const hourFmt = new Intl.DateTimeFormat("es-MX", {timeZone: "America/Monterrey", hour: "numeric", minute: "2-digit", hour12: true});
    const {time12} = require("../timeFormat");

    const header = ["Folio", "Capturada", "Cliente", "Teléfono", "Tipo", "Pasajeros", "Ruta", "Fecha del viaje", "Hora de salida",
        "Importe MXN", "Método de pago", "Estado", "Referencia", "Boleto", "Tramo", "Folio del otro tramo", "Detalle del paquete"];
    const lines = [header.map((h) => csvCell(h)).join(",")];

    for (const r of rows) {
        const unix = Number(r.created_unix || 0);
        const created = unix ? new Date(unix * 1000) : null;
        const total = r.amount_total_mxn == null ? "" : Number(r.amount_total_mxn).toFixed(2);
        lines.push([
            csvCell(r.folio),
            csvCell(created ? `${dayFmt.format(created)} ${hourFmt.format(created)}` : ""),
            csvCell(r.customer_name, {text: true}),
            csvCell(r.phone, {text: true}),
            csvCell(r.type === "PACKAGE" ? "Paquete" : "Pasajero"),
            csvCell(r.passenger_names, {text: true}),
            csvCell(directionLabel(r.direction)),
            csvCell(String(r.trip_date || "").slice(0, 10)),
            csvCell(time12(r.depart_time)),
            csvCell(total),
            csvCell(CSV_LABEL_METHOD[String(r.payment_method || "").toUpperCase()] || r.payment_method || ""),
            csvCell(CSV_LABEL_STATUS[String(r.status || "")] || r.status || ""),
            csvCell(r.transfer_ref, {text: true}),
            csvCell(r.ticket_code),
            csvCell(r.round_trip_leg === "BACK" ? "Vuelta" : (r.round_trip_leg === "OUT" ? "Ida" : "")),
            csvCell(r.partner_folio),
            csvCell(r.package_details, {text: true}),
        ].join(","));
    }

    const stamp = dayFmt.format(new Date()).replace(/-/g, "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="registros-${stamp}.csv"`);
    return res.send("﻿" + lines.join("\r\n") + "\r\n");
});

/* =========================================================
   HORARIOS (Admin UI)
========================================================= */
router.get("/horarios", requireAdmin, requireDb, async (req, res) => {
    res.render("admin_horarios", {title: "Admin horarios"});
});

// Uso de Bole: conversaciones, temas, horas y resultados
router.get("/bole", requireAdmin, requireDb, async (req, res) => {
    const days = [7, 30, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 30;
    const [data, counts, recent] = await Promise.all([
        require("../bole/events").summary(days),
        boleLog.counts(),
        boleLog.listUnanswered({limit: 4}),
    ]);
    res.render("admin_bole", {title: "Uso de Bole", data, days, counts, recent});
});

// Preguntas que Bole no supo responder: se revisan aquí y se enseña la respuesta
router.get("/bole/preguntas", requireAdmin, requireDb, async (req, res) => {
    const showResolved = req.query.ver === "resueltas";
    const sort = req.query.orden === "reciente" ? "reciente" : "veces";
    const rows = await boleLog.listUnanswered({resolved: showResolved});
    if (sort === "reciente") rows.sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen));
    const counts = await boleLog.counts();
    const teach = require("../bole/teach");
    const taught = await teach.list();
    const fileKnown = require("../bole/knowledge").list(require("../bole/brain").norm);
    const flash = {ok: req.query.ok || "", error: req.query.error || ""};
    res.render("admin_bole_preguntas", {
        title: "Preguntas de Bole", rows, showResolved, sort, counts, taught, fileKnown, flash,
        canTeach: teach.available(),
        poses: require("../bole/knowledge").POSES,
    });
});

// Enseñar a Bole: crea o edita una respuesta propia y, si viene de una pregunta, la marca como resuelta
router.post("/bole/ensenar", requireAdmin, requireDb, async (req, res) => {
    const teach = require("../bole/teach");
    const entryId = Number(req.body.entry_id) || 0;
    const result = await teach.save(entryId, {
        keywords: req.body.keywords, require: req.body.require, answer: req.body.answer, pose: req.body.pose,
    });
    if (result.error) return res.redirect("/admin/bole/preguntas?error=" + encodeURIComponent(result.error));
    const questionId = Number(req.body.question_id) || 0;
    if (questionId) await boleLog.setResolved(questionId, true);
    res.redirect("/admin/bole/preguntas?ok=" + (entryId ? "editada" : "ensenada"));
});

router.post("/bole/respuesta/:id/borrar", requireAdmin, requireDb, async (req, res) => {
    await require("../bole/teach").remove(req.params.id);
    res.redirect("/admin/bole/preguntas?ok=borrada");
});

router.post("/bole/:id/borrar", requireAdmin, requireDb, async (req, res) => {
    await boleLog.remove(req.params.id);
    res.redirect(req.get("referer") || "/admin/bole/preguntas");
});

router.post("/bole/:id/resolver", requireAdmin, requireDb, async (req, res) => {
    await boleLog.setResolved(req.params.id, req.body.resolved !== "0");
    res.redirect(req.get("referer") || "/admin/bole/preguntas");
});

router.get("/precios", requireAdmin, requireDb, async (req, res) => {
    res.render("admin_precios", {title: "Admin precios"});
});

/* -----------------------------
   API: Operación por fecha
----------------------------- */
router.get("/api/horarios", requireAdmin, requireDb, async (req, res) => {
    try {
        const date = String(req.query.date || "").trim();
        const direction = String(req.query.direction || "").trim();

        if (!date || !direction) return res.json({ok: true, rows: []});

        if (isPreviewMode()) {
            return res.json({ok: true, rows: previewHorariosRows(direction)});
        }

        if (canCreateTrips(date)) await ensureTripsForDate(date);

        const [rows] = await pool.query(
            `
                SELECT dt.id                                         AS template_id,
                       dt.direction,
                       DATE_FORMAT(dt.depart_time, '%H:%i')          AS depart_hhmm,
                       LEAST(COALESCE(dt.capacity_passengers, 0), ?) AS capacity_cap,
                       dt.active                                     AS template_active,

                       tr.id                                         AS trip_id,
                       tr.status                                     AS trip_status,
                       tr.notes                                      AS trip_notes,

                       COALESCE(SUM(
                                        CASE
                                            WHEN r.type = 'PASSENGER'
                                                AND r.status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
                                                THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                            ELSE 0
                                            END
                                ), 0)                                AS used_seats

                FROM transporte_departure_templates dt
                         LEFT JOIN transporte_trips tr
                                   ON tr.template_id = dt.id
                                       AND tr.trip_date = ?
                         LEFT JOIN transporte_reservations r
                                   ON r.trip_id = tr.id
                         LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                    FROM transporte_reservation_passengers
                                    GROUP BY reservation_id) rp ON rp.reservation_id = r.id

                WHERE dt.direction = ?
                  AND dt.special_event_id = 0
                GROUP BY dt.id, dt.direction, dt.depart_time, dt.capacity_passengers, dt.active,
                         tr.id, tr.status, tr.notes
                ORDER BY dt.depart_time
            `,
            [MAX_CAP, date, direction]
        );

        const out = rows.map((x) => {
            const cap = Number(x.capacity_cap || 0);
            const used = Number(x.used_seats || 0);
            const available = Math.max(0, cap - used);

            return {
                template_id: x.template_id,
                direction: x.direction,
                depart_time: x.depart_hhmm,
                capacity: cap,
                template_active: Number(x.template_active) === 1,

                trip_id: x.trip_id || null,
                trip_status: x.trip_status || "OPEN",
                trip_notes: x.trip_notes || "",

                used,
                available,
            };
        });

        return res.json({ok: true, rows: out});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

// Desactivar por día (OPEN/CANCELLED)
router.post("/api/horarios/trip", requireAdmin, requireDb, async (req, res) => {
    try {
        const trip_date = String(req.body.trip_date || "").trim();
        const template_id = Number(req.body.template_id);
        const notes = (String(req.body.notes || "").trim() || null);

        // enabled puede venir: true/false, "true"/"false", 1/0, "1"/"0"
        const enabledRaw = req.body.enabled;
        const enabledBool =
            enabledRaw === true ||
            enabledRaw === 1 ||
            enabledRaw === "1" ||
            String(enabledRaw || "").toLowerCase() === "true";

        if (!trip_date || !template_id) {
            return res.status(400).json({ok: false, message: "Faltan datos."});
        }

        const {cancelledReservations, rejectedPayments} =
            await setTripEnabled(template_id, trip_date, enabledBool, notes);
        return res.json({ok: true, cancelledReservations, rejectedPayments});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false, message: e.message || "Error"});
    }
});

// Guardar nota (sin cambiar status)
router.post("/api/horarios/notes", requireAdmin, requireDb, async (req, res) => {
    try {
        const trip_date = String(req.body.trip_date || "").trim();
        const template_id = Number(req.body.template_id);
        const notes = String(req.body.notes || "").trim() || null;

        if (!trip_date || !template_id) return res.status(400).json({ok: false});

        await pool.query(
            `
                INSERT INTO transporte_trips (template_id, trip_date, status, notes)
                VALUES (?, ?, 'OPEN', ?) ON DUPLICATE KEY
                UPDATE
                    notes =
                VALUES (notes)
            `,
            [template_id, trip_date, notes]
        );

        return res.json({ok: true});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

// Lista global: cancelados por día (rango)
router.get("/api/horarios/disabled-days", requireAdmin, requireDb, async (req, res) => {
    try {
        const direction = String(req.query.direction || "").trim();
        const from = String(req.query.from || "").trim();
        const to = String(req.query.to || "").trim();

        if (!direction || !from || !to) return res.json({ok: true, rows: []});

        if (isPreviewMode()) {
            return res.json({ok: true, rows: []});
        }

        const [rows] = await pool.query(
            `
                SELECT tr.trip_date,
                       t.id                                         AS template_id,
                       t.direction,
                       DATE_FORMAT(t.depart_time, '%H:%i')          AS depart_hhmm,
                       LEAST(COALESCE(t.capacity_passengers, 0), ?) AS capacity_cap,
                       t.active                                     AS template_active,

                       tr.status                                    AS trip_status,
                       tr.notes                                     AS trip_notes,

                       COALESCE(SUM(
                                        CASE
                                            WHEN r.status <> 'CANCELLED' AND r.type = 'PASSENGER'
                                                THEN COALESCE(rp.passenger_count, NULLIF(r.seats, 0), 1)
                                            ELSE 0
                                            END
                                ), 0)                               AS used_seats

                FROM transporte_trips tr
                         JOIN transporte_departure_templates t ON t.id = tr.template_id
                         LEFT JOIN transporte_reservations r ON r.trip_id = tr.id
                         LEFT JOIN (SELECT reservation_id, COUNT(*) AS passenger_count
                                    FROM transporte_reservation_passengers
                                    GROUP BY reservation_id) rp ON rp.reservation_id = r.id

                WHERE t.direction = ?
                  AND t.special_event_id = 0
                  AND tr.trip_date BETWEEN ? AND ?
                  AND tr.status = 'CANCELLED'

                GROUP BY tr.trip_date, t.id, t.direction, t.depart_time, t.capacity_passengers, t.active, tr.status,
                         tr.notes
                ORDER BY tr.trip_date, t.depart_time
            `,
            [MAX_CAP, direction, from, to]
        );

        const out = rows.map((x) => {
            const cap = Number(x.capacity_cap || 0);
            const used = Number(x.used_seats || 0);
            const available = Math.max(0, cap - used);

            return {
                trip_date: x.trip_date,
                template_id: x.template_id,
                direction: x.direction,
                depart_time: x.depart_hhmm,
                capacity: cap,
                template_active: Number(x.template_active) === 1,
                trip_status: x.trip_status || "CANCELLED",
                trip_notes: x.trip_notes || "",
                used,
                available,
            };
        });

        return res.json({ok: true, rows: out});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

/* -----------------------------
   API: Horarios base (CRUD)
----------------------------- */
router.get("/api/templates", requireAdmin, requireDb, async (req, res) => {
    try {
        const direction = String(req.query.direction || "").trim();
        const includeInactive = String(req.query.includeInactive || "1") === "1";

        if (isPreviewMode()) {
            return res.json({ok: true, rows: previewTemplateRows(direction)});
        }

        const where = ["special_event_id = 0"];
        const params = [];

        if (direction) {
            where.push("direction=?");
            params.push(direction);
        }
        if (!includeInactive) where.push("active=1");

        const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

        const [rows] = await pool.query(
            `
                SELECT id,
                       direction,
                       DATE_FORMAT(depart_time, '%H:%i')          AS depart_time,
                       LEAST(COALESCE(capacity_passengers, 0), ?) AS capacity_passengers,
                       active
                FROM transporte_departure_templates ${whereSql}
                ORDER BY direction, depart_time
            `,
            [MAX_CAP, ...params]
        );

        return res.json({ok: true, rows});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

// Capacity must be an integer between 0 and MAX_CAP; null when invalid (0 is a valid value).
function parseCapacity(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 && n <= MAX_CAP ? n : null;
}

router.post("/api/templates/create", requireAdmin, requireDb, async (req, res) => {
    try {
        const direction = String(req.body.direction || "").trim();
        const depart_time = String(req.body.depart_time || "").trim(); // "HH:MM"
        const capacity = parseCapacity(req.body.capacity_passengers);
        const active = Number(req.body.active) ? 1 : 0;

        if (!direction || !depart_time) {
            return res.status(400).json({ok: false, message: "Falta dirección u hora."});
        }
        if (capacity === null) {
            return res.status(400).json({ok: false, message: `El cupo debe ser un entero entre 0 y ${MAX_CAP}.`});
        }

        const [result] = await pool.query(
            `
                INSERT INTO transporte_departure_templates(direction, depart_time, capacity_passengers, active)
                VALUES (?, ?, ?, ?)
            `,
            [direction, depart_time, capacity, active]
        );

        return res.json({ok: true, id: result.insertId});
    } catch (e) {
        console.error(e);
        return res
            .status(500)
            .json({ok: false, message: "No pude crear. ¿Ya existe esa hora para esa dirección?"});
    }
});

router.post("/api/templates/update", requireAdmin, requireDb, async (req, res) => {
    try {
        const id = Number(req.body.id);
        const direction = String(req.body.direction || "").trim();
        const depart_time = String(req.body.depart_time || "").trim();
        const capacity = parseCapacity(req.body.capacity_passengers);
        const active = Number(req.body.active) ? 1 : 0;

        if (!id || !direction || !depart_time) {
            return res.status(400).json({ok: false, message: "Datos inválidos."});
        }
        if (capacity === null) {
            return res.status(400).json({ok: false, message: `El cupo debe ser un entero entre 0 y ${MAX_CAP}.`});
        }

        await pool.query(
            `
                UPDATE transporte_departure_templates
                SET direction=?,
                    depart_time=?,
                    capacity_passengers=?,
                    active=?
                WHERE id = ?
                  AND special_event_id = 0 LIMIT 1
            `,
            [direction, depart_time, capacity, active, id]
        );

        return res.json({ok: true});
    } catch (e) {
        console.error(e);
        return res
            .status(500)
            .json({ok: false, message: "No pude actualizar. ¿Conflicto de hora/dirección?"});
    }
});

// Safe delete: I only deactivate.
router.post("/api/templates/disable", requireAdmin, requireDb, async (req, res) => {
    try {
        const id = Number(req.body.id);
        if (!id) return res.status(400).json({ok: false});

        await pool.query(`UPDATE transporte_departure_templates
                          SET active=0
                          WHERE id = ?
                            AND special_event_id = 0 LIMIT 1`, [id]);
        return res.json({ok: true});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

// Hard delete: only when no reservation was ever made on any of its trips.
router.post("/api/templates/delete", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.body.id);
    if (!id) return res.status(400).json({ok: false, message: "Datos inválidos."});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[tpl]] = await conn.query(
            `SELECT id FROM transporte_departure_templates WHERE id = ? AND special_event_id = 0 FOR UPDATE`,
            [id]
        );
        if (!tpl) {
            await conn.rollback();
            return res.status(404).json({ok: false, message: "El horario no existe."});
        }

        const [[used]] = await conn.query(
            `SELECT COUNT(*) AS n
             FROM transporte_reservations r
                      JOIN transporte_trips t ON t.id = r.trip_id
             WHERE t.template_id = ?`,
            [id]
        );
        if (Number(used.n) > 0) {
            await conn.rollback();
            return res.status(409).json({
                ok: false,
                message: `No se puede eliminar: tiene ${used.n} reserva(s) registradas. Desactívalo en su lugar.`,
            });
        }

        await conn.query(`DELETE FROM transporte_trips WHERE template_id = ?`, [id]);
        await conn.query(`DELETE FROM transporte_departure_templates WHERE id = ? AND special_event_id = 0 LIMIT 1`, [id]);
        await conn.commit();
        return res.json({ok: true});
    } catch (e) {
        await conn.rollback().catch(() => {});
        console.error(e);
        return res.status(500).json({ok: false, message: "No pude eliminar el horario."});
    } finally {
        conn.release();
    }
});

/* -----------------------------
   API: Precios + lugares
----------------------------- */
function serializeLocationRow(loc) {
    return {
        code: loc.code,
        label: loc.label,
        price_to_victoria_mxn: Number(loc.price_to_victoria_mxn),
        price_to_llera_mxn: Number(loc.price_to_llera_mxn),
        sort_order: Number(loc.sort_order || 0),
        active: Number(loc.active) === 0 ? 0 : 1,
        price_mxn: Number(loc.price_to_victoria_mxn),
    };
}

router.get("/api/pricing", requireAdmin, requireDb, async (req, res) => {
    try {
        if (isPreviewMode()) {
            const pricing = previewPricing();
            const cities = getCityLabels();
            return res.json({
                ok: true,
                passenger_price_mxn: pricing.passenger_price_mxn,
                package_price_mxn: pricing.package_price_mxn,
                local_package_price_mxn: pricing.local_package_price_mxn ?? 30,
                child_price_mxn: pricing.child_price_mxn,
                updated_at: null,
                city_labels: cities,
                vic_label: cities.VIC,
                lle_label: cities.LLE,
                locations: getVicLocations({includeInactive: true}).map(serializeLocationRow),
            });
        }

        const [[row]] = await pool.query(
            `SELECT passenger_price_mxn,
                    package_price_mxn,
                    child_price_mxn,
                    vic_label,
                    lle_label,
                    updated_at
             FROM transporte_settings
             WHERE id = 1`
        );

        const passenger = Number(row?.passenger_price_mxn ?? 120);
        const child =
            row?.child_price_mxn != null && row?.child_price_mxn !== ""
                ? Number(row.child_price_mxn)
                : passenger / 2;

        if (row?.vic_label || row?.lle_label) {
            setCityLabels({VIC: row.vic_label, LLE: row.lle_label});
        }

        let localPackage = 30;
        try {
            const [[lrow]] = await pool.query(`SELECT local_package_price_mxn FROM transporte_settings WHERE id = 1`);
            if (lrow?.local_package_price_mxn != null) localPackage = Number(lrow.local_package_price_mxn);
        } catch {
            // columna pendiente de migrar: se muestra el valor por omisión
        }

        const cities = getCityLabels();
        const locations = getVicLocations({includeInactive: true}).map(serializeLocationRow);

        return res.json({
            ok: true,
            passenger_price_mxn: passenger,
            package_price_mxn: Number(row?.package_price_mxn ?? 120),
            local_package_price_mxn: localPackage,
            child_price_mxn: child,
            updated_at: row?.updated_at || null,
            city_labels: cities,
            vic_label: cities.VIC,
            lle_label: cities.LLE,
            locations,
        });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

router.post("/api/pricing", requireAdmin, requireDb, async (req, res) => {
    try {
        if (isPreviewMode()) {
            const cities = setCityLabels({
                VIC: req.body.vic_label,
                LLE: req.body.lle_label,
            });
            return res.json({ok: true, city_labels: cities});
        }

        const passenger = Math.max(0, Number(req.body.passenger_price_mxn || 0));
        const pkg = Math.max(0, Number(req.body.package_price_mxn || 0));
        const child = Math.max(0, Number(req.body.child_price_mxn ?? passenger / 2));
        const vicLabel = String(req.body.vic_label || "").trim() || "Ciudad Victoria";
        const lleLabel = String(req.body.lle_label || "").trim() || "Llera";

        await pool.query(
            `
                INSERT INTO transporte_settings (id, passenger_price_mxn, package_price_mxn, child_price_mxn,
                                                 vic_label, lle_label, updated_at)
                VALUES (1, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY
                UPDATE
                    passenger_price_mxn =
                VALUES (passenger_price_mxn), package_price_mxn =
                VALUES (package_price_mxn), child_price_mxn =
                VALUES (child_price_mxn), vic_label =
                VALUES (vic_label), lle_label =
                VALUES (lle_label), updated_at = NOW()
            `,
            [passenger, pkg, child, vicLabel, lleLabel]
        );

        // Tarifa de paquetería local en Llera (columna aditiva; si falta la migración, se avisa sin romper el guardado)
        if (req.body.local_package_price_mxn != null && req.body.local_package_price_mxn !== "") {
            const localPkg = Math.max(0, Number(req.body.local_package_price_mxn || 0));
            try {
                await pool.query(`UPDATE transporte_settings SET local_package_price_mxn = ? WHERE id = 1`, [localPkg]);
            } catch (e) {
                console.error("No pude guardar la tarifa de paquetería local (¿falta la migración 20261116?):", e.message || e);
                return res.status(500).json({ok: false, message: "Se guardaron las demás tarifas, pero falta aplicar la migración sql/20261116_local_package_price.sql para la paquetería local."});
            }
        }

        setCityLabels({VIC: vicLabel, LLE: lleLabel});
        return res.json({ok: true, city_labels: getCityLabels()});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

router.post("/api/locations/upsert", requireAdmin, requireDb, async (req, res) => {
    try {
        const code = normalizeLocationCode(req.body.code);
        const label = String(req.body.label || "").trim();
        const priceToVictoria = Math.max(0, Number(req.body.price_to_victoria_mxn || 0));
        const priceToLlera = Math.max(0, Number(req.body.price_to_llera_mxn || 0));
        const sortOrder = Math.max(0, Number(req.body.sort_order || 0));
        const active = Number(req.body.active) === 0 ? 0 : 1;

        if (!code || isReservedStopCode(code)) {
            return res.status(400).json({ok: false, error: "Código inválido."});
        }
        if (!label) {
            return res.status(400).json({ok: false, error: "El nombre es obligatorio."});
        }
        // "Nueva parada" no debe sobrescribir una que ya existe con el mismo código.
        if (Number(req.body.create) === 1 && getVicLocations({includeInactive: true}).some((x) => x.code === code)) {
            return res.status(409).json({ok: false, error: `Ya existe una parada con el código ${code}.`});
        }

        if (isPreviewMode()) {
            const current = getVicLocations({includeInactive: true});
            const next = current.filter((x) => x.code !== code);
            next.push({
                code,
                label,
                price_to_victoria_mxn: priceToVictoria,
                price_to_llera_mxn: priceToLlera,
                sort_order: sortOrder || (next.length + 1) * 10,
                active,
            });
            setVicLocationsCache(next);
            return res.json({ok: true, location: serializeLocationRow(resolveLocationOrNull(code))});
        }

        await pool.query(
            `
                INSERT INTO transporte_vic_locations
                    (code, label, price_to_victoria_mxn, price_to_llera_mxn, sort_order, active)
                VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY
                UPDATE
                    label =
                VALUES (label), price_to_victoria_mxn =
                VALUES (price_to_victoria_mxn), price_to_llera_mxn =
                VALUES (price_to_llera_mxn), sort_order =
                VALUES (sort_order), active =
                VALUES (active)
            `,
            [code, label, priceToVictoria, priceToLlera, sortOrder, active]
        );

        await hydrateLocationsFromDb(pool);
        const saved = getVicLocations({includeInactive: true}).find((x) => x.code === code);
        return res.json({ok: true, location: saved ? serializeLocationRow(saved) : null});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

// Guarda el orden de la lista completa de paradas (10, 20, 30…).
router.post("/api/locations/reorder", requireAdmin, requireDb, async (req, res) => {
    try {
        const codes = Array.isArray(req.body.codes) ? req.body.codes.map(normalizeLocationCode) : [];
        const current = getVicLocations({includeInactive: true});
        const known = new Set(current.map((loc) => loc.code));
        const complete = codes.length === known.size
            && new Set(codes).size === codes.length
            && codes.every((code) => known.has(code));
        if (!complete) {
            return res.status(409).json({ok: false, error: "La lista de paradas cambió. Recarga la página e intenta de nuevo."});
        }
        const position = (code) => (codes.indexOf(code) + 1) * 10;

        if (isPreviewMode()) {
            setVicLocationsCache(current.map((loc) => ({...loc, sort_order: position(loc.code)})));
            return res.json({ok: true});
        }

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            for (const code of codes) {
                await conn.query("UPDATE transporte_vic_locations SET sort_order = ? WHERE code = ?", [position(code), code]);
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
        await hydrateLocationsFromDb(pool);
        return res.json({ok: true});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

router.post("/api/locations/disable", requireAdmin, requireDb, async (req, res) => {
    try {
        const code = normalizeLocationCode(req.body.code);
        if (!code || isReservedStopCode(code)) {
            return res.status(400).json({ok: false, error: "Código inválido."});
        }

        if (isPreviewMode()) {
            const next = getVicLocations({includeInactive: true}).map((loc) =>
                loc.code === code ? {...loc, active: 0} : loc
            );
            setVicLocationsCache(next);
            return res.json({ok: true});
        }

        await pool.query(
            `UPDATE transporte_vic_locations
             SET active = 0
             WHERE code = ?
             LIMIT 1`,
            [code]
        );
        await hydrateLocationsFromDb(pool);
        return res.json({ok: true});
    } catch (e) {
        console.error(e);
        return res.status(500).json({ok: false});
    }
});

/* =========================================================
   VIAJES ESPECIALES (ej. Feria)
========================================================= */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function slugify(s) {
    return String(s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80);
}

function parseSpecialEventForm(body) {
    const title = String(body.title || "").trim().slice(0, 120);
    const values = {
        title,
        tab_label: (String(body.tab_label || "").trim() || title).slice(0, 40),
        icon: specialEvents.normalizeIconName(body.icon),
        slug: slugify(body.slug || title),
        description: String(body.description || "").trim().slice(0, 255) || null,
        from_label: specialEvents.resolveEndpoint(body.from_label)?.label || "",
        to_label: specialEvents.resolveEndpoint(body.to_label)?.label || "",
        direction: "",
        depart_time: String(body.depart_time || "").trim().slice(0, 5),
        return_time: String(body.return_time || "").trim().slice(0, 5) || null,
        start_date: String(body.start_date || "").trim(),
        end_date: String(body.end_date || "").trim(),
        capacity_passengers: Number.parseInt(body.capacity_passengers, 10),
        price_mxn: Math.round(Number(body.price_mxn) * 100) / 100,
        active: body.active === "1" || body.active === "on" ? 1 : 0,
        admin_only: body.admin_only === "1" || body.admin_only === "on" ? 1 : 0,
        weekdays: specialEvents.parseWeekdays([].concat(body.weekdays || []).join(",")).join(",") || null,
        via_label: specialEvents.resolveEndpoint(body.via_label)?.label || null,
        via_time: String(body.via_time || "").trim().slice(0, 5) || null,
        via_mode: String(body.via_mode || "") === "drop" ? "drop" : "board",
        min_fill_pct: Math.max(0, Math.min(100, Number.parseInt(body.min_fill_pct, 10) || 0)),
        via_price_mxn: String(body.via_price_mxn ?? "").trim() === "" ? null : Math.round(Number(body.via_price_mxn) * 100) / 100,
    };

    let error = null;
    if (!values.title) error = "Captura el nombre del viaje.";
    else if (!values.icon) error = "Ese icono no existe.";
    else if (!SLUG_RE.test(values.slug)) error = "La URL (slug) solo admite letras, números y guiones.";
    else if (!values.from_label || !values.to_label) error = "Captura el origen y el destino.";
    else if (specialEvents.samePlace(values.from_label, values.to_label)) error = "El origen y el destino no pueden ser el mismo lugar.";
    else if (!specialEvents.isValidHHMM(values.depart_time)) error = "Hora de salida no válida.";
    else if (values.return_time && !specialEvents.isValidHHMM(values.return_time)) error = "Hora de regreso no válida.";
    else if (!specialEvents.isValidISODate(values.start_date) || !specialEvents.isValidISODate(values.end_date)) error = "Fechas no válidas.";
    else if (values.end_date < values.start_date) error = "La fecha final debe ser igual o posterior a la inicial.";
    else if (!Number.isFinite(values.capacity_passengers) || values.capacity_passengers < 1 || values.capacity_passengers > specialEvents.SPECIAL_MAX_CAP) {
        error = `La capacidad debe estar entre 1 y ${specialEvents.SPECIAL_MAX_CAP}.`;
    } else if (!Number.isFinite(values.price_mxn) || values.price_mxn < 0) error = "Precio no válido.";
    else if (values.via_label && values.via_mode === "board" && !specialEvents.isValidHHMM(values.via_time)) error = "Captura la hora de la parada intermedia.";
    else if (values.via_label && (values.via_price_mxn === null || !Number.isFinite(values.via_price_mxn) || values.via_price_mxn < 0)) {
        error = "Captura el precio desde la parada intermedia.";
    }
    if (!values.via_label || values.via_mode === "drop") {
        values.via_time = null;
    }
    if (!values.via_label) {
        values.via_price_mxn = null;
    }

    values.direction = specialEvents.directionForRoute(values.from_label);

    return {values, error};
}

function especialesRedirect(res, {msg, err, id} = {}) {
    const qs = new URLSearchParams();
    if (msg) qs.set("msg", msg);
    if (err) qs.set("err", err);
    const q = qs.toString();
    return res.redirect(`/admin/especiales${q ? `?${q}` : ""}${id ? `#ev-${id}` : ""}`);
}

router.get("/especiales", requireAdmin, requireDb, async (req, res) => {
    try {
        const events = await specialEvents.listEvents(pool);
        for (const ev of events) {
            ev.days = await specialEvents.eventDays(pool, ev, {includePast: true});
        }

        return res.render("admin_especiales", {
            events,
            msg: String(req.query.msg || ""),
            err: String(req.query.err || ""),
            maxCap: specialEvents.SPECIAL_MAX_CAP,
            iconChoices: specialEvents.ICON_CHOICES,
        });
    } catch (e) {
        console.error(e);
        return res.status(500).send("No pude cargar los viajes especiales. ¿Se aplicó la migración?");
    }
});

router.get("/api/icon", requireAdmin, (req, res) => {
    const name = specialEvents.normalizeIconName(req.query.name);
    if (!name) return res.json({ok: false});
    return res.json({ok: true, name, svg: renderIcon(name, {size: 18})});
});

router.post("/especiales", requireAdmin, requireDb, async (req, res) => {
    const {values, error} = parseSpecialEventForm(req.body);
    if (error) return especialesRedirect(res, {err: error});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [ins] = await conn.query(
            `INSERT INTO transporte_special_events(slug, title, tab_label, icon, description, direction, from_label,
                                                   to_label, depart_time, return_time, start_date, end_date,
                                                   capacity_passengers, price_mxn, active, admin_only, weekdays,
                                                   via_label, via_time, via_price_mxn, via_mode, min_fill_pct)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [values.slug, values.title, values.tab_label, values.icon, values.description, values.direction,
                values.from_label, values.to_label, values.depart_time, values.return_time, values.start_date,
                values.end_date, values.capacity_passengers, values.price_mxn, values.active, values.admin_only,
                values.weekdays, values.via_label, values.via_time, values.via_price_mxn, values.via_mode,
                values.min_fill_pct]
        );
        await specialEvents.syncEventTemplate(conn, ins.insertId);
        await conn.commit();
        return especialesRedirect(res, {msg: "Viaje especial creado.", id: ins.insertId});
    } catch (e) {
        await conn.rollback();
        console.error(e);
        const dup = String(e?.code) === "ER_DUP_ENTRY";
        return especialesRedirect(res, {err: dup ? "Ya existe un viaje con esa URL (slug)." : "No pude crear el viaje especial."});
    } finally {
        conn.release();
    }
});

router.post("/especiales/:id", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    if (!id) return especialesRedirect(res, {err: "ID inválido."});

    const {values, error} = parseSpecialEventForm(req.body);
    if (error) return especialesRedirect(res, {err: error, id});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [upd] = await conn.query(
            `UPDATE transporte_special_events
             SET slug=?, title=?, tab_label=?, icon=?, description=?, direction=?, from_label=?, to_label=?,
                 depart_time=?, return_time=?, start_date=?, end_date=?, capacity_passengers=?, price_mxn=?, active=?,
                 admin_only=?, weekdays=?, via_label=?, via_time=?, via_price_mxn=?, via_mode=?, min_fill_pct=?
             WHERE id = ? LIMIT 1`,
            [values.slug, values.title, values.tab_label, values.icon, values.description, values.direction,
                values.from_label, values.to_label, values.depart_time, values.return_time, values.start_date,
                values.end_date, values.capacity_passengers, values.price_mxn, values.active, values.admin_only,
                values.weekdays, values.via_label, values.via_time, values.via_price_mxn, values.via_mode,
                values.min_fill_pct, id]
        );
        if (!upd.affectedRows) {
            await conn.rollback();
            return especialesRedirect(res, {err: "Viaje especial no encontrado."});
        }
        await specialEvents.syncEventTemplate(conn, id);
        await conn.commit();
        return especialesRedirect(res, {
            msg: values.active ? "Viaje especial guardado." : "Viaje especial guardado y desactivado.",
            id,
        });
    } catch (e) {
        await conn.rollback();
        console.error(e);
        const dup = String(e?.code) === "ER_DUP_ENTRY";
        return especialesRedirect(res, {err: dup ? "Ya existe un viaje con esa URL (slug)." : "No pude guardar el viaje especial.", id});
    } finally {
        conn.release();
    }
});

// Duplicates an event as an inactive copy, to reuse it with another route, time or dates.
router.post("/especiales/:id/duplicate", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    if (!id) return especialesRedirect(res, {err: "ID inválido."});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[src]] = await conn.query(`SELECT * FROM transporte_special_events WHERE id = ? LIMIT 1`, [id]);
        if (!src) {
            await conn.rollback();
            return especialesRedirect(res, {err: "Viaje especial no encontrado."});
        }

        const base = `${src.slug}-copia`.slice(0, 74);
        let slug = base;
        for (let n = 2; n < 100; n++) {
            const [taken] = await conn.query(`SELECT 1 FROM transporte_special_events WHERE slug = ? LIMIT 1`, [slug]);
            if (!taken.length) break;
            slug = `${base}-${n}`;
        }

        const labels = specialEvents.routeLabelsFromRow(src);
        const [ins] = await conn.query(
            `INSERT INTO transporte_special_events(slug, title, tab_label, icon, description, direction, from_label,
                                                   to_label, depart_time, return_time, start_date, end_date,
                                                   capacity_passengers, price_mxn, active, admin_only, weekdays,
                                                   via_label, via_time, via_price_mxn, via_mode, min_fill_pct)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
            [slug, `${src.title} (copia)`.slice(0, 120), String(src.tab_label || src.title).slice(0, 40), src.icon,
                src.description, src.direction, labels.from_label, labels.to_label, src.depart_time, src.return_time,
                src.start_date, src.end_date, src.capacity_passengers, src.price_mxn, src.admin_only, src.weekdays,
                src.via_label, src.via_time, src.via_price_mxn, src.via_mode, src.min_fill_pct]
        );
        await specialEvents.syncEventTemplate(conn, ins.insertId);
        await conn.commit();
        return especialesRedirect(res, {
            msg: "Copia creada e inactiva. Ajusta ruta, horario y fechas, y actívala cuando esté lista.",
            id: ins.insertId,
        });
    } catch (e) {
        await conn.rollback();
        console.error(e);
        return especialesRedirect(res, {err: "No pude duplicar el viaje especial.", id});
    } finally {
        conn.release();
    }
});

// Hard delete: only when no reservation was ever made on any of its dates (otherwise deactivate it).
router.post("/especiales/:id/delete", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    if (!id) return especialesRedirect(res, {err: "ID inválido."});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[ev]] = await conn.query(
            `SELECT id, title FROM transporte_special_events WHERE id = ? FOR UPDATE`,
            [id]
        );
        if (!ev) {
            await conn.rollback();
            return especialesRedirect(res, {err: "Viaje especial no encontrado."});
        }

        const [[used]] = await conn.query(
            `SELECT COUNT(*) AS n
             FROM transporte_reservations r
                      JOIN transporte_trips t ON t.id = r.trip_id
                      JOIN transporte_departure_templates dt ON dt.id = t.template_id
             WHERE dt.special_event_id = ?`,
            [id]
        );
        if (Number(used.n) > 0) {
            await conn.rollback();
            return especialesRedirect(res, {
                err: `No se puede eliminar "${ev.title}": tiene ${used.n} reserva(s) registradas. Desactívalo en su lugar.`,
                id,
            });
        }

        await conn.query(
            `DELETE t FROM transporte_trips t
                      JOIN transporte_departure_templates dt ON dt.id = t.template_id
             WHERE dt.special_event_id = ?`,
            [id]
        );
        await conn.query(`DELETE FROM transporte_departure_templates WHERE special_event_id = ?`, [id]);
        await conn.query(`DELETE FROM transporte_special_events WHERE id = ? LIMIT 1`, [id]);
        await conn.commit();
        return especialesRedirect(res, {msg: `Viaje especial "${ev.title}" eliminado.`});
    } catch (e) {
        await conn.rollback();
        console.error(e);
        return especialesRedirect(res, {err: "No pude eliminar el viaje especial.", id});
    } finally {
        conn.release();
    }
});

router.post("/especiales/:id/active", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const active = req.body.active === "1" ? 1 : 0;
    if (!id) return especialesRedirect(res, {err: "ID inválido."});

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        await conn.query(`UPDATE transporte_special_events SET active=? WHERE id = ? LIMIT 1`, [active, id]);
        await specialEvents.syncEventTemplate(conn, id);
        await conn.commit();
        return especialesRedirect(res, {msg: active ? "Viaje especial activado." : "Viaje especial desactivado.", id});
    } catch (e) {
        await conn.rollback();
        console.error(e);
        return especialesRedirect(res, {err: "No pude cambiar el estado.", id});
    } finally {
        conn.release();
    }
});

router.post("/especiales/:id/day", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const date = String(req.body.date || "").trim();
    const enabled = req.body.enabled === "1";

    try {
        const ev = await specialEvents.getEventById(pool, id);
        if (!ev || !ev.template_id) return especialesRedirect(res, {err: "Viaje especial no encontrado."});
        if (!specialEvents.isValidISODate(date) || date < ev.start_date || date > ev.end_date) {
            return especialesRedirect(res, {err: "Fecha fuera del rango del viaje.", id});
        }

        const {cancelledReservations} = await setTripEnabled(ev.template_id, date, enabled, null);
        const extra = cancelledReservations
            ? ` Se cancelaron ${cancelledReservations} reserva${cancelledReservations === 1 ? "" : "s"} sin pagar.`
            : "";
        return especialesRedirect(res, {
            msg: `${enabled ? "Salida habilitada" : "Salida deshabilitada"} para ${date}.${extra}`,
            id,
        });
    } catch (e) {
        console.error(e);
        return especialesRedirect(res, {err: "No pude actualizar la fecha.", id});
    }
});



// Tramos (ida y regreso) de los viajes solo-admin que salen en una fecha, con su ocupacion y la regla de minimo.
async function adminDayLegs(date) {
    const {getOrCreateTrip, computeUsedSeats} = require("./public").adminTools;
    const events = (await specialEvents.listEvents(pool))
        .filter((ev) => ev.admin_only && ev.active && ev.template_id && date >= ev.start_date && date <= ev.end_date)
        .filter((ev) => !ev.weekdays.length || ev.weekdays.includes(new Date(`${date}T12:00:00Z`).getUTCDay()))
        .sort((a, b) => String(a.depart_time).localeCompare(String(b.depart_time)));

    const legs = [];
    for (const ev of events) {
        const trip = await getOrCreateTrip(pool, ev.template_id, date);
        const used = await computeUsedSeats(pool, trip.id);
        const [byStop] = await pool.query(
            `SELECT from_stop, to_stop, SUM(COALESCE(NULLIF(seats, 0), 1)) AS people
             FROM transporte_reservations
             WHERE trip_id = ? AND type = 'PASSENGER' AND status IN ('PENDING_PAYMENT', 'PAY_AT_BOARDING', 'PAID')
             GROUP BY from_stop, to_stop`,
            [trip.id]
        );
        const [resv] = await pool.query(
            `SELECT r.id, r.customer_name, r.phone, r.seats, r.from_stop, r.to_stop, r.status, r.round_trip_leg,
                    (SELECT tk.code FROM transporte_tickets tk WHERE tk.reservation_id = r.id LIMIT 1) AS ticket_code
             FROM transporte_reservations r
             WHERE r.trip_id = ? AND r.type = 'PASSENGER' AND r.status <> 'CANCELLED'
             ORDER BY r.created_at, r.id`,
            [trip.id]
        );
        legs.push({
            ev,
            reservations: resv.map((r) => ({
                id: r.id,
                name: r.customer_name,
                phone: r.phone,
                seats: Number(r.seats || 1),
                from: stopLabel(r.from_stop),
                to: stopLabel(r.to_stop),
                status: String(r.status || ""),
                roundLeg: r.round_trip_leg,
                ticket: r.ticket_code,
            })),
            tripId: trip.id,
            tripStatus: String(trip.status || "OPEN").toUpperCase(),
            used,
            capacity: ev.capacity_passengers,
            fill: specialEvents.fillStatus(ev, used),
            byStop: byStop.map((r) => ({from: stopLabel(r.from_stop), to: stopLabel(r.to_stop), people: Number(r.people || 0)})),
        });
    }
    // La salida se realiza si cualquiera de los tramos del dia ya cumplio su minimo: la unidad va y vuelve.
    const dayOk = legs.some((l) => l.fill.ok);
    for (const l of legs) l.confirmed = dayOk;
    return legs;
}

router.get("/especiales/dia/:date", requireAdmin, requireDb, async (req, res) => {
    const date = String(req.params.date || "").trim();
    if (!specialEvents.isValidISODate(date)) return especialesRedirect(res, {err: "Fecha no válida."});
    try {
        const legs = await adminDayLegs(date);
        if (!legs.length) return especialesRedirect(res, {err: "No hay viajes solo para administradores en esa fecha."});

        // Siguientes fechas con salida, para saltar de un dia a otro.
        const events = (await specialEvents.listEvents(pool)).filter((ev) => ev.admin_only && ev.active && ev.template_id);
        const dates = new Set();
        for (const ev of events) {
            for (const d of await specialEvents.eventDays(pool, ev, {includePast: true})) dates.add(d.date);
        }
        const today = specialEvents.todayISO_MTY();
        const sorted = [...dates].sort();
        const nearby = sorted.filter((d) => d >= today).slice(0, 10);
        if (!nearby.includes(date)) nearby.unshift(date);

        // Un solo tramo ese dia: ver si falta crear el otro viaje o si simplemente no sale ese dia.
        let missing = null;
        if (legs.length === 1) {
            const only = legs[0].ev;
            const pair = await findPairedEvent(pool, only);
            missing = {
                evId: only.id,
                needsCreate: !pair,
                creates: only.via_mode === "drop" ? "ida" : "regreso",
                pairTitle: pair ? pair.title : "",
            };
        }

        return res.render("admin_dia_privado", {
            missing,
            date,
            dateParts: specialEvents.formatDateParts(date),
            legs,
            nearby: nearby.map((d) => ({date: d, ...specialEvents.formatDateParts(d)})),
            msg: String(req.query.msg || ""),
            err: String(req.query.err || ""),
        });
    } catch (e) {
        console.error(e);
        return especialesRedirect(res, {err: "No pude abrir el día."});
    }
});

// Crea de un golpe la ida y el regreso Llera - Monterrey con los datos del cartel.
router.post("/especiales/monterrey", requireAdmin, requireDb, async (req, res) => {
    const base = {
        icon: "bus",
        capacity_passengers: 7,
        price_mxn: 550,
        via_label: "Ciudad Victoria",
        via_price_mxn: 400,
        start_date: "2026-11-13",
        end_date: "2027-12-31",
        weekdays: "5,0",
        min_fill_pct: 50,
    };
    const legs = [
        {...base, slug: "monterrey-ida", title: "Llera a Monterrey, ida", tab_label: "Monterrey ida",
            description: "Sale de Llera 6:30 AM y de Ciudad Victoria 8:00 AM.", direction: "LLE_TO_VIC",
            from_label: "Llera", to_label: "Monterrey", depart_time: "06:30", via_mode: "board", via_time: "08:00"},
        {...base, slug: "monterrey-regreso", title: "Monterrey a Llera, regreso", tab_label: "Monterrey regreso",
            description: "Sale de Monterrey 2:00 PM; se baja en Ciudad Victoria o en Llera.", direction: "VIC_TO_LLE",
            from_label: "Monterrey", to_label: "Llera", depart_time: "14:00", via_mode: "drop", via_time: null},
    ];

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const v of legs) {
            const [taken] = await conn.query("SELECT 1 FROM transporte_special_events WHERE slug = ? LIMIT 1", [v.slug]);
            if (taken.length) {
                await conn.rollback();
                return especialesRedirect(res, {err: "Los viajes a Monterrey ya existen. Edítalos en la lista."});
            }
            const [ins] = await conn.query(
                `INSERT INTO transporte_special_events(slug, title, tab_label, icon, description, direction, from_label,
                                                       to_label, depart_time, return_time, start_date, end_date,
                                                       capacity_passengers, price_mxn, active, admin_only, weekdays,
                                                       via_label, via_time, via_price_mxn, via_mode, min_fill_pct)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
                [v.slug, v.title, v.tab_label, v.icon, v.description, v.direction, v.from_label, v.to_label,
                    v.depart_time, v.start_date, v.end_date, v.capacity_passengers, v.price_mxn, v.weekdays,
                    v.via_label, v.via_time, v.via_price_mxn, v.via_mode, v.min_fill_pct]
            );
            await specialEvents.syncEventTemplate(conn, ins.insertId);
        }
        await conn.commit();
        return especialesRedirect(res, {msg: "Viajes a Monterrey creados: ida y regreso, viernes y domingos."});
    } catch (e) {
        await conn.rollback();
        console.error(e);
        return especialesRedirect(res, {err: "No pude crear los viajes a Monterrey."});
    } finally {
        conn.release();
    }
});

// Crea el tramo contrario (regreso o ida) copiando ruta invertida, dias, fechas, cupo, tarifas y minimo del viaje.
router.post("/especiales/:id/regreso", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const date = String(req.body.date || "").trim();
    const backTo = (q) => specialEvents.isValidISODate(date)
        ? res.redirect(`/admin/especiales/dia/${date}?${new URLSearchParams(q)}`)
        : especialesRedirect(res, q);

    const conn = await pool.getConnection();
    try {
        const ev = await specialEvents.getEventById(conn, id);
        if (!ev?.admin_only) return especialesRedirect(res, {err: "Solo se puede crear el otro tramo de un viaje para administradores."});
        if (await findPairedEvent(conn, ev)) return backTo({err: "Ya existe el otro tramo de este viaje."});

        const makingReturn = ev.via_mode !== "drop";
        const from = ev.to_label;
        const to = ev.from_label;
        const base = `${ev.slug}-${makingReturn ? "regreso" : "ida"}`.slice(0, 74);
        let slug = base;
        for (let n = 2; n < 100; n++) {
            const [taken] = await conn.query("SELECT 1 FROM transporte_special_events WHERE slug = ? LIMIT 1", [slug]);
            if (!taken.length) break;
            slug = `${base}-${n}`;
        }
        const title = `${from} a ${to}, ${makingReturn ? "regreso" : "ida"}`.slice(0, 120);
        const hasVia = !!ev.via_label;

        await conn.beginTransaction();
        const [ins] = await conn.query(
            `INSERT INTO transporte_special_events(slug, title, tab_label, icon, description, direction, from_label,
                                                   to_label, depart_time, return_time, start_date, end_date,
                                                   capacity_passengers, price_mxn, active, admin_only, weekdays,
                                                   via_label, via_time, via_price_mxn, via_mode, min_fill_pct)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
            [slug, title, title.slice(0, 40), ev.icon, null, specialEvents.directionForRoute(from), from, to,
                makingReturn ? "14:00" : "06:30", ev.start_date, ev.end_date, ev.capacity_passengers, ev.price_mxn,
                ev.weekdays.length ? ev.weekdays.join(",") : null,
                hasVia ? ev.via_label : null,
                hasVia && !makingReturn ? "08:00" : null,
                hasVia ? ev.via_price_mxn : null,
                makingReturn ? "drop" : "board",
                ev.min_fill_pct]
        );
        await specialEvents.syncEventTemplate(conn, ins.insertId);
        await conn.commit();
        const msg = `Se creó ${makingReturn ? "el regreso" : "la ida"} (${makingReturn ? "2:00 p. m." : "6:30 a. m."}). Ajusta la hora en Especiales si cambia.`;
        return backTo({msg});
    } catch (e) {
        await conn.rollback().catch(() => {});
        console.error(e);
        return backTo({err: "No pude crear el otro tramo."});
    } finally {
        conn.release();
    }
});

// Abre (o crea) la salida de una fecha de un viaje y va a su pantalla de reservas.
router.get("/especiales/:id/dia/:date", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const date = String(req.params.date || "").trim();
    try {
        const ev = await specialEvents.getEventById(pool, id);
        if (!ev || !ev.template_id) return especialesRedirect(res, {err: "Viaje especial no encontrado."});
        if (!specialEvents.isValidISODate(date) || date < ev.start_date || date > ev.end_date) {
            return especialesRedirect(res, {err: "Fecha fuera del rango del viaje.", id});
        }
        const {getOrCreateTrip} = require("./public").adminTools;
        const trip = await getOrCreateTrip(pool, ev.template_id, date);
        return res.redirect(`/admin/trip/${trip.id}`);
    } catch (e) {
        console.error(e);
        return especialesRedirect(res, {err: "No pude abrir la salida.", id});
    }
});


// Datos del tramo contrario para el formulario de ida y vuelta: fechas elegibles y paradas.
async function pairInfoFor(ev, tripDate) {
    const pair = await findPairedEvent(pool, ev);
    if (!pair) return null;
    const returning = ev.via_mode !== "drop";
    const days = (await specialEvents.eventDays(pool, pair, {}))
        .filter((d) => d.trip_status === "OPEN" && !d.past && (returning ? d.date >= tripDate : d.date <= tripDate))
        .slice(0, 16)
        .map((d) => ({date: d.date, weekday: d.weekday, day: d.day, month: d.month, available: d.available}));
    return {pair, days, defaultDate: days.find((d) => d.date === tripDate)?.date || days[0]?.date || ""};
}

// Tramo contrario de un viaje solo-admin (ida <-> regreso): sale de donde este llega y llega adonde este sale.
async function findPairedEvent(conn, ev) {
    const all = await specialEvents.listEvents(conn);
    return all.find((o) => o.admin_only && o.active && o.template_id && o.id !== ev.id
        && specialEvents.samePlace(o.from_label, ev.to_label)
        && specialEvents.samePlace(o.to_label, ev.from_label)) || null;
}

// Origen, destino y precio por persona de un tramo segun la parada elegida (abordaje en la ida, descenso en el regreso).
function legFor(ev, viaPicked) {
    return {
        fromStop: viaPicked && ev.via_mode === "board" ? ev.via_stop : ev.from_stop,
        toStop: viaPicked && ev.via_mode === "drop" ? ev.via_stop : ev.to_stop,
        defaultUnit: viaPicked && ev.via_price_mxn !== null ? ev.via_price_mxn : ev.price_mxn,
    };
}

// Reserva capturada por el administrador (viajes solo-admin): cobra, emite boleto y lo deja listo para entregar.
// Con round_trip=1 crea tambien el tramo contrario (otra fecha y parada) ligado por round_trip_group, con un solo cobro.
router.post("/trip/:tripId/reservation", requireAdmin, requireDb, async (req, res) => {
    const tripId = Number(req.params.tripId || 0);
    const back = (q) => res.redirect(`/admin/trip/${tripId}?${new URLSearchParams(q)}#nueva-reserva`);

    const seats = Number.parseInt(req.body.seats, 10) || 1;
    const customer_name = String(req.body.customer_name || "").trim().slice(0, 120);
    const phone = String(req.body.phone || "").trim().slice(0, 30);
    const boarding = String(req.body.boarding || "origin") === "via" ? "via" : "origin";
    const payChoice = String(req.body.payment || "CASH").trim().toUpperCase();
    const passengerNames = String(req.body.passenger_names || "")
        .split(/\r?\n/).map((n) => n.trim().slice(0, 120)).filter(Boolean);
    const unitRaw = String(req.body.unit_price ?? "").trim();
    const wantsRound = String(req.body.round_trip || "") === "1";
    const backDate = String(req.body.back_date || "").trim();
    const backBoarding = String(req.body.back_boarding || "origin") === "via" ? "via" : "origin";
    const backUnitRaw = String(req.body.back_unit_price ?? "").trim();

    const conn = await pool.getConnection();
    const reservationIds = [];
    try {
        const [[trip]] = await conn.query(
            `SELECT t.id, t.trip_date, t.status, dt.special_event_id
             FROM transporte_trips t
                      JOIN transporte_departure_templates dt ON dt.id = t.template_id
             WHERE t.id = ? LIMIT 1`,
            [tripId]
        );
        if (!trip) return res.status(404).send("Salida no encontrada.");

        const ev = Number(trip.special_event_id || 0) ? await specialEvents.getEventById(conn, trip.special_event_id) : null;
        if (!ev?.admin_only) return back({err: "Este viaje no es solo para administradores."});

        const tripDate = toISODateLocal(trip.trip_date);
        if (boarding === "via" && !ev.via_label) return back({err: "Este viaje no tiene parada intermedia."});
        if (seats < 1 || seats > ev.capacity_passengers) return back({err: `Captura de 1 a ${ev.capacity_passengers} lugares.`});
        if (!customer_name) return back({err: "Escribe el nombre de contacto."});
        if (phone.replace(/\D/g, "").length < 10) return back({err: "Escribe un teléfono de 10 dígitos."});
        if (passengerNames.length && passengerNames.length !== seats) {
            return back({err: `Si capturas nombres deben ser ${seats} (uno por línea).`});
        }
        if (!["CASH", "TRANSFER", "AT_BOARDING"].includes(payChoice)) return back({err: "Forma de pago no válida."});

        const firstLeg = legFor(ev, boarding === "via");
        const unit = unitRaw === "" ? Number(firstLeg.defaultUnit) : Number(unitRaw);
        if (!Number.isFinite(unit) || unit < 0) return back({err: "Precio no válido."});

        // Tramo contrario (opcional)
        let pair = null;
        let pairLeg = null;
        let backUnit = 0;
        if (wantsRound) {
            pair = await findPairedEvent(conn, ev);
            if (!pair) return back({err: "No hay un viaje de regreso configurado para esta ruta."});
            if (backBoarding === "via" && !pair.via_label) return back({err: "El viaje de regreso no tiene parada intermedia."});
            const days = await specialEvents.eventDays(conn, pair, {includePast: true});
            const day = days.find((d) => d.date === backDate);
            if (!day || day.trip_status !== "OPEN") return back({err: "Elige una fecha con salida para el otro tramo."});
            const returning = ev.via_mode !== "drop"; // este tramo es la ida: el otro va despues
            if (returning ? backDate < tripDate : backDate > tripDate) {
                return back({err: returning ? "El regreso no puede ser antes de la ida." : "La ida no puede ser después del regreso."});
            }
            pairLeg = legFor(pair, backBoarding === "via");
            backUnit = backUnitRaw === "" ? Number(pairLeg.defaultUnit) : Number(backUnitRaw);
            if (!Number.isFinite(backUnit) || backUnit < 0) return back({err: "Precio del otro tramo no válido."});
        }

        const {getOrCreateTrip, insertReservationWithFolio, computeUsedSeats, moneyMXN} = require("./public").adminTools;
        const pairTrip = pair ? await getOrCreateTrip(conn, pair.template_id, backDate) : null;
        const group = pair ? crypto.randomBytes(12).toString("hex") : null;
        const thisLegName = ev.via_mode === "drop" ? "BACK" : "OUT";
        const pairLegName = thisLegName === "OUT" ? "BACK" : "OUT";

        await conn.beginTransaction();
        try {
            // Bloqueo de salidas en orden fijo para evitar bloqueos cruzados.
            const lockIds = [tripId, ...(pairTrip ? [pairTrip.id] : [])].sort((x, y) => x - y);
            const [locked] = await conn.query(
                `SELECT id, status FROM transporte_trips WHERE id IN (${lockIds.map(() => "?").join(",")}) ORDER BY id FOR UPDATE`,
                lockIds
            );
            if (locked.some((t) => String(t.status || "OPEN").toUpperCase() !== "OPEN")) {
                await conn.rollback();
                return back({err: "Una de las fechas está deshabilitada."});
            }
            const checks = [[tripId, ev, "esta salida"], ...(pairTrip ? [[pairTrip.id, pair, "el otro tramo"]] : [])];
            for (const [id, e, label] of checks) {
                const available = Math.max(0, e.capacity_passengers - await computeUsedSeats(conn, id));
                if (available < seats) {
                    await conn.rollback();
                    return back({err: available > 0 ? `Solo quedan ${available} lugares en ${label}.` : `${label[0].toUpperCase() + label.slice(1)} está llena.`});
                }
            }

            const payMethod = payChoice === "TRANSFER" ? "TRANSFERENCIA" : "TAQUILLA";
            const legs = [{
                trip_id: tripId, ev, leg: firstLeg, unit: moneyMXN(unit), date: tripDate, name: thisLegName,
            }];
            if (pairTrip) {
                legs.push({trip_id: pairTrip.id, ev: pair, leg: pairLeg, unit: moneyMXN(backUnit), date: backDate, name: pairLegName});
            }

            for (const l of legs) {
                const created = await insertReservationWithFolio(conn, {
                    trip_id: l.trip_id,
                    type: "PASSENGER",
                    seats,
                    child_seats: 0,
                    customer_name,
                    phone,
                    package_details: null,
                    vic_location: null,
                    from_stop: l.leg.fromStop,
                    to_stop: l.leg.toStop,
                    payment_method: payMethod,
                    transfer_ref: null,
                    status: "PAY_AT_BOARDING",
                    unit_price_mxn: l.unit,
                    amount_total_mxn: moneyMXN(l.unit * seats),
                    trip_date: l.date,
                    round_trip_group: group,
                    round_trip_leg: group ? l.name : null,
                });
                reservationIds.push(created.reservationId);
                if (passengerNames.length) {
                    await conn.query(
                        `INSERT INTO transporte_reservation_passengers(reservation_id, passenger_name)
                         VALUES ${passengerNames.map(() => "(?, ?)").join(",")}`,
                        passengerNames.flatMap((n) => [created.reservationId, n])
                    );
                }
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        }
    } catch (e) {
        console.error(e);
        return back({err: "No pude guardar la reserva."});
    } finally {
        conn.release();
    }

    try {
        if (payChoice !== "AT_BOARDING") {
            for (const id of reservationIds) {
                await markReservationPaid(id, payChoice === "TRANSFER" ? "TRANSFERENCIA" : "TAQUILLA");
            }
        }
    } catch (e) {
        console.error(e);
        return back({err: "La reserva se guardó, pero no pude marcarla como pagada."});
    }
    const both = reservationIds.length > 1;
    return back({msg: payChoice === "AT_BOARDING"
        ? (both ? "Ida y vuelta guardada. Los boletos se emiten al cobrar." : "Reserva guardada. El boleto se emite al cobrar.")
        : (both ? "Ida y vuelta cobrada, con los dos boletos emitidos." : "Reserva cobrada y boleto emitido.")});
});

function toISODateLocal(v) {
    if (!v) return "";
    if (typeof v === "string") return v.slice(0, 10);
    return new Date(v).toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
}

function resolveLocationOrNull(code) {
    return getVicLocations({includeInactive: true}).find((x) => x.code === code) || null;
}

function genTicketCode() {
    // Solo letras y números: la persona lo teclea en Mis boletos (mismo formato que el boleto pagado en línea).
    return crypto.randomBytes(5).toString("hex").toUpperCase(); // 10 chars
}

/* =========================================================
   MARCAR COMO PAGADO + GENERAR TICKET
   POST /admin/reservation/:id/mark-paid  (router path = /reservation/:id/mark-paid)
========================================================= */
/* Cobro y cancelación: una sola lógica para el botón de cada reserva y para las acciones masivas. */
function paymentMethodFromBody(raw) {
    const v = String(raw || "").trim().toUpperCase();
    return v === "CASH" || v === "EFECTIVO" ? "TAQUILLA" :
        v === "TRANSFER" || v === "TRANSFERENCIA" ? "TRANSFERENCIA" :
            v === "ONLINE" ? "ONLINE" :
                null;
}

/** Marca una reserva como pagada y emite su boleto. Regresa "ok", "notfound" o "cancelled". */
async function markReservationPaid(id, payment_method) {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        // I lock the reservation so ticket/status updates are race-safe.
        const [[r]] = await conn.query(
            `SELECT id, status FROM transporte_reservations WHERE id=? FOR UPDATE`,
            [id]
        );

        if (!r) {
            await conn.rollback();
            return "notfound";
        }

        if (String(r.status || "").toUpperCase() === "CANCELLED") {
            await conn.rollback();
            return "cancelled";
        }

        // I mark it as paid.
        await conn.query(
            `UPDATE transporte_reservations
             SET status='PAID', paid_at=NOW(), payment_method=?
             WHERE id=?`,
            [payment_method, id]
        );

        // I create the ticket if missing.
        const [[tk]] = await conn.query(
            `SELECT code FROM transporte_tickets WHERE reservation_id=? LIMIT 1`,
            [id]
        );

        if (!tk?.code) {
            let created = false;

            // I retry a few times in case the ticket code collides with a UNIQUE index.
            for (let attempt = 0; attempt < 10 && !created; attempt++) {
                const code = genTicketCode();
                try {
                    await conn.query(
                        `INSERT INTO transporte_tickets(reservation_id, code, issued_at)
                         VALUES (?, ?, NOW())`,
                        [id, code]
                    );
                    created = true;
                } catch (e) {
                    const msg = String(e?.code || e?.message || "");
                    if (msg.includes("ER_DUP") || msg.includes("DUP")) continue;
                    throw e;
                }
            }

            if (!created) throw new Error("No pude generar el ticket (colisiones).");
        }

        await conn.commit();
        return "ok";
    } catch (e) {
        try { await conn.rollback(); } catch {}
        throw e;
    } finally {
        conn.release();
    }
}

/**
 * Cancela una reserva. Regresa "ok", "notfound", "already" (ya estaba cancelada)
 * o "needs-refund" (pagada en línea: debe pasar por el reembolso de Stripe, nunca una cancelación directa).
 */
async function cancelReservationDirect(id) {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        // I lock the reservation row so status/method checks are race-safe.
        const [[r]] = await conn.query(
            `SELECT id, status, payment_method
             FROM transporte_reservations
             WHERE id = ? FOR UPDATE`,
            [id]
        );

        if (!r) {
            await conn.rollback();
            return "notfound";
        }

        const st = String(r.status || "").toUpperCase();
        const pm = String(r.payment_method || "").toUpperCase();

        if (st === "CANCELLED") {
            await conn.rollback();
            return "already";
        }

        // ONLINE+PAID must go through the Stripe refund flow (/refund-done), never a direct cancel.
        if (st === "PAID" && pm === "ONLINE") {
            await conn.rollback();
            return "needs-refund";
        }

        // Paid cash/transfer reservations can be cancelled directly (the refund is handled in person).
        // I keep the ticket row, which now shows as "Cancelado" on the ticket page.
        await conn.query(
            `UPDATE transporte_reservations
             SET status='CANCELLED'
             WHERE id = ?
               AND status <> 'CANCELLED'`,
            [id]
        );

        await conn.commit();
        return "ok";
    } catch (e) {
        try { await conn.rollback(); } catch {}
        throw e;
    } finally {
        conn.release();
    }
}

router.post("/reservation/:id/mark-paid", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const payment_method = paymentMethodFromBody(req.body.method);

    if (!id || !payment_method) {
        return res.status(400).send("Datos inválidos.");
    }

    const back = req.get("Referrer") || "/admin/agenda";

    try {
        const result = await markReservationPaid(id, payment_method);
        if (result === "notfound") return res.status(404).send("Reserva no encontrada.");
        return res.redirect(back);
    } catch (e) {
        console.error(e);
        return res.status(500).send(e.message || "Error al marcar pagado.");
    }
});

// Cancel reservation (ADMIN)
// Flow for ONLINE+PAID: 1) go to Stripe and refund, 2) admin confirms "refund done" (/refund-done cancels).
// Other paid methods (cash/transfer) are cancelled directly here.
router.post("/reservation/:id/cancel", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const back = req.get("Referrer") || "/admin/agenda";
    if (!id) return res.status(400).send("ID inválido.");

    try {
        const result = await cancelReservationDirect(id);
        if (result === "notfound") return res.status(404).send("Reserva no encontrada.");
        return res.redirect(back);
    } catch (e) {
        console.error(e);
        return res.status(500).send(e.message || "Error al cancelar.");
    }
});

/**
 * Acciones masivas sobre las reservas de una salida (JSON).
 * body: { action: "cash" | "transfer" | "cancel", ids: [1, 2, ...] }
 * Regresa { done, skipped: [{id, reason}], failed: [{id}] }; nunca toca lo que no corresponde:
 * cobrar solo reservas por cobrar o pendientes, y cancelar nunca una pagada en línea (necesita reembolso).
 */
router.post("/reservations/bulk", requireAdmin, requireDb, async (req, res) => {
    const action = String(req.body.action || "").toLowerCase();
    const rawIds = Array.isArray(req.body.ids) ? req.body.ids : String(req.body.ids || "").split(",");
    const ids = [...new Set(rawIds.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];

    if (!["cash", "transfer", "cancel"].includes(action) || !ids.length) {
        return res.status(400).json({error: "Datos inválidos."});
    }
    if (ids.length > 60) {
        return res.status(400).json({error: "Máximo 60 reservas por acción."});
    }

    const [rows] = await pool.query(
        `SELECT id, status, payment_method FROM transporte_reservations WHERE id IN (?)`,
        [ids]
    );
    const byId = new Map(rows.map((r) => [Number(r.id), r]));

    const out = {done: 0, skipped: [], failed: []};
    for (const id of ids) {
        const r = byId.get(id);
        if (!r) {
            out.skipped.push({id, reason: "No existe"});
            continue;
        }
        const st = String(r.status || "").toUpperCase();
        try {
            if (action === "cancel") {
                const result = await cancelReservationDirect(id);
                if (result === "ok") out.done += 1;
                else out.skipped.push({id, reason: result === "needs-refund" ? "Pagada en línea: requiere reembolso" : "Ya estaba cancelada"});
            } else {
                if (!["PENDING_PAYMENT", "PAY_AT_BOARDING"].includes(st)) {
                    out.skipped.push({id, reason: st === "PAID" ? "Ya estaba pagada" : "Está cancelada"});
                    continue;
                }
                const result = await markReservationPaid(id, action === "cash" ? "TAQUILLA" : "TRANSFERENCIA");
                if (result === "ok") out.done += 1;
                else out.skipped.push({id, reason: "Está cancelada"});
            }
        } catch (e) {
            console.error(e);
            out.failed.push({id});
        }
    }

    return res.json(out);
});

function stripeDashBase() {
    const key = String(process.env.STRIPE_SECRET_KEY || "");
    const isTest = key.startsWith("sk_test_");
    return `https://dashboard.stripe.com${isTest ? "/test" : ""}`;
}

router.get("/reservation/:id/stripe-refund", requireAdmin, requireDb, async (req, res) => {
    const id = Number(req.params.id || 0);
    const back = req.get("Referrer") || "/admin/agenda";
    if (!id) return res.redirect(back);

    const [[r]] = await pool.query(
        `SELECT id, status, payment_method, stripe_payment_intent_id, stripe_session_id
         FROM transporte_reservations
         WHERE id = ? LIMIT 1`,
        [id]
    );
    if (!r) return res.status(404).send("Reserva no encontrada.");

    const st = String(r.status || "").toUpperCase();
    const pm = String(r.payment_method || "").toUpperCase();

    // Allow if it's ONLINE and PAID (or already cancelled, to review the refund in Stripe).
    if (pm !== "ONLINE" || (st !== "PAID" && st !== "CANCELLED")) return res.redirect(back);

    const base = stripeDashBase();

    // Prefer PaymentIntent
    if (r.stripe_payment_intent_id) {
        return res.redirect(`${base}/payments/${encodeURIComponent(r.stripe_payment_intent_id)}`);
    }

    // Alternative: Checkout Session
    if (r.stripe_session_id) {
        return res.redirect(`${base}/checkout/sessions/${encodeURIComponent(r.stripe_session_id)}`);
    }

    return res.redirect(back);
});

router.post("/reservation/:id/refund-done", requireAdmin, requireDb, async (req, res) => {
    // I mark the reservation as CANCELLED after I manually refunded in Stripe.
    const id = Number(req.params.id || 0);
    const back = req.get("Referrer") || "/admin/agenda";
    if (!id) return res.status(400).send("ID inválido.");

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[r]] = await conn.query(
            `SELECT id, status, payment_method
             FROM transporte_reservations
             WHERE id = ? FOR UPDATE`,
            [id]
        );
        if (!r) {
            await conn.rollback();
            return res.status(404).send("Reserva no encontrada.");
        }

        const st = String(r.status || "").toUpperCase();
        const pm = String(r.payment_method || "").toUpperCase();

        // I only allow this action for ONLINE + PAID.
        if (!(st === "PAID" && pm === "ONLINE")) {
            await conn.rollback();
            return res.redirect(back);
        }

        await conn.query(
            `UPDATE transporte_reservations
             SET status='CANCELLED'
             WHERE id = ?`,
            [id]
        );

        await conn.commit();
        return res.redirect(back);
    } catch (e) {
        try {
            await conn.rollback();
        } catch {
        }
        console.error(e);
        return res.status(500).send(e.message || "Error al marcar reembolso.");
    } finally {
        conn.release();
    }
});

router.get("/tg-webhook", requireAdmin, async (req, res) => {
    const token = (process.env.TG_BOT_TOKEN || "").trim();
    const baseUrl = (process.env.BASE_URL || "").replace(/\/+$/, "");
    const secret = (process.env.TG_WEBHOOK_SECRET || "").trim();

    if (!token || !baseUrl) return res.status(400).send("Missing TG_BOT_TOKEN or BASE_URL");

    const url = `https://api.telegram.org/bot${token}/setWebhook`;
    const payload = {
        url: `${baseUrl}/telegram/webhook`,
        ...(secret ? {secret_token: secret} : {}),
    };

    const r = await fetch(url, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(payload),
    });

    const data = await r.json().catch(() => ({}));
    res.json({ok: r.ok, data, url: payload.url, secret: !!secret});
});

router.get("/tg-test", requireAdmin, requireDb, async (req, res) => {
    const report = {
        config: {
            TG_BOT_TOKEN: !!String(process.env.TG_BOT_TOKEN || "").trim(),
            TG_CHAT_ID: !!String(process.env.TG_CHAT_ID || "").trim(),
            BASE_URL: String(process.env.BASE_URL || "").trim() || null,
        },
    };
    try {
        const [[last]] = await pool.query("SELECT id FROM transporte_reservations ORDER BY id DESC LIMIT 1");
        report.reservationId = last?.id || null;
        let text = "🧪 <b>Prueba de notificación</b>\n<i>Sin reservas para mostrar.</i>";
        let buttons = [];
        if (last) {
            const snapshot = await loadReservationSnapshot(pool, last.id);
            const msg = newReservationMessage(snapshot);
            text = `🧪 <b>Prueba de notificación (ignorar)</b>\n\n${msg.text}`;
            buttons = msg.buttons;
        }
        report.snapshot = "ok";
        report.send = await sendTelegram({text, buttons});
    } catch (e) {
        report.error = e?.message || String(e);
    }
    res.json(report);
});


module.exports = router;
