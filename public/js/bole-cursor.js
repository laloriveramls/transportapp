/* Cursor de Bole: cuando Bole llena el formulario de /reserve, un cursor recorre los campos, hace clic y escribe,
   para que se vea que Bole está interactuando con la página y no solo cambian los pasos.
   API: BoleCursor.visit(el, {click}) · BoleCursor.type(el, texto) · BoleCursor.pick(el, valor) · BoleCursor.done() */
(function () {
    "use strict";
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const wait = (ms) => new Promise((r) => setTimeout(r, reduce ? Math.min(ms, 60) : ms));
    let node = null, ring = null, hideTimer = null, x = null, y = null;
    let lastTarget = null;
    let yielded = false;   // la persona tocó el formulario mientras Bole lo llenaba: Bole se aparta y termina sin animar

    function peek(on) { const c = document.getElementById("boleChat"); if (c) c.classList.toggle("is-peek", !!on); }
    function build() {
        if (node) return;
        node = document.createElement("div");
        node.className = "bole-cursor";
        node.setAttribute("aria-hidden", "true");
        node.innerHTML = (window.Icons ? window.Icons.svg("mouse-pointer-2", {size: 26}) : "") + '<span class="bole-cursor-tag">Bole</span><i class="bole-cursor-ripple"></i>';
        document.body.append(node);
        ring = document.createElement("div");
        ring.className = "bole-cursor-ring";
        ring.setAttribute("aria-hidden", "true");
        document.body.append(ring);
    }
    // Si el campo real está oculto (por ejemplo un select que se maneja con botones), se usa el elemento visible más cercano
    function visible(el) {
        for (let e = el; e && e !== document.body; e = e.parentElement) {
            const r = e.getBoundingClientRect();
            if (r.width > 4 && r.height > 4 && getComputedStyle(e).visibility !== "hidden") return e;
        }
        return null;
    }
    async function visit(el, opts) {
        const target = el && visible(el);
        if (!target || document.hidden || yielded) return false;
        build();
        peek(true);
        clearTimeout(hideTimer);
        let r = target.getBoundingClientRect();
        if (r.top < 70 || r.bottom > innerHeight - 20) {
            target.scrollIntoView({block: "center", behavior: reduce ? "auto" : "smooth"});
            await wait(450);
            r = target.getBoundingClientRect();
        }
        const tx = Math.round(r.left + Math.min(r.width * 0.5, 120)), ty = Math.round(r.top + r.height * 0.55);
        if (x === null) {
            const p = document.getElementById("bolePanel");
            const pr = p && !p.hidden ? p.getBoundingClientRect() : null;
            x = pr ? Math.round(pr.left + 40) : innerWidth - 60;
            y = pr ? Math.round(pr.top + pr.height * 0.45) : innerHeight - 60; node.style.transition = "none"; node.style.transform = `translate(${x}px, ${y}px)`; node.offsetWidth; node.style.transition = "";
        }
        node.classList.add("is-on");
        node.style.transform = `translate(${tx}px, ${ty}px)`;
        x = tx; y = ty;
        ring.style.cssText = `left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px`;
        ring.classList.add("is-on");
        await wait(540);
        if (yielded) return false;
        if (!opts || opts.click !== false) await click();
        lastTarget = target;
        return true;
    }
    async function click() {
        if (!node) return;
        node.classList.remove("is-click");
        node.offsetWidth;
        node.classList.add("is-click");
        await wait(260);
    }
    async function type(el, text) {
        const ok = await visit(el, {click: true});
        const value = String(text);
        if (!ok || reduce) { el.value = value; el.dispatchEvent(new Event("input", {bubbles: true})); return; }
        try { el.focus({preventScroll: true}); } catch (e) { /* nada */ }
        el.value = "";
        const gap = Math.max(18, Math.min(60, 1100 / Math.max(1, value.length)));
        for (let i = 1; i <= value.length; i++) {
            el.value = value.slice(0, i);
            el.dispatchEvent(new Event("input", {bubbles: true}));
            await wait(gap);
        }
        try { el.blur(); } catch (e) { /* nada */ }
        flash();
    }
    // Para selects, botones y campos que no se escriben: el cursor va, hace clic y se cambia el valor
    async function pick(el, apply) {
        await visit(el, {click: true});
        if (typeof apply === "function") apply();
        flash();
        await wait(yielded ? 0 : 160);
    }
    // Destello breve en el campo recién llenado: confirma que el cambio lo hizo Bole
    function flash() {
        const t = lastTarget;
        lastTarget = null;
        if (!t || yielded) return;
        t.classList.remove("bole-filled");
        t.offsetWidth;
        t.classList.add("bole-filled");
        setTimeout(() => t.classList.remove("bole-filled"), 1100);
    }
    function done() {
        if (!node) return;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            node.classList.remove("is-on");
            ring.classList.remove("is-on");
            x = null;
            peek(false);
        }, 700);
        yielded = false;
    }
    function yieldNow() {
        if (yielded || !node || !node.classList.contains("is-on")) return;
        yielded = true;
        node.classList.remove("is-on");
        if (ring) ring.classList.remove("is-on");
    }
    // Una acción real de la persona (clic o tecla fuera del chat) tiene prioridad sobre el cursor
    ["pointerdown", "keydown"].forEach((ev) => document.addEventListener(ev, (e) => {
        if (e.isTrusted && !(e.target.closest && e.target.closest("#boleChat"))) yieldNow();
    }, true));
    window.BoleCursor = {visit, type, pick, click, done};
})();
