(() => {
    "use strict";

    // Tema que Bole entendió, en palabras de quien administra
    const TOPICS = {
        greet: "Saludo", about: "Quién es Bole", help: "Ayuda", next: "Próxima salida", schedule: "Horarios",
        price: "Tarifas", fares: "Tabla de tarifas", child: "Tarifa de niños", package: "Paquetería", stops: "Paradas",
        location: "Puntos de salida", reserve: "Reservar", pay: "Formas de pago", points: "Puntos y cuenta",
        tickets: "Consultar boleto", cancel: "Cambios y cancelaciones", special: "Viajes especiales", contact: "Contacto",
        thanks: "Agradecimiento", bye: "Despedida", weather: "Clima", seats: "Lugares disponibles",
        ack: "Acuse (ok, vale)", laugh: "Risas", kind: "Cumplido", calm: "Mensaje molesto", complaint: "Queja", guard: "Intento de manipular a Bole",
        offtopic: "Tema ajeno al servicio", garble: "Mensaje sin sentido", toolong: "Mensaje muy largo", kb: "Una respuesta que le enseñaste", ai: "Respuesta con IA",
    };

    const STOP_WORDS = new Set("para como cual cuales cuanto cuanta cuantos donde cuando quien puedo pueden puede tienen tiene hacen hacer ustedes ustedes esta este esto estan hay del las los una uno unos unas por que con sin mas muy pero sobre desde hasta entre tengo quiero necesito saber".split(" "));

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

    const plain = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

    /* ---------- Aviso breve ---------- */
    const toast = $("#boleToast");
    let toastTimer = 0;
    function say(message) {
        if (!toast) return;
        toast.textContent = message;
        toast.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
    }

    /* ---------- Buscar en la lista ---------- */
    const filter = $("#boleFilter");
    const rows = $$("#boleTable tbody tr[data-q]");
    const none = $("#boleTable .bole-none");
    if (filter && rows.length) {
        filter.addEventListener("input", () => {
            const q = plain(filter.value).trim();
            let shown = 0;
            rows.forEach((tr) => {
                const hit = !q || plain(tr.dataset.q).includes(q);
                tr.hidden = !hit;
                if (hit) shown++;
            });
            if (none) none.hidden = shown !== 0;
        });
    }

    /* ---------- Confirmar antes de borrar ---------- */
    $$("form[data-confirm]").forEach((form) => {
        form.addEventListener("submit", (e) => {
            if (!window.confirm(form.dataset.confirm)) e.preventDefault();
        });
    });

    /* ---------- Enseñar (ventana con formulario) ---------- */
    const dialog = $("#boleDialog");
    const answer = $("#boleAnswer");
    const count = $("#boleCount");

    function suggestWords(question) {
        const words = [];
        plain(question).replace(/[^a-z0-9ñ\s]/g, " ").split(/\s+/).forEach((w) => {
            if (w.length >= 4 && !STOP_WORDS.has(w) && !words.includes(w)) words.push(w);
        });
        return words.slice(0, 4).join(", ");
    }

    function openTeach({question = "", questionId = "", entry = null} = {}) {
        if (!dialog) return;
        $("#boleDialogT").textContent = entry ? "Editar respuesta" : "Enseñarle a Bole";
        const q = $("#boleDialogQ");
        q.hidden = !question;
        q.textContent = question ? "Pregunta de la gente: " + question : "";
        $("#boleQid").value = questionId;
        $("#boleEid").value = entry ? entry.id : "";
        answer.value = entry ? entry.answer : "";
        $("#boleKeywords").value = entry ? entry.keywords : suggestWords(question);
        $("#boleRequire").value = entry ? entry.require : "";
        $("#bolePose").value = entry ? entry.pose : "ayuda";
        $(".bole-adv", dialog).open = !!(entry && entry.require);
        count.textContent = String(answer.value.length);
        if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
        answer.focus();
    }

    if (answer) answer.addEventListener("input", () => { count.textContent = String(answer.value.length); });
    const cancel = $("#boleCancel");
    if (cancel) cancel.addEventListener("click", () => dialog.close());
    if (dialog) {
        // Cerrar al tocar fuera de la ventana
        dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
    }

    /* ---------- Probar a Bole ---------- */
    const form = $("#boleTestForm");
    const input = $("#boleTestInput");
    const out = $("#boleTestOut");
    const state = $("#boleTestState");
    const text = $("#boleTestText");
    const chips = $("#boleTestChips");
    let busy = false;

    async function test(question) {
        const message = String(question || "").trim();
        if (!message || busy) return;
        busy = true;
        out.hidden = false;
        out.dataset.state = "wait";
        state.textContent = "Pensando…";
        text.textContent = "";
        chips.textContent = "";
        try {
            const res = await fetch("/bole/chat", {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({message, test: true}),
            });
            const data = await res.json();
            const understood = res.ok && data.intent && data.intent !== "unknown";
            out.dataset.state = understood ? "ok" : "no";
            state.textContent = understood
                ? "Entendió: " + (TOPICS[data.intent] || data.intent)
                : "No lo entendió: aún no tiene respuesta";
            // Es una prueba: no se anota nada, así que se quita esa frase de la respuesta de Bole
            text.textContent = String(data.text || "")
                .replace(/\*\*/g, "")
                .replace(/^> /gm, "")
                .replace(" Ya anoté tu pregunta para aprenderlo.", "");
            (data.chips || []).forEach((label) => {
                const span = document.createElement("span");
                span.className = "bole-tag";
                span.textContent = label;
                chips.append(span);
            });
        } catch (e) {
            out.dataset.state = "no";
            state.textContent = "No pude conectar con Bole";
            text.textContent = "";
        } finally {
            busy = false;
        }
    }

    if (form) {
        form.addEventListener("submit", (e) => {
            e.preventDefault();
            test(input.value);
        });
    }

    /* ---------- Botones de cada pregunta ---------- */
    document.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-act]");
        if (!btn) return;
        const q = btn.dataset.q || "";
        if (btn.dataset.act === "teach") openTeach({question: q, questionId: btn.dataset.qid || ""});
        if (btn.dataset.act === "edit") {
            try { openTeach({entry: JSON.parse(btn.dataset.entry)}); } catch (err) { say("No pude abrir la respuesta."); }
        }
        if (btn.dataset.act === "test" && input) {
            input.value = q;
            test(q);
            if (window.matchMedia("(max-width: 991px)").matches) form.scrollIntoView({behavior: "smooth", block: "center"});
        }
    });
})();
