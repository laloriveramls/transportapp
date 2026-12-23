/* Reservar paso a paso desde el chat de Bole.
   Reúne los datos, cotiza con /bole/reserve/quote y, al confirmar, envía el mismo formulario de /reserve.
   Así el cupo, el precio y las validaciones son siempre los del sitio, y el flujo termina en la pantalla de boleto o pago. */
(function () {
    const B = window.BoleChat;
    if (!B) return;

    const CANCEL = Symbol("cancel");
    const api = {active: false, start, cancel: () => { if (cancelFn) cancelFn(); }};
    window.BoleReserve = api;

    /* ---------- Utilidades ---------- */
    const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z0-9\s/:.]/g, " ").replace(/\s+/g, " ").trim();
    const mxn = (n) => "$" + Number(n || 0).toFixed(0);
    const cityShort = (label) => String(label || "").replace(/^Ciudad\s+/i, "");
    const CANCEL_RE = /^(cancel\w*|salir|ya no|no quiero|dejalo|olvidalo|mejor no)\b/;

    function time12(hhmm) {
        const [h, m] = String(hhmm).split(":").map(Number);
        return (h % 12 || 12) + ":" + String(m || 0).padStart(2, "0") + " " + (h < 12 ? "a. m." : "p. m.");
    }

    function addDays(iso, n) {
        const [y, m, d] = iso.split("-").map(Number);
        return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
    }

    function dateLabel(iso, today) {
        if (iso === today) return "hoy";
        if (iso === addDays(today, 1)) return "mañana";
        return new Date(iso + "T12:00:00").toLocaleDateString("es-MX", {weekday: "short", day: "numeric", month: "short"}).replace(",", "");
    }

    const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
    const WEEKDAY_PREFIX = /^(el |este |proximo |para el |para este )+/;
    const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

    // "hoy", "mañana", "pasado mañana", "5/12", "5 de diciembre": devuelve AAAA-MM-DD o undefined
    function parseDate(text, today) {
        const n = norm(text);
        let iso;
        if (n === "hoy") iso = today;
        else if (n === "manana") iso = addDays(today, 1);
        else if (n === "pasado manana") iso = addDays(today, 2);
        else if (WEEKDAYS.includes(n.replace(WEEKDAY_PREFIX, ""))) {
            // "viernes", "el viernes", "este sábado": el próximo (hoy cuenta si es ese día)
            const want = WEEKDAYS.indexOf(n.replace(WEEKDAY_PREFIX, ""));
            const [y0, m0, d0] = today.split("-").map(Number);
            const now = new Date(Date.UTC(y0, m0 - 1, d0)).getUTCDay();
            iso = addDays(today, (want - now + 7) % 7);
        } else if (/^(?:en |dentro de )?\d{1,2} dias?$/.test(n)) {
            iso = addDays(today, Number(n.match(/\d{1,2}/)[0]));
        } else {
            let d, m, y;
            let hit = n.match(/^(\d{1,2})[\/ ](\d{1,2})(?:[\/ ](\d{2,4}))?$/);
            if (hit) { d = +hit[1]; m = +hit[2]; y = hit[3] ? +hit[3] : null; }
            else if ((hit = n.match(/^(\d{1,2}) de ([a-z]+)$/)) && MONTHS.includes(hit[2])) { d = +hit[1]; m = MONTHS.indexOf(hit[2]) + 1; }
            else return undefined;
            const base = Number(today.slice(0, 4));
            if (y && y < 100) y += 2000;
            const year = y || base;
            iso = year + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
            // sin año: si ya pasó este año, es del próximo
            if (!y && iso < today) iso = (year + 1) + iso.slice(4);
            const chk = new Date(iso + "T12:00:00");
            if (Number.isNaN(chk.getTime()) || chk.getUTCDate() !== d) return undefined;
        }
        return iso >= today && iso <= addDays(today, 60) ? iso : undefined;
    }

    // "4", "4pm", "4 p m", "16:00", "4:30 p. m.": devuelve el horario disponible que corresponde
    function parseTime(text, slots) {
        const n = norm(text).replace(/\./g, "").replace(/\s+/g, " ");
        const hit = n.match(/^(\d{1,2})(?::(\d{2}))?\s*(a m|p m|am|pm)?$/);
        if (!hit) return undefined;
        let h = +hit[1];
        const m = hit[2] ? +hit[2] : 0;
        const mer = hit[3] ? hit[3].replace(" ", "") : "";
        if (mer === "pm" && h < 12) h += 12;
        if (mer === "am" && h === 12) h = 0;
        const matches = slots.filter((sl) => {
            const [sh, sm] = sl.hhmm.split(":").map(Number);
            if (sm !== m) return false;
            return mer || h > 12 || h === 0 ? sh === h : sh === h || sh === h + 12;
        });
        return matches.length === 1 ? matches[0] : undefined;
    }

    const directionOf = (from, to) => (from === "VIC" || to === "LLE" ? "VIC_TO_LLE" : "LLE_TO_VIC");

    /* ---------- Estado y diálogos ---------- */
    let opts = null;
    let s = null;

    const fresh = () => ({
        type: null, from: null, to: null, direction: null,
        adults: null, children: 0, details: null,
        date: null, time: null, timeRaw: null, wantTime: null,
        name: null, phone: null, method: null, usePoints: null,
    });

    /* En /reserve, Bole llena el formulario real a la vista (window.BolePage.fill) y la persona toca Confirmar.
       En cualquier otra página sigue como antes: junta todo en el chat y envía la reserva. */
    const onPage = () => !!(window.BolePage && typeof window.BolePage.fill === "function");
    async function mirror(pageStep) {
        if (!onPage()) return;
        try { await window.BolePage.fill(s, pageStep); } catch (e) { console.error("Bole: no pude llenar el formulario:", e); }
    }

    // "Paso 2 de 5": solo cuenta los pasos que faltan (los que ya traía el flujo no se preguntan)
    let progress = {at: 0, total: 0};
    const tag = (text) => (progress.total > 1 && progress.at ? `${text}\n> Paso ${progress.at} de ${progress.total}` : text);

    let cancelFn = null;   // salir del llenado desde la barra "Llenado guiado"
    // ¿Es una pregunta normal ("¿cuánto cuesta?") y no una respuesta al paso?
    const QUESTION = /[?¿]|^(cuanto|cual|cuales|que|como|donde|cuando|hay|puedo|se puede|a que hora|quien|por que|cuantos|cuantas)\b/;
    const looksLikeQuestion = (t) => String(t || "").trim().length >= 4 && QUESTION.test(norm(t));

    // Pregunta con botones; también acepta que la persona escriba (opts.parse o coincidir con un botón)
    function choose(text, items, o = {}) {
        return new Promise((resolve, reject) => {
            let done = false;
            const finish = (fn, v) => {
                if (done) return;
                done = true;
                B.captureInput(null);
                B.setChips([]);
                fn(v);
            };
            cancelFn = () => { if (!done) { B.userSays("Cancelar"); finish(reject, CANCEL); } };
            const cancelChip = {label: "Cancelar", subtle: true, onClick: () => { B.userSays("Cancelar"); finish(reject, CANCEL); }};
            const show = () => B.setChips(items.map((it) => ({
                label: it.label, primary: !!it.primary,
                onClick: () => { B.userSays(it.label); finish(resolve, it.value); },
            })).concat([cancelChip]));

            B.say(text, {pose: o.pose || "reserva", actions: o.actions}).then(() => {
                if (done) return;
                show();
                B.captureInput(async (typed) => {
                    const n = norm(typed);
                    if (CANCEL_RE.test(n)) return finish(reject, CANCEL);
                    let hit = items.find((it) => norm(it.label) === n || (it.aliases || []).some((a) => norm(a) === n));
                    if (!hit && n.length >= 3) {
                        const partial = items.filter((it) => norm(it.label).includes(n));
                        if (partial.length === 1) hit = partial[0];
                    }
                    if (hit) return finish(resolve, hit.value);
                    if (o.parse) {
                        const v = o.parse(typed, n);
                        if (v !== undefined && v !== null) return finish(resolve, v);
                    }
                    if (looksLikeQuestion(typed)) {
                        await B.aside(typed);
                        await B.say("Cuando quieras seguimos con tu reserva: elige una opción de abajo.", {fast: true});
                        return;
                    }
                    await B.say(o.hint || "No te entendí. Elige una opción de abajo o escribe **cancelar** para salir.", {fast: true});
                }, {placeholder: o.placeholder, inputMode: o.inputMode});
            }).catch(reject);
        });
    }

    // Pregunta de texto libre, con validación y sugerencias opcionales (por ejemplo, el nombre de la cuenta)
    function ask(text, validate, o = {}) {
        return new Promise((resolve, reject) => {
            let done = false;
            const finish = (fn, v) => {
                if (done) return;
                done = true;
                B.captureInput(null);
                B.setChips([]);
                fn(v);
            };
            cancelFn = () => { if (!done) { B.userSays("Cancelar"); finish(reject, CANCEL); } };
            const attempt = async (typed) => {
                if (CANCEL_RE.test(norm(typed))) return finish(reject, CANCEL);
                const r = validate(typed);
                if (r.ok) return finish(resolve, r.value);
                if (looksLikeQuestion(typed)) {
                    await B.aside(typed);
                    await B.say("Cuando quieras seguimos con tu reserva: escribe tu respuesta.", {fast: true});
                    return;
                }
                await B.say(r.message, {fast: true});
            };
            B.say(text, {pose: o.pose || "reserva", actions: o.actions}).then(() => {
                if (done) return;
                B.setChips((o.suggest || []).map((value) => ({
                    label: value, primary: true,
                    onClick: () => { B.userSays(value, o.mask); attempt(value); },
                })).concat([{label: "Cancelar", subtle: true, onClick: () => { B.userSays("Cancelar"); finish(reject, CANCEL); }}]));
                B.captureInput(attempt, {mask: o.mask, placeholder: o.placeholder, inputMode: o.inputMode});
            }).catch(reject);
        });
    }

    /* ---------- Pasos ---------- */
    async function stepType() {
        s.type = await choose(tag("¿Qué quieres reservar?"), [
            {label: "Un lugar", value: "PASSENGER", aliases: ["pasaje", "lugar", "viaje", "pasajero"]},
            {label: "Enviar un paquete", value: "PACKAGE", aliases: ["paquete", "envio"]},
        ]);
    }

    async function stepRoute() {
        const v = cityShort(opts.labels.VIC);
        const l = cityShort(opts.labels.LLE);
        const kind = await choose(tag("¿Cuál es tu ruta?"), [
            {label: `${v} → ${l}`, value: "V2L"},
            {label: `${l} → ${v}`, value: "L2V"},
            {label: "Desde o hacia un ejido", value: "STOP", aliases: ["ejido", "ejidos", "parada"]},
        ]);
        if (kind === "V2L") { s.from = "VIC"; s.to = "LLE"; }
        else if (kind === "L2V") { s.from = "LLE"; s.to = "VIC"; }
        else {
            const code = await choose("¿Cuál ejido?", opts.stops.map((st) => ({label: st.label, value: st.code})), {
                placeholder: "Escribe el nombre del ejido…", hint: "No encontré ese ejido. Elige uno de la lista.",
            });
            const stop = opts.stops.find((x) => x.code === code);
            const leg = await choose(`¿Qué tramo haces con ${stop.label}?`, [
                {label: `${stop.label} → ${v}`, value: [code, "VIC"]},
                {label: `${stop.label} → ${l}`, value: [code, "LLE"]},
                {label: `${v} → ${stop.label}`, value: ["VIC", code]},
                {label: `${l} → ${stop.label}`, value: ["LLE", code]},
            ]);
            [s.from, s.to] = leg;
        }
        s.direction = directionOf(s.from, s.to);
        s.time = null; s.timeRaw = null; s.usePoints = null;
    }

    async function stepPeople() {
        const max = opts.maxSeats;
        const count = (t, n) => {
            if (/^(ninguno|ninguna|no|nadie|cero)$/.test(n)) return 0;
            const hit = n.match(/^(\d{1,2})$/);
            return hit && +hit[1] <= max ? +hit[1] : undefined;
        };
        let said = null;     // niños dichos en la misma frase: "2 adultos y 1 niño"
        const together = (t, n) => {
            const a = n.match(/(\d{1,2})\s*(adultos?|personas?|pasajeros?|grandes?)/);
            const c = n.match(/(\d{1,2})\s*(ninos?|menores|chicos?|peques?)/);
            if (!c && !(a && /\b(y|con)\b/.test(n))) return count(t, n);
            const adults = a ? +a[1] : 0;
            const kids = c ? +c[1] : 0;
            if (adults + kids < 1 || adults + kids > max) return undefined;
            said = kids;
            return adults;
        };
        for (;;) {
            said = null;
            s.adults = await choose(tag("¿Cuántos adultos viajan?"), [1, 2, 3, 4].map((n) => ({label: String(n), value: n})), {
                parse: together, placeholder: "O escribe: 2 adultos y 1 niño",
                hint: `Dime un número del 0 al ${max}, o algo como "2 adultos y 1 niño".`,
            });
            s.children = said !== null ? said : await choose(`¿Y niños de ${opts.childMin} a ${opts.childMax} años?`,
                [{label: "Ninguno", value: 0, aliases: ["0", "no"]}, {label: "1", value: 1}, {label: "2", value: 2}, {label: "3", value: 3}], {
                    parse: count, placeholder: "O escribe otro número", inputMode: "numeric", hint: `Dime un número del 0 al ${max}.`,
                });
            const total = s.adults + s.children;
            if (total >= 1 && total <= max) break;
            await B.say(total < 1 ? "Necesito al menos una persona." : `En una reserva caben hasta ${max} personas.`, {pose: "ayuda", fast: true});
        }
        s.time = null; s.timeRaw = null; s.usePoints = null;
    }

    async function stepDetails() {
        s.details = await ask(tag("¿Qué vas a enviar? Descríbelo en pocas palabras (por ejemplo: caja mediana con ropa)."), (t) => {
            const v = t.trim();
            return v.length >= 3 ? {ok: true, value: v.slice(0, 200)} : {ok: false, message: "Cuéntame un poco más de lo que envías."};
        }, {placeholder: "Qué envías…"});
    }

    async function stepDate() {
        const items = [];
        for (let i = 0; i < 7; i++) {
            const iso = addDays(opts.today, i);
            items.push({label: i === 0 ? "Hoy" : (i === 1 ? "Mañana" : dateLabel(iso, opts.today)), value: iso});
        }
        s.date = await choose(tag("¿Para qué día?"), items, {
            parse: (t) => parseDate(t, opts.today), placeholder: "O escribe: viernes, 15/12",
            hint: "No entendí la fecha. Elige una de abajo o escribe algo como viernes, 15/12 o en 3 días (hasta 60 días).",
        });
        s.time = null; s.timeRaw = null;
    }

    async function loadSlots() {
        const seats = s.type === "PACKAGE" ? 0 : s.adults + s.children;
        const res = await fetch(`/availability?date=${encodeURIComponent(s.date)}&direction=${s.direction}&seats=${seats}`, {headers: {Accept: "application/json"}});
        const data = await res.json();
        return (Array.isArray(data.results) ? data.results : []).map((r) => ({
            time: r.time, hhmm: String(r.time).slice(0, 5), available: Number(r.available),
        })).sort((a, b) => a.hhmm.localeCompare(b.hhmm));
    }

    async function stepTime() {
        for (;;) {
            const slots = await loadSlots();
            const when = dateLabel(s.date, opts.today);
            const who = s.type === "PACKAGE" ? "" : ` para ${s.adults + s.children} persona${s.adults + s.children === 1 ? "" : "s"}`;

            // Horario que ya traía el flujo (por ejemplo, desde "próximas salidas")
            if (s.wantTime) {
                const want = slots.find((sl) => sl.hhmm === s.wantTime);
                s.wantTime = null;
                if (want) { s.time = want.hhmm; s.timeRaw = want.time; return; }
                await B.say(`Esa salida ya no tiene lugar${who}. Veamos otras.`, {pose: "sin-resultados"});
            }

            if (!slots.length) {
                await B.say(`No hay salidas con lugar${who} para ${when}. Elige otro día.`, {pose: "sin-resultados"});
                await stepDate();
                continue;
            }
            const pick = await choose(tag(`Estas son las salidas con lugar${who} para **${when}**. ¿Cuál prefieres?`),
                slots.map((sl) => ({
                    label: time12(sl.hhmm) + (sl.available <= 5 ? ` · quedan ${sl.available}` : ""),
                    value: sl, aliases: [time12(sl.hhmm), sl.hhmm],
                })), {parse: (t) => parseTime(t, slots), placeholder: "O escribe la hora: 4 pm", hint: "No encontré esa hora. Elige una de abajo."});
            s.time = pick.hhmm;
            s.timeRaw = pick.time;
            return;
        }
    }

    async function stepContact() {
        const c = opts.customer;
        s.name = await ask(
            tag("Ahora tus datos de contacto.\n¿A nombre de quién va la reserva? Así aparecerá en tu boleto.\n> Solo los usamos para tu reserva y para que consultes tu boleto."),
            (t) => {
                const v = t.trim().replace(/\s+/g, " ");
                return v.length >= 2 && !/^\d+$/.test(v) ? {ok: true, value: v.slice(0, 80)} : {ok: false, message: "Escribe tu nombre, por favor."};
            }, {suggest: c && c.name ? [c.name] : [], placeholder: "Tu nombre…"});

        s.phone = await ask("¿Cuál es tu teléfono? Son 10 dígitos y con él consultas tu boleto.", (t) => {
            let d = t.replace(/\D/g, "");
            if (d.length === 12 && d.startsWith("52")) d = d.slice(2);
            if (d.length === 13 && d.startsWith("521")) d = d.slice(3);
            return d.length === 10 ? {ok: true, value: d} : {ok: false, message: "Necesito 10 dígitos, por ejemplo 8344756376."};
        }, {suggest: c && c.phone ? [c.phone] : [], mask: true, inputMode: "numeric", placeholder: "10 dígitos"});
    }

    async function stepPay() {
        s.method = await choose(tag("¿Cómo vas a pagar?"), [
            {label: "En taquilla (oficina de Llera)", value: "TAQUILLA", aliases: ["taquilla", "efectivo"]},
            {label: "Transferencia", value: "TRANSFERENCIA", aliases: ["spei", "deposito"]},
            {label: "En línea con tarjeta", value: "ONLINE", aliases: ["tarjeta", "en linea", "linea"]},
        ], {pose: "pago"});
        s.usePoints = null;
    }

    /* ---------- Cotización y resumen ---------- */
    async function quote() {
        const qs = new URLSearchParams({
            type: s.type, from: s.from, to: s.to,
            adults: s.type === "PACKAGE" ? 0 : s.adults, children: s.type === "PACKAGE" ? 0 : s.children,
            method: s.method || "TAQUILLA",
        });
        const res = await fetch("/bole/reserve/quote?" + qs, {headers: {Accept: "application/json"}});
        const data = await res.json();
        if (!data.ok) throw new Error(data.message || "No pude calcular el precio.");
        return data;
    }

    const METHOD_LABEL = {TAQUILLA: "En taquilla", TRANSFERENCIA: "Transferencia", ONLINE: "En línea con tarjeta"};

    function people() {
        const parts = [];
        if (s.adults) parts.push(s.adults + (s.adults === 1 ? " adulto" : " adultos"));
        if (s.children) parts.push(s.children + (s.children === 1 ? " niño" : " niños"));
        return parts.join(" y ");
    }

    async function summary() {
        let q = await quote();

        // Con saldo de puntos, se pregunta si quiere usarlos (cambian lo que paga)
        if (s.usePoints === null) {
            // El formulario de la página no maneja puntos: ahí se dejan sin usar
            if (q.pointsUsable > 0 && !onPage()) {
                s.usePoints = await choose(
                    `Tienes **${mxn(q.balance)}** en puntos. ¿Quieres usar **${mxn(q.pointsUsable)}** en esta reserva?`,
                    [{label: "Sí, usar mis puntos", value: true, primary: true}, {label: "No, guardarlos", value: false}], {pose: "puntos"});
            } else {
                s.usePoints = false;
            }
        }

        const v = cityShort(opts.labels.VIC);
        const l = cityShort(opts.labels.LLE);
        const name = (code) => (code === "VIC" ? v : code === "LLE" ? l : (opts.stops.find((x) => x.code === code) || {}).label || code);
        const lines = [
            "**Resumen de tu reserva**",
            `• **Ruta**: ${name(s.from)} → ${name(s.to)}`,
            `• **Salida**: ${dateLabel(s.date, opts.today)} · ${time12(s.time)}`,
            s.type === "PACKAGE" ? `• **Envío**: ${s.details}` : `• **Viajan**: ${people()}`,
            `• **A nombre de**: ${s.name}`,
            `• **Teléfono**: ${s.phone}`,
            `• **Pago**: ${METHOD_LABEL[s.method]}`,
            `• **Total**: ${mxn(q.total)}`,
        ];
        if (s.usePoints && q.pointsUsable > 0) {
            lines.push(`• **Puntos**: -${mxn(q.pointsUsable)}`, `• **A pagar**: ${mxn(q.due)}`);
        }
        if (s.method === "TRANSFERENCIA") lines.push("> Al confirmar verás los datos para hacer la transferencia.");
        if (s.method === "ONLINE") lines.push("> Al confirmar pasarás al pago seguro con tarjeta.");
        if (s.method === "TAQUILLA") lines.push("> Al confirmar recibes tu folio para presentarlo.");

        const edits = [{label: "Cambiar ruta", value: "route"}];
        if (s.type === "PASSENGER") edits.push({label: "Cambiar personas", value: "people"});
        edits.push({label: "Cambiar fecha u hora", value: "date"}, {label: "Cambiar contacto", value: "contact"}, {label: "Cambiar pago", value: "pay"});

        const act = await choose(lines.join("\n"), [
            {label: onPage() ? "Llenar mi reserva" : "Confirmar reserva", value: "ok", primary: true},
            {label: "Cambiar algo", value: "edit", aliases: ["cambiar", "modificar", "editar", "corregir"]},
        ], {pose: "confirmada"});
        if (act !== "edit") return act;
        const what = await choose("¿Qué quieres cambiar?", edits.concat([{label: "Nada, volver", value: "back"}]), {pose: "reserva"});
        return what === "back" ? summary() : what;
    }

    // En la página no se envía nada: queda todo lleno en el paso Confirmar y la persona toca el botón
    async function finishOnPage() {
        await mirror(4);
        if (B.track) B.track("flow_done");
        await B.say(pick(["Listo, ya llené tu reserva en la página. Revísala y toca **Confirmar** cuando todo esté bien.", "Quedó llena tu reserva. Échale un vistazo al resumen y, si está bien, toca **Confirmar**.", "Todo anotado en la página. Revisa los datos y confirma cuando estés listo.", "Ya está: llené el formulario por ti. Solo falta que lo revises y toques **Confirmar**."]), {pose: "confirmada", flow: false});
    }

    async function submit() {
        await B.say("Listo, te llevo a tu boleto para terminar.", {pose: "confirmada", flow: false});
        const form = document.createElement("form");
        form.method = "POST";
        form.action = "/reserve";
        form.hidden = true;
        const add = (name, value) => {
            const el = document.createElement("input");
            el.type = "hidden";
            el.name = name;
            el.value = String(value);
            form.append(el);
        };
        add("type", s.type);
        add("from_stop", s.from);
        add("to_stop", s.to);
        add("trip_date", s.date);
        add("depart_time", s.timeRaw);
        add("customer_name", s.name);
        add("phone", s.phone);
        add("payment_method", s.method);
        if (s.type === "PACKAGE") {
            add("package_details", s.details);
        } else {
            add("seats", s.adults);
            add("child_seats", s.children);
        }
        if (s.usePoints) add("use_points", "1");
        document.body.append(form);
        if (B.track) B.track("flow_done");
        form.submit();
    }

    /* ---------- Flujo principal ---------- */
    async function fillMissing() {
        const pending = () => [
            !s.type, !s.from,
            s.type === "PACKAGE" ? !s.details : s.adults === null,
            !s.date, !s.time, !s.name || !s.phone, !s.method,
        ].filter(Boolean).length;
        const total = pending();
        const go = async (needed, step, pageStep) => {
            if (!needed) return;
            progress = {at: total - pending() + 1, total};
            B.setMode(progress);
            await step();
            await mirror(pageStep);
        };
        await go(!s.type, stepType, 1);
        await go(!s.from, stepRoute, 1);
        await go(s.type === "PASSENGER" && s.adults === null, stepPeople, 1);
        await go(s.type === "PACKAGE" && !s.details, stepDetails, 1);
        await go(!s.date, stepDate, 1);
        await go(!s.time, stepTime, 1);
        await go(!s.name || !s.phone, stepContact, 2);
        await go(!s.method, stepPay, 3);
        progress = {at: 0, total: 0};
    }

    async function run() {
        await fillMissing();
        for (;;) {
            const act = await summary();
            if (act === "ok") return onPage() ? finishOnPage() : submit();
            if (act === "route") { s.from = null; s.to = null; s.direction = null; s.time = null; s.timeRaw = null; s.usePoints = null; }
            if (act === "people") { s.adults = null; s.children = 0; s.time = null; s.timeRaw = null; s.usePoints = null; }
            if (act === "date") { s.date = null; s.time = null; s.timeRaw = null; }
            if (act === "contact") { s.name = null; s.phone = null; }
            if (act === "pay") { s.method = null; s.usePoints = null; }
            await fillMissing();
        }
    }

    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    const list = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " y " + a[a.length - 1]);
    /* Si la persona ya llenó algo en el formulario, Bole lo respeta. Los valores que vienen por defecto
       (pasaje, Victoria a Llera, hoy, 1 adulto) no cuentan: solo lo que se nota que ella eligió. */
    function takeFromPage() {
        let f = null;
        try { f = window.BolePage.read && window.BolePage.read(); } catch (e) { /* sin datos */ }
        if (!f) return [];
        const known = [];
        const isStop = (c) => c && c !== "VIC" && c !== "LLE";
        // El formulario preselecciona la primera hora: solo se toma como elegida si la persona ya pasó del paso 1
        const chosenTime = f.step >= 2 && /^\d{2}:\d{2}$/.test(f.time);
        const customRoute = f.from && f.to && f.from !== f.to && (f.from === "LLE" || isStop(f.from) || isStop(f.to));
        const futureDate = /^\d{4}-\d{2}-\d{2}$/.test(f.date) && f.date > opts.today;
        const crowd = f.adults > 1 || f.children > 0;
        if (f.type === "PACKAGE") { s.type = "PACKAGE"; known.push("que es un paquete"); }
        if ((customRoute || chosenTime) && f.from && f.to && f.from !== f.to) {
            s.type = s.type || "PASSENGER";
            s.from = f.from; s.to = f.to; s.direction = directionOf(f.from, f.to);
            known.push("tu ruta");
        }
        if ((futureDate || chosenTime) && f.date >= opts.today) { s.date = f.date; known.push("el día"); }
        if (f.type !== "PACKAGE" && (crowd || chosenTime) && f.adults + f.children >= 1 && f.adults + f.children <= opts.maxSeats) {
            s.type = s.type || "PASSENGER";
            s.adults = f.adults; s.children = f.children;
            known.push("cuántos viajan");
        }
        if (f.type === "PACKAGE" && f.details.length >= 3) { s.details = f.details; known.push("lo que envías"); }
        if (chosenTime && s.from && s.date && s.adults !== null) { s.wantTime = f.time; known.push("la hora"); }
        const phone = f.phone.replace(/\D/g, "");
        if (f.name.length >= 3 && phone.length === 10) { s.name = f.name; s.phone = phone; known.push("tu nombre y teléfono"); }
        return known;
    }

    async function start(prefill = {}) {
        if (api.active) return;
        api.active = true;
        B.setMode({at: 0, total: 0});
        if (B.track) B.track("flow_start");
        B.open();
        s = fresh();
        try {
            const res = await fetch("/bole/reserve/options", {headers: {Accept: "application/json"}});
            opts = await res.json();
            if (!opts.ok) {
                await B.say("Ahora mismo no puedo tomar reservas desde aquí. Puedes usar el formulario.", {
                    pose: "error", flow: false, actions: [{label: "Ir al formulario", href: "/reserve"}],
                });
                return;
            }

            // Datos que ya se conocen (por ejemplo, la salida que eligió en "próximas salidas")
            if (prefill.type === "PACKAGE") s.type = "PACKAGE";
            if (prefill.direction) {
                s.type = s.type || "PASSENGER";
                s.from = prefill.direction === "VIC_TO_LLE" ? "VIC" : "LLE";
                s.to = prefill.direction === "VIC_TO_LLE" ? "LLE" : "VIC";
                s.direction = prefill.direction;
                if (prefill.date && prefill.date >= opts.today) s.date = prefill.date;
                if (prefill.time) s.wantTime = String(prefill.time).slice(0, 5);
            } else if (prefill.from && prefill.to) {
                s.type = s.type || "PASSENGER";
                s.from = prefill.from;
                s.to = prefill.to;
                s.direction = directionOf(s.from, s.to);
            }

            if (!s.date && /^\d{4}-\d{2}-\d{2}$/.test(String(prefill.date || "")) && prefill.date >= opts.today) s.date = prefill.date;

            // Personas que ya dijo en el chat ("2 adultos y 1 niño"): no se vuelven a preguntar
            const pa = Number(prefill.adults) || 0;
            const pc = Number(prefill.children) || 0;
            if (s.type !== "PACKAGE" && pa + pc >= 1 && pa + pc <= opts.maxSeats) {
                s.type = s.type || "PASSENGER";
                s.adults = pa;
                s.children = pc;
            }

            const known = onPage() ? takeFromPage() : [];
            await B.say(known.length
                ? pick([`¡Claro! Ya tengo ${list(known)}, eso no te lo vuelvo a preguntar. Te guío con lo que falta; escribe **cancelar** cuando quieras.`, `Va. Ya tengo ${list(known)}; solo te pregunto lo que falta. Con **cancelar** sales cuando quieras.`, `Perfecto, ${list(known)} ya está. Seguimos con lo que falta (escribe **cancelar** para salir).`])
                : pick(["¡Claro! Te guío paso a paso. Puedes escribir **cancelar** cuando quieras.", "Va, empecemos. Te voy preguntando y cuando quieras salir escribe **cancelar**.", "¡Con gusto! Contesta lo que te pregunte y yo lo anoto. Con **cancelar** sales cuando quieras.", "Listo, armamos tu reserva juntos. Si cambias de idea, escribe **cancelar**."]), {pose: "reserva"});
            await run();
        } catch (e) {
            if (e === CANCEL) {
                await B.say("Listo, cancelé la reserva. No se guardó nada.", {pose: "despedida", flow: false});
            } else {
                console.error("Bole: error al reservar:", e);
                await B.say("Tuve un problema para continuar. Puedes terminar tu reserva en el formulario.", {
                    pose: "error", flow: false, actions: [{label: "Ir al formulario", href: "/reserve"}],
                });
            }
        } finally {
            api.active = false;
            cancelFn = null;
            B.setMode(null);
            B.captureInput(null);
            B.setChips(["¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "Reservar"]);
        }
    }
})();
