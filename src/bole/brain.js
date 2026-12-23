"use strict";

// Cerebro de Bole: entiende la pregunta (sin acentos, con errores comunes) y responde con los datos reales.
// Lo que no entiende con seguridad se deja a src/bole/llm.js; si tampoco ahí hay respuesta, manda a WhatsApp.

const {getRouteWeather} = require("../weather");
const knowledge = require("./knowledge");
const dates = require("./dates");
const chatter = require("./chatter");
const seats = require("./seats");
const english = require("./english");

const norm = (s) => String(s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const mxn = (n) => "$" + Number(n || 0).toFixed(0);

function time12(hhmm) {
    const [h, m] = String(hhmm).split(":").map(Number);
    return `${h % 12 || 12}:${String(m || 0).padStart(2, "0")} ${h < 12 ? "a. m." : "p. m."}`;
}

function joinList(items) {
    if (items.length <= 1) return items.join("");
    return items.slice(0, -1).join(", ") + " y " + items[items.length - 1];
}

// Hora y fecha actuales en Monterrey
function nowMTY(date = new Date()) {
    const p = {};
    new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Monterrey", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(date).forEach((x) => { p[x.type] = x.value; });
    const hour = Number(p.hour) % 24;
    return {iso: `${p.year}-${p.month}-${p.day}`, minutes: hour * 60 + Number(p.minute)};
}

function addDays(iso, days) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.toISOString().slice(0, 10);
}

const minutesOf = (hhmm) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    return h * 60 + (m || 0);
};

function nextDeparture(times, now) {
    if (!times.length) return null;
    const today = times.find((t) => minutesOf(t) >= now.minutes);
    if (today) return {hhmm: today, date: now.iso, today: true, inMin: minutesOf(today) - now.minutes};
    return {hhmm: times[0], date: addDays(now.iso, 1), today: false, inMin: null};
}

function etaText(min) {
    if (min == null) return "";
    if (min < 1) return "sale ahora";
    const h = Math.floor(min / 60);
    const m = min % 60;
    return "sale en " + [h ? h + " h" : "", m || !h ? m + " min" : ""].filter(Boolean).join(" ");
}


/* ---------- Errores de dedo: "orario", "resrvar", "presio" ---------- */

const BASE_VOCAB = ("horario horarios reservar reservacion reserva reservas precio precios cuesta cuanto tarifa tarifas costo " +
    "paquete paquetes paqueteria envio envios enviar mandar proximo siguiente ahorita manana regreso victoria llera " +
    "boleto boletos cancelar reembolso devolucion pagar transferencia tarjeta efectivo taquilla " +
    "ninos nina menor ejido ejidos parada paradas ubicacion mapa whatsapp telefono clima gracias adios " +
    "pasaje pasajes viaje viajes asiento lugares salidas salen sale aborda abordar domingo sabado lunes martes " +
    "miercoles jueves viernes especial evento equipaje maleta mascota").split(" ");

function editDistance(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let prev = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[b.length];
}

/** Cómo suena una palabra: junta las letras que se confunden al escribir (k/c/qu, b/v, ll/y, s/z/c, g/j, h muda). */
function phon(word) {
    return word
        .replace(/ch/g, "1")
        .replace(/h/g, "")
        .replace(/ll/g, "y")
        .replace(/y/g, "i")
        .replace(/qu/g, "k")
        .replace(/gu([ei])/g, "g$1")
        .replace(/g([ei])/g, "j$1")
        .replace(/c([ei])/g, "s$1")
        .replace(/z/g, "s")
        .replace(/c/g, "k")
        .replace(/v/g, "b")
        .replace(/w/g, "u")
        .replace(/(.)\1+/g, "$1");
}

// Abreviaturas y forma de chat que la gente escribe a diario
const SLANG = {
    q: "que", k: "que", ke: "que", kien: "quien", xq: "por que", pq: "por que", porq: "por que", porke: "por que",
    xfa: "por favor", pfa: "por favor", porfa: "por favor", tb: "tambien", tmb: "tambien", x: "por", pa: "para", d: "de",
    cmo: "como", cm: "como", cto: "cuanto", cnto: "cuanto", hrs: "horas", hr: "hora", dnd: "donde", dnde: "donde",
    ay: "hay", ai: "hay", bn: "bien", grax: "gracias", gracia: "gracias", gracs: "gracias", ola: "hola", ps: "pues",
};

/**
 * Cambia cada palabra mal escrita por la palabra conocida que suena igual ("komo yego" = "como llego"),
 * y si no, por la más parecida (si es una sola y está muy cerca).
 */
function correct(text, vocab, stems = []) {
    const known = new Set(vocab);
    const byEar = new Map();
    for (const v of known) {
        if (v.length < 3) continue;
        const key = phon(v);
        if (!byEar.has(key)) byEar.set(key, new Set());
        byEar.get(key).add(v);
    }
    const stemKeys = stems.map((st) => ({st, key: phon(st)}));

    const fix = (w) => {
        if (known.has(w) || /\d/.test(w)) return w;
        const key = phon(w);

        // 1) suena igual que una palabra conocida (y solo una)
        if (w.length >= 3 && byEar.has(key) && byEar.get(key).size === 1) return [...byEar.get(key)][0];

        // 2) empieza como una raíz conocida: "reserbo" -> "reserv"
        if (w.length >= 5) {
            const hit = stemKeys.find(({key: k}) => k.length >= 5 && key.startsWith(k));
            if (hit) return hit.st;
        }

        // 3) casi igual, por letras o por sonido
        if (w.length < 5) return w;
        const max = w.length >= 8 ? 2 : 1;
        let best = null;
        let tie = false;
        for (const v of known) {
            const d = Math.min(editDistance(w, v, max), v.length >= 5 ? editDistance(key, phon(v), max) : max + 1);
            if (d > max) continue;
            if (!best || d < best.d) { best = {v, d}; tie = false; }
            else if (d === best.d && v !== best.v) tie = true;
        }
        return best && !tie ? best.v : w;
    };

    return text.split(" ").flatMap((w) => (SLANG[w] ? SLANG[w].split(" ") : [fix(w)])).join(" ");
}

/* ---------- Paradas: nombre común de cada ejido ---------- */

function stopAliases(stop) {
    const base = norm(stop.label.replace(/\(.*?\)/g, "").replace(/^ej\.?\s*/i, ""));
    const inner = (stop.label.match(/\((.*?)\)/) || [])[1];
    const out = new Set([base]);
    if (inner) out.add(norm(inner));
    return Array.from(out).filter((a) => a.length >= 4);
}

const plainStop = (label) => label.replace(/^Ej\.\s*/i, "").trim();

function findStops(text, stops) {
    const padded = " " + text + " ";
    return stops.filter((s) => stopAliases(s).some((a) => padded.includes(" " + a + " ")));
}

/* ---------- Respuestas ---------- */

const reserveLink = (label = "Reservar aquí", prefill = {}) => ({label, flow: "reserve", prefill});

const CHIPS_HOME = ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "¿Qué ejidos cubren?", "¿Cómo reservo?"];

function reply(text, extra = {}) {
    return {text, actions: [], chips: [], pose: "principal", confident: true, ...extra};
}

const shortCity = (label) => String(label || "").replace(/^Ciudad\s+/i, "");

// Formato de los mensajes (lo dibuja public/js/bole-chat.js): **negritas**, "• " lista, "1. " pasos, "> " nota.
function intents(f) {
    const stopsTxt = joinList(f.stops.map((s) => plainStop(s.label)));
    const v = f.labels.VIC;
    const l = f.labels.LLE;
    const vs = shortCity(v);
    const ls = shortCity(l);
    const wa = {label: "WhatsApp", href: f.whatsapp};
    const route = (from, to) => `${shortCity(from)} → ${shortCity(to)}`;

    return {
        greet: (ctx) => {
            const now = nowMTY(ctx.now);
            const hour = Math.floor(now.minutes / 60);
            const text = ctx.text || "";
            // Si saludó con "buenas tardes", se le contesta igual; si no, según la hora
            const said = /\bbuenos dias\b|\bbuen dia\b/.test(text) ? "¡Buenos días!" : /\bbuenas tardes\b/.test(text) ? "¡Buenas tardes!" : /\bbuenas noches\b/.test(text) ? "¡Buenas noches!" : null;
            // 00:00–05:59 noches · 06:00–11:59 días · 12:00–19:59 tardes · 20:00–23:59 noches
            const byHour = hour < 6 ? "¡Buenas noches!" : (hour < 12 ? "¡Buenos días!" : (hour < 20 ? "¡Buenas tardes!" : "¡Buenas noches!"));
            const pick = (list) => list[Math.floor(Math.random() * list.length)];
            const hello = said || (/^(hola\w*|holi|hey|que tal|que onda|que hubo)\b/.test(text) && Math.random() < 0.5 ? pick(["¡Hola!", "¡Hola, qué gusto!", "¡Hey, hola!"]) : byHour);
            const how = /\b(como estas|como esta|como andas|que tal estas|como te va)\b/.test(text) ? " ¡Muy bien, gracias por preguntar!" : "";

            // Si ya había saludado, no se repite la presentación
            if (ctx.again) {
                return reply(pick(["¡Aquí sigo! ¿En qué te ayudo?", "Dime, ¿qué necesitas?", "Aquí estoy. ¿Qué te gustaría saber?", "¡Hola de nuevo! ¿Con qué te ayudo?"]),
                    {pose: "bienvenida", chips: CHIPS_HOME});
            }

            const next = nextDeparture((ctx.facts && ctx.facts.times && ctx.facts.times.VIC_TO_LLE) || [], now);
            const eta = next && next.today ? ` El próximo de ${vs} sale a las ${time12(next.hhmm)}.` : "";
            return reply(pick([
                `${hello}${how} Soy **Bole**.\nTe ayudo con horarios, tarifas, paradas, lugares disponibles y a reservar. ¿Qué necesitas?`,
                `${hello}${how} Soy **Bole**, el asistente de Transporte Victoria.\n¿Buscas horarios, precios o quieres reservar?`,
                `${hello}${how} Qué bueno verte por aquí.\nSoy **Bole**: pregúntame lo que quieras del viaje.${eta}`,
                `${hello}${how} Soy **Bole**.\nDime a dónde vas y te digo a qué hora sale, cuánto cuesta y si hay lugar.`,
                `${hello}${how} Soy **Bole**, tu guía de Victoria a Llera.\n¿Qué necesitas saber de tu viaje?${eta}`,
                `${hello}${how} Aquí **Bole**, para servirte.\nPregúntame por salidas, tarifas o cómo reservar.`,
                `${hello}${how} Soy **Bole**.\n¿Viajas hoy o quieres planear otro día? Te ayudo con las dos.${eta}`,
                `${hello}${how} Soy **Bole**.\nEscríbeme como si le preguntaras a alguien del mostrador.`,
            ]), {pose: "bienvenida", chips: CHIPS_HOME});
        },

        about: () => reply(
            `¡Soy **Bole**, el boleto con gorra de Transporte Victoria!\nSoy el asistente virtual del sitio, no una persona. Esto sí lo hago:\n• Horarios y la próxima salida\n• Tarifas por ejido, de niño y de paquete\n• Lugares disponibles de cada salida\n• Puntos de salida con mapa\n• Reservar tu lugar paso a paso\n> Para algo más, escríbenos al **${f.phone}**.`,
            {pose: "bienvenida", actions: [reserveLink()], chips: ["Ver horarios", "¿Cuánto cuesta?", "¿Dónde abordo?"]}),

        // Menú de lo que Bole sabe hacer, con ejemplos de cómo pedirlo
        help: () => reply(
            `**Con gusto te ayudo**\nPregúntame con tus palabras, por ejemplo:\n• **Horarios**: "¿a qué hora sale el próximo?"\n• **Tarifas**: "¿cuánto cuesta de Sisal a Victoria?"\n• **Niños y paquetes**: "¿cuánto paga un niño?"\n• **Paradas y mapa**: "¿dónde abordo?"\n• **Lugares libres**: "¿hay lugares mañana?"\n• **Reservar**: "quiero reservar" y te guío paso a paso\n• **Pagos**: "¿cómo pago?"\n• **Tu boleto**: "consultar mi boleto"\n> Si prefieres una persona, escríbenos al **${f.phone}**.`,
            {pose: "ayuda", actions: [reserveLink(), {label: "WhatsApp", href: f.whatsapp}], chips: ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "¿Dónde abordo?", "Ver tabla de tarifas por parada"]}),

        thanks: () => reply("¡Con gusto! Aquí estoy para lo que necesites.", {pose: "despedida", chips: ["Reservar", "Ver horarios"]}),

        bye: () => reply("¡Buen viaje! Cuando quieras, aquí me encuentras.", {pose: "despedida"}),

        next: (ctx) => {
            const now = nowMTY(ctx.now);
            const lines = [];
            const actions = [];
            const firsts = [];
            [["VIC_TO_LLE", v, l], ["LLE_TO_VIC", l, v]].filter(([dir]) => !ctx.dir || ctx.dir === dir).forEach(([dir, from, to]) => {
                const times = f.times[dir];
                const n = ctx.tomorrow && times.length
                    ? {hhmm: times[0], date: addDays(now.iso, 1), today: false, inMin: null}
                    : nextDeparture(times, now);
                if (!n) return;
                // Siempre con fecha explícita ("hoy, sábado 5 de diciembre"): la misma salida nunca cambia de etiqueta
                const day = dates.labelFor(n.date, now.iso);
                const when = n.today ? `${day}, ${time12(n.hhmm)}, ${etaText(n.inMin)}` : `${day}, ${time12(n.hhmm)}`;
                lines.push(`• **${route(from, to)}**: ${when}`);
                actions.push(reserveLink(`Reservar ${route(from, to)} ${time12(n.hhmm)}`, {direction: dir, time: n.hhmm, date: n.date}));
                firsts.push({n, day});
            });
            if (!lines.length) return reply(`Por ahora no tengo horarios publicados.\n> Escríbenos al **${f.phone}**.`, {pose: "sin-resultados", actions: [wa]});
            // De noche (20:00 a 05:59) y sin salida cerca: se dice que no hay servicio antes de dar la primera
            const nightNow = now.minutes >= 20 * 60 || now.minutes < 6 * 60;
            const quiet = !ctx.tomorrow && nightNow && firsts.every(({n}) => !n.today || n.inMin > 120);
            const head = quiet ? `**No hay servicio esta noche**\nLa primera salida es ${firsts[0].day}, ${time12(firsts[0].n.hhmm)}.`
                : ctx.tomorrow ? "**Primeras salidas de mañana**" : "**Próximas salidas**";
            return reply(`${head}\n${lines.join("\n")}\n> ¿Quieres saber si hay lugar? Pregúntame por los lugares disponibles.`, {dir: ctx.dir || "", pose: "reserva", actions, chips: ["¿Cuánto cuesta?", "Ver todos los horarios"]});
        },

        // Tabla de salidas. Hoy: tachadas las que ya salieron y resaltada la próxima. Si ya salieron todas, mañana completa.
        schedule: (ctx) => {
            const now = nowMTY(ctx.now);
            const dirs = [["VIC_TO_LLE", v, l], ["LLE_TO_VIC", l, v]].filter(([dir]) => f.times[dir].length && (!ctx.dir || ctx.dir === dir));
            if (!dirs.length) return reply(`Aún no hay horarios publicados.\n> Escríbenos al **${f.phone}**.`, {pose: "sin-resultados", actions: [wa]});

            const left = dirs.some(([dir]) => f.times[dir].some((t) => minutesOf(t) >= now.minutes));
            const tomorrow = ctx.tomorrow || !left;
            const nextAt = dirs.map(([dir]) => f.times[dir].findIndex((t) => minutesOf(t) >= now.minutes));
            const rows = Math.max(...dirs.map(([dir]) => f.times[dir].length));

            const table = [`| ${dirs.map(([, from, to]) => route(from, to)).join(" | ")}`];
            for (let i = 0; i < rows; i++) {
                table.push("| " + dirs.map(([dir], k) => {
                    const t = f.times[dir][i];
                    if (!t) return "";
                    if (tomorrow) return time12(t);
                    if (minutesOf(t) < now.minutes) return `~${time12(t)}`;
                    return i === nextAt[k] ? `!${time12(t)}` : time12(t);
                }).join(" | "));
            }

            const head = tomorrow
                ? `**Salidas de ${dates.labelFor(dates.addDays(now.iso, 1), now.iso)}**${ctx.tomorrow ? "" : "\n> Hoy ya salieron todas."}`
                : `**Salidas de ${dates.labelFor(now.iso, now.iso)}**`;
            const foot = tomorrow ? "" : "\n> Tachadas: ya salieron. Resaltada: la próxima de cada ruta.";
            // Con un ejido nombrado: son salidas desde la terminal; el paso por el ejido no tiene hora fija
            const stop = ctx.stops && ctx.stops[0];
            const via = stop ? `\n> Son las salidas desde ${dirs.length === 1 ? shortCity(dirs[0][1]) : "cada terminal"}. La hora de paso por ${plainStop(stop.label)} se coordina por WhatsApp al ${f.phone}.` : "";
            return reply(`${head}\n${table.join("\n")}${foot}${via}`, {
                dir: ctx.dir || "",
                pose: "reserva",
                actions: [reserveLink(), {label: "Ver pestaña Horarios", href: "/#horarios"}],
                chips: ["¿Cuál es el próximo?", "¿Cuánto cuesta?", "¿Dónde abordo?"],
            });
        },

        // Tabla de tarifas de todas las paradas (adulto, niño y paquete), con la misma regla del sitio
        fares: (ctx) => {
            if (!f.fares.length) return reply(`Por ahora no tengo tarifas por parada.\n> Escríbenos al **${f.phone}**.`, {pose: "sin-resultados", actions: [wa]});
            const t = ctx.text || "";
            const asksV = /\bvictoria\b/.test(t);
            const asksL = /\bllera\b/.test(t);
            const showV = !asksL || asksV;
            const showL = !asksV || asksL;
            const money = (n) => (Number.isInteger(n) ? "$" + n : "$" + n.toFixed(2));
            const table = (key, city) => [
                `**Entre cada parada y ${shortCity(city)}**`,
                "| Parada | Adulto | Niño | Paquete",
                ...f.fares.map((x) => `| ${plainStop(x.label)} | ${money(x[key].adult)} | ${money(x[key].child)} | ${money(x[key].pack)}`),
            ];
            const out = [
                "**Tarifas por parada**",
                `• **Directo ${vs} ↔ ${ls}**: adulto ${money(f.adult)} · niño ${money(f.child)} · paquete ${money(f.pack)}`,
            ];
            if (showV) out.push(...table("toVic", v));
            if (showL) out.push(...table("toLle", l));
            out.push(`> Precio por persona. Paquete dentro de ${ls}: ${money(f.localPack)}.`);
            return reply(out.join("\n"), {
                pose: "principal",
                actions: [reserveLink(), {label: "Calcular mi viaje", href: "/#servicio"}],
                chips: [`¿Cuánto cuesta desde ${plainStop(f.fares[0].label)}?`, "¿Cómo reservo?"],
            });
        },

        package: (ctx = {}) => {
            // Con un ejido nombrado se da el precio directo de ese ejido
            const stop = ctx.stops && ctx.stops[0];
            const fare = stop ? f.fares.find((x) => x.code === stop.code) : null;
            if (fare) {
                const t = ctx.text || "";
                const asksV = /\bvictoria\b/.test(t);
                const asksL = /\bllera\b/.test(t);
                const only = asksV && !asksL ? "toVic" : (asksL && !asksV ? "toLle" : "");
                // Siempre las tres tarifas: preguntar por una no debe esconder las otras
                const row = (key, city) => `• **${plainStop(stop.label)} ↔ ${city}**: paquete **${mxn(fare[key].pack)}** · adulto **${mxn(fare[key].adult)}** · niño **${mxn(fare[key].child)}**`;
                const rows = [];
                if (!only || only === "toLle") rows.push(row("toLle", ls));
                if (!only || only === "toVic") rows.push(row("toVic", vs));
                return reply(`**Tarifas de ${plainStop(stop.label)}**\n${rows.join("\n")}\n> El paquete es por envío; adulto y niño, por persona. Igual de ida y de regreso.`,
                    {stop: stop.code, pose: "principal", actions: [reserveLink("Enviar un paquete", {type: "PACKAGE"})], chips: ["¿Cuánto cuesta un pasaje?", "¿Cómo reservo?"]});
            }
            return reply(
            `**Paquetes**\n• Directo ${vs} ↔ ${ls}: **${mxn(f.pack)}** por envío\n• Desde o hacia un ejido: cuesta lo mismo que el **pasaje de adulto** de esa ruta\n• Paquetería dentro de ${ls}: **${mxn(f.localPack)}**\n> Al reservar elige la opción de paquete, el origen y el destino. Si me dices el ejido, te doy el precio exacto.`,
            {pose: "principal", actions: [reserveLink("Enviar un paquete", {type: "PACKAGE"})], chips: ["¿Cuánto cuesta un pasaje?"]});
        },

        child: () => reply(
            `**Niños**\n• De ${f.childMin} a ${f.childMax} años: **${mxn(f.child)}**\n• Desde los ${f.childMax + 1} años: tarifa de adulto (**${mxn(f.adult)}**)\n> Al reservar indicas cuántos niños viajan.`,
            {pose: "principal", actions: [reserveLink()]}),

        price: (ctx) => {
            const found = ctx.stops;
            if (found.length) {
                const s = found[0];
                const x = f.fares.find((q) => q.code === s.code);
                const t = ctx.text || "";
                const asksV = /\bvictoria\b/.test(t);
                const asksL = /\bllera\b/.test(t);
                const only = asksV && !asksL ? "toVic" : (asksL && !asksV ? "toLle" : "");
                const line = (key, city) => `• **Con ${city}**: adulto **${mxn(x[key].adult)}** · niño **${mxn(x[key].child)}** · paquete **${mxn(x[key].pack)}**`;
                const rows = [];
                if (!only || only === "toVic") rows.push(line("toVic", vs));
                if (!only || only === "toLle") rows.push(line("toLle", ls));
                return reply(
                    `**${plainStop(s.label)}**\n${rows.join("\n")}\n> Precio por persona. El niño paga de ${f.childMin} a ${f.childMax} años.`,
                    {stop: s.code, pose: "principal", actions: [reserveLink(`Reservar desde ${plainStop(s.label)}`, {from: s.code, to: only === "toLle" ? "LLE" : "VIC"})], chips: ["Ver tabla de tarifas por parada", "¿Dónde abordo?"]});
            }
            return reply(
                `**Tarifas ${vs} ↔ ${ls}**\n• Adulto: **${mxn(f.adult)}**\n• Niño (${f.childMin} a ${f.childMax} años): **${mxn(f.child)}**\n• Paquete: **${mxn(f.pack)}** por envío\n> Los ejidos tienen tarifa propia: dime cuál y te la doy.`,
                {pose: "principal", actions: [{label: "Calcular mi viaje", href: "/#servicio"}, reserveLink()], chips: ["Ver tabla de tarifas por parada", "¿Qué ejidos cubren?"]});
        },

        stops: (ctx) => {
            if (ctx.stops.length) return intents(f).price(ctx);
            return reply(
                `**${f.stops.length} ejidos con parada**\n${f.stops.map((s) => `• ${plainStop(s.label)}`).join("\n")}\n> Al reservar eliges tu ejido y el precio se ajusta solo.`,
                {pose: "ayuda", actions: [{label: "Ver tarifas por parada", href: "/#servicio"}], chips: ["Ver tabla de tarifas por parada", "¿Cuánto cuesta desde Sisal?"]});
        },

        // Puntos de salida: dirección y referencia (de places.json, si existen) y mapa interactivo
        location: (ctx) => {
            const t = ctx.text || "";
            const asksV = /\bvictoria\b/.test(t);
            const asksL = /\bllera\b/.test(t);
            const keys = asksV && !asksL ? ["VIC"] : (asksL && !asksV ? ["LLE"] : ["VIC", "LLE"]);

            const blocks = [];
            const maps = [];
            let anyText = false;
            keys.forEach((key) => {
                const city = key === "VIC" ? v : l;
                const place = f.places[key] || {};
                const lines = [`**${city}**`];
                if (place.address) lines.push(`• **Dirección**: ${place.address}`);
                if (place.reference) lines.push(`• **Referencia**: ${place.reference}`);
                if (place.address || place.reference) anyText = true;
                else lines.push("• La ubicación exacta está en el mapa.");
                blocks.push(lines.join("\n"));

                const at = f.points[key].at;
                maps.push({
                    title: `Punto de salida en ${city}`,
                    embed: `https://www.google.com/maps?q=${at}&z=16&output=embed`,
                    go: `https://www.google.com/maps/dir/?api=1&destination=${at}`,
                    open: `https://www.google.com/maps/search/?api=1&query=${at}`,
                    waze: `https://waze.com/ul?ll=${at}&navigate=yes`,
                });
            });

            const note = anyText
                ? "> Toca Cómo llegar para abrir la ruta desde donde estás."
                : `> ¿Necesitas la dirección con referencias? Escríbenos al **${f.phone}**.`;
            return reply(`**${keys.length > 1 ? "Puntos de salida" : "Punto de salida"}**\n${blocks.join("\n")}\n${note}`, {
                pose: "ayuda", maps, actions: [wa],
                chips: ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?"],
            });
        },

        reserve: (ctx = {}) => {
            const generic = reply(
                "**Reservar es fácil**\n1. Elige la ruta y cuántas personas viajan\n2. Escoge el día y la salida con lugar\n3. Dame tu nombre y teléfono\n4. Elige cómo pagar, revisa el resumen y confirma\n> Puedo guiarte paso a paso aquí mismo; también entiendo \"el viernes\" o \"2 adultos y 1 niño\".",
                {pose: "reserva", actions: [reserveLink("Reservar aquí con Bole"), {label: "Usar el formulario", href: "/reserve"}], chips: ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?"]});
            if (!ctx.text) return generic;
            // "quiero reservar el viernes a las 9 de Victoria para 2 adultos y 1 niño": se deja listo lo que ya dijo
            const today = nowMTY(ctx.now).iso;
            const day = dates.parseDate(ctx.text, today);
            const wanted = dates.parseTime(ctx.text);
            const adults = countOf(ctx.text, "adultos?|personas?|pasajeros?|boletos?|lugares?|asientos?|gente|mayores");
            const kids = countOf(ctx.text, "ninos?|ninas?|menores|chamacos?|hijos?");
            const people = adults + kids >= 1 && adults + kids <= f.maxPassengers && !/\b(paquetes?|envios?|cajas?)\b/.test(ctx.text)
                ? {adults: adults || (kids ? 1 : 0), children: kids} : null;
            if (!ctx.dir) {
                return people ? reply(
                    `**Te dejo lista tu reserva**\n• ${day ? day.label + ", " : ""}${people.adults} ${people.adults === 1 ? "adulto" : "adultos"}${people.children ? ` y ${people.children} ${people.children === 1 ? "niño" : "niños"}` : ""}\n> Te pregunto la ruta${day ? "" : ", el día"} y tus datos.`,
                    {pose: "reserva", actions: [reserveLink("Continuar mi reserva", {...people, ...(day ? {date: day.iso} : {})})], chips: ["¿Cuánto cuesta?", "¿A qué hora sale el próximo?"]}) : generic;
            }
            if (!day && !wanted && !people) return generic;
            const times = f.times[ctx.dir] || [];
            const hit = wanted ? dates.matchTimes(times, wanted)[0] : null;
            const [from, to] = ctx.dir === "VIC_TO_LLE" ? [v, l] : [l, v];
            const who = people ? `${people.adults} ${people.adults === 1 ? "adulto" : "adultos"}${people.children ? ` y ${people.children} ${people.children === 1 ? "niño" : "niños"}` : ""}` : "";
            const when = [day ? day.label : "", hit ? time12(hit) : "", who].filter(Boolean).join(", ");
            const gone = hit && day && day.iso === today && minutesOf(hit) < nowMTY(ctx.now).minutes;
            const miss = wanted && !hit ? "\n> A esa hora no sale ninguno; te dejo elegir otra al reservar."
                : gone ? "\n> Ojo: esa salida de hoy ya salió. Puedes elegir otra fecha al reservar." : "";
            return reply(
                `**Te dejo lista tu reserva**\n• ${route(from, to)}${when ? "\n• " + when : ""}${miss}\n> Falta ${people ? "tu nombre y teléfono" : "tu nombre, teléfono y cuántos viajan"}: eso lo pones al reservar.`,
                {pose: "reserva", dir: ctx.dir, actions: [reserveLink("Continuar mi reserva", {direction: ctx.dir, ...(day ? {date: day.iso} : {}), ...(hit ? {time: hit} : {}), ...(people || {})})], chips: ["¿Hay lugares?", "¿Cuánto cuesta?"]});
        },

        pay: (ctx = {}) => {
            const cash = /\b(efectivo|cash|billetes?|monedas?|en el (camion|autobus|carro|coche|van|camioneta)|al abordar|cuando me suba)\b/.test(ctx.text || "");
            return reply(
                `${cash ? "**Sí, también se puede pagar en efectivo al abordar**\nEs una de las formas de pago:" : "**Formas de pago**"}\n• En línea con tarjeta\n• Transferencia (SPEI o depósito)\n• En efectivo al abordar\n• En taquilla, en la oficina de Llera\n> Eliges el método al reservar.`,
                {pose: "pago", actions: [reserveLink()]});
        },


        tickets: () => reply(
            `**Tu boleto**\nEstá en el enlace que recibiste al reservar. En **Mis boletos** no necesitas cuenta:\n• Ves los guardados en este teléfono o computadora\n• O lo buscas con tu **código** y tu **teléfono** de 10 dígitos\n> ¿Sin código? Escríbenos al **${f.phone}** con tu nombre y la fecha del viaje.`,
            {pose: "confirmada", actions: [{label: "Mis boletos", href: "/mis-boletos"}]}),

        contact: () => reply(
            `**Habla con una persona**\nWhatsApp o llamada al **${f.phone}**.`,
            {pose: "ayuda", actions: [wa, {label: "Llamar", href: "tel:+528344756376"}]}),

        cancel: () => reply(
            `**Cambios y cancelaciones**\nLos atiende directamente el equipo por WhatsApp al **${f.phone}**.\n> Ten a la mano tu código de reserva.`,
            {pose: "ayuda", actions: [wa]}),

        special: () => reply(
            "**Viajes especiales**\nCuando hay uno, aparece como una pestaña junto a Horarios, con fechas y lugares disponibles.",
            {pose: "reserva", actions: [{label: "Ver viajes especiales", href: "/#especial"}]}),
    };
}

const RULES = [
    ["help", /\bpor donde (empiezo|empezar|comienzo|comenzar|inicio)\b/],
    ["about", /\b(quien|que) (eres|es bole|sos)\b|\bcomo te llamas\b|\btu nombre\b|\beres (un |una )?(robot|bot|persona|humano|humana|ia|real|boleto)\b|\bpresentate\b|^bole$/],
    ["location", /\b(referencias?|direcci\w*|domicilio|croquis|ubicaci\w*|ubicar|mapa)\b|\bcomo (llego|llegar|voy|me voy|le hago para llegar)\b|\ben que (parte|lugar|esquina)\b|\bdonde (los |las |te )?(espero|esperan|me paro|me subo|me bajo|me espero|nos vemos|llego)\b|\bpunto de (encuentro|salida|abordaje)\b|\blugar de (salida|abordaje|encuentro)\b/],
    ["location", /\bdonde (esta|estan)\b(?! (mi|mis|el boleto|la reserva)\b)|\bdonde (queda|quedan|sale|salen|abordo|tomo|agarro|los tomo|los agarro|me subo|los encuentro)\b/],
    ["reserve", /\b(necesito|quiero|ocupo|requiero|busco)\b.*\b(\d+|un|una|dos|tres|cuatro|cinco|seis)\b.*\b(lugar\w*|asiento\w*|boleto\w*|pasaje\w*)\b/],
    ["fares", /\b(tabla|lista|todas|todos|cada|completa)\b.*\b(tarifas?|precios?|paradas?|ejidos?)\b|\b(tarifas?|precios?)\b.*\b(por|de cada|de todas|de todos|de los) (parada|paradas|ejido|ejidos)\b/],
    ["cancel", /\b(cambiar\w*|reprogram\w*|mover mi|cancel\w*|reembols\w*|devoluci\w*|devuelv\w*|devolver\w*|mi dinero|cambiar mi|cambio de (fecha|hora)|modificar)\b/],
    ["pay", /\b(pagar|pago|transferencia|deposito|depositar)\b.*\bcomprobante\b|\bcomprobante\b.*\b(de )?(pago|transferencia|deposito)\b/],
    ["tickets", /\b(tengo|hice|ya hice|ya tengo) (una |mi |mis )?(reserv\w*|boletos?)\b|\b(mi boleto|mis boletos|mi ticket|ticket|qr|codigo\w*|folio|comprobante|confirmacion|perdi mi boleto|consultar\w*|(ver|buscar|encontrar|encuentro|revisar|checar) (mi|mis) (reserv\w*|boleto\w*|viaje\w*)|mi reserv\w*|mis reserv\w*)\b/],
    ["package", /\b(paquete\w*|paqueteria|envio\w*|enviar|mandar|encomienda\w*|sobres?|cajas?|bultos?|mercancia|documentos?|encargos?|mandado)\b/],
    ["child", /\b(nino\w*|nina\w*|menor\w*|bebe\w*|hij[oa]s?|edad|nieto\w*|nieta\w*|sobrin\w*|chamac\w*|chiquit\w*|escuincl\w*|\d+ anos?)\b/],
    ["pay", /\b(pagar|pago|pagos|pagan|paga|se paga|transferencia|tarjeta|efectivo|taquilla|depositar?|deposito)\b/],
    ["next", /\b(proxim\w*|siguiente|el que sigue|que sigue|ya no alcanzo|ya no alcanze|ahorita|ahora mismo|ya salio|todavia hay|alcanzo|sale hoy|hay hoy|manana)\b|\b(camion\w*|autobus\w*|corridas?|salidas?) (para |de )?hoy\b|\bhay (algun |un )?(camion|autobus|corrida|salida)\b.*\bhoy\b/],
    ["schedule", /\b(temprano|sale algo|(en|por|de) la (noche|tarde)|de noche|en la madrugada|horarios?|corridas?|hora|horas|cuando sale\w*|salidas?|salen|a que hora)\b/],

    ["price", /\b(cuanto|precio\w*|cuesta\w*|costo\w*|tarifa\w*|vale|cobran|pasaje\w*|cobro|a como)\b/],
    ["stops", /\b(paradas?|ejidos?|se detienen|pasan por|por donde (pasan|pasa|van|se van)|llegan a)\b/],
    ["location", /\b(donde|ubicacion|abordo|abordar|punto de salida|mapa|direccion|direcciones|referencias?|domicilio|calle|como llego|croquis|llegar|waze)\b/],
    ["special", /\b(especial\w*|evento\w*|feria)\b/],
    ["reserve", /\b(reserv\w*|apart\w*|boleto\w*|lugar\w*|comprar|asiento\w*|quiero ir|viajar|viaje|me anoto|apuntar)\b/],
    ["contact", /\b(whatsapp|telefono|llamar|contacto|hablar con|asesor|persona|humano|numero|atencion)\b/],
    ["help", /\b(ayud\w*|auxili\w*|asisti\w*|orienta\w*|apoy\w*|opciones|menu|instrucciones|info|informacion|ayuda)\b|\b(que|en que|como|con que|para que) (me |nos )?(puedes|puede|podrias|podria|pueden|sabes|sabe|haces|hace|ofreces|ofrecen|sirves|sirve|funcionas|funciona|ayudas|ayuda)\b|\bcomo (te uso|se usa|uso esto|usar)\b|\bque (opciones|temas|preguntas|servicios|cosas|se puede|puedo preguntar|puedo hacer)\b|\bno se (que|como) (preguntar|hacer|pedir|decir)\b|\bpor donde (empiezo|empezar|comienzo)\b|\bque tienes\b/],
    ["thanks", /\b(gracias|te lo agradezco|muy amable)\b/],
    ["bye", /\b(adios|hasta luego|bye|nos vemos|chao)\b/],
    ["greet", /^(hola\w*|buenas|buenos dias|buen dia|buenas tardes|buenas noches|hey|que tal|que onda|que hubo|que rollo|saludos|holi)\b/],
];

// Palabras que las reglas ya entienden (para corregir lo mal escrito hacia ellas) y raíces tipo "reserv\w*"
const RULE_SOURCE = RULES.map(([, re]) => re.source).join(" ");
const RULE_STEMS = [...RULE_SOURCE.matchAll(/([a-zñ]{4,})\w\*/g)].map((m) => m[1]);
const RULE_WORDS = [...new Set(RULE_SOURCE.replace(/\\w\*/g, " ").match(/[a-zñ]{3,}/g) || [])];
const COMMON_WORDS = ("como llego llegar donde cuando cuanto quien que eres hola buenas dias tardes noches reservo reservar apartar " +
    "quiero necesito saber pasa viajar salir pueden pagar cuesta cuestan vale boleto sale salen hora horas hoy mañana ahorita " +
    "por favor ayuda ayudar informacion para tambien menores nino ninos adulto adultos mascota abordar bajar " +
    "lleno llena lugares lugar cupo cupos asientos asiento espacio espacios quedan sobran disponibles disponible libres vacios " +
    "llover llueve lloviendo llovera lluvia lluvias clima pronostico temperatura frio calor").split(" ").map(norm);

// Temas que la gente pregunta pero que Bole no puede contestar sin una respuesta cargada en knowledge.json:
// mejor reconocer que no lo sabe (y registrarlo) que responder otra cosa.
const NEEDS_KNOWLEDGE = /\b((horario|hora|abre\w*|cierra\w*) (de )?(la )?(taquilla|oficina)|(taquilla|oficina) (abre\w*|cierra\w*)|(me )?(recogen|recoger\w*|pasan por mi|pasa por mi|a domicilio|hasta mi casa|en mi casa)|(llego|llegar|llegue|llegando|voy tarde|se me hace) tarde|me (esperan|dejan)|pierdo (el|mi)|perdi (el|mi) (camion|viaje|corrida)|bano|banos|sanitario|aire acondicionado|clima del camion|tarda\w*|dura|duracion|cuanto tiempo|tiempo de viaje|equipaje|maletas?|mochilas?|mascotas?|perros?|gatos?|factura\w*|retrasos?|estacionamiento|wifi|silla de ruedas|discapacidad\w*|embarazad\w*)\b/;

async function weatherReply(f, forecast) {
    try {
        const places = await getRouteWeather();
        if (places.length) {
            const text = places.map((p) => `• **${p.name}**: ${p.label}, **${p.temp} °C**`).join("\n");
            const note = forecast ? "\n> Solo tengo el clima de ahora, no el pronóstico de mañana." : "";
            return reply(`**Clima ahora**\n${text}${note}`, {pose: "principal", chips: ["¿A qué hora sale el próximo?"]});
        }
    } catch (e) { /* sin clima */ }
    return reply("Ahorita no pude consultar el clima. Lo ves en la pestaña Horarios cuando esté disponible.", {pose: "ayuda"});
}

// Ciudades donde no hay ruta (texto sin acentos y en minúsculas)
const OTHER_CITIES = /\b(monterrey|tampico|matamoros|reynosa|nuevo laredo|laredo|ciudad madero|madero|altamira|el mante|soto la marina|san luis|slp|ciudad de mexico|cdmx|guadalajara|saltillo|houston|mcallen|brownsville|ciudad mante)\b/;

// Un tema de horario junto con otro tema de datos. Devuelve los dos nombres en el orden en que se preguntaron, o null.
const TIME_TOPICS = ["next", "schedule"];
const PAIRED_TOPICS = ["price", "package", "child", "pay", "stops"];
function doubleQuestion(text) {
    const first = (name) => {
        const m = RULES.filter(([n]) => n === name).map(([, re]) => re.exec(text)).filter(Boolean);
        return m.length ? Math.min(...m.map((x) => x.index)) : -1;
    };
    // Si la pregunta es de otra cosa (reservar, cancelar, boleto...), no se mezcla
    const FIRST_WINS = ["help", "about", "location", "reserve", "fares", "cancel", "tickets", "contact", "special"];
    for (const [name, re] of RULES) {
        if (!re.test(text)) continue;
        if (FIRST_WINS.includes(name)) return null;
        break;
    }
    // "la próxima" gana sobre la lista completa (igual que con una sola pregunta); el orden lo marca lo que se dijo primero
    const timeHits = TIME_TOPICS.map((n) => ({n, at: first(n)})).filter((x) => x.at >= 0);
    const time = timeHits.length ? {n: timeHits.some((x) => x.n === "next") ? "next" : "schedule", at: Math.min(...timeHits.map((x) => x.at))} : null;
    const other = PAIRED_TOPICS.map((n) => ({n, at: first(n)})).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at)[0];
    if (!time || !other) return null;
    return time.at <= other.at ? [time.n, other.n] : [other.n, time.n];
}

const FOLLOW_UP_INTENTS = ["next", "schedule", "price", "stops", "package", "child", "pay", "location", "seats"];
const AFFIRM = /^(si|sii+|claro|dale|va|vale|ok|okay|por favor|aja|esta bien|vamos|de acuerdo|simon|andale)\b/;

// Dirección que menciona la persona: "y de regreso", "y desde Llera", "y a Llera"
function directionOf(text) {
    if (/\b(de|desde) llera\b|\bregreso\b|\bvuelta\b|\ba victoria\b|\bhacia victoria\b/.test(text)) return "LLE_TO_VIC";
    if (/\b(de|desde) victoria\b|\bida\b|\ba llera\b|\bhacia llera\b/.test(text)) return "VIC_TO_LLE";
    if (/\bllera\b/.test(text)) return "LLE_TO_VIC";
    if (/\bvictoria\b/.test(text)) return "VIC_TO_LLE";
    return "";
}

/** Responde con reglas. prev = {intent} del turno anterior (lo guarda el navegador). Si no entiende, devuelve {confident:false}. */
/* ---------- Mensajes sin sentido o de conversación ---------- */

const HELP_CHIP = "¿En qué me puedes ayudar?";

/**
 * Cuando no se entiende: la primera vez se pide reformular, la segunda se dan ejemplos
 * y a la tercera se pasa con una persona. `misses` cuenta los malentendidos seguidos.
 */
function confusedReply(facts, misses, first) {
    const wa = {label: "WhatsApp", href: facts.whatsapp};
    if (misses >= 2) {
        return {...reply(`**Mejor te atiende una persona**\nEscríbele al equipo por WhatsApp o llama al **${facts.phone}**; te ayudan en el momento.`,
            {pose: "ayuda", actions: [wa], chips: [HELP_CHIP]}), confused: true};
    }
    if (misses === 1) {
        return {...reply(`**Sigo sin entenderte, perdona**\nPrueba con algo como:\n• "¿A qué hora sale el próximo?"\n• "¿Cuánto cuesta ir a Llera?"\n• "¿Hay lugares mañana?"\n> O escríbenos al **${facts.phone}**.`,
            {pose: "sin-resultados", actions: [wa], chips: [HELP_CHIP, "¿Cuánto cuesta?", "¿Dónde abordo?"]}), confused: true};
    }
    return first;
}

function smallReply(kind, facts, prev) {
    const phone = facts.phone;
    const wa = {label: "WhatsApp", href: facts.whatsapp};
    const quick = ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "¿Cómo reservo?"];
    switch (kind) {
        case "laugh":
            return {...reply("¡Jaja! Aquí sigo para lo que necesites de tu viaje.", {pose: "bienvenida", chips: quick}), intent: "laugh"};
        case "kind":
            return {...reply("¡Muchas gracias, qué amable! Con gusto te ayudo con tu viaje.", {pose: "despedida", chips: quick}), intent: "kind"};
        case "ack":
            return {...reply("¡Perfecto! Si se te ofrece algo más, aquí estoy.", {pose: "despedida", chips: quick}), intent: "ack"};
        case "insult":
            return {...reply(`Entiendo que algo pudo molestarte.\nSi tuviste un problema con tu viaje, cuéntaselo al equipo por WhatsApp o llamada al **${phone}** para resolverlo.\n> Conmigo puedes ver horarios, tarifas y reservar.`,
                {pose: "ayuda", actions: [wa], chips: quick}), intent: "calm"};
        case "complaint":
            // Una queja sí vale la pena que la vea el equipo: se guarda en la lista del admin
            return {...reply(`**Lamento lo ocurrido**\nPara resolverlo pronto, te atiende una persona del equipo por WhatsApp o llamada al **${phone}**.\n> Cuéntales qué pasó y ten a la mano tu código de reserva.`,
                {pose: "ayuda", actions: [wa], chips: ["Consultar mi boleto", "Hablar con una persona"]}), intent: "complaint", log: true};
        case "guard":
            return {...reply("Solo puedo ayudarte con el servicio de transporte Victoria–Llera: horarios, tarifas, paradas, lugares y reservas.", {pose: "ayuda", chips: quick}), intent: "guard"};
        case "offtopic":
            return {...confusedReply(facts, Number(prev.misses) || 0, reply(`Eso se me sale de la ruta: solo conozco el servicio Victoria–Llera.\n> Pregúntame por horarios, tarifas, paradas, lugares o reservas.`,
                {pose: "sin-resultados", chips: [HELP_CHIP, ...quick.slice(0, 2)]})), intent: "offtopic", confused: true};
        case "toolong":
            return {...reply(`**Tu mensaje es muy largo para mí**\nCuéntame en una frase qué necesitas, o escríbenos al **${phone}** y te atiende una persona.`,
                {pose: "ayuda", actions: [wa], chips: [HELP_CHIP]}), intent: "toolong", log: true};
        default: // garble
            return {...confusedReply(facts, Number(prev.misses) || 0, reply(`No logré entender ese mensaje.\nEscríbelo con otras palabras; por ejemplo: "¿a qué hora sale el próximo?".`,
                {pose: "sin-resultados", chips: [HELP_CHIP, ...quick.slice(0, 2)]})), intent: "garble", confused: true};
    }
}

/* ---------- Cupo real ---------- */

// "¿hay lugares?", "¿cuántos lugares quedan el viernes?", "¿ya se llenó el de las 4?"
const SEATS_RE = /\b(cupos?|disponibilidad|(lugares?|asientos?|espacios?|boletos?) (disponibles?|libres?|vacios?)|(quedan|sobran|faltan) (lugares?|asientos?|boletos?|cupos?|espacios?)|(lugares?|asientos?|cupos?|espacios?|boletos?) (quedan|sobran|libres|hay)|cuantos (lugares?|asientos?|cupos?|espacios?|boletos?)|cuantos (quedan|sobran)|hay (lugares?|lugar|asientos?|asiento|cupo|espacio|espacios|boletos?|disponibilidad)|(esta|va|viene|ya se|se) (lleno|llena|llenos|llenas|lleno)|ya se lleno|esta (todo )?lleno|alcanzo (lugar|boleto|asiento)|queda (lugar|cupo|espacio|asiento))\b/;

const hhmmToMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); };

/** Cupo en vivo de las salidas de una fecha (hoy por omisión), con la lógica del formulario de reserva. */
async function seatsReply(ctx, facts, now) {
    const clock = nowMTY(now);
    const wantsDate = dates.parseDate(ctx.text, clock.iso);
    const wantsTime = dates.parseTime(ctx.text);
    const people = (ctx.text.match(/\bpara (\d{1,2}) (?:personas?|pasajeros?|lugares?|boletos?|adultos?)\b/) || ctx.text.match(/\b(\d{1,2}) (?:lugares?|asientos?|boletos?|personas?|pasajeros?)\b/) || [])[1];
    const need = Math.max(0, Math.min(facts.maxPassengers || 14, Number(people) || 0));
    const dirs = [["VIC_TO_LLE", "Victoria", "Llera"], ["LLE_TO_VIC", "Llera", "Victoria"]]
        .filter(([dir]) => facts.times[dir].length && (!ctx.dir || ctx.dir === dir));
    const city = (key) => shortCity(key === "Victoria" ? facts.labels.VIC : facts.labels.LLE);
    const route = (from, to) => `${city(from)} → ${city(to)}`;

    const load = async (iso) => {
        const out = [];
        for (const [dir, from, to] of dirs) {
            const rows = await seats.seatsFor(iso, dir);
            if (rows === null) return null;
            // Hoy se ocultan las que ya salieron (igual que en el formulario)
            out.push({dir, from, to, rows: rows.filter((r) => iso !== clock.iso || hhmmToMin(r.hhmm) > clock.minutes)});
        }
        return out;
    };

    let date = wantsDate || {iso: clock.iso, label: dates.labelFor(clock.iso, clock.iso)};
    let blocks = await load(date.iso);
    if (blocks === null) {
        return reply(`No puedo ver el cupo en vivo desde aquí.\n> Al reservar ves los lugares disponibles de cada salida, o llámanos al **${facts.phone}**.`,
            {pose: "ayuda", actions: [reserveLink(), {label: "WhatsApp", href: facts.whatsapp}], dir: ctx.dir || ""});
    }

    // Sin fecha y ya no quedan salidas hoy: se muestra mañana
    let moved = false;
    if (!wantsDate && blocks.every((b) => !b.rows.length)) {
        const tomorrow = dates.addDays(clock.iso, 1);
        date = {iso: tomorrow, label: dates.labelFor(tomorrow, clock.iso)};
        blocks = await load(tomorrow);
        moved = true;
    }

    // Una hora concreta: solo esas salidas
    let noTime = false;
    if (wantsTime) {
        const filtered = blocks.map((b) => {
            const keep = dates.matchTimes(b.rows.map((r) => r.hhmm), wantsTime);
            return {...b, rows: b.rows.filter((r) => keep.includes(r.hhmm))};
        });
        if (filtered.every((b) => !b.rows.length)) noTime = true; else blocks = filtered;
    }

    const cell = (r) => {
        if (!r.open) return "No disponible";
        if (r.available <= 0) return "Lleno";
        if (need && r.available < need) return `!Solo ${r.available}`;
        if (need) return "Hay lugar";
        return r.available <= 3 ? `!Quedan ${r.available}` : `${r.available} lugares`;
    };

    const shown = blocks.filter((b) => b.rows.length);
    if (!shown.length) {
        return reply(`**Sin salidas ${date.label}**\nNo encontré salidas para ese día${wantsTime ? " y hora" : ""}.\n> Prueba con otra fecha o mira los horarios.`,
            {pose: "sin-resultados", dir: ctx.dir || "", actions: [{label: "Ver horarios", href: "/#horarios"}], chips: ["Horarios de mañana"]});
    }

    const lines = [`**Lugares disponibles**`, date.label.charAt(0).toUpperCase() + date.label.slice(1) + (need ? ` · para ${need}` : "")];
    if (moved) lines.push("> Hoy ya salieron todas; te muestro mañana.");
    if (noTime) lines.push("> No tengo salida a esa hora; estas son todas las del día.");
    shown.forEach((b, i) => {
        if (i) lines.push("");
        lines.push(`| ${route(b.from, b.to)} | ${need ? "¿Alcanza?" : "Lugares"}`);
        b.rows.forEach((r) => lines.push(`| ${time12(r.hhmm)} | ${cell(r)}`));
    });
    const allFull = shown.every((b) => b.rows.every((r) => !r.open || r.available <= 0 || (need && r.available < need)));
    if (allFull) lines.push("> Esas salidas están llenas; revisa otro horario o día.");

    const actions = shown.map((b) => {
        const open = b.rows.find((r) => r.open && r.available >= Math.max(1, need));
        return open ? reserveLink(`Reservar ${route(b.from, b.to)} ${time12(open.hhmm)}`, {direction: b.dir, time: open.hhmm, date: date.iso}) : null;
    }).filter(Boolean);
    return reply(lines.join("\n"), {
        pose: "reserva", dir: ctx.dir || "", seatsDate: date.iso,
        actions: actions.length ? actions : [reserveLink()],
        chips: [],
    });
}

/* ---------- Sugerencias de preguntas ---------- */

// Cada sugerencia lleva la intención a la que lleva. Así se evita repetir lo que ya se preguntó en la charla.
const ASK = {
    next: "¿A qué hora sale el próximo?",
    tomorrow: "Horarios de mañana",
    schedule: "Ver todos los horarios",
    price: "¿Cuánto cuesta?",
    child: "¿Cuánto paga un niño?",
    package: "¿Cuánto cuesta un paquete?",
    fares: "Ver tabla de tarifas por parada",
    stops: "¿Qué ejidos cubren?",
    location: "¿Dónde abordo?",
    reserve: "¿Cómo reservo?",
    pay: "¿Cómo pago?",
    tickets: "Consultar mi boleto",
    cancel: "¿Puedo cambiar mi reserva?",
    contact: "Hablar con una persona",
    help: "¿En qué me puedes ayudar?",
    special: "¿Hay viajes especiales?",
    seats: "¿Hay lugares disponibles?",
};

// Qué suele preguntarse después de cada tema, en orden de utilidad (de lo más cercano a cerrar la venta)
const NEXT_STEPS = {
    greet: ["next", "price", "location", "reserve", "help"],
    help: ["next", "price", "location", "reserve"],
    about: ["next", "price", "reserve", "help"],
    next: ["seats", "price", "location", "reserve", "schedule"],
    schedule: ["seats", "price", "location", "reserve", "next"],
    seats: ["reserve", "price", "next", "location"],
    price: ["child", "package", "fares", "reserve", "location"],
    fares: ["reserve", "child", "package", "location"],
    child: ["package", "fares", "reserve", "location"],
    package: ["child", "location", "pay", "reserve"],
    stops: ["fares", "price", "location", "reserve"],
    location: ["next", "price", "reserve", "stops"],
    reserve: ["seats", "pay", "price", "cancel"],
    pay: ["reserve", "price", "cancel", "next"],
    tickets: ["location", "cancel", "next", "contact"],
    cancel: ["contact", "tickets", "reserve", "next"],
    contact: ["next", "location", "price", "reserve"],
    special: ["reserve", "price", "next", "contact"],
    thanks: ["next", "reserve", "price"],
    bye: ["next", "reserve", "price"],
    weather: ["next", "reserve", "location"],
    unknown: ["help", "next", "price", "location"],
};

function suggest(reply, facts, now, prev, typed = "") {
    const intent = reply.intent || "unknown";
    const seen = new Set(Array.isArray(prev.seen) ? prev.seen : []);
    const clock = nowMTY(now);
    const leftToday = ["VIC_TO_LLE", "LLE_TO_VIC"].some((dir) => (facts.times[dir] || []).some((t) => minutesOf(t) >= clock.minutes));

    // Lo que la persona acaba de pedir no se le ofrece de nuevo, aunque la respuesta haya sido de otro tema ("¿y para un niño?" tras una parada)
    const justAsked = new Set();
    if (/\b(nino\w*|nina\w*|menor\w*)\b/.test(typed)) justAsked.add("child");
    if (/\b(paquete\w*|envio\w*|encomienda\w*)\b/.test(typed)) justAsked.add("package");
    if (/\b(tabla|todas las paradas|por parada)\b/.test(typed)) justAsked.add("fares");
    const showsTomorrow = /mañana/i.test(reply.text);

    const out = [];
    const add = (tag, label) => {
        if (!label || justAsked.has(tag) || out.some((o) => o.label === label)) return;
        out.push({tag, label});
    };

    if (intent === "seats" && reply.seatsDate && reply.seatsDate === clock.iso) add("seats:tomorrow", "¿Hay lugares para mañana?");

    // Casos que dependen del momento o de lo ya dicho
    const stop = reply.stop && facts.stops.find((s) => s.code === reply.stop);
    if (["next", "schedule"].includes(intent)) {
        if (reply.dir && !seen.has("dir:other")) {
            add("dir:other", reply.dir === "VIC_TO_LLE" ? "Salidas de Llera a Victoria" : "Salidas de Victoria a Llera");
        }
        if (leftToday && !showsTomorrow && !seen.has("tomorrow")) add("tomorrow", ASK.tomorrow);
    }
    if (stop && intent === "price") {
        add("fares", ASK.fares);
    }
    if (["fares", "stops"].includes(intent) && facts.stops.length) {
        const pick = facts.stops.find((s) => !seen.has("stop:" + s.code)) || facts.stops[0];
        add("stop:" + pick.code, `¿Cuánto cuesta desde ${plainStop(pick.label)}?`);
    }

    // Siguientes pasos naturales del tema; si ya se preguntaron, se saltan
    (NEXT_STEPS[intent] || NEXT_STEPS.unknown).forEach((tag) => {
        if (tag === intent || seen.has(tag)) return;
        if (tag === "next" && !leftToday) return showsTomorrow ? null : add("tomorrow", ASK.tomorrow);
        add(tag, ASK[tag]);
    });

    // Si quedaron pocas (porque ya se vio casi todo), se completa con lo básico
    ["reserve", "price", "location", "next", "help"].forEach((tag) => {
        if (out.length >= 3 || tag === intent) return;
        add(tag, tag === "next" && !leftToday ? (showsTomorrow ? null : ASK.tomorrow) : ASK[tag]);
    });

    return out.slice(0, 4).map((o) => o.label);
}

async function think(message, facts, now = new Date(), prev = {}) {
    // Si escriben en inglés, Bole contesta en inglés con los mismos datos
    if (english.pick(message, prev) === "en") {
        return english.respond(message, facts, now, prev, {nowMTY, minutesOf, addDays, nextDeparture, findStops, plainStop, shortCity});
    }
    const result = await thinkCore(message, facts, now, prev);
    if (result.intent === "ai") return result;
    return {...result, chips: suggest(result, facts, now, prev, norm(message))};
}

async function thinkCore(message, facts, now = new Date(), prev = {}) {
    const typed = norm(message);
    const vocab = BASE_VOCAB.concat(RULE_WORDS, COMMON_WORDS, facts.stops.flatMap(stopAliases).flatMap((a) => a.split(" ")), knowledge.words(norm));
    const mathy = /\d\s*[+*\/×÷=]\s*\d|\b(raiz cuadrada|suma de|multiplica)\b/i.test(String(message));
    // De 00:00 a 05:59 "mañana" es la mañana que viene (el mismo día calendario), no el día siguiente
    const night = nowMTY(now).minutes < 6 * 60;
    const text = mathy ? "calculo" : correct(typed, vocab, RULE_STEMS)
        .replace(/\b(en|por|de|durante|a) la manana\b/g, "$1 la temprano")
        .replace(/\b(pasado )?manana\b/g, (all, after) => (after || !night ? all : "hoy"));
    const prevIntent = FOLLOW_UP_INTENTS.concat(["reserve", "tickets"]).includes(prev.intent) ? prev.intent : "";
    const ctx = {
        now,
        stops: findStops(text, facts.stops),
        text,
        tomorrow: /\bmanana\b/.test(text),
        dir: directionOf(text),
        again: prev.intent === "greet",
        facts,
    };
    const table = intents(facts);

    // Respuestas que el equipo agregó a mano: tienen prioridad sobre las reglas generales
    const custom = knowledge.match(text, norm, facts);
    if (custom) return custom;

    // Mensajes demasiado largos, risas, símbolos, groserías, intentos de manipular a Bole...
    if (prev.tooLong) return smallReply("toolong", facts, prev);
    const early = chatter.early(String(message || ""), typed);
    if (early) return smallReply(early, facts, prev);

    // Otras ciudades: no hay ruta. Va antes que todo lo de reservar, para nunca abrir un borrador a donde no vamos
    if (OTHER_CITIES.test(text) && !ctx.stops.length) {
        return {
            text: "**Esa ruta no la tenemos**\nSolo cubrimos **Ciudad Victoria ↔ Llera** y los ejidos del camino.\n> Si tienes duda, escríbenos al **" + facts.phone + "**.",
            actions: [{label: "WhatsApp", href: facts.whatsapp}],
            chips: ["¿Qué ejidos cubren?", "¿A qué hora sale el próximo?"],
            pose: "sin-resultados",
            confident: true,
            intent: "coverage",
            normalized: typed,
        };
    }

    // Datos de otras personas: negativa explícita
    if (/\b(telefono|numero|datos|nombre|lista|boleto|reserva)s? (del? )(un |los |las )?(pasajero|pasajera|otro|otra|otros|cliente)s?\b/.test(text) && !/\b(cuantos|numero de pasajeros)\b/.test(text)) {
        return {...reply(`**No puedo dar datos de otras personas**\nPor privacidad, no comparto nombres, teléfonos ni reservas de otros pasajeros.\n> Si es algo del viaje, escríbenos al **${facts.phone}**.`,
            {pose: "ayuda", actions: [{label: "WhatsApp", href: facts.whatsapp}], chips: CHIPS_HOME}), intent: "privacy"};
    }

    // Cupo real: "¿hay lugares mañana?", "¿cuántos lugares quedan para el viernes a las 4?"
    const asksDate = dates.parseDate(text, nowMTY(now).iso);
    const seatsFollowUp = prevIntent === "seats" && text.split(" ").length <= 6 && (asksDate || ctx.dir || dates.parseTime(text));
    if (SEATS_RE.test(text) || seatsFollowUp) {
        const r = await seatsReply(ctx, facts, now);
        // Si en la misma frase preguntan el precio, se contesta también
        if (/\b(precio|cuanto (cuesta|vale|es|sale el pasaje)|cuesta|tarifa|costo)\b/.test(text)) r.text += "\n\n" + table.price(ctx).text;
        return {...r, intent: "seats"};
    }

    // "¿cómo pago mi boleto?" es de pagos, no de dónde está el boleto
    if (/\b(pago|pagos|pagar|se paga)\b/.test(text) && /\b(boletos?|reserva\w*)\b/.test(text) && !PAID_NO_TICKET.test(text) && !/\b(comprobante|ya pague|pague)\b/.test(text)) {
        return {...table.pay(ctx), intent: "pay"};
    }

    // "horarios completos / de las dos direcciones": tabla de horarios, no el mapa
    if (/\bhorarios?\b/.test(text) && /\b(completos?|todos|ambas|ambos|las dos|los dos)\b/.test(text) && !/\b(precio|cuanto|cuesta|tarifa)\b/.test(text)) {
        const both = /\b(ambas|ambos|dos)\b/.test(text) || (/\bvictoria a llera\b/.test(text) && /\bllera a victoria\b/.test(text));
        return {...table.schedule(both ? {...ctx, dir: ""} : ctx), intent: "schedule"};
    }

    if (/\b(que (dia|fecha|hora) es|que dia estamos|a cuantos estamos|hora actual)\b/.test(text)) return {...todayReply(now, facts), intent: "today"};

    if (/\b(ida y vuelta|ir y volver|ir y regresar|redondo|viaje redondo|regresar el mismo dia|mismo dia)\b/.test(text) && !countOf(text, "adultos?|personas?|ninos?|pasajeros?|boletos?")) {
        return {...roundTripReply(facts), intent: "price"};
    }

    const capacity = capacityReply(text, facts);
    if (capacity) return {...capacity, intent: "reserve"};

    // "quiero reservar el viernes para 2 adultos y 1 niño": va directo a la reserva, no a la tarifa de niños
    if (/\b(reserv\w*|apart\w*|quiero ir|me anoto|apuntar)\b/.test(text) && !/\b(cuanto|costo|cuesta\w*|precio|total)\b/.test(text)
        && countOf(text, "adultos?|personas?|pasajeros?|boletos?|lugares?|asientos?|gente|mayores|ninos?|ninas?|menores")) {
        return {...table.reserve(ctx), intent: "reserve"};
    }

    if (/\b(nino\w*|nina\w*|hij[oa]s?|bebe\w*|menor\w*)\b/.test(text) && /\b\d{1,2} anos?\b/.test(text) && !countOf(text, "adultos?|personas?")) {
        const aged = ageReply(text, facts);
        if (aged) return {...aged, intent: "child"};
    }

    if (PAID_NO_TICKET.test(text)) return {...paidNoTicketReply(facts), intent: "tickets"};

    // "¿y para 2 niños?" justo después de una tarifa: se suma con la parada de la que se hablaba
    const remembered = !ctx.stops.length && prev.stop && ["price", "child"].includes(prevIntent) ? facts.stops.find((x) => x.code === prev.stop) : null;
    const total = totalReply(remembered ? {...ctx, stops: [remembered], text: ctx.text + " cuanto"} : ctx, facts)
        || (["price", "child"].includes(prevIntent) && text.split(" ").length <= 6 ? totalReply({...ctx, text: ctx.text + " cuanto"}, facts) : null);
    if (total) return {...total, intent: "price"};

    const edge = text.match(/\b(ultim[oa]s?|primer[oa]?s?|mas temprano|mas tarde|mas noche)\b/);
    if (edge && (/\b(salida|salidas|sale|salen|camion|viaje|corrida|hora|temprano|tarde)\b/.test(text) || ["next", "schedule"].includes(prevIntent)) &&
        !/\b(lugares?|cupo|precio|cuanto|paquete)\b/.test(text)) {
        const r = firstLastReply(ctx, facts, /ultim|mas tarde|mas noche/.test(edge[1]) ? "last" : "first");
        if (r) return {...r, intent: "schedule"};
    }

    const wantedTime = dates.parseTime(text);
    if (wantedTime && /\b(hay|sale|salen|salida|salidas|corrida|camion|viaje|reserv\w*|apart\w*|quiero ir|la de)\b/.test(text) && !/\b(precio|cuanto|cuesta)\b/.test(text)) {
        return {...exactTimeReply(ctx, facts, wantedTime), intent: "schedule"};
    }

    if ((ctx.tomorrow || (night && /\bmanana\b/.test(typed))) && /\b(horarios?|salidas|corridas?|todas)\b/.test(text)) return {...table.schedule(ctx), intent: "schedule"};

    if (/\b(clima|lluvi\w*|llov\w*|temperatura|calor|frio|pronostico)\b/.test(text)) {
        return {...(await weatherReply(facts, ctx.tomorrow || /\bmanana\b/.test(typed) || /\b(pasado|pronostico|semana)\b/.test(text))), intent: "weather"};
    }

    // Duración: se mide con los tiempos de durations.json (si el ejido no tiene tiempo, lo dice)
    if (DURATION_RE.test(text) || DURATION_RE.test(typed)) {
        const r = durationReply(ctx, facts);
        if (r) return {...r, intent: "duration"};
    }

    // También se revisa lo escrito tal cual: la corrección de ortografía no debe convertir "tarda" en "tarde"
    if (NEEDS_KNOWLEDGE.test(text) || NEEDS_KNOWLEDGE.test(typed)) {
        return {
            text: `Ese dato todavía no lo tengo y no quiero inventarlo. Ya anoté tu pregunta para aprenderlo.\n> Mientras tanto, te lo confirman por WhatsApp o llamada al **${facts.phone}**.`,
            actions: [{label: "WhatsApp", href: facts.whatsapp}],
            chips: CHIPS_HOME,
            pose: "sin-resultados",
            confident: false,
            intent: "unknown",
            normalized: typed,
        };
    }

    // "¿y para un niño?" / "¿y un paquete?" justo después de hablar de una parada: se contesta con la tarifa de esa parada
    if (!ctx.stops.length && prev.stop && text.split(" ").length <= 6 && FOLLOW_UP_INTENTS.includes(prevIntent) &&
        /\b(nino\w*|nina\w*|paquete\w*|envio\w*|adulto\w*|precio|cuanto|cuesta\w*|costo)\b/.test(text)) {
        const remembered = facts.stops.find((s) => s.code === prev.stop);
        if (remembered) return {...table.price({...ctx, stops: [remembered]}), intent: "price"};
    }

    // "¿y de regreso?" después de una tarifa: la tarifa es la misma en los dos sentidos
    if (text.split(" ").length <= 4 && prevIntent === "price" && (ctx.dir || /\bregreso\b/.test(text)) && !ctx.stops.length) {
        const remembered = prev.stop ? facts.stops.find((x) => x.code === prev.stop) : null;
        const r = table.price({...ctx, stops: remembered ? [remembered] : []});
        return {...r, text: remembered ? r.text : r.text + "\n> La tarifa es la misma de ida y de regreso.", intent: "price"};
    }

    // Seguimiento corto del tema anterior: "¿y de regreso?", "¿y en Llera?", "¿y mañana?"
    const short = text.split(" ").length <= 5;
    if (short && ["next", "schedule"].includes(prevIntent) && (ctx.dir || ctx.tomorrow) && !/\b(cuanto|precio|paquete|pagar)\b/.test(text)) {
        if (!ctx.dir && prev.dir) ctx.dir = prev.dir;   // "¿y mañana?" después de "¿y de Llera?" sigue siendo de Llera
        return {...table[prevIntent](ctx), intent: prevIntent};
    }

    // "ok", "vale", "listo" sin nada previo son un acuse, no una pregunta ("vale" también significa "cuesta")
    if (!prevIntent && chatter.isAck(typed)) return smallReply("ack", facts, prev);

    // Pregunta doble ("¿a qué hora sale y cuánto cuesta?"): se contestan las dos, en el orden en que se preguntaron
    const double = doubleQuestion(text);
    if (double) {
        const parts = double.map((name) => ({name, ...table[name](ctx)}));
        const actions = [];
        for (const a of parts.flatMap((p) => p.actions || [])) if (!actions.some((x) => x.label === a.label)) actions.push(a);
        return {
            ...parts[0],
            text: parts.map((p) => p.text).join("\n\n"),
            actions,
            chips: parts[parts.length - 1].chips,
            intent: double[double.length - 1],
            double: true,
        };
    }

    for (const [name, re] of RULES) {
        if (!re.test(text)) continue;
        return {...table[name](ctx), intent: name};
    }

    // Solo nombró un ejido
    if (ctx.stops.length) return {...table[prevIntent === "price" ? "price" : "stops"](ctx), intent: prevIntent === "price" ? "price" : "stops"};

    // "sí", "dale": quiere seguir con lo que se le ofreció
    if (AFFIRM.test(text) && FOLLOW_UP_INTENTS.includes(prevIntent)) {
        return {...table.reserve(ctx), intent: "reserve"};
    }
    if (/^(no|nada|nada mas|eso es todo|ya)\b/.test(text) && prevIntent) {
        return {...table.bye(), text: "Perfecto. Si se te ofrece algo más, aquí estaré.", intent: "bye"};
    }

    // Nada del servicio coincidió: ¿es un "ok", un tema ajeno o puro teclazo?
    const later = chatter.late(typed);
    if (later) return smallReply(later, facts, prev);

    const unknown = {
        text: `No estoy seguro de haberte entendido. Puedo ayudarte con horarios, tarifas, paradas y reservas.\n> ¿Prefieres una persona? WhatsApp o llamada al **${facts.phone}**.`,
        actions: [{label: "WhatsApp", href: facts.whatsapp}],
        chips: [HELP_CHIP, ...CHIPS_HOME.slice(0, 3)],
        pose: "sin-resultados",
        confident: false,
        intent: "unknown",
        normalized: typed,
    };
    // Si ya van varios malentendidos seguidos, se escala (se sigue anotando la pregunta)
    const escalated = confusedReply(facts, Number(prev.misses) || 0, null);
    return escalated ? {...escalated, confident: false, intent: "unknown", normalized: typed} : unknown;
}

/* ---------- Totales, horas exactas y boletos que no llegan ---------- */

const NUM_WORDS = {un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10};
const NUM_RE = "\\d{1,2}|" + Object.keys(NUM_WORDS).join("|");

function countOf(text, nouns) {
    const m = text.match(new RegExp("\\b(" + NUM_RE + ") (?:" + nouns + ")\\b"));
    return m ? (NUM_WORDS[m[1]] || Number(m[1])) : 0;
}

const money = (n) => "$" + Number(n || 0).toLocaleString("es-MX", {maximumFractionDigits: 0});

/** "vamos 4 adultos y 2 niños, ¿cuánto es?": suma con las tarifas reales. null si no es esa pregunta. */
function totalReply(ctx, f) {
    const text = ctx.text;
    if (!/\b(cuanto|costo|total|pagar|pagamos|pagaria|seria|cuesta\w*|precio|vale)\b/.test(text)) return null;
    const adults = countOf(text, "adultos?|personas?|pasajeros?|boletos?|lugares?|asientos?|gente|mayores");
    const kids = countOf(text, "ninos?|ninas?|menores|chamacos?|hijos?");
    if (!adults && !kids) return null;
    if (adults + kids < 2) return null;     // "¿cuánto cuesta un boleto?" es la tarifa, no un total
    if (/\b(paquetes?|envios?|cajas?)\b/.test(text)) return null;
    const round = /\b(ida y vuelta|redondo|ida y regreso)\b/.test(text) ? 2 : 1;
    const total = adults + kids;

    const stop = ctx.stops[0];
    const fare = stop ? f.fares.find((x) => x.code === stop.code) : null;
    const lines = (adult, child) => [
        adults ? `• ${adults} ${adults === 1 ? "adulto" : "adultos"} × ${money(adult)} = ${money(adults * adult)}` : "",
        kids ? `• ${kids} ${kids === 1 ? "niño" : "niños"} × ${money(child)} = ${money(kids * child)}` : "",
    ].filter(Boolean);
    const sum = (adult, child) => (adults * adult + kids * child) * round;
    const tail = [
        round === 2 ? "Es ida y vuelta: ya va multiplicado por 2." : "Si es ida y vuelta, serían dos viajes.",
        kids ? `El niño paga de ${f.childMin} a ${f.childMax} años.` : "",
        total > f.maxPassengers ? `Cada reserva admite hasta ${f.maxPassengers} personas: se hacen dos reservas.` : "",
    ].filter(Boolean).join(" ");

    let body;
    if (fare) {
        const v = shortCity(f.labels.VIC);
        const l = shortCity(f.labels.LLE);
        body = `**Total estimado · ${plainStop(stop.label)}**\n` +
            `**Con ${v}**\n${lines(fare.toVic.adult, fare.toVic.child).join("\n")}\n**Total: ${money(sum(fare.toVic.adult, fare.toVic.child))}**\n` +
            `**Con ${l}**\n${lines(fare.toLle.adult, fare.toLle.child).join("\n")}\n**Total: ${money(sum(fare.toLle.adult, fare.toLle.child))}**`;
    } else {
        body = `**Total estimado**\n${lines(f.adult, f.child).join("\n")}\n**Total: ${money(sum(f.adult, f.child))}**`;
    }
    return reply(`${body}\n> ${tail}`, {pose: "pago", actions: [reserveLink()], chips: ["¿Cómo reservo?", "¿Qué formas de pago hay?"]});
}

/** "¿hay salida a las 3?": responde si existe esa hora; si no, las más cercanas. */
function exactTimeReply(ctx, f, wanted) {
    const now = nowMTY(ctx.now);
    const v = f.labels.VIC;
    const l = f.labels.LLE;
    const dirs = [["VIC_TO_LLE", v, l], ["LLE_TO_VIC", l, v]].filter(([dir]) => !ctx.dir || ctx.dir === dir);
    const mm = String(wanted.minute || 0).padStart(2, "0");
    const label = wanted.meridian || wanted.hour >= 13
        ? time12(`${wanted.meridian === "pm" && wanted.hour < 12 ? wanted.hour + 12 : wanted.hour % 24}:${mm}`)
        : `${wanted.hour}:${mm}`;
    const hits = [];
    const near = [];
    dirs.forEach(([dir, from, to]) => {
        const times = f.times[dir];
        const ok = dates.matchTimes(times, wanted);
        ok.forEach((t) => hits.push({dir, text: `• **${shortCity(from)} → ${shortCity(to)}**: ${time12(t)}`, t}));
        if (!ok.length && times.length) {
            const base = (wanted.hour % 12) * 60 + (wanted.minute || 0);
            const targets = wanted.hour >= 13 ? [wanted.hour * 60 + (wanted.minute || 0)]
                : wanted.meridian === "am" ? [base] : wanted.meridian === "pm" ? [base + 720] : [base, base + 720];
            const gap = (t) => Math.min(...targets.map((x) => Math.abs(minutesOf(t) - x)));
            const sorted = [...times].sort((a, b) => gap(a) - gap(b));
            near.push(`• **${shortCity(from)} → ${shortCity(to)}**: ${sorted.slice(0, 2).sort().map(time12).join(" y ")}`);
        }
    });
    const date = ctx.tomorrow ? addDays(now.iso, 1) : (dates.parseDate(ctx.text, now.iso) || {iso: now.iso}).iso;
    // Hoy y a esa hora ya salió: se dice y se ofrece la que sigue, nunca reservar una que ya pasó
    if (hits.length && date === now.iso && hits.every((h) => minutesOf(h.t) < now.minutes)) {
        const nexts = hits.map((h) => ({h, n: nextDeparture(f.times[h.dir], now)}));
        const lines = nexts.map(({h, n}) => `• **${h.dir === "VIC_TO_LLE" ? `${shortCity(v)} → ${shortCity(l)}` : `${shortCity(l)} → ${shortCity(v)}`}**: la de ${time12(h.t)} ya salió; la próxima es ${dates.labelFor(n.date, now.iso)}, ${time12(n.hhmm)}`);
        const actions = nexts.slice(0, 2).map(({h, n}) => reserveLink(`Reservar ${time12(n.hhmm)}`, {direction: h.dir, time: n.hhmm, date: n.date}));
        return reply(`**Esa salida ya salió**\n${lines.join("\n")}`, {pose: "sin-resultados", actions, dir: ctx.dir || ""});
    }
    if (hits.length) {
        const actions = hits.slice(0, 2).map((h) => reserveLink(`Reservar ${time12(h.t)}`, {direction: h.dir, time: h.t, date}));
        return reply(`**Sí hay salida a esa hora**\n${hits.map((h) => h.text).join("\n")}\n> ¿Quieres saber si hay lugar? Pregúntame por los lugares disponibles.`, {pose: "reserva", actions, dir: ctx.dir || ""});
    }
    if (!near.length) return reply(`Por ahora no tengo horarios publicados.\n> Escríbenos al **${f.phone}**.`, {pose: "sin-resultados", actions: [{label: "WhatsApp", href: f.whatsapp}]});
    return reply(`**A las ${label} no sale ninguno**\nLos más cercanos:\n${near.join("\n")}`, {pose: "sin-resultados", chips: ["Ver todos los horarios", "¿Cuánto cuesta?"], dir: ctx.dir || ""});
}

const PAID_NO_TICKET = /\b(ya pague|pague|pagado|hice (el|mi) (pago|deposito|transferencia)|deposite|transferi)\b.*\b(no (me )?(llego|llega|aparece|salio|sale|recibi|veo|mando|mandaron)|sin (boleto|confirmacion)|falta)\b|\bno (me )?(llego|llega|recibi|aparece|veo)\b.*\b(boleto|confirmacion|correo|mensaje|reserva|pago)\b/;

function paidNoTicketReply(f) {
    return reply(
        `**Tranquilo, lo revisamos**\n1. Búscalo en **Mis boletos** con tu nombre y teléfono\n2. Si no aparece, escríbenos por WhatsApp con tu comprobante de pago\n> El equipo revisa tu pago y te confirma por ahí.`,
        {pose: "ayuda", actions: [{label: "Mis boletos", href: "/mis-boletos"}, {label: "WhatsApp", href: f.whatsapp}], intent: "tickets"});
}

/** "¿a qué hora sale el último?", "el primero de Llera", "el más temprano". */
function firstLastReply(ctx, f, kind) {
    const now = nowMTY(ctx.now);
    const dirs = [["VIC_TO_LLE", f.labels.VIC, f.labels.LLE], ["LLE_TO_VIC", f.labels.LLE, f.labels.VIC]]
        .filter(([dir]) => f.times[dir].length && (!ctx.dir || ctx.dir === dir));
    if (!dirs.length) return null;
    const lines = [];
    const actions = [];
    let tomorrowUsed = false;
    dirs.forEach(([dir, from, to]) => {
        const times = f.times[dir];
        const t = kind === "last" ? times[times.length - 1] : times[0];
        const today = !ctx.tomorrow && minutesOf(t) >= now.minutes;
        if (!today) tomorrowUsed = true;
        lines.push(`• **${shortCity(from)} → ${shortCity(to)}**: ${dates.labelFor(today ? now.iso : addDays(now.iso, 1), now.iso)}, ${time12(t)}`);
        actions.push(reserveLink(`Reservar ${time12(t)}`, {direction: dir, time: t, date: today ? now.iso : addDays(now.iso, 1)}));
    });
    const head = kind === "last" ? "**Última salida**" : "**Primera salida**";
    const note = tomorrowUsed ? `\n> ${kind === "last" ? "Hoy ya salió la última" : "Hoy ya salió la primera"}, por eso te digo la de mañana.` : "";
    return reply(`${head}\n${lines.join("\n")}${note}`, {pose: "reserva", actions, dir: ctx.dir || "", chips: ["Ver todos los horarios", "¿Cuánto cuesta?"]});
}

/* ---------- Duración del recorrido (medida en Google Maps, ver durations.json) ---------- */

const DURATION_RE = /\b(tarda\w*|dura|duracion|cuanto tiempo|tiempo de viaje|cuanto se hace|cuanto hacen|a que hora (llego|llegamos|llegan|llega|llegaria|pasan|pasa) (?:\w+ )?(?:por |a |en )?|hora de llegada|cuando llego)\b/;

function minutesText(min) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return [h ? `${h} h` : "", m ? `${m} min` : ""].filter(Boolean).join(" ");
}

const clock = (min) => time12(`${Math.floor(min / 60) % 24}:${String(min % 60).padStart(2, "0")}`);

function durationReply(ctx, f) {
    if (/\b(boletos?|correo|pago|transferencia|deposito|confirmacion|reembolso)\b/.test(ctx.text)) return null;
    const d = f.durations;
    if (!d || !d.direct) return null;
    const v = shortCity(f.labels.VIC);
    const l = shortCity(f.labels.LLE);
    const total = d.direct;
    const stop = ctx.stops[0];
    const fromV = stop ? d.fromVictoria && d.fromVictoria[stop.code] : null;
    const wanted = dates.parseTime(ctx.text);
    const asksArrival = /\b(llego|llegamos|llegan|llega|llegaria|hora de llegada|cuando llego|pasan|pasa)\b/.test(ctx.text);
    const wa = {label: "WhatsApp", href: f.whatsapp};
    const note = "> Es un tiempo aproximado según Google Maps; el camión se detiene en las paradas y el tráfico puede variar.";

    // Ejido sin tiempo medido: no se inventa
    if (stop && fromV == null) {
        return reply(`**${plainStop(stop.label)}**\nTodavía no tengo medido cuánto se tarda hasta ese ejido.\n> Pregúntale al equipo por WhatsApp o llamada al **${f.phone}**.`,
            {pose: "sin-resultados", actions: [wa]});
    }

    // Minutos del tramo que se pregunta: con un ejido, el tiempo entre el ejido y la ciudad que se nombró
    let minutes = total;
    let head = `${v} ↔ ${l}`;
    const dir = ctx.dir || "";
    if (stop && !asksArrival) {
        const sayV = /\bvictoria\b/.test(ctx.text);
        const sayL = /\bllera\b/.test(ctx.text);
        const name = plainStop(stop.label);
        if (sayV === sayL) {
            return reply(`**Tiempo a ${name}**\n• Desde **${v}**: unos **${minutesText(fromV)}**\n• Desde **${l}**: unos **${minutesText(total - fromV)}**\n${note}`,
                {pose: "ayuda", actions: [reserveLink()], chips: ["¿Cuánto cuesta?", "¿A qué hora sale el próximo?"]});
        }
        minutes = sayV ? fromV : total - fromV;
        head = `${name} ↔ ${sayV ? v : l}`;
    }

    // "¿a qué hora llego si salgo a las 9?"
    if (asksArrival && wanted) {
        const lists = ctx.dir ? [ctx.dir] : ["VIC_TO_LLE", "LLE_TO_VIC"];
        const lines = [];
        lists.forEach((dr) => {
            const hit = dates.matchTimes(f.times[dr] || [], wanted)[0];
            if (!hit) return;
            const [from, to] = dr === "VIC_TO_LLE" ? [f.labels.VIC, f.labels.LLE] : [f.labels.LLE, f.labels.VIC];
            const m = stop ? (dr === "LLE_TO_VIC" ? total - fromV : fromV) : total;
            const target = stop ? plainStop(stop.label) : shortCity(to);
            lines.push(`• Sales de **${shortCity(from)}** a las **${time12(hit)}** → llegas a **${target}** hacia las **${clock(minutesOf(hit) + m)}**`);
        });
        if (lines.length) return reply(`**Hora de llegada aproximada**\n${lines.join("\n")}\n${note}`, {pose: "ayuda", dir, actions: [reserveLink()]});
    }

    // "¿a qué hora pasan por Sisal?": cada salida con su hora de paso
    if (stop && asksArrival) {
        const lists = ctx.dir ? [ctx.dir] : ["VIC_TO_LLE", "LLE_TO_VIC"];
        const lines = lists.map((dr) => {
            const [from, to] = dr === "VIC_TO_LLE" ? [f.labels.VIC, f.labels.LLE] : [f.labels.LLE, f.labels.VIC];
            const m = dr === "LLE_TO_VIC" ? total - fromV : fromV;
            return `• **${shortCity(from)} → ${shortCity(to)}**: ${(f.times[dr] || []).map((t) => clock(minutesOf(t) + m)).join(", ")}`;
        });
        return reply(`**Hora aproximada de paso por ${plainStop(stop.label)}**\n${lines.join("\n")}\n${note}`, {pose: "ayuda", dir, actions: [reserveLink()]});
    }

    return reply(`**Duración del recorrido**\n• ${head}: unos **${minutesText(minutes)}**\n${note}`,
        {pose: "ayuda", dir, actions: [reserveLink()], chips: ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?"]});
}

/* ---------- Edad del niño, ida y vuelta, fecha y hora de hoy, cupo por reserva ---------- */

function ageReply(text, f) {
    const m = text.match(/\b(\d{1,2}) anos?\b/);
    if (!m) return null;
    const age = Number(m[1]);
    const wa = {label: "WhatsApp", href: f.whatsapp};
    if (age < f.childMin) {
        return reply(`**Menores de ${f.childMin} años**\nEse dato todavía no lo tengo y no quiero inventarlo.\n> Confírmalo por WhatsApp o llamada al **${f.phone}**.`,
            {pose: "sin-resultados", actions: [wa]});
    }
    if (age <= f.childMax) {
        return reply(`**Con ${age} años paga tarifa de niño**\n• Niño: **${mxn(f.child)}** en el trayecto directo\n> De ${f.childMin} a ${f.childMax} años. Los ejidos tienen tarifa propia.`,
            {pose: "pago", actions: [reserveLink()]});
    }
    return reply(`**Con ${age} años paga tarifa de adulto**\n• Adulto: **${mxn(f.adult)}** en el trayecto directo\n> La tarifa de niño es de ${f.childMin} a ${f.childMax} años.`,
        {pose: "pago", actions: [reserveLink()]});
}

/** "¿cuánto cuesta ida y vuelta?" / "¿puedo ir y volver el mismo día?": cada tramo es una reserva. */
function roundTripReply(f) {
    const out = f.times.VIC_TO_LLE;
    const back = f.times.LLE_TO_VIC;
    const v = shortCity(f.labels.VIC);
    const l = shortCity(f.labels.LLE);
    const lines = [`• **Precio**: ${mxn(f.adult)} la ida + ${mxn(f.adult)} el regreso = **${mxn(f.adult * 2)}** por adulto`];
    if (out.length && back.length) {
        lines.push(`• **El mismo día**: sí, por ejemplo sales de ${v} a las ${time12(out[0])} y regresas de ${l} hasta las ${time12(back[back.length - 1])}`);
    }
    return reply(`**Ida y vuelta**\n${lines.join("\n")}\n> Cada tramo se reserva por separado, en su fecha y horario.`,
        {pose: "reserva", actions: [reserveLink()], chips: ["Ver todos los horarios", "¿Cuánto cuesta?"]});
}

function todayReply(now, f) {
    const c = nowMTY(now);
    const day = dates.labelFor(c.iso, c.iso).replace(/^hoy, /, "");
    const n = nextDeparture(f.times.VIC_TO_LLE.concat(f.times.LLE_TO_VIC).sort(), c);
    const tail = n && n.today ? `\n> La próxima salida es a las ${time12(n.hhmm)}.` : "";
    return reply(`**Hoy es ${day}**\nSon las ${clock(c.minutes)} en Ciudad Victoria.${tail}`, {pose: "principal", chips: CHIPS_HOME});
}

/** "¿puedo reservar para 8 personas?": dice cuántas caben en una reserva. */
function capacityReply(text, f) {
    const n = countOf(text, "personas?|pasajeros?|lugares?|boletos?|asientos?|adultos?");
    if (!n || !/\b(puedo|podemos|se puede|pueden|podria|podrian|alcanza)\b/.test(text) || !/\breserv\w*|apart\w*|boletos?\b/.test(text)) return null;
    if (n <= f.maxPassengers) {
        return reply(`**Sí se puede**\nUna reserva admite de 1 a **${f.maxPassengers}** personas, así que ${n} caben en una sola.\n> Los lugares dependen de lo que quede en cada salida: pregúntame por los lugares disponibles.`,
            {pose: "reserva", actions: [reserveLink()]});
    }
    return reply(`**Son más de ${f.maxPassengers}**\nUna reserva admite hasta **${f.maxPassengers}** personas. Para ${n} haces ${Math.ceil(n / f.maxPassengers)} reservas.\n> Para grupos grandes escríbenos al **${f.phone}**.`,
        {pose: "reserva", actions: [reserveLink(), {label: "WhatsApp", href: f.whatsapp}]});
}

/** Resumen de datos para que el modelo no invente nada. */
function factSheet(f, now = new Date()) {
    const n = nowMTY(now);
    const v = f.labels.VIC;
    const l = f.labels.LLE;
    return [
        `Hora actual en Ciudad Victoria: ${time12(String(Math.floor(n.minutes / 60)).padStart(2, "0") + ":" + String(n.minutes % 60).padStart(2, "0"))}, fecha ${n.iso}.`,
        `Ruta única: ${v} <-> ${l} (Tamaulipas), todos los días.`,
        `Salidas ${v} a ${l}: ${f.times.VIC_TO_LLE.map(time12).join(", ") || "sin horarios"}.`,
        `Salidas ${l} a ${v}: ${f.times.LLE_TO_VIC.map(time12).join(", ") || "sin horarios"}.`,
        `Tarifas: adulto ${mxn(f.adult)}, niño (${f.childMin} a ${f.childMax} años) ${mxn(f.child)}, paquete ${mxn(f.pack)} por envío.`,
        `Máximo ${f.maxPassengers} personas por reserva.`,
        "Tarifas por ejido (adulto / niño / paquete; el niño paga la mitad): " + f.fares.map((x) => `${plainStop(x.label)} con ${v} ${mxn(x.toVic.adult)}/${mxn(x.toVic.child)}/${mxn(x.toVic.pack)}, con ${l} ${mxn(x.toLle.adult)}/${mxn(x.toLle.child)}/${mxn(x.toLle.pack)}`).join("; ") + ".",
        `Paquete dentro de ${l}: ${mxn(f.localPack)}.`,
        ["VIC", "LLE"].map((k) => { const p = f.places[k] || {}; return `Punto de salida en ${k === "VIC" ? v : l}: ${[p.address && "dirección " + p.address, p.reference && "referencia " + p.reference].filter(Boolean).join(", ") || "sin dirección escrita (solo mapa; no inventes una)"}.`; }).join(" "),
        "Pago: en línea con tarjeta, transferencia o en taquilla al abordar.",
        "Unidades: camioneta Mitsubishi Xpander (7 lugares) y van Toyota Hiace (14 lugares), según la demanda. Tienen aire acondicionado y cinturones; el equipaje va en la cajuela.",
        `Contacto humano: WhatsApp/teléfono ${f.phone}. Cancelaciones y reembolsos los atiende el equipo por ahí.`,
        "Páginas: /reserve (reservar), /mis-boletos, /#horarios, /#mapa, /#servicio (tarifas).",
    ].join("\n");
}

module.exports = {think, factSheet, norm};
