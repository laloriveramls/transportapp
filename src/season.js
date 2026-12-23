"use strict";

/* =========================
   Temporadas del sitio público (hora de Monterrey)
   - Año Nuevo: se activa solo del 26 de diciembre al 1 de enero y reemplaza a la Navidad.
     HOME_ANIO_NUEVO=1 la fuerza (para revisarla antes) y HOME_ANIO_NUEVO=0 la apaga. Vacía = por fecha.
   - Navidad: HOME_NAVIDAD=1.
   Se calcula en cada visita: el cambio ocurre a medianoche sin reiniciar la app.
   ========================= */

function todayMty(now) {
    return now.toLocaleDateString("en-CA", {timeZone: "America/Monterrey"});
}

function envFlag(env, name) {
    return String(env[name] || "").trim();
}

function getSeason(now = new Date(), env = process.env) {
    const [year, month, day] = todayMty(now).split("-").map(Number);
    const inDates = (month === 12 && day >= 26) || (month === 1 && day === 1);

    const forced = envFlag(env, "HOME_ANIO_NUEVO");
    const isNewYear = forced === "1" || (forced !== "0" && inDates);

    // Año que se celebra: en la segunda mitad del año es el siguiente
    const target = month >= 7 ? year + 1 : year;
    // "Feliz Año Nuevo" solo cuando ya llegó; antes del 1 de enero el saludo es anticipado
    const arrived = target === year;

    return {
        // 0 = temporada apagada
        anioNuevo: isNewYear ? target : 0,
        anioNuevoSaludo: !isNewYear ? "" : (arrived ? `¡Feliz Año Nuevo ${target}!` : `¡Próspero ${target}!`),
        anioNuevoPie: !isNewYear ? "" : (arrived ? `les desea un feliz Año Nuevo ${target}` : `les desea un próspero ${target}`),
        navidad: !isNewYear && envFlag(env, "HOME_NAVIDAD") === "1",
    };
}

module.exports = {getSeason};
