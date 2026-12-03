"use strict";

// Divide una respuesta de Bole en burbujas, como si las fuera escribiendo una tras otra.
// Tablas, listas y títulos se quedan juntos; las frases sueltas y las notas ("> ") van aparte.

const MAX_PARTS = 4;
const MIN_LENGTH = 70;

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
            flush();
            const last = parts[parts.length - 1];
            if (last && last.note) last.text += "\n" + line;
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

    let mapIndex = 0;
    parts.forEach((p, i) => { if (!p.note) mapIndex = i; });
    return {parts: parts.map((p) => p.text), mapIndex};
}

module.exports = {bubbles};
