"use strict";

// Divide una respuesta de Bole en burbujas, como si las fuera escribiendo una tras otra.
// Solo se parte lo largo y en dos como máximo. Tablas, listas, títulos y notas ("> ") se quedan con lo que explican.

const MAX_PARTS = 2;       // más burbujas cansan: como máximo dos por respuesta
const MIN_LENGTH = 260;    // lo corto va en una sola burbuja

const kindOf = (line) => {
    if (line.startsWith("> ")) return "note";
    if (/^(\||•|-\s|\d+\.\s|\*\*[^*]+\*\*$)/.test(line)) return "struct";
    return "plain";
};

/** {parts: [texto], mapIndex} — mapIndex es la burbuja donde va el mapa (la última que no es nota). */
function bubbles(text) {
    const whole = String(text || "");
    if (whole.length < MIN_LENGTH) return {parts: [whole], mapIndex: 0};

    const lines = whole.split("\n");
    const parts = [];
    let cur = [];
    const flush = () => {
        const joined = cur.join("\n").trim();
        if (joined) parts.push({text: joined, note: false});
        cur = [];
    };

    lines.forEach((raw, i) => {
        const line = raw.trim();
        const kind = kindOf(line);
        if (kind === "note") {
            // la nota se queda con la burbuja anterior (o con lo que se estaba juntando)
            if (cur.length) cur.push(line);
            else if (parts.length) parts[parts.length - 1].text += "\n" + line;
            else parts.push({text: line, note: true});
        } else if (kind === "plain") {
            const next = kindOf((lines[i + 1] || "").trim());
            if (next === "struct" || !line) { cur.push(line); return; }   // una frase que presenta una tabla o lista
            flush();
            parts.push({text: line, note: false});
        } else {
            cur.push(line);
        }
    });
    flush();

    // Demasiadas burbujas cansan: lo que sobra se junta con la anterior
    while (parts.length > MAX_PARTS) {
        const extra = parts.splice(MAX_PARTS - 1, 2);
        parts.splice(MAX_PARTS - 1, 0, {text: extra.map((p) => p.text).join("\n"), note: extra[extra.length - 1].note});
    }
    if (parts.length < 2) return {parts: [whole], mapIndex: 0};

    const mapIndex = parts.length - 1;
    return {parts: parts.map((p) => p.text), mapIndex};
}

module.exports = {bubbles};
