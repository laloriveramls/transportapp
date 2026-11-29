/* Mis boletos: reservas y boletos guardados en este dispositivo (sin cuenta). */
(function () {
    "use strict";

    var KEY = "savedTickets";
    var MAX = 12;
    var RES_KEY = "savedReservations";
    var CODE_RE = /^[0-9A-Z_-]{6,16}$/;
    var TOKEN_RE = /^[0-9A-Za-z_-]{16,64}$/;

    function readList(key, re) {
        try {
            var list = JSON.parse(localStorage.getItem(key) || "[]");
            return Array.isArray(list) ? list.filter(function (c) { return re.test(c); }) : [];
        } catch (e) { return []; }
    }
    function writeList(key, list) {
        try { localStorage.setItem(key, JSON.stringify(list.slice(0, MAX))); } catch (e) { /* sin almacenamiento */ }
    }
    function addTo(key, re, value) {
        if (!re.test(value)) return;
        writeList(key, [value].concat(readList(key, re).filter(function (c) { return c !== value; })));
    }
    function read() { return readList(KEY, CODE_RE); }
    function write(list) { writeList(KEY, list); }
    function readReservations() { return readList(RES_KEY, TOKEN_RE); }
    function writeReservations(list) { writeList(RES_KEY, list); }

    // Lo usan la página del boleto y las de pago para guardar en este dispositivo.
    window.TicketStore = {
        add: function (code) {
            addTo(KEY, CODE_RE, String(code || "").toUpperCase());
        },
        addReservation: function (token) {
            addTo(RES_KEY, TOKEN_RE, String(token || ""));
        }
    };

    var box = document.getElementById("mtSaved");
    var forget = document.getElementById("mtForget");
    if (!box) return;

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }

    var layout = document.getElementById("mtLayout");
    var count = document.getElementById("mtCount");

    function empty(msg) {
        box.textContent = "";
        // Sin viajes guardados, en celular la búsqueda va primero
        if (layout) layout.classList.add("is-empty");
        if (count) count.hidden = true;
        var wrap = el("div", "mt-empty-box");
        var ico = el("span", "mt-empty-ico");
        ico.innerHTML = window.Icons ? window.Icons.svg("ticket", { size: 22 }) : "";
        wrap.appendChild(ico);
        wrap.appendChild(el("p", "mt-empty", msg));
        var cta = el("a", "btn btn-wine btn-xs", "Reservar un viaje");
        cta.href = "/reserve";
        wrap.appendChild(cta);
        box.appendChild(wrap);
        if (forget) forget.hidden = true;
    }

    function icon(name) {
        return window.Icons ? window.Icons.svg(name, { size: 15 }) : "";
    }

    // "Hoy", "Mañana", "En 5 días" o "Ayer", según el día del viaje (hora de Monterrey)
    function dayTag(dateISO) {
        var now = new Date().toLocaleDateString("en-CA", { timeZone: "America/Monterrey" });
        function diff(a, b) {
            var x = a.split("-").map(Number), y = b.split("-").map(Number);
            return Math.round((Date.UTC(x[0], x[1] - 1, x[2]) - Date.UTC(y[0], y[1] - 1, y[2])) / 86400000);
        }
        var d = diff(dateISO, now);
        if (d === 0) return "Hoy";
        if (d === 1) return "Mañana";
        if (d > 1 && d <= 30) return "En " + d + " días";
        if (d === -1) return "Ayer";
        return "";
    }

    var MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

    function row(t, isNext) {
        var a = el("article", "mt-row" + (t.upcoming ? "" : " is-past") + (isNext ? " is-next" : ""));
        var parts = String(t.date).split("-");
        var date = el("div", "mt-date");
        date.appendChild(el("b", "", String(Number(parts[2]))));
        date.appendChild(el("span", "", MONTHS[Number(parts[1]) - 1] || ""));
        // El año solo se muestra cuando no es el actual
        if (parts[0] !== new Date().toLocaleDateString("en-CA", { timeZone: "America/Monterrey" }).slice(0, 4)) {
            date.appendChild(el("small", "", parts[0]));
        }
        a.appendChild(date);

        var main = el("div", "mt-row-main");
        var tags = el("div", "mt-row-tags");
        var tag = dayTag(t.date);
        if (tag) tags.appendChild(el("span", "mt-tag" + (t.upcoming ? " is-soon" : ""), tag));
        tags.appendChild(el("span", "pill " + (t.statusClass || ""), t.status));
        main.appendChild(tags);
        main.appendChild(el("strong", "", t.route));
        var meta = t.timeLabel + " · " + t.kind +
            (t.kind === "Pasaje" && t.seats ? " (" + t.seats + (t.seats === 1 ? " lugar)" : " lugares)") : "");
        main.appendChild(el("span", "mt-row-meta", meta));
        a.appendChild(main);

        var actions = el("div", "mt-row-actions");
        var see = el("a", "mt-btn" + (t.upcoming ? " is-primary" : ""));
        see.href = t.url;
        see.innerHTML = icon(t.hasTicket ? "ticket" : "receipt");
        see.appendChild(el("span", "", t.hasTicket ? "Ver boleto" : "Ver reserva"));
        var again = el("a", "mt-btn");
        again.href = t.rebook;
        again.innerHTML = icon("repeat");
        again.appendChild(el("span", "", "Reservar de nuevo"));
        actions.appendChild(see);
        actions.appendChild(again);
        a.appendChild(actions);
        return a;
    }

    var codes = read();
    var reservations = readReservations();
    if (!codes.length && !reservations.length) {
        empty("Aún no hay viajes guardados. Cuando reserves o abras un boleto, aparecerá aquí.");
        return;
    }

    fetch("/mis-boletos/guardados", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ codes: codes, reservations: reservations })
    }).then(function (r) { return r.json(); }).then(function (data) {
        if (!data || !data.ok) { empty("No pudimos cargar tus boletos. Intenta de nuevo."); return; }
        if (data.missing && data.missing.length) {
            write(read().filter(function (c) { return data.missing.indexOf(c) === -1; }));
        }
        if (data.missingReservations && data.missingReservations.length) {
            writeReservations(readReservations().filter(function (t) { return data.missingReservations.indexOf(t) === -1; }));
        }
        if (!data.items.length) { empty("Aún no hay boletos guardados."); return; }
        box.textContent = "";
        var up = data.items.filter(function (t) { return t.upcoming; });
        var past = data.items.filter(function (t) { return !t.upcoming; });
        if (up.length) {
            box.appendChild(el("h3", "mt-group", "Próximos viajes"));
            up.slice().reverse().forEach(function (t, i) { box.appendChild(row(t, i === 0)); });
        }
        if (past.length) {
            box.appendChild(el("h3", "mt-group", "Viajes anteriores"));
            past.forEach(function (t) { box.appendChild(row(t, false)); });
        }
        if (forget) forget.hidden = false;
        if (count) { count.textContent = String(data.items.length); count.hidden = false; }
    }).catch(function () { empty("No pudimos cargar tus boletos. Revisa tu conexión."); });

    // Borrar pide un segundo toque: así no se pierden los viajes por accidente
    if (forget) {
        var forgetLabel = forget.querySelector("span");
        var forgetText = forgetLabel ? forgetLabel.textContent : "";
        var confirmTimer = null;
        var resetForget = function () {
            window.clearTimeout(confirmTimer);
            confirmTimer = null;
            forget.classList.remove("is-confirm");
            if (forgetLabel) forgetLabel.textContent = forgetText;
        };
        forget.addEventListener("click", function () {
            if (!confirmTimer) {
                forget.classList.add("is-confirm");
                if (forgetLabel) forgetLabel.textContent = "Toca otra vez para quitar todo";
                confirmTimer = window.setTimeout(resetForget, 4000);
                return;
            }
            resetForget();
            write([]);
            writeReservations([]);
            empty("Se quitaron los viajes de este dispositivo.");
        });
    }
})();

/* Formulario de búsqueda: limpia el código, da formato al teléfono y evita envíos dobles. */
(function () {
    "use strict";

    var form = document.querySelector("form.mt-form");
    if (!form) return;
    var code = document.getElementById("mtCode");
    var phone = document.getElementById("mtPhone");
    var hint = document.getElementById("mtCodeHint");
    var hintDefault = hint ? hint.textContent : "";

    function cleanCode(raw) {
        var text = String(raw || "");
        var m = text.match(/\/ticket\/([0-9A-Za-z_-]+)/); // enlace pegado completo
        if (m) text = m[1];
        return text.toUpperCase().replace(/[^0-9A-Z_-]/g, "");
    }

    function formatPhone(raw) {
        var d = String(raw || "").replace(/\D/g, "");
        if (d.length > 10) d = d.slice(-10);
        return d.replace(/^(\d{3})(\d{0,3})(\d{0,4}).*$/, function (_, a, b, c) {
            return [a, b, c].filter(Boolean).join(" ");
        });
    }

    function mark(name, ok) {
        var w = document.querySelector('[data-wrap="' + name + '"]');
        if (w) w.classList.toggle("is-valid", !!ok);
    }
    function checkCode() { var n = cleanCode(code.value).length; mark("code", n >= 8 && n <= 12); }
    function checkPhone() { mark("phone", phone.value.replace(/\D/g, "").length === 10); }

    if (code) {
        code.addEventListener("input", function () {
            checkCode();
            var cleaned = cleanCode(code.value);
            if (cleaned !== code.value.toUpperCase()) code.value = cleaned;
            else code.value = code.value.toUpperCase();
            if (hint) {
                var n = cleaned.length;
                hint.textContent = n && (n < 8 || n > 12) ? "Llevas " + n + " caracteres. Los códigos tienen de 8 a 12." : hintDefault;
            }
        });
        // Si lo pegan, también limpio de inmediato
        code.addEventListener("paste", function () { setTimeout(function () { code.value = cleanCode(code.value); checkCode(); }, 0); });
        checkCode();
    }

    if (phone) {
        phone.addEventListener("input", function () { phone.value = formatPhone(phone.value); checkPhone(); });
        phone.value = formatPhone(phone.value);
        checkPhone();
    }

    form.addEventListener("submit", function () {
        var btn = form.querySelector(".mt-submit");
        if (btn) { btn.disabled = true; btn.setAttribute("aria-busy", "true"); }
    });
})();

/* Si la búsqueda falló, dejo el formulario a la vista y listo para corregir. */
(function () {
    "use strict";
    var err = document.getElementById("mtError");
    if (!err) return;
    err.scrollIntoView({ block: "center" });
    var code = document.getElementById("mtCode");
    if (code) code.focus({ preventScroll: true });
})();
