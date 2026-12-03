"use strict";

// Dirección y referencia de los puntos de salida, escritas a mano en places.json.
// Se vuelve a leer sola cuando el archivo cambia. Vacío = no se muestra (Bole no inventa direcciones).

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "places.json");
let cache = {mtime: 0, value: {VIC: {}, LLE: {}}};

const clean = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 300);

function loadPlaces() {
    let stat;
    try { stat = fs.statSync(FILE); } catch (e) { return cache.value; }
    if (stat.mtimeMs === cache.mtime) return cache.value;
    try {
        const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
        cache = {
            mtime: stat.mtimeMs,
            value: {
                VIC: {address: clean(raw.VIC && raw.VIC.address), reference: clean(raw.VIC && raw.VIC.reference)},
                LLE: {address: clean(raw.LLE && raw.LLE.address), reference: clean(raw.LLE && raw.LLE.reference)},
            },
        };
    } catch (e) {
        console.error("Bole: places.json no es JSON válido:", e.message);
        cache = {mtime: stat.mtimeMs, value: {VIC: {}, LLE: {}}};
    }
    return cache.value;
}

module.exports = {loadPlaces};
