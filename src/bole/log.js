"use strict";

// Bitácora de preguntas que Bole no supo responder. Se guarda solo lo necesario para mejorarlo:
// texto recortado, sin teléfonos, correos ni números largos, agrupado por pregunta repetida.

const {pool, hasDb} = require("../db");
const {isPreviewMode} = require("../dev/previewData");

const available = () => hasDb && !!pool && !isPreviewMode();

function scrub(text) {
    return String(text || "")
        .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[correo]")
        .replace(/\+?\d[\d\s().-]{5,}\d/g, "[número]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
}

async function logUnanswered(message, norm) {
    if (!available()) return;
    const question = scrub(message);
    const key = String(norm || "").replace(/\s+/g, " ").trim().slice(0, 190);
    if (key.length < 3 || !question) return;
    try {
        await pool.query(
            `INSERT INTO transporte_bole_unanswered (norm, question)
             VALUES (?, ?)
             ON DUPLICATE KEY UPDATE hits = hits + 1, last_seen = NOW(), resolved = 0`,
            [key, question]
        );
    } catch (e) {
        console.error("Bole: no pude registrar la pregunta:", e.message || e);
    }
}

async function listUnanswered({resolved = 0, limit = 200} = {}) {
    if (!available()) return [];
    const [rows] = await pool.query(
        `SELECT id, question, hits, resolved, first_seen, last_seen
         FROM transporte_bole_unanswered
         WHERE resolved = ?
         ORDER BY hits DESC, last_seen DESC
         LIMIT ?`,
        [resolved ? 1 : 0, Number(limit)]
    );
    return rows;
}

/** Cuántas preguntas hay pendientes y resueltas, y cuántas veces se repitieron. */
async function counts() {
    const empty = {pending: 0, resolved: 0, pendingHits: 0, repeated: 0};
    if (!available()) return empty;
    const [rows] = await pool.query(
        `SELECT resolved, COUNT(*) AS n, COALESCE(SUM(hits), 0) AS hits, COALESCE(SUM(hits > 1), 0) AS repeated
         FROM transporte_bole_unanswered GROUP BY resolved`
    );
    rows.forEach((r) => {
        if (Number(r.resolved)) empty.resolved = Number(r.n);
        else { empty.pending = Number(r.n); empty.pendingHits = Number(r.hits); empty.repeated = Number(r.repeated); }
    });
    return empty;
}

async function setResolved(id, resolved) {
    if (!available()) return;
    await pool.query(`UPDATE transporte_bole_unanswered SET resolved = ? WHERE id = ?`, [resolved ? 1 : 0, Number(id)]);
}

async function remove(id) {
    if (!available()) return;
    await pool.query(`DELETE FROM transporte_bole_unanswered WHERE id = ?`, [Number(id)]);
}

module.exports = {logUnanswered, listUnanswered, counts, setResolved, remove, scrub};
