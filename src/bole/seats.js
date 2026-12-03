"use strict";

// Cupo real de las salidas, leído de la misma consulta que usa el formulario de reserva.

const {pool, hasDb} = require("../db");
const {isPreviewMode} = require("../dev/previewData");
const {queryAvailability} = require("../availability");
const {MAX_TRIP_CAPACITY} = require("../capacity");

const available = () => hasDb && !!pool && !isPreviewMode();

/**
 * Salidas de una fecha y dirección: [{hhmm, available, capacity, open}], o null si no hay base de datos.
 * "open" es false cuando esa salida está cerrada para ese día.
 */
async function seatsFor(date, direction) {
    if (!available()) return null;
    const conn = await pool.getConnection();
    try {
        const rows = await queryAvailability(conn, date, direction);
        return rows.map((r) => ({
            hhmm: String(r.depart_time).slice(0, 5),
            available: Number(r.available ?? 0),
            capacity: Math.min(Number(r.capacity_passengers) || 0, MAX_TRIP_CAPACITY),
            open: String(r.trip_status || "OPEN").toUpperCase() === "OPEN",
        }));
    } finally {
        conn.release();
    }
}

module.exports = {seatsFor, available};
