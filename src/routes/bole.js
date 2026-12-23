"use strict";

const express = require("express");
const {loadFacts} = require("../bole/facts");
const {think, factSheet} = require("../bole/brain");
const pageCtx = require("../bole/page");
const llm = require("../bole/llm");
const boleLog = require("../bole/log");
const boleEvents = require("../bole/events");
const {bubbles} = require("../bole/split");
const publicRouter = require("./public");
const {pool, hasDb} = require("../db");
const {isPreviewMode, previewPricing} = require("../dev/previewData");
const {
    getVicLocations, getCityLabels, isValidStop, directionFromStops, pricingForStops,
} = require("../locations");
const {MAX_PASSENGERS_PER_BOOKING, CHILD_AGE_MIN, CHILD_AGE_MAX} = require("../capacity");

const router = express.Router();

// Límite sencillo por IP: 25 mensajes cada 5 minutos
const WINDOW_MS = 5 * 60 * 1000;
// BOLE_RATE_LIMIT: mensajes por IP cada 5 min (0 = sin límite, útil en desarrollo)
const MAX_HITS = process.env.BOLE_RATE_LIMIT !== undefined && process.env.BOLE_RATE_LIMIT !== "" ? Number(process.env.BOLE_RATE_LIMIT) : 25;
const hits = new Map();

function limited(ip) {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
    list.push(now);
    hits.set(ip, list);
    if (hits.size > 5000) {
        for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
    }
    return MAX_HITS > 0 && list.length > MAX_HITS;
}

function cleanHistory(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(-6)
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
        .map((m) => ({role: m.role, text: m.text.slice(0, 500)}));
}

router.post("/bole/chat", express.json({limit: "8kb"}), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const rawMessage = String(req.body?.message || "").trim();
    const message = rawMessage.slice(0, 300);
    if (!message) return res.status(400).json({error: "vacío"});
    if (limited(req.ip)) {
        return res.status(429).json({
            text: req.body?.context?.lang === "en"
                ? "I'm getting a lot of messages. Give me a few minutes or write to us on WhatsApp."
                : "Estoy recibiendo muchos mensajes. Dame unos minutos o escríbenos por WhatsApp.",
            pose: "error", actions: [], chips: [], limited: true,
        });
    }

    try {
        const facts = await loadFacts();
        // Lo que la persona está viendo (sin datos personales): sirve para "¿qué sigue?" y para la IA
        const page = pageCtx.clean(req.body?.context?.page);
        const here = pageCtx.answer(rawMessage, page);
        if (here) {
            if (req.body?.test !== true) boleEvents.record({kind: "msg", sid: req.body?.context?.sid, intent: "page", lang: "es", outcome: "rules"});
            const split = bubbles(here.text);
            return res.json({text: here.text, parts: split.parts, mapIndex: split.mapIndex, pose: "principal", actions: [], chips: here.chips || [], intent: "page", maps: [], dir: "", stop: "", confused: false, lang: "es"});
        }
        const prevIntent = String(req.body?.context?.intent || "").slice(0, 20);
        const prevDir = ["VIC_TO_LLE", "LLE_TO_VIC"].includes(req.body?.context?.dir) ? req.body.context.dir : "";
        const prevStop = String(req.body?.context?.stop || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20);
        const answer = await think(message, facts, new Date(), {
            intent: prevIntent, dir: prevDir, stop: prevStop,
            lang: req.body?.context?.lang === "en" ? "en" : "es",
            tooLong: rawMessage.length > 500,
            misses: Math.max(0, Math.min(5, Number(req.body?.context?.misses) || 0)),
            seen: Array.isArray(req.body?.context?.seen) ? req.body.context.seen.slice(-8).map((t) => String(t).slice(0, 24)) : [],
        });

        // Las pruebas del panel admin ("Probar a Bole") no se registran ni gastan IA
        const isTest = req.body?.test === true;
        if ((!answer.confident || answer.log) && !isTest) boleLog.logUnanswered(message, answer.normalized || message.toLowerCase());

        // Reglas seguras primero (precios y horarios exactos); la IA solo cuando no se entendió
        if (!answer.confident && !isTest && llm.enabled()) {
            const text = await llm.ask(message, cleanHistory(req.body?.history), factSheet(facts), answer.lang, pageCtx.describe(page));
            if (text) {
                boleEvents.record({kind: "msg", sid: req.body?.context?.sid, intent: "ai", lang: answer.lang, outcome: "ai"});
                const en = answer.lang === "en";
                return res.json({text, pose: "principal", lang: answer.lang || "es", actions: [{label: en ? "Book" : "Reservar", href: "/reserve"}, {label: "WhatsApp", href: facts.whatsapp}], chips: [], intent: "ai"});
            }
        }
        if (!isTest) {
            boleEvents.record({kind: "msg", sid: req.body?.context?.sid, intent: answer.intent || "other", lang: answer.lang,
                outcome: !answer.confident ? "unanswered" : (answer.confused ? "confused" : "rules")});
        }
        const {text, pose, actions, chips, intent, maps, dir, stop, confused, lang} = answer;
        const split = bubbles(text);
        res.json({text, parts: split.parts, mapIndex: split.mapIndex, pose, actions, chips, intent, maps, dir, stop, confused: !!confused, lang: lang || "es"});
    } catch (e) {
        console.error("Bole falló:", e.message || e);
        res.status(500).json({text: req.body?.context?.lang === "en"
            ? "Oops, something went wrong on my side. Try again or write to us on WhatsApp."
            : "Uy, algo salió mal de mi lado. Intenta de nuevo o escríbenos por WhatsApp.", pose: "error", actions: [], chips: []});
    }
});

// Uso anónimo del chat: abrir y reserva guiada (los mensajes se cuentan en /bole/chat)
router.post("/bole/event", express.json({limit: "1kb"}), (req, res) => {
    const kind = String(req.body?.kind || "");
    if (["open", "flow_start", "flow_done"].includes(kind) && !limited(req.ip)) {
        boleEvents.record({kind, sid: req.body?.sid, lang: req.body?.lang});
    }
    res.status(204).end();
});

/* ---------- Reservar desde el chat ----------
   El chat arma la reserva por pasos y al confirmar envía el mismo formulario de /reserve.
   Estos dos endpoints solo leen: dan las opciones y cotizan con la misma fórmula que la reserva. */

const plainStop = (label) => String(label || "").replace(/^Ej\.\s*/i, "").trim();
const todayMty = () => new Date().toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
const clampInt = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));

router.get("/bole/reserve/options", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
        ok: hasDb || isPreviewMode(),
        today: todayMty(),
        labels: getCityLabels(),
        stops: getVicLocations().map((s) => ({code: s.code, label: plainStop(s.label)})),
        maxSeats: MAX_PASSENGERS_PER_BOOKING,
        childMin: CHILD_AGE_MIN,
        childMax: CHILD_AGE_MAX,
        customer: null,
    });
});

router.get("/bole/reserve/quote", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
        const type = String(req.query.type || "PASSENGER").toUpperCase() === "PACKAGE" ? "PACKAGE" : "PASSENGER";
        const from = String(req.query.from || "").trim().toUpperCase();
        const to = String(req.query.to || "").trim().toUpperCase();
        const direction = isValidStop(from) && isValidStop(to) ? directionFromStops(from, to) : null;
        if (!direction) return res.status(400).json({ok: false, message: "Esa ruta no es válida."});

        const adults = clampInt(req.query.adults, MAX_PASSENGERS_PER_BOOKING);
        const children = clampInt(req.query.children, MAX_PASSENGERS_PER_BOOKING);
        if (type === "PASSENGER" && (adults + children < 1 || adults + children > MAX_PASSENGERS_PER_BOOKING)) {
            return res.status(400).json({ok: false, message: `Puedes reservar de 1 a ${MAX_PASSENGERS_PER_BOOKING} personas.`});
        }

        let base;
        if (isPreviewMode() || !hasDb) {
            base = previewPricing();
        } else {
            const conn = await pool.getConnection();
            try { base = await publicRouter.getPricing(conn); } finally { conn.release(); }
        }
        const eff = pricingForStops(base, from, to);
        const totals = publicRouter.computeTotalsWithPricing(type, adults, eff, children);

        const total = Number(totals.amount_total_mxn);

        res.json({
            ok: true, direction, total,
            adultUnit: Number(eff.passenger_price_mxn), childUnit: Number(eff.child_price_mxn),
            packageUnit: Number(eff.package_price_mxn),
            balance: 0, pointsUsable: 0, due: total,
        });
    } catch (e) {
        console.error("Bole: no pude cotizar:", e.message || e);
        res.status(500).json({ok: false, message: "No pude calcular el precio."});
    }
});

module.exports = router;
