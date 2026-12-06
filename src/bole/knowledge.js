"use strict";

// Respuestas propias de Bole (políticas, dudas frecuentes). Vienen de dos lugares:
//   1) la base de datos, que el equipo llena desde el panel admin (Enseñar) y se aplica al instante;
//   2) src/bole/knowledge.json, para quien prefiera editar un archivo (se relee solo al cambiar).
// Si ambas responden lo mismo, gana la de la base de datos.

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "knowledge.json");
const POSES = ["principal", "bienvenida", "reserva", "confirmada", "puntos", "ayuda", "error", "sin-resultados", "pago", "despedida"];

let cache = {mtime: 0, entries: []};
let extra = {version: 0, rows: [], built: {version: -1, entries: []}};

function build(e, norm) {
    const list = (v) => (Array.isArray(v) ? v : []).map((k) => norm(k)).filter(Boolean);
    return {
        keywords: list(e.keywords),
        require: list(e.require),
        answer: String(e.answer || "").trim().slice(0, 900),
        pose: POSES.includes(e.pose) ? e.pose : "principal",
        actions: (Array.isArray(e.actions) ? e.actions : [])
            .filter((a) => a && a.label && /^(\/|https?:|tel:|\{whatsapp\})/.test(String(a.href || "")))
            .map((a) => ({label: String(a.label).slice(0, 40), href: String(a.href)})).slice(0, 3),
        chips: (Array.isArray(e.chips) ? e.chips : []).map(String).slice(0, 4),
    };
}

const usable = (e) => e.answer && e.keywords.length;

function loadFile(norm) {
    let stat;
    try { stat = fs.statSync(FILE); } catch (e) { return []; }
    if (stat.mtimeMs === cache.mtime) return cache.entries;

    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch (e) {
        console.error("Bole: knowledge.json no es JSON válido:", e.message);
        cache = {mtime: stat.mtimeMs, entries: []};
        return [];
    }
    const entries = (Array.isArray(raw.entries) ? raw.entries : []).map((e) => build(e || {}, norm)).filter(usable);
    cache = {mtime: stat.mtimeMs, entries};
    return entries;
}

/** Respuestas que el panel admin guardó en la base de datos (las carga teach.js). */
function setExtra(rows) {
    extra = {version: extra.version + 1, rows: Array.isArray(rows) ? rows : [], built: {version: -1, entries: []}};
}

function loadExtra(norm) {
    if (extra.built.version !== extra.version) {
        extra.built = {version: extra.version, entries: extra.rows.map((e) => build(e, norm)).filter(usable)};
    }
    return extra.built.entries;
}

const load = (norm) => loadExtra(norm).concat(loadFile(norm));

const has = (padded, kw) => padded.includes(" " + kw + " ");

/** La entrada con más palabras clave encontradas, o null. */
function match(text, norm, facts) {
    const padded = " " + text + " ";
    let best = null;
    load(norm).forEach((e) => {
        if (e.require.length && !e.require.some((k) => has(padded, k))) return;
        const score = e.keywords.filter((k) => has(padded, k)).length;
        if (score && (!best || score > best.score)) best = {e, score};
    });
    if (!best) return null;
    const {e} = best;
    return {
        text: e.answer.replace(/\{telefono\}/g, facts.phone),
        pose: e.pose, chips: e.chips, confident: true, intent: "kb",
        actions: e.actions.map((a) => ({...a, href: a.href.replace(/\{whatsapp\}/g, facts.whatsapp).replace(/\{telefono\}/g, facts.phone)})),
    };
}

/** Palabras de las entradas: se usan para corregir errores de dedo. */
function words(norm) {
    return load(norm).flatMap((e) => [...e.keywords, ...e.require]).flatMap((k) => k.split(" "));
}

/** Las entradas del archivo, para mostrarlas en el admin (solo lectura). */
function list(norm) {
    return loadFile(norm).map((e) => ({keywords: e.keywords, require: e.require, answer: e.answer, pose: e.pose}));
}

module.exports = {match, words, list, setExtra, POSES};
