"use strict";

/* Contexto de la página donde está la persona. El navegador manda una "foto" sin datos personales
   (paso, ruta, fecha, método de pago, estado) y aquí se limpia, se usa para contestar "¿qué sigue?"
   y se le pasa a la IA como situación. Nunca se reciben nombre, teléfono, folio ni correo. */

const PAGES = ["home", "reserve", "pay", "tickets"];
const DIRS = ["VIC_TO_LLE", "LLE_TO_VIC"];
const PAYS = ["ONLINE", "TRANSFERENCIA", "TAQUILLA"];

const label = (v) => String(v || "").replace(/[^\p{L}\p{N}\s().,-]/gu, "").trim().slice(0, 40);
const count = (v, max) => Math.max(0, Math.min(max, parseInt(v, 10) || 0));

function clean(raw) {
    if (!raw || typeof raw !== "object" || !PAGES.includes(raw.id)) return null;
    const page = {id: raw.id};
    if (PAGES.includes(raw.came) && raw.came !== raw.id) page.came = raw.came;   // página de donde viene
    if (/^[a-z]{2,12}$/.test(String(raw.topic || ""))) page.topic = raw.topic;   // último tema que consultó
    if (raw.id === "reserve") {
        page.step = Math.max(1, Math.min(4, parseInt(raw.step, 10) || 1));
        if (DIRS.includes(raw.dir)) page.dir = raw.dir;
        page.from = label(raw.from);
        page.to = label(raw.to);
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || ""))) page.date = raw.date;
        if (/^\d{2}:\d{2}$/.test(String(raw.time || ""))) page.time = raw.time;
        page.adults = count(raw.adults, 12);
        page.kids = count(raw.kids, 12);
        if (PAYS.includes(raw.pay)) page.pay = raw.pay;
        if (["PASSENGER", "PACKAGE"].includes(raw.type)) page.type = raw.type;
    }
    if (raw.id === "pay") {
        page.status = String(raw.status || "").toUpperCase().replace(/[^A-Z_]/g, "").slice(0, 20);
        if (PAYS.includes(raw.pay)) page.pay = raw.pay;
        page.hasTicket = !!raw.hasTicket;
    }
    return page;
}

const STEP_NAMES = {1: "elegir viaje", 2: "datos de contacto", 3: "método de pago", 4: "confirmar"};
const PAY_NAMES = {ONLINE: "en línea con tarjeta", TRANSFERENCIA: "transferencia", TAQUILLA: "en taquilla al abordar"};

/** Texto para la IA: qué está viendo la persona ahora mismo. */
const PAGE_NAMES = {home: "la portada", reserve: "la reserva", pay: "la página de pago", tickets: "Mis boletos"};
const TOPIC_NAMES = {next: "el próximo horario", schedule: "los horarios", price: "los precios", fares: "las tarifas", child: "la tarifa de niños", package: "los paquetes", stops: "los ejidos", location: "dónde abordar", seats: "los lugares disponibles", pay: "el pago", reserve: "cómo reservar"};

function describe(page) {
    if (!page) return "";
    const trail = (page.came ? ` Viene de ${PAGE_NAMES[page.came]}.` : "") + (TOPIC_NAMES[page.topic] ? ` Hace poco preguntó por ${TOPIC_NAMES[page.topic]}.` : "");
    return describeHere(page) + trail;
}

function describeHere(page) {
    if (page.id === "home") return "Está en la portada (horarios, mapa, tarifas).";
    if (page.id === "tickets") return "Está en Mis boletos, buscando o consultando una reserva.";
    if (page.id === "reserve") {
        const parts = [`Está reservando, en el paso ${page.step} de 4 (${STEP_NAMES[page.step]}).`];
        if (page.from && page.to) parts.push(`Ruta elegida: ${page.from} a ${page.to}.`);
        parts.push(page.date ? `Fecha: ${page.date}.` : "Aún no elige fecha.");
        parts.push(page.time ? `Horario: ${page.time}.` : "Aún no elige horario.");
        if (page.adults || page.kids) parts.push(`Viajeros: ${page.adults} adulto(s) y ${page.kids} niño(s).`);
        if (page.pay) parts.push(`Método de pago: ${PAY_NAMES[page.pay]}.`);
        return parts.join(" ");
    }
    const st = {PAID: "pagada", PENDING_PAYMENT: "pendiente de pago", CANCELLED: "cancelada", EXPIRED: "expirada"}[page.status] || "registrada";
    return `Está viendo su reserva (${st}${page.pay ? `, pago ${PAY_NAMES[page.pay]}` : ""}${page.hasTicket ? ", con boleto generado" : ""}).`;
}

const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
const NEXT = /\b(que sigue|que sigo|que hago|y ahora|ahora que|siguiente paso|que falta|no (puedo|me deja|logro) (avanzar|continuar|seguir)|como avanzo|no avanza|ayuda con (esto|este paso|esta pagina)|que es esto|explicame esto|donde estoy)\b/;

/** Respuesta según la página y el paso, o null si el mensaje no pregunta por "esto". */
// Dentro de la reserva, estas palabras sueltas significan "avanza al siguiente paso" (nunca "próxima salida")
const GO = /^(siguiente|continuar|continua|avanzar|avanza|adelante|seguir|sigue|next)$/;
const BACK = /^(anterior|atras|regresar|regresa|volver|vuelve|paso anterior|ir atras|back)$/;

function answer(message, page) {
    const said = norm(message);
    if (page && page.id === "reserve" && BACK.test(said)) {
        const n = Math.max(1, Math.min(4, page.step || 1));
        return n === 1
            ? {text: "Estás en el primer paso, no hay uno anterior. Si quieres salir, usa **Inicio** arriba.", chips: ["¿Qué sigue?"]}
            : {text: "Para volver al paso anterior toca **Anterior**, abajo a la izquierda del formulario. Lo que ya llenaste se queda.", chips: ["¿Qué sigue?", "¿Puedo cambiar mi reserva?"]};
    }
    if (!page || !(NEXT.test(said) || (page.id === "reserve" && GO.test(said)))) return null;

    if (page.id === "reserve") {
        const missing = [];
        if (!page.date) missing.push("la fecha");
        if (!page.time) missing.push("el horario");
        if (!page.adults && !page.kids) missing.push("cuántas personas viajan");
        // Varias formas de decirlo para que no suene siempre igual; sin repetir el saludo de la página
        const pick = (list) => list[Math.floor(Math.random() * list.length)];
        const gap = missing.join(" y ");
        const byStep = {
            1: missing.length
                ? pick([`Para avanzar te falta ${gap}. Elígelo en la página y toca **Siguiente**.`, `Todavía falta ${gap}. En cuanto lo elijas, **Siguiente** te lleva a tus datos.`, `Casi: solo falta ${gap}. Después tocas **Siguiente**.`])
                : pick(["Tu viaje ya está completo. Toca **Siguiente** y sigue tu nombre y tu teléfono.", "Aquí ya no falta nada. Lo que sigue son tus datos de contacto: toca **Siguiente**.", "Listo con el viaje. El siguiente paso es poner tu nombre y teléfono."]),
            2: pick(["Ahora van tu nombre y tu teléfono (10 dígitos). Luego toca **Siguiente** para elegir cómo pagar.", "Escribe tu nombre y un teléfono: con eso se genera tu boleto. Después, **Siguiente** te lleva al pago.", "Aquí solo faltan tus datos de contacto. Cuando los tengas, **Siguiente** pasa al pago."]),
            3: pick(["Toca elegir cómo pagar: en línea con tarjeta, por transferencia o en taquilla al abordar.\n> Si eliges en línea, pagas en la página que sigue.", "Falta el método de pago. Puedes pagar con tarjeta en línea, por transferencia o en taquilla al abordar.", "Elige cómo vas a pagar y toca **Siguiente** para revisar todo. La tarjeta se paga en la página que sigue."]),
            4: pick(["Revisa el resumen y, si todo está bien, toca **Confirmar**.", "Ya es lo último: confirma tu reserva cuando todo esté correcto.", "Solo falta confirmar. Échale un ojo a ruta, fecha, hora y contacto."]) + (page.pay === "ONLINE" ? "\n> Al confirmar te llevo a pagar con tarjeta." : "\n> Al confirmar queda registrada y recibes el enlace de tu boleto."),
        };
        const chips = {1: ["¿Cuánto cuesta?", "¿A qué hora sale el próximo?"], 2: ["¿Cómo puedo pagar?", "¿Puedo cambiar mi reserva?"], 3: ["¿Cómo puedo pagar?", "¿Puedo pagar en efectivo?"], 4: ["¿Puedo cambiar mi reserva?", "¿Dónde abordo?"]};
        return {text: byStep[page.step], chips: chips[page.step]};
    }

    if (page.id === "pay") {
        const s = page.status;
        let text;
        if (s === "PAID") text = `**Tu pago está confirmado**\nGuarda tu folio y presenta tu boleto al abordar.${page.hasTicket ? "\n> Toca **Ver boleto**." : "\n> Tu boleto se está preparando; la página se actualiza sola."}`;
        else if (s === "CANCELLED" || s === "EXPIRED") text = "**Esta reserva ya no está activa**\nSi quieres viajar, haz una nueva con **Nueva reserva**.";
        else if (page.pay === "ONLINE") text = "**Estamos esperando tu pago**\nEn cuanto se confirme, esta página se actualiza sola y aparece tu boleto.\n> Si ya pagaste y tarda más de un minuto, escríbenos por WhatsApp con tu folio.";
        else if (page.pay === "TRANSFERENCIA") text = "**Falta tu transferencia**\nHaz el depósito y envíanos el comprobante por WhatsApp con tu folio.";
        else text = "**Tu reserva está registrada**\nEl pago se hace en taquilla antes de abordar. Lleva tu folio.";
        return {text, chips: s === "PAID" ? ["¿Dónde me subo?", "¿Cómo uso mi boleto?"] : ["¿Puedo cambiar mi reserva?", "¿Cómo puedo pagar?"]};
    }

    if (page.id === "tickets") return {text: "**Mis boletos**\nEscribe tu teléfono o tu folio para ver tus reservas. Desde ahí abres el boleto de cada una.", chips: ["¿Cómo uso mi boleto?"]};
    return null;
}

module.exports = {clean, describe, answer};
