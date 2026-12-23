/* Degradado en el borde de las filas que se deslizan de lado (pestañas del panel y contadores de Registros):
   avisa que hay más contenido. Se apaga solo cuando se llega a ese extremo. */
(function () {
    "use strict";

    var SELECTOR = ".admin-seg, .recent-status-tabs";

    function update(el) {
        var max = el.scrollWidth - el.clientWidth;
        var x = el.scrollLeft;
        el.classList.toggle("fade-left", x > 4);
        el.classList.toggle("fade-right", max > 4 && x < max - 4);
    }

    function bind(el) {
        if (el.dataset.fadeBound) return;
        el.dataset.fadeBound = "1";
        var tick = function () { update(el); };
        el.addEventListener("scroll", tick, { passive: true });
        if (window.ResizeObserver) new ResizeObserver(tick).observe(el);
        tick();
    }

    function init() {
        document.querySelectorAll(SELECTOR).forEach(bind);
        window.addEventListener("resize", function () {
            document.querySelectorAll(SELECTOR).forEach(update);
        });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
})();
