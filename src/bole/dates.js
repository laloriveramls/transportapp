"use strict";

// Entiende la fecha y la hora que alguien escribe ("mañana", "el viernes", "el 8 de diciembre", "a las 4 de la tarde").
// Recibe el texto ya normalizado (minúsculas, sin acentos; ñ = n) y la fecha de hoy en Monterrey (AAAA-MM-DD).

const WEEKDAYS = {domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6};
const MONTHS = {
    enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
    agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

const pad = (n) => String(n).padStart(2, "0");

function addDays(iso, days) {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const weekdayOf = (iso) => new Date(iso + "T12:00:00Z").getUTCDay();

/** "viernes 5 de diciembre" (con "hoy" o "mañana" delante si aplica). */
function labelFor(iso, today) {
    const long = new Intl.DateTimeFormat("es-MX", {timeZone: "UTC", weekday: "long", day: "numeric", month: "long"})
        .format(new Date(iso + "T12:00:00Z")).replace(",", "");
    if (iso === today) return "hoy, " + long;
    if (iso === addDays(today, 1)) return "mañana, " + long;
    return long;
}

/** {iso, label} si el texto trae una fecha; si no, null. Solo fechas de hoy en adelante. */
function parseDate(text, today) {
    let iso = null;

    if (/\bpasado manana\b/.test(text)) iso = addDays(today, 2);
    else if (/\bmanana\b/.test(text)) iso = addDays(today, 1);
    else if (/\bhoy\b/.test(text)) iso = today;

    if (!iso) {
        const day = Object.keys(WEEKDAYS).find((w) => new RegExp("\\b" + w + "\\b").test(text));
        if (day) {
            const ahead = (WEEKDAYS[day] - weekdayOf(today) + 7) % 7;      // el mismo día de la semana = hoy
            iso = addDays(today, ahead);
        }
    }

    if (!iso) {
        // "el 8 de diciembre" / "8 diciembre"
        const named = text.match(new RegExp("\\b(\\d{1,2}) (?:de )?(" + Object.keys(MONTHS).join("|") + ")\\b"));
        // "8/12" o "8-12" (norm los vuelve espacios: "8 12" no es confiable, así que solo se acepta con nombre de mes)
        if (named) {
            const [y] = today.split("-").map(Number);
            let candidate = `${y}-${pad(MONTHS[named[2]])}-${pad(Number(named[1]))}`;
            if (candidate < today) candidate = `${y + 1}-${pad(MONTHS[named[2]])}-${pad(Number(named[1]))}`;
            if (!Number.isNaN(new Date(candidate + "T12:00:00Z").getTime()) && new Date(candidate + "T12:00:00Z").getUTCDate() === Number(named[1])) iso = candidate;
        }
    }

    return iso ? {iso, label: labelFor(iso, today)} : null;
}

/** {hour, minute|null, meridian: "am"|"pm"|""} si el texto trae una hora ("a las 4", "las 6 30", "a las 7 de la tarde"). */
function parseTime(text) {
    const m = text.match(/\b(?:a las?|las?|para las?|de las?)\s+(\d{1,2})(?:\s(\d{2}))?(?:\s?(a m|p m|am|pm|de la temprano|en la temprano|de la tarde|en la tarde|de la noche|en la noche|por la tarde|por la noche|por la temprano))?\b/);
    if (!m) return null;
    const hour = Number(m[1]);
    if (hour < 0 || hour > 23) return null;
    const tag = m[3] || "";
    const meridian = /^(a m|am|.*temprano)$/.test(tag) ? "am" : (tag ? "pm" : "");
    return {hour, minute: m[2] != null ? Number(m[2]) : null, meridian};
}

/** Los horarios ("HH:MM") de la lista que coinciden con la hora pedida. */
function matchTimes(times, wanted) {
    return times.filter((t) => {
        const [h, mi] = t.split(":").map(Number);
        if (wanted.minute != null && mi !== wanted.minute) return false;
        if (wanted.hour >= 13) return h === wanted.hour;
        if (wanted.meridian === "am") return h === wanted.hour % 12;
        if (wanted.meridian === "pm") return h === (wanted.hour % 12) + 12;
        return h % 12 === wanted.hour % 12;
    });
}

module.exports = {parseDate, parseTime, matchTimes, addDays, labelFor};
