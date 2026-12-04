(() => {
    "use strict";

    // En celular no existe el "title" al pasar el mouse: al tocar una columna se muestra su detalle en un globo.
    const cols = Array.from(document.querySelectorAll("body.page-bole .bd-col[title]"));
    if (!cols.length) return;

    const tip = document.createElement("div");
    tip.className = "bd-tip";
    tip.setAttribute("role", "status");
    tip.hidden = true;
    document.body.appendChild(tip);

    let current = null;
    let timer = 0;

    cols.forEach((col) => {
        col.dataset.tip = col.getAttribute("title");
        col.tabIndex = 0;   // también se puede recorrer con teclado
    });

    function hide() {
        clearTimeout(timer);
        tip.hidden = true;
        if (current) current.classList.remove("is-active");
        current = null;
    }

    function show(col) {
        if (current === col && !tip.hidden) return hide();
        if (current) current.classList.remove("is-active");
        current = col;
        col.classList.add("is-active");
        tip.textContent = col.dataset.tip;
        tip.hidden = false;

        // Centrado sobre la columna y siempre dentro de la pantalla
        const r = col.getBoundingClientRect();
        const w = tip.offsetWidth;
        const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
        const above = r.top - tip.offsetHeight - 8;
        tip.style.left = left + "px";
        tip.style.top = (above >= 8 ? above : r.bottom + 8) + "px";

        clearTimeout(timer);
        timer = setTimeout(hide, 3500);
    }

    cols.forEach((col) => {
        col.addEventListener("click", (e) => { e.stopPropagation(); show(col); });
        col.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(col); } });
    });
    document.addEventListener("click", hide);
    window.addEventListener("scroll", hide, {passive: true});
    window.addEventListener("resize", hide);
})();
