"use strict";

/** "13:00" o "13:00:00" -> "1:00 p. m." (mismo formato que el sitio público). Si no es una hora válida, la regresa igual. */
function time12(value) {
    const s = String(value || "").trim().slice(0, 5);
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s);
    if (!m) return String(value || "");
    const h = Number(m[1]);
    return `${h % 12 || 12}:${m[2]} ${h < 12 ? "a. m." : "p. m."}`;
}

/** Igual que time12 pero en partes: {t: "1:00", m: "p. m."} para pintar la hora y el meridiano con estilos distintos. */
function time12Parts(value) {
    const full = time12(value);
    const i = full.indexOf(" ");
    return i === -1 ? {t: full, m: ""} : {t: full.slice(0, i), m: full.slice(i + 1)};
}

module.exports = {time12, time12Parts};
