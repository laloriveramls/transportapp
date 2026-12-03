"use strict";

// Respuestas que el equipo le enseña a Bole desde el panel admin. Se guardan en la base de datos
// y se aplican al instante (knowledge.js las usa junto con las de knowledge.json).

const {pool, hasDb} = require("../db");
const {isPreviewMode} = require("../dev/previewData");
const knowledge = require("./knowledge");

const available = () => hasDb && !!pool && !isPreviewMode();

const splitWords = (text) => String(text || "")
    .split(/[,;\n]/)
    .map((w) => w.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 40))
    .filter(Boolean)
    .filter((w, i, all) => all.indexOf(w) === i)
    .slice(0, 12);

const fromRow = (r) => ({
    id: r.id,
    keywords: splitWords(r.keywords),
    require: splitWords(r.require_words),
    answer: r.answer,
    pose: r.pose,
    updatedAt: r.updated_at,
});

/** Todas las respuestas guardadas. */
async function list() {
    if (!available()) return [];
    const [rows] = await pool.query(`SELECT id, keywords, require_words, answer, pose, updated_at FROM transporte_bole_knowledge ORDER BY updated_at DESC, id DESC`);
    return rows.map(fromRow);
}

/** Vuelve a cargar en memoria lo guardado, para que Bole lo use de inmediato. */
async function refresh() {
    if (!available()) return;
    try {
        knowledge.setExtra(await list());
    } catch (e) {
        console.error("Bole: no pude cargar las respuestas guardadas:", e.message || e);
    }
}

/** Valida lo que escribió la persona. Devuelve {value} o {error}. */
function check(input) {
    const keywords = splitWords(input.keywords);
    const require = splitWords(input.require);
    const answer = String(input.answer || "").replace(/\r\n/g, "\n").trim();
    const pose = knowledge.POSES.includes(input.pose) ? input.pose : "ayuda";
    if (!keywords.length) return {error: "Escribe al menos una palabra clave."};
    if (answer.length < 3) return {error: "Escribe la respuesta."};
    if (answer.length > 900) return {error: "La respuesta es muy larga (máximo 900 caracteres)."};
    return {value: {keywords: keywords.join(", "), require: require.join(", "), answer, pose}};
}

async function save(id, input) {
    if (!available()) return {error: "La base de datos no está disponible."};
    const r = check(input);
    if (r.error) return r;
    const v = r.value;
    if (id) {
        await pool.query(`UPDATE transporte_bole_knowledge SET keywords = ?, require_words = ?, answer = ?, pose = ? WHERE id = ?`,
            [v.keywords, v.require, v.answer, v.pose, Number(id)]);
    } else {
        await pool.query(`INSERT INTO transporte_bole_knowledge (keywords, require_words, answer, pose) VALUES (?, ?, ?, ?)`,
            [v.keywords, v.require, v.answer, v.pose]);
    }
    await refresh();
    return {ok: true};
}

async function remove(id) {
    if (!available()) return;
    await pool.query(`DELETE FROM transporte_bole_knowledge WHERE id = ?`, [Number(id)]);
    await refresh();
}

// server.js la carga al iniciar (cuando ya existe la tabla); aquí solo se mantiene al día
setInterval(refresh, 60 * 1000).unref();      // y cada minuto, por si hay más de una copia de la app

module.exports = {list, save, remove, refresh, check, splitWords, available};
