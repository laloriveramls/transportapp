// server.js
"use strict";

const path = require("path");
const fs = require("fs");

// I try to load .env from common Hostinger locations (first match wins).
function loadEnv() {
    const candidates = [
        path.join(process.cwd(), ".env"),
        path.join(__dirname, ".env"),
        path.join(process.cwd(), ".builds", "config", ".env"),
        path.join(__dirname, ".builds", "config", ".env"),
    ];

    for (const p of candidates) {
        if (fs.existsSync(p)) {
            require("dotenv").config({ path: p });
            return { loaded: true, path: p };
        }
    }

    // I still call dotenv with default behavior just in case.
    require("dotenv").config();
    return { loaded: false, path: null };
}

const envInfo = loadEnv();

const express = require("express");
const compression = require("compression");
const session = require("express-session");

const { pool, hasDb, skipDbRequire } = require("./src/db");
const { renderIcon } = require("./src/icons");
const seo = require("./src/seo");
const {getSeason} = require("./src/season");
const {lanBaseUrl, startupMessage} = require("./src/devNetwork");

// Routers
const telegramWebhookRouter = require("./src/routes/telegramWebhook");
const seoRoutes = require("./src/routes/seo");
const ticketRoutes = require("./src/routes/ticket");
const myTicketsRoutes = require("./src/routes/myTickets");
const publicRoutes = require("./src/routes/public");
const adminRoutes = require("./src/routes/admin");

const app = express();

/* =========================
   App settings
   ========================= */

// I trust the proxy so req.protocol is correct behind hosting/proxy (Hostinger)
app.set("trust proxy", 1);

// Views
app.set("views", path.join(__dirname, "views"));
app.set("view engine", "ejs");
app.locals.renderIcon = renderIcon;
app.locals.homeFaqs = seo.homeFaqs;
app.locals.buildHomeJsonLd = seo.homeJsonLd;
app.locals.buildReserveJsonLd = seo.reserveJsonLd;

/* =========================
   Core middleware
   ========================= */

// Compresión (gzip/brotli): el HTML, CSS y JS llegan 4 a 6 veces más chicos, clave en datos móviles lentos
app.use(compression());

// Archivos estáticos con caché: las imágenes se guardan una semana; CSS y JS diez minutos y luego se revalidan (304),
// así un despliegue nuevo se ve pronto pero la persona no vuelve a bajar todo en cada visita.
app.use(express.static(path.join(__dirname, "public"), {
    etag: true,
    setHeaders: (res, filePath) => {
        if (/\.(png|jpe?g|webp|avif|gif|svg|ico|woff2?)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=604800");
        } else if (/\.(css|js)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=600, stale-while-revalidate=3600");
        }
    },
}));

// Versión de los archivos del panel: cambia en cada reinicio o despliegue, así el navegador no se queda con CSS o JS viejo.
const ASSET_VERSION = Date.now().toString(36);

// Body parsers
app.use(express.urlencoded({ extended: true }));

// I keep raw body for Stripe webhook signature verification.
app.use(
    express.json({
        verify: (req, res, buf) => {
            if (req.originalUrl && req.originalUrl.startsWith("/stripe/webhook")) {
                req.rawBody = buf;
            }
        },
    })
);

// En localhost las cookies no se separan por puerto: otro servidor local con el mismo nombre cerraría la sesión.
// El sitio publicado conserva "ta.sid".
const isLocalSite = /\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(process.env.BASE_URL || "");
const sessionCookieName = isLocalSite ? `ta.sid.${process.env.PORT || 3000}` : "ta.sid";

// Sessions (before routes that might need req.session)
app.use(
    session({
        secret: process.env.SESSION_SECRET || "dev_secret_change_me",
        resave: false,
        saveUninitialized: false,
        name: sessionCookieName,
        cookie: {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
            maxAge: 1000 * 60 * 60 * 12, // 12h
        },
    })
);

// I expose baseUrl/fullUrl to every EJS via res.locals
app.use((req, res, next) => {
    const baseUrl = (lanBaseUrl(req) || process.env.BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
    res.locals.baseUrl = baseUrl;
    res.locals.fullUrl = baseUrl + req.originalUrl.split("?")[0];
    next();
});

app.use((req, res, next) => {
    res.locals.GTM_CONTAINER_ID = process.env.GTM_CONTAINER_ID || "";
    res.locals.GOOGLE_SITE_VERIFICATION = process.env.GOOGLE_SITE_VERIFICATION || "";
    // Temporada de las páginas públicas: Año Nuevo (por fecha) o Navidad (HOME_NAVIDAD=1)
    const season = getSeason();
    res.locals.navidadSitio = season.navidad;
    res.locals.anioNuevo = season.anioNuevo;
    res.locals.assetV = ASSET_VERSION;
    res.locals.time12 = require("./src/timeFormat").time12;
    res.locals.time12Parts = require("./src/timeFormat").time12Parts;
    res.locals.temporada = season.temporada;
    res.locals.temporadaSaludo = season.temporadaSaludo;
    res.locals.temporadaPie = season.temporadaPie;
    res.locals.seasonClass = season.anioNuevo ? " is-anio-nuevo"
        : (season.temporada === "reyes" ? " is-reyes"
            : (season.temporada === "san-valentin" ? " is-san-valentin"
                : (season.navidad ? " is-navidad" : "")));
    res.locals.anioNuevoSaludo = season.anioNuevoSaludo;
    res.locals.anioNuevoPie = season.anioNuevoPie;
    if (seo.isNoindexPath(req.path)) {
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
    }
    next();
});

/* =========================
   Webhooks (early & isolated)
   ========================= */

// Telegram webhook
app.use(telegramWebhookRouter);

// SEO endpoints (robots/sitemap)
app.use(seoRoutes);

/* =========================
   Routes
   ========================= */

// I keep ticket routes early so /ticket/... doesn't get shadowed by other routers.
app.use(ticketRoutes);
app.use(myTicketsRoutes);

app.use(require("./src/routes/bole"));

app.use("/", publicRoutes);
app.use("/admin", adminRoutes);

/* =========================
   Health check
   ========================= */

app.get("/health", async (req, res) => {
    const now = new Date();
    const uptimeSec = Math.round(process.uptime());

    // I only expose safe debugging info (no secrets).
    const envCheck = {
        NODE_ENV: { present: !!process.env.NODE_ENV, len: (process.env.NODE_ENV || "").length },
        BASE_URL: { present: !!process.env.BASE_URL, len: (process.env.BASE_URL || "").length },
        SESSION_SECRET: { present: !!process.env.SESSION_SECRET, len: (process.env.SESSION_SECRET || "").length },

        DB_HOST: { present: !!process.env.DB_HOST, len: (process.env.DB_HOST || "").length },
        DB_PORT: { present: !!process.env.DB_PORT, len: (process.env.DB_PORT || "").length },
        DB_USER: { present: !!process.env.DB_USER, len: (process.env.DB_USER || "").length },
        DB_NAME: { present: !!process.env.DB_NAME, len: (process.env.DB_NAME || "").length },
        DB_PASS: { present: !!process.env.DB_PASS, len: (process.env.DB_PASS || "").length }, // only len

        TG_BOT_TOKEN: { present: !!process.env.TG_BOT_TOKEN, len: (process.env.TG_BOT_TOKEN || "").length }, // only len
        TG_CHAT_ID: { present: !!process.env.TG_CHAT_ID, len: (process.env.TG_CHAT_ID || "").length },
        TG_WEBHOOK_SECRET: { present: !!process.env.TG_WEBHOOK_SECRET, len: (process.env.TG_WEBHOOK_SECRET || "").length },
    };

    const base = {
        ok: true,
        ts: now.toISOString(),
        uptimeSec,
        env: process.env.NODE_ENV || "unknown",
        baseUrl: process.env.BASE_URL || null,

        app: {
            pid: process.pid,
            node: process.version,
            cwd: process.cwd(),
            dir: __dirname,

            envFile: { loaded: envInfo.loaded, path: envInfo.path },

            hasPool: !!pool,
            envKeysDb: Object.keys(process.env).filter((k) => k.startsWith("DB_")).sort(),
            envCheck,
        },

        db: {
            configured: !!hasDb,
            host: process.env.DB_HOST || null,
            port: Number(process.env.DB_PORT || 3306),
            name: process.env.DB_NAME || null,
            user: process.env.DB_USER || null,
            pingOk: false,
            latencyMs: null,
            error: null,
        },
    };

    if (!hasDb) {
        const note = skipDbRequire()
            ? "DB not configured; UI preview mode enabled (SKIP_DB_REQUIRE)"
            : "DB not configured yet (missing env vars in runtime)";
        return res.json({ ...base, previewMode: skipDbRequire() && !hasDb, note });
    }

    const t0 = Date.now();
    try {
        const [[row]] = await pool.query("SELECT 1 AS ok");
        base.db.pingOk = row?.ok === 1;
        base.db.latencyMs = Date.now() - t0;
        return res.json(base);
    } catch (e) {
        base.ok = false;
        base.db.latencyMs = Date.now() - t0;
        base.db.error = {
            code: e.code || null,
            errno: e.errno || null,
            sqlState: e.sqlState || null,
            message: e.message || String(e),
        };
        return res.status(500).json(base);
    }
});

/* =========================
   Catch-all (404)
   ========================= */

app.use((req, res) => {
    const ext = path.extname(req.path || "");
    const wantsHtml = req.accepts("html"); // true/false

    // assets (.css, .js, .png, etc.)
    if (ext) return res.status(404).send("Not found");

    // browser-like HTML requests
    if (req.method === "GET" && wantsHtml) {
        return res.status(404).render("404", {
            title: "Página no encontrada",
            path: req.originalUrl,
            noindex: true
        });
    }

    // API/bots
    return res.status(404).json({error: "Not found"});
});


/* =========================
   Start
   ========================= */

const PORT = process.env.PORT || 3000;

async function start() {
    if (hasDb && pool) {
        try {
            const {ensureSchema} = require("./src/db/migrations");
            const results = await ensureSchema(pool);
            const applied = results.filter((r) => r.applied);
            if (applied.length) {
                console.log(
                    "Schema actualizado:",
                    applied.map((r) => r.column).join(", ")
                );
            }
        } catch (e) {
            console.error("No pude aplicar migraciones de schema:", e.message || e);
        }
        // Respuestas que el equipo le enseñó a Bole desde el admin
        await require("./src/bole/teach").refresh();
    }

    app.listen(PORT, "0.0.0.0", () => {
        const isProduction = String(process.env.NODE_ENV || "").toLowerCase() === "production";
        console.log(isProduction ? `Running on ${process.env.BASE_URL || `port ${PORT}`}` : startupMessage(PORT));
    });
}

start();
