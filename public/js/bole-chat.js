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
    let state = {history: [], chips: [], intent: "", dir: "", stop: "", seen: [], misses: 0};
    let busy = false;

    try {
        const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
        if (saved && Array.isArray(saved.history)) state = {history: saved.history, chips: saved.chips || [], intent: saved.intent || "", dir: saved.dir || "", stop: saved.stop || "", seen: Array.isArray(saved.seen) ? saved.seen : [], misses: Number(saved.misses) || 0};
    } catch (e) { /* empieza de cero */ }
    const history = state.history;

    function save() {
        if (history.length > 30) history.splice(0, history.length - 30);
        try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* sin almacenamiento */ }
    }

    function scrollDown() { log.scrollTop = log.scrollHeight; }

    /* ---------- Formato de mensajes ----------
       **negrita**, "• " o "- " = lista, "1. " = pasos, "> " = nota. Las horas y los precios se resaltan solos.
       Todo se arma con elementos DOM (nunca innerHTML), así que el texto del servidor no puede inyectar HTML. */
    const TOKEN = /(\d{1,2}:\d{2} [ap]\. m\.|\$\d+(?:\.\d+)?|\b\d{3} \d{3} \d{4}\b)/;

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
                    if (flag === "~" || flag === "!") {
                        const mark = td.appendChild(document.createElement("span"));
                        mark.className = flag === "~" ? "is-past" : "is-next";
                        mark.textContent = c.slice(1);
                        if (flag === "~") mark.title = "Ya salió";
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
            if (/^(?:\d{1,2}:\d{2} [ap]\. m\.)(?:\s*·\s*\d{1,2}:\d{2} [ap]\. m\.)+$/.test(line)) {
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
        [["Cómo llegar", m.go], ["Maps", m.open], ["Waze", m.waze]].forEach(([label, href]) => {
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
                    btn.textContent = a.label;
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
        row.setAttribute("aria-label", "Bole está escribiendo");
        row.append(avatarEl());
        row.insertAdjacentHTML("beforeend", '<div class="bole-bubble"><i></i><i></i><i></i><span class="bole-typing-l">Bole está escribiendo</span></div>');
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
        if (!message || busy) return;
        busy = true;
        input.value = "";
        showChips([]);
        addMessage("user", message);
        const prior = history.slice(-6).map((m) => ({role: m.role, text: m.text}));
        history.push({role: "user", text: message});
        typing(true);
        const startedAt = Date.now();

        let data;
        try {
            const res = await fetch("/bole/chat", {
                method: "POST",
                headers: {"Content-Type": "application/json", Accept: "application/json"},
                body: JSON.stringify({message, history: prior, context: {intent: state.intent, dir: state.dir, stop: state.stop, seen: state.seen, misses: state.misses}}),
            });
            data = await res.json();
        } catch (e) {
            data = {text: "No pude conectarme. Revisa tu internet e intenta de nuevo.", pose: "error", actions: [], chips: []};
        }
        // Bole "escribe" un momento, según el largo de su respuesta
        await pause(typingTime(data.text) - (Date.now() - startedAt));
        typing(false);
        addMessage("bot", data.text || "…", data.actions, data.maps).classList.add("is-fresh");
        history.push({role: "assistant", text: data.text || "", actions: data.actions || [], maps: data.maps || [], pose: data.pose || "principal"});
        state.intent = data.intent || "";
        state.dir = data.dir || "";
        state.stop = data.stop || "";
        state.misses = data.confused ? Math.min(state.misses + 1, 5) : 0;
        if (data.intent && data.intent !== "unknown") state.seen = state.seen.concat(data.intent).slice(-8);
        state.chips = data.chips || [];
        save();
        showChips(data.chips);
        busy = false;
        input.focus();
    }

    function open() {
        root.dataset.open = "true";
        panel.classList.remove("is-closing");
        panel.hidden = false;
        fab.setAttribute("aria-expanded", "true");
        if (!log.children.length) {
            if (history.length) {
                history.forEach((m) => addMessage(m.role === "user" ? "user" : "bot", m.text, m.actions, m.maps));
                const last = history[history.length - 1];
                if (last && last.flow && !(window.BoleReserve && window.BoleReserve.active)) {
                    addMessage("bot", "Se interrumpió tu reserva. ¿La retomamos desde el inicio?");
                    showChips([{label: "Reservar con Bole", primary: true, onClick: () => startFlow("reserve")}, "¿Cuánto cuesta?"]);
                } else {
                    showChips(state.chips.length ? state.chips : START_CHIPS);
                }
            } else {
                addMessage("bot", "¡Hola! Soy **Bole**.\nTe ayudo con horarios, tarifas, paradas y a reservar tu lugar.");
                showChips(START_CHIPS);
            }
        }
        scrollDown();
        setTimeout(() => input.focus({preventScroll: true}), 60);
    }

    function close() {
        root.dataset.open = "false";
        fab.setAttribute("aria-expanded", "false");
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const finish = () => { panel.hidden = true; panel.classList.remove("is-closing"); };
        if (reduce) finish();
        else {
            panel.classList.add("is-closing");
            panel.addEventListener("animationend", finish, {once: true});
        }
        fab.focus({preventScroll: true});
    }

    window.BoleChat = {
        say, userSays, captureInput,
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
