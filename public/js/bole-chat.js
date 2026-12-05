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

    function scrollDown() { log.scrollTop = log.scrollHeight; }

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
        scrollDown();
        return row;
    }

    function showChips(list, max = 4) {
        chips.textContent = "";
        chips.classList.toggle("is-wrap", max > 4);   // sugerencias: una fila que se desliza; opciones de reserva: varias filas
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

    function startFlow(name, prefill) {
        if (name === "reserve" && window.BoleReserve) window.BoleReserve.start(prefill || {});
    }

    async function send(text) {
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

    async function reply(message, prior) {
        await pause(calm ? 100 : 350 + Math.random() * 450);   // "leyendo"
        typing(true);
        const startedAt = Date.now();

        let data;
        try {
            const res = await fetch("/bole/chat", {
                method: "POST",
                headers: {"Content-Type": "application/json", Accept: "application/json"},
                body: JSON.stringify({message, history: prior, context: {intent: state.intent, dir: state.dir, stop: state.stop, seen: state.seen, misses: state.misses, lang: state.lang, sid}}),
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
            const actions = last ? data.actions : [];
            const maps = i === mapAt ? data.maps : [];
            addMessage("bot", parts[i], actions, maps).classList.add("is-fresh");
            history.push({role: "assistant", text: parts[i], actions: actions || [], maps: maps || [], pose: data.pose || "principal"});
            if (!last) await pause(calm ? 80 : 180);
        }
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
    function openingGreeting() {
        const h = new Date().getHours();
        const hello = h < 12 ? "¡Buenos días!" : (h < 19 ? "¡Buenas tardes!" : "¡Buenas noches!");
        const list = [
            `${hello} Soy **Bole**.\nTe ayudo con horarios, tarifas, paradas y a reservar tu lugar.`,
            `${hello} Soy **Bole**, el asistente de Transporte Victoria.\n¿Buscas horarios, precios o quieres reservar?`,
            `¡Hola! Qué bueno verte por aquí.\nSoy **Bole**: pregúntame lo que quieras del viaje.`,
            `${hello} Soy **Bole**.\nDime a dónde vas y te digo a qué hora sale, cuánto cuesta y si hay lugar.`,
        ];
        let i = Math.floor(Math.random() * list.length);
        try {
            const last = Number(localStorage.getItem("boleGreet"));
            if (i === last) i = (i + 1) % list.length;      // nunca el mismo dos veces seguidas
            localStorage.setItem("boleGreet", String(i));
        } catch (e) { /* sin almacenamiento: queda el azar */ }
        return list[i];
    }

    function open() {
        try { if (!sessionStorage.getItem("boleOpened")) { sessionStorage.setItem("boleOpened", "1"); track("open"); } } catch (e) { /* nada */ }
        root.dataset.open = "true";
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
                    showChips(state.chips.length ? state.chips : START_CHIPS);
                }
            } else {
                addMessage("bot", openingGreeting()).classList.add("is-greeting");
                showChips(START_CHIPS);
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
    input.addEventListener("focus", fitViewport);
    input.addEventListener("blur", () => setTimeout(fitViewport, 50));

    function close() {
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
        say, userSays, captureInput, track,
        setChips: (list) => { state.chips = []; showChips(list, 16); },
        open: () => { if (panel.hidden) open(); },
    };

    fab.addEventListener("click", () => (panel.hidden ? open() : close()));
    document.getElementById("boleClose").addEventListener("click", close);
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
})();
