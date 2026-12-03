// src/notifications/reservationMessages.js
"use strict";

const {escapeHtml} = require("./telegram");
const {formatRouteLabel} = require("../locations");
const specialEvents = require("../specialEvents");

const PAY_LABELS = {TAQUILLA: "Taquilla", TRANSFERENCIA: "Transferencia", ONLINE: "Pago en línea"};
const STATUS_LABELS = {
    PAY_AT_BOARDING: "Paga al abordar",
    PENDING_PAYMENT: "Pendiente de pago",
    PAID: "Pagada",
    CANCELLED: "Cancelada",
    EXPIRED: "Expirada",
};
/* =========================
   Formatters
   ========================= */

function money(n) {
    return Number(n || 0).toLocaleString("es-MX", {style: "currency", currency: "MXN"});
}

function prettyDate(iso) {
    const [y, m, d] = String(iso || "").split("-").map(Number);
    if (!y || !m || !d) return String(iso || "-");
    const dt = new Date(Date.UTC(y, m - 1, d));
    const part = (opts) => dt.toLocaleDateString("es-MX", {timeZone: "UTC", ...opts}).replace(/\./g, "");
    const weekday = part({weekday: "short"});
    return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${d} ${part({month: "short"})} ${y}`;
}

function prettyPhone(raw) {
    const digits = String(raw || "").replace(/\D/g, "");
    const ten = digits.length > 10 ? digits.slice(-10) : digits;
    if (ten.length !== 10) return String(raw || "-");
    return `${ten.slice(0, 3)} ${ten.slice(3, 6)} ${ten.slice(6)}`;
}

function waUrl(raw, text) {
    const digits = String(raw || "").replace(/\D/g, "");
    const ten = digits.length > 10 ? digits.slice(-10) : digits;
    if (ten.length !== 10) return null;
    return `https://wa.me/52${ten}?text=${encodeURIComponent(text)}`;
}

function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
}

function folioOf(r) {
    const ymd = String(r.trip_date || "").replaceAll("-", "");
    const n = Number(r.daily_seq) > 0 ? Number(r.daily_seq) : Number(r.id || 0);
    return `RES-${ymd}-${String(n).padStart(3, "0")}`;
}

function isPublicHttpsUrl(u) {
    try {
        const url = new URL(u);
        if (url.protocol !== "https:") return false;
        const host = url.hostname.toLowerCase();
        return !(
            host === "localhost" ||
            /^127\./.test(host) ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
        );
    } catch {
        return false;
    }
}

function baseUrl() {
    return String(process.env.BASE_URL || "").trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
}

const PAY_WHERE = {TAQUILLA: "en taquilla", TRANSFERENCIA: "por transferencia", ONLINE: "en línea"};
const STATUS_DOTS = {PAID: "🟢", PAY_AT_BOARDING: "🟡", PENDING_PAYMENT: "🔴"};

// "Sáb 5 dic 2026" -> "Sáb 5 dic" (para encabezados donde el año sobra).
function shortDate(iso) {
    return prettyDate(iso).replace(/ \d{4}$/, "");
}

function statusText(s) {
    const st = String(s.status || "").toUpperCase();
    const pm = String(s.payment_method || "").toUpperCase();
    if (st === "PAID" && pm === "ONLINE") return "Pagada en línea";
    return STATUS_LABELS[st] || (st ? st.charAt(0) + st.slice(1).toLowerCase() : "-");
}

/* =========================
   Data
   ========================= */

/** Reads everything a notification needs (reservation, trip occupancy and special event). */
async function loadReservationSnapshot(db, reservationId) {
    const [[r]] = await db.query(
        `
            SELECT r.id,
                   r.trip_id,
                   r.type,
                   r.seats,
                   r.child_seats,
                   r.customer_name,
                   r.phone,
                   r.package_details,
                   r.vic_location,
                   r.from_stop,
                   r.to_stop,
                   r.payment_method,
                   r.transfer_ref,
                   r.status,
                   r.unit_price_mxn,
                   r.amount_total_mxn,
                   r.public_token,
                   r.daily_seq,
                   r.created_at,
                   t.trip_date,
                   dt.direction,
                   TIME_FORMAT(dt.depart_time, '%H:%i') AS depart_hhmm,
                   dt.capacity_passengers,
                   dt.special_event_id,
                   (SELECT COUNT(*)
                    FROM transporte_reservation_passengers p
                    WHERE p.reservation_id = r.id) AS names_count
            FROM transporte_reservations r
                     JOIN transporte_trips t ON t.id = r.trip_id
                     JOIN transporte_departure_templates dt ON dt.id = t.template_id
            WHERE r.id = ?
            LIMIT 1
        `,
        [reservationId]
    );
    if (!r) return null;

    const [[occ]] = await db.query(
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
        [r.trip_id]
    );

    const isSpecial = Number(r.special_event_id || 0) > 0;
    const ev = isSpecial ? await specialEvents.getEventById(db, r.special_event_id).catch(() => null) : null;
    const capacity = Number(r.capacity_passengers || 0);

    return {
        ...r,
        folio: folioOf(r),
        event: ev,
        capacity,
        used: Number(occ?.used || 0),
    };
}

/* =========================
   Message pieces
   ========================= */

function line(label, value, emoji = "") {
    return `${emoji ? `${emoji} ` : ""}${label}: ${value}`;
}

// Bloque destacado del viaje: ruta en negrita, fecha y hora, y los pasajeros.
// El detalle de un paquete va aparte en una cita expandible para que no ensanche el mensaje.
function tripLines(s) {
    const time = specialEvents.formatTime12(s.depart_hhmm);
    const roundTrip = s.event?.is_round_trip ? `, regreso ${s.event.return_label}` : "";
    const isPackage = String(s.type).toUpperCase() === "PACKAGE";

    const block = [
        `<b>${escapeHtml(routeText(s))}</b>`,
        `${escapeHtml(prettyDate(s.trip_date))}, ${escapeHtml(time)}${escapeHtml(roundTrip)}`,
    ];
    if (!isPackage) block.push(passengersText(s));

    const lines = [`<blockquote>${block.join("\n")}</blockquote>`];
    if (isPackage) {
        lines.push(`<blockquote expandable>${s.package_details ? escapeHtml(s.package_details) : "<i>Sin descripción</i>"}</blockquote>`);
    }
    return lines;
}

function passengersText(s) {
    const seats = Number(s.seats || 1);
    const kids = Number(s.child_seats || 0);
    const kidsText = kids > 0 ? ` (${plural(kids, "niño", "niños")} de 6 a 10)` : "";
    return `${plural(seats, "pasajero", "pasajeros")}${kidsText}`;
}

function isFull(s) {
    return String(s.type).toUpperCase() === "PASSENGER" && s.capacity > 0 && s.used >= s.capacity;
}

// Solo avisa cuando importa: quedan 2 lugares o menos, o la salida está llena.
function occupancyLine(s) {
    if (String(s.type).toUpperCase() !== "PASSENGER" || !s.capacity) return null;
    const left = Math.max(0, s.capacity - s.used);
    if (left > 2) return null;
    const text = left === 0 ? "sin lugares" : left === 1 ? "queda 1 lugar" : `quedan ${left} lugares`;
    return `<i>Cupo ${s.used}/${s.capacity}, ${text}</i>`;
}

function routeText(s) {
    return s.event
        ? `${s.event.from_label} → ${s.event.to_label}`
        : formatRouteLabel(s.direction, s.vic_location, " → ", s.from_stop, s.to_stop);
}

function customerWhatsappText(s) {
    const name = String(s.customer_name || "").trim();
    const isPackage = String(s.type).toUpperCase() === "PACKAGE";
    const pm = String(s.payment_method || "").toUpperCase();
    const st = String(s.status || "").toUpperCase();
    const seats = Number(s.seats || 1);
    const kids = Number(s.child_seats || 0);
    const roundTrip = s.event?.is_round_trip ? ` (regreso ${s.event.return_label})` : "";
    const payment = [PAY_LABELS[pm], STATUS_LABELS[st] && STATUS_LABELS[st].toLowerCase()].filter(Boolean).join(", ");
    const base = baseUrl();
    const viewUrl = base && s.public_token ? `${base}/pay/t/${encodeURIComponent(s.public_token)}` : "";

    let closing;
    if (st === "PAID") {
        closing = "Tu pago está confirmado. Aquí puedes consultar tu boleto:";
    } else if (st === "PAY_AT_BOARDING") {
        closing = "Recuerda que el pago se realiza al abordar. Aquí puedes consultar tu reserva:";
    } else if (st === "PENDING_PAYMENT") {
        closing = pm === "TRANSFERENCIA"
            ? "Tu pago aún está pendiente. Para confirmar tu lugar, envíanos tu comprobante de transferencia. Tu reserva:"
            : "Tu pago aún está pendiente. Puedes completarlo desde tu reserva:";
    } else if (st === "CANCELLED" || st === "EXPIRED") {
        closing = "Esta reserva ya no está vigente. Si aún deseas viajar, con gusto te ayudamos a reservar de nuevo.";
    } else {
        closing = "Aquí puedes consultar tu reserva:";
    }
    const showLink = viewUrl && st !== "CANCELLED" && st !== "EXPIRED";

    return [
        `Hola${name ? ` ${name}` : ""}, te escribimos de Servicio de Transporte Victoria ↔ Llera sobre tu reserva ${s.folio}.`,
        "",
        s.event ? `Viaje: ${s.event.title}` : null,
        `Ruta: ${routeText(s)}${roundTrip}`,
        `Fecha: ${prettyDate(s.trip_date)}, ${specialEvents.formatTime12(s.depart_hhmm)}`,
        isPackage
            ? `Paquete: ${s.package_details || "sin descripción"}`
            : `Pasajeros: ${seats}${kids > 0 ? ` (${plural(kids, "niño", "niños")} de 6 a 10 años)` : ""}`,
        `Total: ${money(s.amount_total_mxn)}${payment ? ` (${payment})` : ""}`,
        "",
        closing,
        showLink ? viewUrl : null,
        "",
        "Cualquier duda, estamos a tus órdenes.",
    ].filter((x) => x !== null).join("\n");
}

function contactLines(s) {
    // El teléfono va como texto: Telegram lo reconoce y ofrece llamar. WhatsApp ya tiene su botón.
    return [`${escapeHtml(s.customer_name || "-")}, ${escapeHtml(prettyPhone(s.phone))}`];
}

// Línea con el total, el medio de pago y el detalle.
function paymentLines(s) {
    const pm = String(s.payment_method || "").toUpperCase();
    const where = PAY_WHERE[pm] || "";
    const unit = Number(s.unit_price_mxn || 0);
    const seats = Number(s.seats || 1);

    const details = [];
    if (String(s.type).toUpperCase() === "PASSENGER" && unit > 0 && !Number(s.child_seats || 0) && seats > 1) {
        details.push(`${seats} × ${escapeHtml(money(unit))}`);
    }
    if (pm === "TRANSFERENCIA" && s.transfer_ref) details.push(`ref. <code>${escapeHtml(s.transfer_ref)}</code>`);

    return [`<b>${escapeHtml(money(s.amount_total_mxn))}</b>${where ? ` ${where}` : ""}${details.length ? ` (${details.join(", ")})` : ""}`];
}

// Una sola fila con textos cortos.
function buttonsFor(s) {
    const base = baseUrl();
    const row = [];

    const viewUrl = base && s.public_token ? `${base}/pay/t/${encodeURIComponent(s.public_token)}` : "";
    if (isPublicHttpsUrl(viewUrl)) row.push({text: "Reserva", url: viewUrl});

    const tripUrl = base ? `${base}/admin/trip/${s.trip_id}` : "";
    if (isPublicHttpsUrl(tripUrl)) row.push({text: "Salida", url: tripUrl});

    const wa = waUrl(s.phone, customerWhatsappText(s));
    if (wa) row.push({text: "WhatsApp", url: wa});

    return row.length ? [row] : [];
}

// Telegram rejects inline buttons with non-public URLs; in that case the link goes in the text.
function viewLinkLines(s) {
    const base = baseUrl();
    const viewUrl = base && s.public_token ? `${base}/pay/t/${encodeURIComponent(s.public_token)}` : "";
    if (!viewUrl || isPublicHttpsUrl(viewUrl)) return [];
    return [line("Reserva", escapeHtml(viewUrl))];
}

// Sin líneas en blanco: los bloques <blockquote> y <pre> ya separan por sí solos.
function compose(sections) {
    return sections.flat().filter(Boolean).join("\n");
}

/* =========================
   Messages
   ========================= */

// Primera línea: lo que se ve en la notificación push. Segunda: folio y estado de pago.
function header(s, emoji, verb) {
    const type = String(s.type).toUpperCase();
    const title = s.event
        ? `<b>${verb}</b>: ${escapeHtml(s.event.title)}`
        : `<b>${verb}${type === "PACKAGE" ? " de paquetería" : type === "PASSENGER" ? " de pasaje" : ""}</b>`;
    return [`${emoji} ${title}`, statusLine(s)];
}

function statusLine(s) {
    const dot = STATUS_DOTS[String(s.status || "").toUpperCase()] || "⚪";
    return `<code>${escapeHtml(s.folio)}</code>  ${dot} ${escapeHtml(statusText(s))}`;
}

function newReservationMessage(s) {
    // Si la salida ya quedó llena, eso es lo primero que debe verse.
    const head = isFull(s)
        ? [
            `🚫 <b>Salida llena</b>, ${escapeHtml(shortDate(s.trip_date))}, ${escapeHtml(specialEvents.formatTime12(s.depart_hhmm))}`,
            `Nueva reserva de ${escapeHtml(passengersText(s).replace(/ \(.*$/, ""))}.`,
            statusLine(s),
        ]
        : header(s, "🆕", "Nueva reserva");
    return {
        text: compose([
            head,
            tripLines(s),
            contactLines(s),
            paymentLines(s),
            [occupancyLine(s)],
            viewLinkLines(s),
        ]),
        buttons: buttonsFor(s),
    };
}

function paymentConfirmedMessage(s) {
    return {
        text: compose([
            header(s, "✅", "Pago confirmado"),
            tripLines(s),
            contactLines(s),
            paymentLines(s),
            viewLinkLines(s),
        ]),
        buttons: buttonsFor(s),
    };
}

function lastReservationMessage(s) {
    const created = s.created_at
        ? new Date(s.created_at).toLocaleString("es-MX", {
            timeZone: "America/Monterrey",
            dateStyle: "medium",
            timeStyle: "short",
        })
        : "";
    return {
        text: compose([
            [`🧾 <b>Última reserva</b>`, statusLine(s)],
            tripLines(s),
            contactLines(s),
            paymentLines(s),
            [occupancyLine(s)],
            viewLinkLines(s),
            created ? [`<i>Creada ${escapeHtml(created)}, ID ${escapeHtml(s.id)}</i>`] : [`<i>ID ${escapeHtml(s.id)}</i>`],
        ]),
        buttons: buttonsFor(s),
    };
}

module.exports = {
    loadReservationSnapshot,
    newReservationMessage,
    paymentConfirmedMessage,
    lastReservationMessage,
};
