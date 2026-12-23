/* Chat de Bole. Todo el texto se inserta con textContent (nada de HTML del servidor). */
(function () {
    const root = document.getElementById("boleChat");
    if (!root) return;
    const fab = document.getElementById("boleFab");
    const tip = document.getElementById("boleTip");
    const panel = document.getElementById("bolePanel");
    const log = document.getElementById("boleLog");
    const chips = document.getElementById("boleChips");
    const form = document.getElementById("boleForm");
    const input = document.getElementById("boleInput");
    const KEY = "boleChat.v2";
    const START_CHIPS = ["¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "¿Qué ejidos cubren?", "¿Cómo reservo?"];

    /* Qué página está viendo la persona. Cada página puede definir window.BolePage = {id, snapshot()} con datos
       sin información personal (paso, ruta, fecha, método de pago, estado). Si no lo define, se deduce del tipo de página. */
    function pageNow() {
        const p = window.BolePage || {};
        const cls = document.body.classList;
        const id = p.id || (cls.contains("page-reserve") ? "reserve" : cls.contains("page-pay") ? "pay" : cls.contains("page-my-tickets") ? "tickets" : cls.contains("home-index") ? "home" : "");
        if (!id) return null;
        let extra = {};
        try { extra = (typeof p.snapshot === "function" ? p.snapshot() : p.info) || {}; } catch (e) { /* sin datos */ }
        return Object.assign({}, extra, {id, came: pageCame(id), topic: state.intent || ""});
    }
    /* Recorrido: la página anterior (distinta de la actual) se guarda para que Bole sepa de dónde viene la persona */
    function pageCame(id) {
        try {
            const t = JSON.parse(sessionStorage.getItem("boleTrail") || "[]");
            for (let i = t.length - 1; i >= 0; i--) if (t[i] !== id) return t[i];
        } catch (e) { /* nada */ }
        return "";
    }
    function trailPush(id) {
        try {
            const t = JSON.parse(sessionStorage.getItem("boleTrail") || "[]");
            if (t[t.length - 1] !== id) { t.push(id); sessionStorage.setItem("boleTrail", JSON.stringify(t.slice(-6))); }
        } catch (e) { /* nada */ }
    }
    const hasDraft = () => { try { return !!localStorage.getItem("reserve_form_draft_v1"); } catch (e) { return false; } };
    const STEP_TIPS = {1: "tu viaje", 2: "tus datos", 3: "el pago", 4: "confirmar"};
    // Saludo y sugerencias que van con lo que se ve; son preguntas que Bole ya sabe contestar
    function pageStart(page) {
        if (!page) return null;
        const came = page.came, topic = page.topic;
        const asked = {next: "el próximo horario", schedule: "los horarios", price: "los precios", fares: "las tarifas", child: "la tarifa de niños", package: "los paquetes", stops: "los ejidos", location: "dónde abordar", seats: "los lugares"}[topic];
        if (page.id === "reserve") {
            const n = Math.max(1, Math.min(4, Number(page.step) || 1));
            const chips = {
                1: ["¿Qué sigue?", "¿A qué hora sale el próximo?", "¿Cuánto cuesta?", "¿Qué ejidos cubren?"],
                2: ["¿Qué sigue?", "¿Cuánto cuesta?"],
                3: ["¿Qué sigue?", "¿Cómo puedo pagar?", "¿Puedo pagar en efectivo?"],
                4: ["¿Qué sigue?", "¿Puedo cambiar mi reserva?"],
            }[n];
            const canFill = !phoneForm();
            const fill = {label: "Llena mi reserva por mí", primary: true, onClick: () => startFlow("reserve")};
            if (n === 1 && came === "home" && asked) return {greet: `¡Qué bueno que ya vas a reservar! Hace un momento preguntabas por ${asked}.` + (canFill ? " Si quieres, lleno yo tu reserva." : " Elige tu ruta, día y hora; si tienes dudas, aquí estoy."), chips: canFill ? [fill].concat(chips.slice(0, 2)) : chips.slice(0, 3)};
            if (n === 1 && came === "pay") return {greet: "Estás armando otra reserva." + (canFill ? " Si quieres, la lleno yo paso a paso." : " Elige ruta, día y hora; si tienes dudas, pregúntame."), chips: canFill ? [fill].concat(chips.slice(0, 2)) : chips.slice(0, 3)};
            // Mensaje según el paso y según lo que ya hay en el formulario (ruta, fecha, hora, personas, pago)
            const city = (v) => String(v || "").replace(/^Ciudad /, "");
            const trip = page.from && page.to ? city(page.from) + " → " + city(page.to) : "";
            const day = /^\d{4}-\d{2}-\d{2}$/.test(page.date || "") ? new Date(page.date + "T12:00:00").toLocaleDateString("es-MX", {weekday: "long", day: "numeric", month: "long"}).replace(",", "") : "";
            const hm = /^(\d{2}):(\d{2})$/.exec(page.time || "");
            const hour = hm ? ((Number(hm[1]) % 12) || 12) + ":" + hm[2] + (Number(hm[1]) < 12 ? " a. m." : " p. m.") : "";
            const pax = (Number(page.adults) || 0) + (Number(page.kids) || 0);
            const payName = {ONLINE: "en línea con tarjeta", TRANSFERENCIA: "por transferencia", TAQUILLA: "en taquilla al abordar"}[page.pay] || "";
            // "hoy", "mañana" o "el jueves 24 de diciembre": así suena como se habla
            const isoOf = (d) => d.toLocaleDateString("sv-SE");
            const t0 = new Date(), t1 = new Date(Date.now() + 864e5);
            const dayRel = !day ? "" : page.date === isoOf(t0) ? "hoy" : page.date === isoOf(t1) ? "mañana" : "el " + day;
            const when = [dayRel, hour && "a las " + hour].filter(Boolean).join(" ");
            const have = trip && day && hour;   // el viaje ya está completo
            const later = {
                1: have
                    ? [`Tu viaje: ${trip}, ${when}. Si está bien, toca **Siguiente** para poner tus datos.`, `Tu salida: ${trip}, ${when}. ¿Todo bien? Toca **Siguiente** para continuar.`, `Ya elegiste ${trip} ${when}. Cuando quieras, toca **Siguiente**.`]
                    : trip && !hour
                        ? [`Ruta: ${trip}${dayRel ? ", " + dayRel : ""}. Solo falta elegir la hora; si quieres, te digo cuál sale primero.`, `Ya tienes la ruta (${trip}). Falta la hora de salida: ¿te muestro los horarios?`]
                        : ["¡Hola! Vamos a armar tu viaje. Elige la ruta, el día y la hora, o toca **Llena mi reserva por mí** y yo lo lleno.", "Elige la ruta, el día y la hora para empezar. Si tienes dudas de horarios o precios, pregúntame.", "Aquí empieza tu reserva. Si prefieres, toca **Llena mi reserva por mí** y yo la lleno por ti.", "Para reservar necesito ruta, día y hora. Puedes elegirlos aquí o tocar **Llena mi reserva por mí**."],
                2: [`Tu viaje ya está listo${trip ? " (" + trip + ")" : ""}. Ahora tus datos de contacto: nombre y teléfono.`, "Ahora tus datos de contacto: escribe tu nombre, como quieres que aparezca en el boleto, y un teléfono de 10 dígitos.", "Falta saber quién viaja: pon tu nombre y tu teléfono. Con ese teléfono consultas tu boleto después.", "Si prefieres, toca **Llena mi reserva por mí** y yo te los pregunto."],
                3: payName
                    ? [`Elegiste pagar ${payName}. Si prefieres otra forma, cámbiala aquí; si no, toca **Siguiente**.`, `Pago ${payName}: listo. ¿Seguimos o prefieres cambiarlo?`, pax ? `Son ${pax} ${pax === 1 ? "lugar" : "lugares"} y pagas ${payName}. Si está bien, toca **Siguiente**.` : `Pagarás ${payName}. Si está bien, toca **Siguiente**.`]
                    : ["Ya solo falta elegir cómo pagar: en línea, por transferencia o en taquilla al abordar. ¿Te explico cuál te conviene?", "Último dato: la forma de pago. Puedes pagar en taquilla, por transferencia o en línea con tarjeta.", pax ? `Son ${pax} ${pax === 1 ? "lugar" : "lugares"}. ¿Cómo prefieres pagar? Te explico las opciones si quieres.` : "¿Cómo prefieres pagar? Te explico las opciones si quieres."],
                4: [`Todo listo${trip ? ": " + trip + (when ? ", " + when : "") : ""}. Revisa el resumen y toca **Confirmar**.`, "Ya quedó todo. Revisa el resumen de la derecha y, si está bien, confirma tu reserva.", "Última revisión: ruta, día, hora y personas. Si todo es correcto, toca **Confirmar**."],
            }[n];
            const extra = {
                1: have
                    ? [`Todo listo con ${trip}, ${when}. Toca **Siguiente** y seguimos con tus datos.`, `${trip}, ${when}: así va tu viaje. Si no hay cambios, toca **Siguiente**.`, `Tu viaje ya está armado: ${trip}, ${when}. El siguiente paso son tus datos; toca **Siguiente**.`, `¿Es correcto? ${trip}, ${when}. Si sí, **Siguiente**; si no, cambia lo que necesites.`]
                    : trip && !hour
                        ? [`Tienes la ruta ${trip}. Elige una hora de salida y seguimos.`, `Ya casi: ${trip}${dayRel ? ", " + dayRel : ""}. Escoge el horario que te acomode.`, "Falta la hora. Si no sabes cuál te conviene, pregúntame «¿a qué hora sale el próximo?»."]
                        : ["Empieza eligiendo la ruta; después el día y la hora. Si tienes dudas, aquí estoy.", "Primero lo primero: ¿de dónde a dónde viajas? Elige la ruta y sigue con el día y la hora.", "Para apartar tu lugar necesito ruta, día y hora. Si no sabes por dónde empezar, pregúntame.", "Si me preguntas por un destino, te digo el horario y el precio; luego lo eliges aquí.", "Si quieres, yo la lleno: toca **Llena mi reserva por mí**."],
                2: ["Tu viaje ya quedó. Ahora, a nombre de quién va la reserva y un teléfono de 10 dígitos.", "Casi listo el viaje; ahora necesito tu nombre y tu teléfono para generar tu boleto.", "Escribe tu nombre y tu teléfono (10 dígitos). Con él encuentras tu boleto en Mis boletos.", "Para tu boleto me falta tu nombre y un teléfono. Si quieres, toca **Llena mi reserva por mí** y los escribo yo."],
                3: payName
                    ? [`Pagarás ${payName}. ¿Va bien? Si sí, toca **Siguiente**.`, `Forma de pago: ${payName}. Si quieres cambiarla, elige otra; si no, **Siguiente**.`, `Quedó el pago ${payName}. Toca **Siguiente** para revisar tu reserva.`]
                    : ["¿Cómo te queda mejor pagar? Hay tres formas: taquilla, transferencia o tarjeta en línea.", "Falta el método de pago. Si no estás seguro, pregúntame cuál te conviene.", "Elige cómo vas a pagar; después te muestro el resumen para confirmar."],
                4: ["Último paso: revisa que todo esté bien y toca **Confirmar** para apartar tu lugar.", `Así quedó tu reserva${trip ? ": " + trip + (when ? ", " + when : "") : ""}. Si todo está bien, confirma.`, "Ya casi: échale un ojo al resumen y confirma cuando estés listo.", "Nada más falta confirmar. Si algo no cuadra, regresa con **Anterior** y lo cambias."],
            }[n];
            later.push.apply(later, extra);
            // Sin llenado en celular: se quitan las variantes que lo ofrecen
            const offers = /Llena mi reserva|\b(yo la lleno|yo lo lleno|yo la llene|yo lo llene|la lleno|los escribo yo|me dictas|me los dictas|decírmelos)\b/;
            const texts = canFill ? later : later.filter((t) => !offers.test(t));
            // Ofrecer llenar solo sirve mientras falte lo principal del viaje o los datos; en el pago y al confirmar sería ruido
            const offer = canFill && (n === 1 && !have || n === 2);
            return {greet: pickFresh("reserve" + n + (have ? "h" : "") + (n === 3 && payName ? "p" : ""), texts).replace(/\.\./g, "."),
                chips: offer ? [fill].concat(chips.slice(0, 2)) : chips};
        }
        if (page.id === "pay") {
            const paid = page.status === "PAID";
            if (came === "reserve" && !paid) return {greet: "¡Listo, tu reserva quedó registrada! Solo falta el pago para apartar tu lugar. ¿Te explico cómo pagar?", chips: ["¿Cómo puedo pagar?", "¿Puedo pagar en efectivo?", "¿Qué sigue?"]};
            if (came === "reserve" && paid) return {greet: "¡Pago confirmado y boleto listo! ¿Te explico dónde abordar?", chips: ["¿Dónde me subo?", "¿Cómo uso mi boleto?"]};
            return {greet: paid ? pickFresh("payOk", ["¡Hola! Tu pago ya está confirmado. ¿Te ayudo con tu boleto?", "Todo en orden: tu pago está confirmado. ¿Te explico dónde abordar?", "¡Listo, ya quedó pagado! Si quieres, te digo cómo usar tu boleto."]) : pickFresh("payWait", ["¡Hola! Veo tu reserva. ¿Te ayudo con el pago o con tu boleto?", "Tu reserva está registrada y falta el pago. ¿Te cuento cómo pagar?", "Ya casi: solo falta el pago para apartar tu lugar. ¿Te ayudo?"]),
                chips: paid ? ["¿Qué sigue?", "¿Dónde me subo?"] : ["¿Qué sigue?", "¿Cómo puedo pagar?", "¿Puedo cambiar mi reserva?"]};
        }
        if (page.id === "home" && (came === "reserve" || came === "pay")) {
            if (came === "reserve" && hasDraft()) return {greet: "¡Volviste! Tu reserva quedó a medias, la retomas cuando quieras. ¿Te ayudo a terminarla?", chips: [{label: "Retomar mi reserva", primary: true, onClick: () => { location.href = "/reserve"; }}, "¿A qué hora sale el próximo?"]};
            return {greet: "¡Volviste al inicio! ¿Te ayudo con algo más?", chips: ["¿A qué hora sale el próximo?", "¿Cómo reservo?"]};
        }
        if (page.id === "home" && came === "tickets") return {greet: "¿Encontraste tu boleto? Si no, te ayudo a buscarlo.", chips: ["¿Cómo uso mi boleto?", "Hablar con una persona"]};
        if (page.id === "tickets" && came === "pay") return {greet: "Aquí ves todas tus reservas. ¿Buscas alguna en especial?", chips: ["¿Cómo uso mi boleto?", "¿Qué sigue?"]};
        if (page.id === "tickets") return {greet: pickFresh("tickets", ["¡Hola! ¿Te ayudo a encontrar tu boleto?", "Aquí están tus reservas. ¿Buscas alguna en especial?", "¿Necesitas tu boleto? Con tu teléfono o tu folio lo encuentras; si quieres, te guío."]), chips: ["¿Qué sigue?", "¿Cómo uso mi boleto?"]};
        return null;
    }
    function pageChanged(page) {
        let last = "";
        try { last = sessionStorage.getItem("bolePage") || ""; sessionStorage.setItem("bolePage", page ? page.id : ""); } catch (e) { /* nada */ }
        return !!page && last !== page.id;
    }

    // Guarda todo lo que se ve (texto, botones, pose), las sugerencias y el último tema para entender seguimientos
    let state = {history: [], chips: [], intent: "", dir: "", stop: "", seen: [], misses: 0, lang: "es", lastAt: 0};
    let busy = false;
    const queue = [];

    try {
        const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
        if (saved && Array.isArray(saved.history)) state = {history: saved.history, chips: saved.chips || [], intent: saved.intent || "", dir: saved.dir || "", stop: saved.stop || "", seen: Array.isArray(saved.seen) ? saved.seen : [], misses: Number(saved.misses) || 0, lang: saved.lang === "en" ? "en" : "es", lastAt: Number(saved.lastAt) || 0};
    } catch (e) { /* empieza de cero */ }
    const history = state.history;

    // Uso anónimo: un id al azar por visita (nunca se guarda lo que escribes)
    let sid = "";
    try {
        sid = sessionStorage.getItem("boleSid") || "";
        if (!sid) { sid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); sessionStorage.setItem("boleSid", sid); }
    } catch (e) { sid = Math.random().toString(36).slice(2, 12); }
    // Tras 30 minutos sin escribir, la conversación termina: la siguiente empieza de cero (id y contexto nuevos)
    const IDLE_MS = 30 * 60 * 1000;
    const flowActive = () => !!(window.BoleReserve && window.BoleReserve.active);
    const isStale = () => !!state.lastAt && Date.now() - state.lastAt > IDLE_MS && !flowActive();
    function newConversation() {
        sid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
        try { sessionStorage.setItem("boleSid", sid); } catch (e) { /* nada */ }
        Object.assign(state, {intent: "", dir: "", stop: "", seen: [], misses: 0, chips: []});
        const text = state.lang === "en" ? "New conversation" : "Nueva conversación";
        state.lang = "es";   // el idioma se vuelve a detectar con el siguiente mensaje
        history.push({divider: true, text});
        addDivider(text);
        save();
    }
    function touch() { state.lastAt = Date.now(); }

    function track(kind) {
        try {
            const body = JSON.stringify({kind, sid, lang: state.lang});
            if (navigator.sendBeacon) navigator.sendBeacon("/bole/event", new Blob([body], {type: "application/json"}));
            else fetch("/bole/event", {method: "POST", headers: {"Content-Type": "application/json"}, body, keepalive: true});
        } catch (e) { /* medir no debe estorbar */ }
    }

    function save() {
        if (history.length > 30) history.splice(0, history.length - 30);
        try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* sin almacenamiento */ }
    }

    /* Si la respuesta de Bole es más alta que el chat, se queda mostrando su inicio (donde se empieza a leer);
       si cabe, la conversación baja hasta el último mensaje. Lo que ocupa la zona de abajo (sugerencias, teclado)
       no la mueve de ahí. */
    let anchor = null;
    function scrollDown() {
        if (anchor && anchor.isConnected && anchor.offsetHeight > log.clientHeight - 24) {
            log.scrollTop += anchor.getBoundingClientRect().top - log.getBoundingClientRect().top - 10;
            return;
        }
        log.scrollTop = log.scrollHeight;
    }

    /* ---------- Formato de mensajes ----------
       **negrita**, "• " o "- " = lista, "1. " = pasos, "> " = nota. Las horas y los precios se resaltan solos.
       Todo se arma con elementos DOM (nunca innerHTML), así que el texto del servidor no puede inyectar HTML. */
    const TOKEN = /(\d{1,2}:\d{2} (?:[ap]\. m\.|[AP]M)|\$\d+(?:\.\d+)?|\b\d{3} \d{3} \d{4}\b)/;

    function inline(parent, text, plain) {
        text.split(/(\*\*[^*]+\*\*)/).forEach((part) => {
            if (!part) return;
            const bold = /^\*\*[^*]+\*\*$/.test(part);
            const host = bold ? parent.appendChild(document.createElement("strong")) : parent;
            (bold ? part.slice(2, -2) : part).split(TOKEN).forEach((piece, i) => {
                if (!piece) return;
                if (i % 2 === 1 && !plain && /^\d{3} \d{3} \d{4}$/.test(piece)) {
                    // Teléfono: se puede tocar para llamar
                    const tel = document.createElement("a");
                    tel.className = "bole-tel";
                    tel.href = "tel:+52" + piece.replace(/ /g, "");
                    tel.textContent = piece;
                    host.append(tel);
                } else if (i % 2 === 1 && !plain) {
                    const tag = document.createElement("span");
                    tag.className = piece.startsWith("$") ? "bole-price" : "bole-time";
                    tag.textContent = piece;
                    host.append(tag);
                } else {
                    host.append(piece);
                }
            });
        });
    }

    function format(container, text) {
        let list = null;
        let table = null;
        String(text || "").split("\n").forEach((raw) => {
            const line = raw.trim();
            if (!line) { list = null; table = null; return; }

            // Tabla: el primer renglón "| a | b" es el encabezado. En una celda, "~" = ya salió y "!" = la próxima.
            if (line.startsWith("|")) {
                list = null;
                const cells = line.replace(/^\|\s?/, "").split("|").map((c) => c.trim());
                if (!table) {
                    const wrap = document.createElement("div");
                    wrap.className = "bole-table-wrap";
                    const el = document.createElement("table");
                    el.className = "bole-table";
                    el.append(document.createElement("thead"), document.createElement("tbody"));
                    wrap.append(el);
                    container.append(wrap);
                    table = el;
                    const tr = table.tHead.appendChild(document.createElement("tr"));
                    cells.forEach((c) => { const th = tr.appendChild(document.createElement("th")); th.scope = "col"; th.textContent = c; });
                    return;
                }
                const tr = table.tBodies[0].appendChild(document.createElement("tr"));
                cells.forEach((c) => {
                    const td = tr.appendChild(document.createElement("td"));
                    const flag = c.charAt(0);
                    // Lugares disponibles: cada celda de cupo se dibuja como una etiqueta con un punto de estado
                    const raw = flag === "!" || flag === "~" ? c.slice(1) : c;
                    const seat = /^\d+ (lugares|seats)$/i.test(raw) ? "" :
                        /^(hay lugar|seats available|room)$/i.test(raw) ? "" :
                        /^(quedan|solo|only)\b/i.test(raw) ? "is-low" :
                        /^(lleno|full|no disponible|not available|closed)$/i.test(raw) ? "is-full" : null;
                    if (seat !== null && flag !== "~") {
                        const pill = td.appendChild(document.createElement("span"));
                        pill.className = ("bole-seat " + seat).trim();
                        pill.textContent = raw;
                        td.classList.add("is-seat-cell");
                        table.classList.add("is-seats");
                        table.parentNode.classList.add("is-seats");
                    } else if (flag === "~" || flag === "!") {
                        const mark = td.appendChild(document.createElement("span"));
                        mark.className = flag === "~" ? "is-past" : "is-next";
                        mark.textContent = c.slice(1);
                        if (flag === "~") mark.title = state.lang === "en" ? "Already left" : "Ya salió";
                    } else {
                        inline(td, c, true);
                    }
                });
                return;
            }
            table = null;

            const bullet = line.match(/^(?:•|-|\*)\s+(.*)$/);
            const step = line.match(/^\d+\.\s+(.*)$/);
            if (bullet || step) {
                const kind = step ? "OL" : "UL";
                if (!list || list.tagName !== kind) {
                    list = document.createElement(kind.toLowerCase());
                    list.className = step ? "bole-steps" : "bole-list";
                    container.append(list);
                }
                inline(list.appendChild(document.createElement("li")), (bullet || step)[1]);
                return;
            }
            list = null;

            // Varias horas seguidas ("6:30 a. m. · 9:00 a. m."): una fila de etiquetas
            if (/^(?:\d{1,2}:\d{2} (?:[ap]\. m\.|[AP]M))(?:\s*·\s*\d{1,2}:\d{2} (?:[ap]\. m\.|[AP]M))+$/.test(line)) {
                const row = document.createElement("div");
                row.className = "bole-times";
                line.split("·").forEach((t) => {
                    const chip = document.createElement("span");
                    chip.className = "bole-time";
                    chip.textContent = t.trim();
                    row.append(chip);
                });
                container.append(row);
                return;
            }

            const p = document.createElement("p");
            if (line.startsWith("> ")) {
                p.className = "bole-note";
                inline(p, line.slice(2));
            } else {
                // Un renglón solo en negrita es título; el primero del mensaje es el principal
                if (/^\*\*[^*]+\*\*$/.test(line)) p.className = container.children.length ? "bole-sub" : "bole-h";
                inline(p, line);
            }
            container.append(p);
        });
    }

    function avatarEl() {
        const img = document.createElement("img");
        img.className = "bole-msg-avatar";
        img.src = "/assets/bole/bole-avatar-96.webp";
        img.width = 30;
        img.height = 30;
        img.alt = "";
        return img;
    }

    // Tarjeta de mapa: solo acepta mapas de Google y enlaces de Google Maps o Waze
    const OK_EMBED = /^https:\/\/www\.google\.com\/maps\?/;
    const OK_LINK = /^https:\/\/(www\.google\.com\/maps\/|waze\.com\/ul\?)/;

    function mapCard(m) {
        const card = document.createElement("div");
        card.className = "bole-map";
        const title = document.createElement("strong");
        title.textContent = m.title || "Mapa";
        card.append(title);
        if (OK_EMBED.test(m.embed || "")) {
            const frame = document.createElement("iframe");
            frame.src = m.embed;
            frame.title = m.title || "Mapa";
            frame.loading = "lazy";
            frame.referrerPolicy = "no-referrer-when-downgrade";
            frame.allowFullscreen = true;
            card.append(frame);
        }
        const links = document.createElement("div");
        links.className = "bole-map-links";
        [[m.goLabel || "Cómo llegar", m.go], ["Maps", m.open], ["Waze", m.waze]].forEach(([label, href]) => {
            if (!OK_LINK.test(href || "")) return;
            const a = document.createElement("a");
            a.href = href;
            a.textContent = label;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            links.append(a);
        });
        card.append(links);
        return card;
    }

    function addDivider(text) {
        const row = document.createElement("div");
        row.className = "bole-divider";
        row.setAttribute("role", "separator");
        const label = document.createElement("span");
        label.textContent = text;
        row.append(label);
        log.append(row);
        scrollDown();
    }

    function addMessage(role, text, actions, maps) {
        const row = document.createElement("div");
        row.className = "bole-msg is-" + role;
        if (role === "bot") row.append(avatarEl());
        const bubble = document.createElement("div");
        bubble.className = "bole-bubble";
        if (role === "bot") format(bubble, text);
        else bubble.textContent = text;
        row.append(bubble);
        if (role === "bot" && actions && actions.length) {
            const wrap = document.createElement("div");
            wrap.className = "bole-actions";
            actions.forEach((a) => {
                if (a.flow) {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "is-flow";
                    if (window.Icons) btn.insertAdjacentHTML("afterbegin", window.Icons.svg("ticket", {size: 15}));
                    // "Reservar Victoria → Llera 6:30 a. m." se dibuja como mini boleto: hora grande y ruta abajo, para ir dos por fila
                    const trip = /^(?:Reservar|Reserve) (.+?) (\d{1,2}:\d{2} [ap]\. ?m\.)$/i.exec(a.label);
                    if (trip) {
                        btn.classList.add("is-ticket");
                        btn.setAttribute("aria-label", a.label);
                        const box = document.createElement("span");
                        const time = document.createElement("b");
                        time.textContent = trip[2];
                        const route = document.createElement("small");
                        route.textContent = trip[1];
                        box.append(time, route);
                        btn.append(box);
                    } else {
                        btn.append(document.createTextNode(a.label));
                    }
                    btn.addEventListener("click", () => startFlow(a.flow, a.prefill));
                    wrap.append(btn);
                    return;
                }
                const link = document.createElement("a");
                link.href = a.href;
                link.textContent = a.label;
                if (/^https?:/.test(a.href)) { link.target = "_blank"; link.rel = "noopener noreferrer"; }
                wrap.append(link);
            });
            row.append(wrap);
        }
        if (role === "bot" && maps && maps.length) maps.forEach((m) => row.append(mapCard(m)));
        log.append(row);
        anchor = role === "bot" ? row : null;
        scrollDown();
        return row;
    }

    /* Sugerencias discretas: las que ya se preguntaron no se repiten, salen menos a medida que avanza la conversación
       y, con la conversación avanzada, quedan plegadas detrás de un botón pequeño. Las opciones de un flujo (objetos con onClick) no se tocan. */
    const plain = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/ +/g, " ").trim();
    function smartList(list) {
        const items = list || [];
        if (!items.length || !items.every((i) => typeof i === "string")) return {items, folded: false};
        const asked = new Set(history.filter((m) => m.role === "user").map((m) => plain(m.text)));
        const fresh = items.filter((t) => !asked.has(plain(t)));
        const turns = asked.size;
        return {items: fresh.slice(0, turns >= 3 ? 2 : 3), folded: turns >= 2};
    }
    let chipsOpen = false;
    function showChips(list, max = 4, forceOpen = false) {
        chips.textContent = "";
        chips.classList.toggle("is-wrap", max > 4);
        if (max <= 4) {
            const smart = smartList(list);
            list = smart.items;
            if (!list.length) { chips.classList.remove("is-folded"); return; }
            if (smart.folded && !forceOpen && !chipsOpen) {
                chips.classList.add("is-folded");
                const more = document.createElement("button");
                more.type = "button";
                more.className = "is-more";
                more.textContent = "Sugerencias";
                more.addEventListener("click", () => { chipsOpen = true; showChips(list, max, true); });
                chips.append(more);
                return;
            }
        }
        chips.classList.remove("is-folded");   // sugerencias: una fila que se desliza; opciones de reserva: varias filas
        (list || []).slice(0, max).forEach((item) => {
            const b = document.createElement("button");
            b.type = "button";
            if (typeof item === "string") {
                b.textContent = item;
                b.addEventListener("click", () => send(item));
            } else {
                b.textContent = item.label;
                if (item.primary) b.className = "is-primary";
                if (item.subtle) b.className = "is-subtle";
                b.addEventListener("click", item.onClick);
            }
            chips.append(b);
        });
        // Las sugerencias le quitan alto a la conversación: vuelvo a bajar para no tapar el último mensaje
        scrollDown();
    }

    function typing(on) {
        root.classList.toggle("is-thinking", on);
        const old = log.querySelector(".bole-typing");
        if (old) old.remove();
        if (!on) return;
        const row = document.createElement("div");
        row.className = "bole-msg is-bot bole-typing";
        const typingLabel = state.lang === "en" ? "Bole is typing" : "Bole está escribiendo";
        row.setAttribute("aria-label", typingLabel);
        row.append(avatarEl());
        row.insertAdjacentHTML("beforeend", '<div class="bole-bubble"><i></i><i></i><i></i><span class="bole-typing-l"></span></div>');
        row.querySelector(".bole-typing-l").textContent = typingLabel;
        log.append(row);
        scrollDown();
    }

    // Cuánto "escribe" Bole antes de contestar: más si la respuesta es larga (como una persona), pero nunca estorba.
    const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const typingTime = (text) => (calm ? 200 : Math.max(750, Math.min(2200, 550 + String(text || "").length * 9)));
    const pause = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

    // Flujos guiados (public/js/bole-reserve.js): ellos reciben lo que se escribe mientras están activos
    let inputHandler = null;
    let inputMask = false;

    /* Modo "Llenado guiado": una barra bajo la cabecera deja claro que Bole está llenando la reserva, en qué paso va y cómo salir */
    const modeEl = document.getElementById("boleMode");
    const modeStep = document.getElementById("boleModeStep");
    function setMode(info) {
        root.classList.toggle("is-guided", !!info);
        modeEl.hidden = !info;
        modeStep.textContent = info && info.total > 1 && info.at ? "Paso " + info.at + " de " + info.total : "";
    }
    document.getElementById("boleModeExit").addEventListener("click", () => { if (window.BoleReserve && window.BoleReserve.cancel) window.BoleReserve.cancel(); });
    // Pregunta normal en medio del llenado: se contesta sin salir del flujo
    async function aside(text) {
        const prior = history.filter((m) => !m.divider).slice(-6).map((m) => ({role: m.role, text: m.text}));
        addMessage("user", text);
        history.push({role: "user", text});
        save();
        await reply(text, prior, true);
    }
    function captureInput(handler, opts = {}) {
        inputHandler = handler;
        inputMask = !!opts.mask;
        input.placeholder = handler ? (opts.placeholder || "Escribe tu respuesta…") : "Escribe tu pregunta…";
        input.inputMode = handler ? (opts.inputMode || "text") : "text";
        if (handler) input.focus({preventScroll: true});
    }

    // Habla Bole dentro de un flujo. flow:false marca un mensaje de cierre (ya no hay nada pendiente).
    async function say(text, opts = {}) {
        typing(true);
        await pause(opts.fast ? 250 : (calm ? 150 : Math.min(1300, 500 + String(text || "").length * 7)));
        typing(false);
        addMessage("bot", text, opts.actions, opts.maps).classList.add("is-fresh");
        history.push({
            role: "assistant", text, pose: opts.pose || "principal", flow: opts.flow !== false,
            actions: (opts.actions || []).filter((a) => a.href || a.flow),
            maps: opts.maps || [],
        });
        state.chips = [];
        save();
    }

    function userSays(text, mask) {
        touch();
        addMessage("user", text);
        history.push({role: "user", text: mask ? "(dato de contacto)" : text, flow: true});
        save();
    }

    /* En celular el chat ocupa toda la pantalla y taparía el formulario: ahí Bole no lo llena, solo resuelve dudas */
    const phoneForm = () => !!(window.BolePage && window.BolePage.fill) && window.matchMedia("(max-width: 760px)").matches;
    function startFlow(name, prefill) {
        if (name === "reserve" && phoneForm()) {
            addMessage("bot", "En el celular el formulario lo llenas tú desde la página. Yo me quedo aquí para resolver cualquier duda.");
            showChips(["¿Qué sigue?", "¿Cuánto cuesta?"]);
            return;
        }
        if (name === "reserve" && window.BoleReserve) window.BoleReserve.start(prefill || {});
    }

    const GO_RE = /^(siguiente|continuar|continua|avanzar|avanza|adelante|seguir|sigue)$/;
    const plainText = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/ +/g, " ").trim();
    const BACK_RE = /^(anterior|atras|regresar|regresa|volver|vuelve|paso anterior|ir atras|back)$/;
    async function send(text) {
        chipsOpen = false;
        const message = String(text || "").trim();
        if (inputHandler && message) {
            input.value = "";
            userSays(message, inputMask);
            inputHandler(message);
            return;
        }
        if (!message) return;
        input.value = "";
        showChips([]);
        if (isStale() && !queue.length && !busy) newConversation();
        touch();
        // En la reserva (escritorio), "anterior / atrás / volver" pulsa el botón Anterior de la página
        if (BACK_RE.test(plainText(message)) && window.BolePage && window.BolePage.prev && !phoneForm() && !busy) {
            addMessage("user", message);
            history.push({role: "user", text: message});
            save();
            busy = true;
            try {
                const r = await window.BolePage.prev();
                if (r.first) await say(pickFresh("backFirst", ["Estás en el primer paso, no hay uno anterior.", "Aquí es el inicio de la reserva; atrás ya no hay más pasos."]), {chips: ["¿Qué sigue?"]});
                else if (r.moved) { const tip = STEP_TIPS[r.step] || "el paso anterior"; await say(pickFresh("backMoved", [`Listo, regresamos al paso ${r.step} de 4: ${tip}. Lo que llenaste se conserva.`, `Volví a ${tip} (paso ${r.step} de 4). No se perdió nada.`, `Aquí estamos de nuevo en ${tip}. Cambia lo que necesites.`]), {chips: ["¿Qué sigue?"]}); }
                else await say("No pude regresar desde aquí. Toca **Anterior** en la página.", {chips: ["¿Qué sigue?"]});
            } finally { busy = false; }
            return;
        }
        // En la reserva (escritorio), "siguiente / continuar" pulsa el botón Siguiente de la página
        if (GO_RE.test(plainText(message)) && window.BolePage && window.BolePage.next && !phoneForm() && !busy) {
            addMessage("user", message);
            history.push({role: "user", text: message});
            save();
            busy = true;
            try {
                const r = await window.BolePage.next();
                if (r.last) await say(pickFresh("goLast", ["Ya estás en el último paso. Revisa el resumen y toca **Confirmar**.", "Este es el último paso: si todo está bien, confirma tu reserva.", "Ya no hay más pasos. Revisa el resumen y toca **Confirmar**."]), {chips: ["¿Puedo cambiar mi reserva?"]});
                else if (r.moved) { const tip = STEP_TIPS[r.step] || "el siguiente"; await say(pickFresh("goMoved", [`Listo, pasamos al paso ${r.step} de 4: ${tip}.`, `Va. Ahora toca ${tip} (paso ${r.step} de 4).`, `Avancé al paso ${r.step}: ${tip}.`, `Ya estamos en ${tip}, paso ${r.step} de 4.`]), {chips: ["¿Qué sigue?"]}); }
                else await say(pickFresh("goStuck", ["Todavía no puedo avanzar: falta algo en este paso. Revisa los campos marcados en la página.", "Aquí me quedé: la página pide un dato más. Mira los campos marcados.", "No me deja pasar todavía; falta completar algo en este paso."]), {chips: ["¿Qué sigue?", "No puedo avanzar"]});
            } finally { busy = false; }
            return;
        }
        // Como en un chat real: lo que escribes aparece al instante; si Bole sigue contestando, tu mensaje espera su turno
        addMessage("user", message);
        const prior = history.filter((m) => !m.divider).slice(-6).map((m) => ({role: m.role, text: m.text}));
        history.push({role: "user", text: message});
        save();
        queue.push({message, prior});
        if (!busy) drain();
    }

    // Contesta los mensajes en orden. Bole primero "lee" (breve pausa) y luego "escribe" según el largo de su respuesta.
    async function drain() {
        busy = true;
        while (queue.length) {
            const {message, prior} = queue.shift();
            await reply(message, prior);
            if (queue.length) await pause(calm ? 100 : 350 + Math.random() * 350);   // respira entre un mensaje y otro
        }
        busy = false;
        // En celular solo devolvemos el foco si el teclado ya estaba abierto (si no, saldría solo tras cada respuesta)
        if (!coarse || document.activeElement === input) input.focus({preventScroll: true});
    }

    async function reply(message, prior, aside) {
        await pause(calm ? 100 : 350 + Math.random() * 450);   // "leyendo"
        typing(true);
        const startedAt = Date.now();

        let data;
        try {
            const res = await fetch("/bole/chat", {
                method: "POST",
                headers: {"Content-Type": "application/json", Accept: "application/json"},
                body: JSON.stringify({message, history: prior, context: {intent: state.intent, dir: state.dir, stop: state.stop, seen: state.seen, misses: state.misses, lang: state.lang, sid, page: pageNow()}}),
            });
            data = await res.json();
        } catch (e) {
            data = {text: state.lang === "en" ? "I couldn't connect. Check your internet and try again." : "No pude conectarme. Revisa tu internet e intenta de nuevo.", pose: "error", actions: [], chips: []};
        }
        // Si el servidor dice que va muy rápido, no tiene caso seguir con lo que estaba en cola
        if (data.limited) queue.length = 0;
        state.lang = data.lang === "en" ? "en" : "es";

        // Una respuesta larga llega en varias burbujas, cada una con su "escribiendo"
        const parts = Array.isArray(data.parts) && data.parts.length ? data.parts : [data.text || "…"];
        const mapAt = Number.isInteger(data.mapIndex) ? data.mapIndex : parts.length - 1;
        for (let i = 0; i < parts.length; i++) {
            if (i === 0) await pause(typingTime(parts[0]) - (Date.now() - startedAt));
            else {
                typing(true);
                await pause(calm ? 150 : Math.min(1400, 450 + parts[i].length * 8));
            }
            typing(false);
            const last = i === parts.length - 1;
            const actions = last ? (aside ? (data.actions || []).filter((x) => !x.flow) : data.actions) : [];   // en el llenado guiado no se ofrece iniciar otra reserva
            const maps = i === mapAt ? data.maps : [];
            addMessage("bot", parts[i], actions, maps).classList.add("is-fresh");
            history.push({role: "assistant", text: parts[i], actions: actions || [], maps: maps || [], pose: data.pose || "principal"});
            if (!last) await pause(calm ? 80 : 180);
        }
        if (aside) { save(); return; }   // pregunta al margen durante el llenado guiado: el flujo conserva sus propias opciones
        state.intent = data.intent || "";
        state.dir = data.dir || "";
        state.stop = data.stop || "";
        state.misses = data.confused ? Math.min(state.misses + 1, 5) : 0;
        if (data.intent && data.intent !== "unknown") state.seen = state.seen.concat(data.intent).slice(-8);
        state.chips = data.chips || [];
        save();
        // Las sugerencias solo aparecen cuando ya no hay más mensajes por contestar
        if (!queue.length) showChips(data.chips);
    }

    // Saludo de apertura: cambia con la hora y alterna entre varios para no repetir el mismo cada vez que se abre el chat
    /* Elige una variante al azar sin repetir la última que salió con esa clave (se recuerda en este navegador) */
    function pickFresh(key, list) {
        let i = Math.floor(Math.random() * list.length);
        try {
            const last = Number(localStorage.getItem("boleV." + key));
            if (list.length > 1 && i === last) i = (i + 1) % list.length;
            localStorage.setItem("boleV." + key, String(i));
        } catch (e) { /* sin almacenamiento: queda el azar */ }
        return list[i];
    }
    const bodyHas = (c) => document.body.classList.contains(c);
    // Primera línea del saludo, según el momento: hora, día, temporada y si la persona ya había venido
    function openingHello() {
        const d = new Date(), h = d.getHours(), wd = d.getDay();
        const hello = h < 12 ? "¡Buenos días!" : (h < 19 ? "¡Buenas tardes!" : "¡Buenas noches!");
        let visits = 1;
        try { visits = (Number(localStorage.getItem("boleVisits")) || 0) + 1; localStorage.setItem("boleVisits", String(visits)); } catch (e) { /* nada */ }
        const moments = [];
        if (bodyHas("is-anio-nuevo")) moments.push("¡Próspero año nuevo!", "¡Feliz año nuevo!");
        else if (bodyHas("is-reyes")) moments.push("¡Feliz Día de Reyes!", "¡Ya llegan los Reyes Magos!");
        else if (bodyHas("is-san-valentin")) moments.push("¡Feliz San Valentín!", "¡Feliz día del amor y la amistad!");
        else if (bodyHas("is-navidad")) moments.push("¡Felices fiestas!", "¡Feliz Navidad!");
        if (wd === 5) moments.push("¡Feliz viernes!");
        if (wd === 0 || wd === 6) moments.push("¡Buen fin de semana!");
        if (wd === 1 && h < 12) moments.push("¡Buen inicio de semana!");
        if (h >= 22 || h < 5) moments.push("Se hizo tarde, pero aquí sigo.");
        if (visits > 3) moments.push("¡Qué gusto verte de nuevo!", "¡Otra vez por aquí! Qué bueno.");
        // Con algo especial del momento sale la mitad de las veces; si no, el saludo normal
        return moments.length && Math.random() < 0.55 ? pickFresh("moment", moments) : pickFresh("hello", [hello, hello, "¡Hola!", "¡Hola, qué gusto!", hello + " ¿Qué tal?"]);
    }
    function openingGreeting() {
        const hello = openingHello();
        return pickFresh("open", [
            `${hello} Soy **Bole**.
Te ayudo con horarios, tarifas, paradas y a reservar tu lugar.`,
            `${hello} Soy **Bole**, el asistente de Transporte Victoria.
¿Buscas horarios, precios o quieres reservar?`,
            `${hello} Qué bueno verte por aquí.
Soy **Bole**: pregúntame lo que quieras del viaje.`,
            `${hello} Soy **Bole**.
Dime a dónde vas y te digo a qué hora sale, cuánto cuesta y si hay lugar.`,
            `${hello} Soy **Bole**, tu guía de Victoria a Llera.
¿Qué necesitas saber de tu viaje?`,
            `${hello} Aquí **Bole**, para servirte.
Pregúntame por salidas, tarifas o cómo reservar.`,
            `${hello} Soy **Bole**.
¿Viajas hoy o quieres planear otro día? Te ayudo con las dos.`,
            `${hello} Soy **Bole**, el boleto que habla.
Horarios, precios, ejidos o tu reserva: dime y lo vemos.`,
            `${hello} Soy **Bole**.
Escríbeme como si le preguntaras a alguien del mostrador.`,
            `${hello} Soy **Bole**.
Si me dices tu destino, te armo el viaje: salida, precio y lugar.`,
        ]);
    }

    function open() {
        try { if (!sessionStorage.getItem("boleOpened")) { sessionStorage.setItem("boleOpened", "1"); track("open"); } } catch (e) { /* nada */ }
        root.dataset.open = "true";
        if (mobileMq.matches && !(history.state && history.state.bole)) {   // el botón atrás del teléfono cierra el chat, no la página
            try { window.history.pushState({bole: 1}, ""); } catch (e) { /* sin historial */ }
        }
        panel.classList.remove("is-closing");
        panel.hidden = false;
        fab.setAttribute("aria-expanded", "true");
        if (!log.children.length) {
            if (history.length) {
                history.forEach((m) => (m.divider ? addDivider(m.text) : addMessage(m.role === "user" ? "user" : "bot", m.text, m.actions, m.maps)));
                const stale = isStale();
                if (stale) { newConversation(); track("open"); }
                const last = history[history.length - 1];
                if (!stale && last && last.flow && !(window.BoleReserve && window.BoleReserve.active)) {
                    addMessage("bot", "Se interrumpió tu reserva. ¿La retomamos desde el inicio?");
                    showChips([{label: "Reservar con Bole", primary: true, onClick: () => startFlow("reserve")}, "¿Cuánto cuesta?"]);
                } else {
                    const here = pageNow(), start = pageStart(here);
                    if (start && pageChanged(here)) {
                        addMessage("bot", start.greet);
                        showChips(start.chips);
                    } else {
                        showChips(state.chips.length ? state.chips : (history.some((m) => m.role === "user") ? [] : (start ? start.chips : START_CHIPS)));
                    }
                }
            } else {
                const here = pageNow(), start = pageStart(here);
                pageChanged(here);
                const hi = addMessage("bot", start ? start.greet : openingGreeting());
                if (!start) hi.classList.add("is-greeting");   // el saludo en tarjeta es solo el de bienvenida; el de página va como burbuja normal
                showChips(start ? start.chips : START_CHIPS);
            }
        }
        // Lo que ya estaba al abrir aparece quieto: varias animaciones de entrada a la vez hacen que se vea temblar
        log.querySelectorAll(".bole-msg").forEach((m) => m.classList.add("is-restored"));
        applyFit();
        scrollDown();
        // En celular no abrimos el teclado solo: taparía la conversación antes de leer el saludo
        if (!coarse) setTimeout(() => input.focus({preventScroll: true}), 60);
    }

    /* Móvil (iPhone y Android). El chat ocupa la pantalla con CSS puro (inset + 100dvh), sin depender de JavaScript,
       así abrirlo no se mueve. Solo cuando sale el teclado el panel se ajusta al viewport visual para que el campo de
       escribir quede encima del teclado. Los cambios se agrupan en un solo cuadro de animación y se omiten si no varían,
       porque iOS dispara muchos eventos de resize/scroll mientras sube el teclado y reaccionar a cada uno hace temblar. */
    const mobileMq = window.matchMedia("(max-width: 575.98px)");
    const vv = window.visualViewport;
    const coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    let fitFrame = 0;
    let lockedAt = null;       // posición de la página mientras el chat está abierto (iOS no respeta overflow:hidden)
    let lastKey = "";

    function lockPage() {
        if (lockedAt !== null) return;
        lockedAt = window.scrollY || 0;
        const s = document.body.style;
        s.position = "fixed"; s.top = -lockedAt + "px"; s.left = "0"; s.right = "0"; s.width = "100%";
        document.documentElement.classList.add("bole-lock");
    }
    function unlockPage() {
        if (lockedAt === null) return;
        const y = lockedAt;
        lockedAt = null;
        const s = document.body.style;
        s.position = ""; s.top = ""; s.left = ""; s.right = ""; s.width = "";
        document.documentElement.classList.remove("bole-lock");
        window.scrollTo(0, y);
    }
    function applyFit() {
        fitFrame = 0;
        const active = root.dataset.open === "true" && mobileMq.matches;
        if (!active) {
            unlockPage();
            root.style.removeProperty("--bole-vh");
            root.style.removeProperty("--bole-vt");
            delete root.dataset.kb;
            lastKey = "";
            return;
        }
        lockPage();
        const kb = !!vv && document.activeElement === input && window.innerHeight - vv.height > 120;
        const height = kb ? Math.round(vv.height) : 0;
        const top = kb ? Math.max(0, Math.round(vv.offsetTop)) : 0;
        const key = kb + ":" + height + ":" + top;
        if (key === lastKey) return;
        const wasKb = lastKey.startsWith("true");
        lastKey = key;
        root.dataset.kb = kb ? "true" : "false";
        if (kb) {
            root.style.setProperty("--bole-vh", height + "px");
            root.style.setProperty("--bole-vt", top + "px");
        } else {
            root.style.removeProperty("--bole-vh");
            root.style.removeProperty("--bole-vt");
        }
        if (kb !== wasKb) scrollDown();   // al subir o bajar el teclado, la conversación se queda en el último mensaje
    }
    function fitViewport() {
        if (!fitFrame) fitFrame = requestAnimationFrame(applyFit);
    }
    function releaseViewport() { applyFit(); }

    if (vv) { vv.addEventListener("resize", fitViewport); vv.addEventListener("scroll", fitViewport); }
    window.addEventListener("orientationchange", () => setTimeout(fitViewport, 300));
    if (mobileMq.addEventListener) mobileMq.addEventListener("change", fitViewport);
    /* Autocompletado en vivo: con 3 o más letras, ocupa el lugar de las sugerencias con hasta 2 preguntas que Bole sabe
       contestar y que coinciden con lo escrito. Se calcula aquí, sin llamar al servidor. Al borrar o enviar, vuelven las de antes. */
    const KNOWN = [
        ["¿A qué hora sale el próximo?", "hora horario sale salida proximo cuando pasa camion"],
        ["Horarios de mañana", "horario manana salidas"],
        ["Ver todos los horarios", "horarios todos salidas tabla"],
        ["¿Cuánto cuesta?", "cuanto cuesta precio costo tarifa vale pasaje"],
        ["¿Cuánto paga un niño?", "nino ninos menor menores infantil hijo pequeno paga cuesta"],
        ["¿Cuánto cuesta un paquete?", "paquete paqueteria envio enviar caja mandar cuesta"],
        ["Ver tabla de tarifas por parada", "tarifas parada paradas tabla precios ejido"],
        ["¿Qué ejidos cubren?", "ejido ejidos cubren paradas pueblos rancho rutas"],
        ["¿Dónde abordo?", "donde abordo aborda subo punto salida ubicacion direccion mapa llego"],
        ["¿Cómo reservo?", "como reservo reservar reserva apartar boleto"],
        ["¿Cómo pago?", "como pago pagar pagos tarjeta efectivo transferencia taquilla"],
        ["¿Puedo pagar en efectivo?", "efectivo pagar cash dinero abordar taquilla"],
        ["Consultar mi boleto", "boleto consultar folio codigo mi reserva ticket"],
        ["¿Puedo cambiar mi reserva?", "cambiar cancelar reserva reembolso devolucion mover fecha"],
        ["¿Hay lugares disponibles?", "lugares lugar disponibles disponibilidad cupo asientos hay espacio"],
        ["¿Hay viajes especiales?", "viajes especiales evento fiesta feria"],
        ["Hablar con una persona", "persona humano whatsapp contacto telefono llamar ayuda"],
        ["¿En qué me puedes ayudar?", "ayuda ayudar puedes hacer que"],
    ];
    function liveMatches(text) {
        const words = plain(text).split(" ").filter((w) => w.length >= 2);
        if (!words.length) return [];
        const asked = new Set(history.filter((m) => m.role === "user").map((m) => plain(m.text)));
        return KNOWN.map(([q, keys]) => {
            const hay = plain(q + " " + keys).split(" ");
            const hits = words.filter((w) => hay.some((h) => h.startsWith(w)));
            return {q, score: hits.length === words.length ? hits.length * 2 + (plain(q).startsWith(words[0]) ? 1 : 0) : 0};
        }).filter((m) => m.score > 0 && !asked.has(plain(m.q))).sort((a, b) => b.score - a.score).slice(0, 2).map((m) => m.q);
    }
    let liveSaved = null;
    function endLive() {
        if (!liveSaved) return;
        chips.textContent = "";
        liveSaved.nodes.forEach((n) => chips.append(n));
        chips.className = liveSaved.cls;
        liveSaved = null;
    }
    input.addEventListener("input", () => {
        const typed = input.value.trim();
        const found = typed.length >= 3 ? liveMatches(typed) : [];
        if (!found.length) {
            endLive();
            chips.classList.toggle("is-typing", typed.length > 0);
            return;
        }
        if (!liveSaved) liveSaved = {nodes: Array.from(chips.childNodes), cls: chips.className};
        chips.textContent = "";
        chips.className = "bole-chips is-live";
        found.forEach((q) => {
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = q;
            b.addEventListener("click", () => { input.value = ""; liveSaved = null; send(q); });
            chips.append(b);
        });
    });
    form.addEventListener("submit", () => { liveSaved = null; chips.classList.remove("is-typing"); });
    input.addEventListener("focus", fitViewport);
    input.addEventListener("blur", () => setTimeout(fitViewport, 50));

    function close(fromBack) {
        if (fromBack !== true && window.history.state && window.history.state.bole) { window.history.back(); return; }   // la entrada de historial se quita y popstate vuelve aquí
        root.dataset.open = "false";
        input.blur();
        releaseViewport();
        fab.setAttribute("aria-expanded", "false");
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const finish = () => { panel.hidden = true; panel.classList.remove("is-closing"); };
        if (reduce || mobileMq.matches) finish();
        else {
            panel.classList.add("is-closing");
            panel.addEventListener("animationend", finish, {once: true});
        }
        if (!coarse) fab.focus({preventScroll: true});
    }

    window.BoleChat = {
        say, userSays, captureInput, track, setMode, aside,
        setChips: (list) => { state.chips = []; showChips(list, 16); },
        open: () => { if (panel.hidden) open(); },
        close: () => { if (!panel.hidden) close(); },
    };

    fab.addEventListener("click", () => (panel.hidden ? open() : close()));
    document.getElementById("boleClose").addEventListener("click", () => close());
    window.addEventListener("popstate", () => { if (!panel.hidden && !(window.history.state && window.history.state.bole)) close(true); });

    // Celular: deslizar la cabecera hacia abajo cierra el chat
    (function () {
        const head = panel.querySelector(".bole-head");
        let y0 = null;
        head.addEventListener("touchstart", (e) => { y0 = e.target.closest("button") ? null : e.touches[0].clientY; }, {passive: true});
        head.addEventListener("touchmove", (e) => {
            if (y0 === null || !mobileMq.matches) return;
            const dy = Math.max(0, e.touches[0].clientY - y0);
            panel.style.transform = "translateY(" + dy + "px)";
            panel.style.transition = "none";
        }, {passive: true});
        head.addEventListener("touchend", (e) => {
            if (y0 === null) return;
            const dy = e.changedTouches[0].clientY - y0;
            y0 = null;
            panel.style.transition = "";
            panel.style.transform = "";
            if (dy > 90) close();
        });
    })();

    // Enlaces a una pestaña de la portada ("/#horarios"): si ya estás en ella, cambia de pestaña sin recargar y cierra el chat en celular
    log.addEventListener("click", (e) => {
        const a = e.target.closest && e.target.closest("a[href^='/#']");
        if (!a || location.pathname !== "/") return;
        const id = a.getAttribute("href").slice(2);
        const target = document.getElementById(id);
        if (!target) return;
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("home:tab", {detail: id}));
        if (window.matchMedia("(max-width: 760px)").matches) close();
        target.scrollIntoView({block: "start", behavior: "smooth"});
    });

    // Conversación nueva: borra lo que se ve y vuelve al saludo (según la página)
    document.getElementById("boleReset").addEventListener("click", () => {
        if (busy || flowActive()) return;
        history.length = 0;
        queue.length = 0;
        anchor = null;
        Object.assign(state, {intent: "", dir: "", stop: "", seen: [], misses: 0, chips: [], lang: "es"});
        log.textContent = "";
        const start = pageStart(pageNow());
        const hi = addMessage("bot", start ? start.greet : openingGreeting());
        if (!start) hi.classList.add("is-greeting");
        showChips(start ? start.chips : START_CHIPS);
        save();
        track("reset");
    });

    // Botón para volver al último mensaje cuando se queda leyendo arriba
    const downBtn = document.getElementById("boleDown");
    log.addEventListener("scroll", () => { downBtn.hidden = log.scrollHeight - log.scrollTop - log.clientHeight < 24; }, {passive: true});
    downBtn.addEventListener("click", () => { anchor = null; log.scrollTo({top: log.scrollHeight, behavior: "smooth"}); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) close(); });
    form.addEventListener("submit", (e) => { e.preventDefault(); send(input.value); });

    // Cada ~14 s, con el chat cerrado, Bole saluda con un meneo
    setInterval(() => {
        if (!panel.hidden || document.hidden) return;
        fab.classList.remove("is-wave");
        void fab.offsetWidth;
        fab.classList.add("is-wave");
    }, 14000);
    fab.addEventListener("animationend", (e) => { if (e.animationName === "boleWave") fab.classList.remove("is-wave"); });

    // Etiqueta y aviso se quedan hasta que la persona abre el chat por primera vez
    const badge = document.getElementById("boleBadge");
    function dismissInvite() {
        tip.hidden = true;
        badge.hidden = true;
        try { sessionStorage.setItem("boleSeen", "1"); } catch (e) { /* nada */ }
    }
    let seen = false;
    try { seen = sessionStorage.getItem("boleSeen") === "1"; } catch (e) { /* nada */ }
    if (seen) { tip.hidden = true; badge.hidden = true; }
    fab.addEventListener("click", dismissInvite);

    // Recorrido: se anota la página actual para saber de dónde viene en la siguiente
    const here = pageNow();
    if (here) trailPush(here.id);
})();
