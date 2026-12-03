// src/devNetwork.js — Abrir el sitio en desarrollo desde otro dispositivo de la misma red.
"use strict";

const os = require("os");

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/** IPv4 de esta computadora en la red (sin la interna ni las 169.254 sin conexión). */
function lanAddresses() {
    return Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
        (list || [])
            .filter((x) => x.family === "IPv4" && !x.internal && !x.address.startsWith("169.254."))
            .map((x) => ({name, address: x.address}))
    );
}

function isLocalUrl(value) {
    try {
        return LOCAL_HOSTS.includes(new URL(value).hostname);
    } catch {
        return false;
    }
}

/**
 * Con BASE_URL en localhost, los enlaces mandarían al otro dispositivo a sí mismo.
 * Si la visita llega por una IP de esta computadora, devuelve esa dirección; en cualquier otro caso, "".
 * Se compara contra las IP propias para no confiar en un encabezado Host cualquiera.
 */
function lanBaseUrl(req) {
    if (String(process.env.NODE_ENV || "").toLowerCase() === "production") return "";
    const configured = String(process.env.BASE_URL || "").trim().replace(/^["']|["']$/g, "");
    if (configured && !isLocalUrl(configured)) return "";

    const host = String(req.get("host") || "");
    const hostname = host.replace(/:\d+$/, "");
    return lanAddresses().some((x) => x.address === hostname) ? `${req.protocol}://${host}` : "";
}

/** Mensaje de arranque: la dirección local y las que sirven desde otro dispositivo. */
function startupMessage(port) {
    const lan = lanAddresses();
    const lines = [`  Local:  http://localhost:${port}`];
    if (lan.length) lines.push(...lan.map((x) => `  Red:    http://${x.address}:${port}  (${x.name})`));
    else lines.push("  Red:    sin conexión de red");
    return ["Servidor de desarrollo:", ...lines].join("\n");
}

module.exports = {lanAddresses, lanBaseUrl, startupMessage};
