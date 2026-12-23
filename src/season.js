"use strict";

/* =========================
   Temporadas del sitio público (hora de Monterrey)
   - Año Nuevo: se activa solo del 26 de diciembre al 1 de enero y reemplaza a la Navidad.
     HOME_ANIO_NUEVO=1 la fuerza (para revisarla antes) y HOME_ANIO_NUEVO=0 la apaga. Vacía = por fecha.
   - Día de Reyes: del 2 al 6 de enero. HOME_REYES=1 la fuerza y HOME_REYES=0 la apaga.
   - San Valentín: del 7 al 14 de febrero. HOME_SAN_VALENTIN=1 la fuerza y HOME_SAN_VALENTIN=0 la apaga.
   - Navidad: HOME_NAVIDAD=1.
   Prioridad si coinciden (por ejemplo al forzar una): Año Nuevo, Reyes, San Valentín y Navidad.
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

    // Día de Reyes: el 6 de enero es el día; antes es la espera de los Reyes Magos
    const forcedReyes = envFlag(env, "HOME_REYES");
    const reyesDates = month === 1 && day >= 2 && day <= 6;
    const isReyes = !isNewYear && (forcedReyes === "1" || (forcedReyes !== "0" && reyesDates));
    const reyesDia = month === 1 && day === 6;

    // San Valentín: el 14 de febrero es el día; antes es la semana del amor y la amistad
    const forcedSv = envFlag(env, "HOME_SAN_VALENTIN");
    const svDates = month === 2 && day >= 7 && day <= 14;
    const isSv = !isNewYear && !isReyes && (forcedSv === "1" || (forcedSv !== "0" && svDates));
    const svDia = month === 2 && day === 14;

    let temporada = "";
    let temporadaSaludo = "";
    let temporadaPie = "";
    if (isReyes) {
        temporada = "reyes";
        temporadaSaludo = reyesDia ? "¡Feliz Día de Reyes!" : "¡Ya llegan los Reyes Magos!";
        temporadaPie = "les desea un feliz Día de Reyes";
    } else if (isSv) {
        temporada = "san-valentin";
        temporadaSaludo = svDia ? "¡Feliz San Valentín!" : "¡Se acerca San Valentín!";
        temporadaPie = "les desea un feliz San Valentín";
    }

    return {
        // "reyes", "san-valentin" o "" cuando no hay una de estas dos
        temporada,
        temporadaSaludo,
        temporadaPie,
        // 0 = temporada apagada
        anioNuevo: isNewYear ? target : 0,
        anioNuevoSaludo: !isNewYear ? "" : (arrived ? `¡Feliz Año Nuevo ${target}!` : `¡Próspero ${target}!`),
        anioNuevoPie: !isNewYear ? "" : (arrived ? `les desea un feliz Año Nuevo ${target}` : `les desea un próspero ${target}`),
        navidad: !isNewYear && !isReyes && !isSv && envFlag(env, "HOME_NAVIDAD") === "1",
    };
}

module.exports = {getSeason};
