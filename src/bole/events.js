"use strict";

// Uso de Bole para el panel del admin. Solo se guarda lo necesario para medirlo (tipo de evento, tema, idioma,
// resultado y un id de conversación al azar): nunca el texto de lo que escribe la gente.

const {pool, hasDb} = require("../db");
const {isPreviewMode} = require("../dev/previewData");
const {addDays} = require("./dates");

const available = () => hasDb && !!pool && !isPreviewMode();

const KINDS = new Set(["open", "msg", "flow_start", "flow_done"]);
const OUTCOMES = ["rules", "ai", "unanswered", "confused"];
const RETENTION_DAYS = 365;

/** Fecha y hora de Monterrey como "AAAA-MM-DD HH:MM:SS" (así se agrupa por día y hora local sin zonas en MySQL). */
function stamp(date = new Date()) {
    const p = {};
    new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Monterrey", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(date).forEach((x) => { p[x.type] = x.value; });
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

const cleanSid = (s) => String(s || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16);

async function record({kind, sid, intent = "", lang = "es", outcome = ""}) {
    if (!available() || !KINDS.has(kind)) return;
    try {
        await pool.query(
            `INSERT INTO transporte_bole_events (created_at, kind, sid, intent, lang, outcome) VALUES (?, ?, ?, ?, ?, ?)`,
            [stamp(), kind, cleanSid(sid), String(intent || "").replace(/[^a-z_]/gi, "").slice(0, 20), lang === "en" ? "en" : "es",
                OUTCOMES.includes(outcome) ? outcome : ""]
        );
        if (Math.random() < 0.01) {
            await pool.query(`DELETE FROM transporte_bole_events WHERE created_at < ?`, [stamp(new Date(Date.now() - RETENTION_DAYS * 86400000))]);
        }
    } catch (e) {
        console.error("Bole: no pude registrar el uso:", e.message || e);
    }
}

const pct = (cur, prev) => (prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null);

/** Resumen de los últimos `days` días (incluido hoy) y comparación con los `days` anteriores. */
async function summary(days) {
    const today = stamp().slice(0, 10);
    const start = addDays(today, -(days - 1));
    const prevStart = addDays(start, -days);
    const range = [`${start} 00:00:00`, `${addDays(today, 1)} 00:00:00`];
    const prevRange = [`${prevStart} 00:00:00`, `${start} 00:00:00`];
    const where = "created_at >= ? AND created_at < ?";

    const empty = {
        days, start, today, ready: false,
        totals: {conversations: 0, messages: 0, opens: 0, flowStart: 0, flowDone: 0, solvedPct: null, englishPct: null, perChat: null},
        prev: {conversations: 0, messages: 0}, delta: {conversations: null, messages: null},
        outcomes: {rules: 0, ai: 0, unanswered: 0, confused: 0},
        daily: [], intents: [], hours: Array(24).fill(0), langs: {es: 0, en: 0},
    };
    if (!available()) return empty;

    const [[outRows], [flowRows], [dayRows], [intentRows], [hourRows], [langRows], [[cur]], [[prev]]] = await Promise.all([
        pool.query(`SELECT outcome, COUNT(*) AS n FROM transporte_bole_events WHERE kind = 'msg' AND ${where} GROUP BY outcome`, range),
        pool.query(`SELECT kind, COUNT(*) AS n FROM transporte_bole_events WHERE kind <> 'msg' AND ${where} GROUP BY kind`, range),
        pool.query(`SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS d, COUNT(*) AS msgs, COUNT(DISTINCT sid) AS convs
                    FROM transporte_bole_events WHERE kind = 'msg' AND ${where} GROUP BY d`, range),
        pool.query(`SELECT intent, COUNT(*) AS n FROM transporte_bole_events WHERE kind = 'msg' AND ${where} GROUP BY intent ORDER BY n DESC`, range),
        pool.query(`SELECT HOUR(created_at) AS h, COUNT(*) AS n FROM transporte_bole_events WHERE kind = 'msg' AND ${where} GROUP BY h`, range),
        pool.query(`SELECT lang, COUNT(*) AS n FROM transporte_bole_events WHERE kind = 'msg' AND ${where} GROUP BY lang`, range),
        pool.query(`SELECT COUNT(*) AS msgs, COUNT(DISTINCT sid) AS convs FROM transporte_bole_events WHERE kind = 'msg' AND ${where}`, range),
        pool.query(`SELECT COUNT(*) AS msgs, COUNT(DISTINCT sid) AS convs FROM transporte_bole_events WHERE kind = 'msg' AND ${where}`, prevRange),
    ]);

    const out = {...empty, ready: true};
    out.outcomes = {rules: 0, ai: 0, unanswered: 0, confused: 0};
    outRows.forEach((r) => { if (r.outcome in out.outcomes) out.outcomes[r.outcome] = Number(r.n); });
    const messages = Number(cur.msgs) || 0;
    const conversations = Number(cur.convs) || 0;
    const flow = Object.fromEntries(flowRows.map((r) => [r.kind, Number(r.n)]));
    out.langs = {es: 0, en: 0};
    langRows.forEach((r) => { out.langs[r.lang === "en" ? "en" : "es"] += Number(r.n); });
    const bad = out.outcomes.unanswered + out.outcomes.confused;
    out.totals = {
        conversations, messages,
        opens: flow.open || 0, flowStart: flow.flow_start || 0, flowDone: flow.flow_done || 0,
        solvedPct: messages ? Math.round(((messages - bad) / messages) * 100) : null,
        englishPct: messages ? Math.round((out.langs.en / messages) * 100) : null,
        perChat: conversations ? Math.round((messages / conversations) * 10) / 10 : null,
    };
    out.prev = {conversations: Number(prev.convs) || 0, messages: Number(prev.msgs) || 0};
    out.delta = {conversations: pct(conversations, out.prev.conversations), messages: pct(messages, out.prev.messages)};

    const byDay = new Map(dayRows.map((r) => [r.d, r]));
    out.daily = Array.from({length: days}, (_, i) => {
        const d = addDays(start, i);
        const r = byDay.get(d);
        return {date: d, messages: r ? Number(r.msgs) : 0, conversations: r ? Number(r.convs) : 0};
    });
    out.intents = intentRows.map((r) => ({intent: r.intent || "other", n: Number(r.n)}));
    hourRows.forEach((r) => { out.hours[Number(r.h)] = Number(r.n); });
    return out;
}

module.exports = {record, summary, stamp, available};
