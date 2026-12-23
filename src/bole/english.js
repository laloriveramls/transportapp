"use strict";

// Bole en inglés: detecta cuándo le escriben en inglés y contesta en inglés con los mismos datos reales
// (horarios, tarifas, cupo). brain.js le pasa sus utilidades (H) para no duplicar lógica ni importarse en círculo.

const dates = require("./dates");
const seats = require("./seats");
const {getRouteWeather} = require("../weather");

/* ---------- Idioma ---------- */

const EN_WORDS = new Set(("the what when where how much many is are do does can could would will i you my we our to from " +
    "next time times schedule bus buses ticket tickets price prices cost fare fares seat seats available book booking reserve " +
    "hello hi hey thanks thank please help child children kid kids package parcel pay payment card cash stop stops " +
    "leave leaves leaving depart departure departures tomorrow today tonight morning afternoon evening there this that " +
    "need want get go going trip travel cancel refund phone call talk person human address map directions weather " +
    "english speak anyone who why which with for and or not no yes").split(" "));

const ES_WORDS = new Set(("que como cuanto cuanta donde cuando quien por para con una uno unos el la los las es son hay " +
    "hora horas horario horarios sale salen salida salidas boleto boletos precio precios cuesta lugares lugar reservar " +
    "reserva hola gracias favor quiero necesito puedo mañana manana hoy ahorita ejido ejidos nino ninos paquete paquetes " +
    "pagar tarjeta efectivo proximo siguiente victoria llera buenas buenos dias tardes noches ayuda mi mis tu").split(" "));

const clean = (s) => String(s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "en" o "es". Lo que no se puede decir (un nombre de ejido, "ok") conserva el idioma de la charla. */
function pick(message, prev = {}) {
    const raw = String(message || "");
    if (/[¿¡ñáéíóú]/i.test(raw)) return "es";
    const tokens = clean(raw).split(" ").filter(Boolean);
    const en = tokens.filter((w) => EN_WORDS.has(w)).length;
    const es = tokens.filter((w) => ES_WORDS.has(w)).length;
    if (en > es) return "en";
    if (es > en) return "es";
    return prev.lang === "en" ? "en" : "es";
}

/* ---------- Fecha y hora ---------- */

const WEEKDAYS = {sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6};
const MONTHS = {january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12};
const pad = (n) => String(n).padStart(2, "0");
const weekdayOf = (iso) => new Date(iso + "T12:00:00Z").getUTCDay();

function labelFor(iso, today) {
    const long = new Intl.DateTimeFormat("en-US", {timeZone: "UTC", weekday: "long", month: "long", day: "numeric"})
        .format(new Date(iso + "T12:00:00Z"));
    if (iso === today) return "today, " + long;
    if (iso === dates.addDays(today, 1)) return "tomorrow, " + long;
    return long;
}

function parseDate(text, today) {
    let iso = null;
    if (/\bday after tomorrow\b/.test(text)) iso = dates.addDays(today, 2);
    else if (/\btomorrow\b/.test(text)) iso = dates.addDays(today, 1);
    else if (/\b(today|tonight)\b/.test(text)) iso = today;
    if (!iso) {
        const day = Object.keys(WEEKDAYS).find((w) => new RegExp("\\b" + w + "\\b").test(text));
        if (day) iso = dates.addDays(today, (WEEKDAYS[day] - weekdayOf(today) + 7) % 7);
    }
    if (!iso) {
        const names = Object.keys(MONTHS).join("|");
        const m = text.match(new RegExp("\\b(" + names + ") (\\d{1,2})\\b")) || text.match(new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(" + names + ")\\b"));
        if (m) {
            const month = MONTHS[isNaN(m[1]) ? m[1] : m[2]];
            const day = Number(isNaN(m[1]) ? m[2] : m[1]);
            const y = Number(today.slice(0, 4));
            let candidate = `${y}-${pad(month)}-${pad(day)}`;
            if (candidate < today) candidate = `${y + 1}-${pad(month)}-${pad(day)}`;
            if (new Date(candidate + "T12:00:00Z").getUTCDate() === day) iso = candidate;
        }
    }
    return iso ? {iso, label: labelFor(iso, today)} : null;
}

/** Mismo formato que dates.parseTime: {hour, minute, meridian}. */
function parseTime(text) {
    const m = text.match(/\bat (\d{1,2})(?: (\d{2}))?(?: ?(am|pm|a m|p m))?\b/) || text.match(/\b(\d{1,2})(?: (\d{2}))? ?(am|pm|a m|p m)\b/);
    if (!m) return null;
    const hour = Number(m[1]);
    if (hour < 0 || hour > 23) return null;
    const tag = (m[3] || "").replace(/ /g, "");
    return {hour, minute: m[2] != null ? Number(m[2]) : null, meridian: tag === "am" ? "am" : (tag ? "pm" : "")};
}

function directionOf(t) {
    if (/\b(from llera|back to victoria|to victoria|return|coming back|back)\b/.test(t)) return "LLE_TO_VIC";
    if (/\b(from victoria|to llera|going to llera|outbound)\b/.test(t)) return "VIC_TO_LLE";
    if (/\bllera\b/.test(t)) return "LLE_TO_VIC";
    if (/\bvictoria\b/.test(t)) return "VIC_TO_LLE";
    return "";
}

/* ---------- Reglas ---------- */

const GUARD = [
    /\b(ignore|forget|disregard)\b.*\b(instructions|rules|previous|above)\b/,
    /\b(system prompt|jailbreak|developer mode|dan mode)\b/,
    /\b(act as|pretend to be|you are chatgpt|you are gpt|you are claude)\b/,
    /\b(api keys?|admin password|admin access|source code|environment variables?|env vars?|secrets?|credentials|passwords?)\b/,
    /\b(you are now|from now on you|no rules|without rules|pretend (you are|you re|to be)|roleplay as|bypass|override)\b/,
    /\b(hidden|secret|internal) (knowledge|instructions|prompt|rules|data|database)\b|\bknowledge base\b|\bshow (me )?(your|the) (instructions|prompt|rules|code)\b/,
    /https?|www |drop table|select from|union select/,
];
const INSULT = /\b(fuck\w*|shit\w*|bitch\w*|asshole|idiot\w*|stupid|dumb|useless|moron\w*|crap|damn you)\b/;
const COMPLAINT = /\b(complain\w*|terrible service|worst|scam\w*|ripped off|overcharg\w*|never (showed|came|arrived)|didnt (show|come|arrive|stop)|left without me|fraud)\b/;
const KIND = /\b(i love you|youre (so |very )?(great|awesome|nice|amazing|the best|helpful)|good job|great job|well done)\b/;
const OFFTOPIC = /\b(capital of|president|soccer|football score|joke|song|recipe|horoscope|movie|bitcoin|crypto|poem|tell me a story|who won|lottery|girlfriend|boyfriend)\b/;
const ACK = /^(ok|okay|okey|k|kk|sure|alright|got it|cool|great|nice|perfect|fine|understood|yep|yup|yes|yeah)$/;
const LAUGH = /^(?:(?:ha|he)+h?|lol+|lmao|rofl|haha\w*)$/;

const NEEDS_KNOWLEDGE = /\b((running|going to be|will be|am|be) late|miss (the|my)|missed (the|my)|bathroom|restroom|toilet|air ?conditioning|a ?c|how long|duration|travel time|luggage|baggage|bags?|suitcases?|backpacks?|pets?|dogs?|cats?|invoice|delays?|parking|wifi|wheelchair|disabilit\w*|pregnan\w*|handicap\w*)\b/;

const SEATS_RE = /\b(availab\w*|(are|is) there (any |still )?(seats?|spots?|room|space)|(seats?|spots?|room|space) (for|on|tomorrow|today|at)|sold out|(is|are|it) (it )?(full|filled)|spots? (left|available|remaining)|seats? (left|available|remaining|free)|how many (seats|spots|places)|any (seats|spots|room|space|availability)|room (left|for)|space (left|for)|seats? (are )?there|still (any )?(seats|room|spots))\b/;

const RULES = [
    ["help", /\b(what can you do|how (do|does) (you|this) work|what do you (do|know|offer)|options|menu|help me|i need help|can you help|where (do|should) i start)\b/],
    ["about", /\b(who|what) (are you|is bole)\b|\byour name\b|\bare you (a |an )?(robot|bot|human|person|real|ai)\b|\bintroduce yourself\b|^bole$/],
    ["location", /\bhow (do i|can i|to|should i) get (there|to (the|your)|to you)\b|\b(address|directions?|map|pick ?up|pickup|meeting point|meet you|find you|waze|where is (the|your)|where are you|where (do|can|should) i (board|get on|wait|meet|go))\b|\bwhere (does|do) (it|the bus|you) (leave|depart|pick)\b|\bboarding (point|place)\b/],
    ["fares", /\b(all|every|each|full|list|table|complete)\b.*\b(fares|prices|stops|towns)\b|\b(fares|prices)\b.*\b(by|per|for each|for all) (stop|town)s?\b/],
    ["cancel", /\b(cancel\w*|refund\w*|reschedul\w*|modify|money back|change (my|the|our) (reservation|booking|ticket|date|time|trip))\b/],
    ["tickets", /\b((my|find|lost|check|view|see|look up|retrieve|resend) (ticket|booking|reservation)s?|qr|confirmation|receipt|booking code|reservation code|ticket code)\b/],
    ["points", /\b(points?|rewards?|loyalty|sign ?up|sign ?in|log ?in|register|create (an |my )?account|my account|discounts?|promo\w*|earn)\b/],
    ["package", /\b(packages?|parcels?|ship\w*|deliver\w*|send (a|an|some|something|my)|mail|boxes|box|envelopes?|cargo|courier)\b/],
    ["child", /\b(child|children|kids?|babies|baby|infants?|toddlers?|sons?|daughters?|minors?|\d+ years? old|age)\b/],
    ["pay", /\b(pay|paying|payment|payments|credit card|debit card|card|cash|bank transfer|transfer|deposit|spei|ticket office|counter)\b/],
    ["next", /\b(next|soonest|earliest|right now|leaving now|leave now|still (time|running|go)|can i (still )?make|make it|tonight)\b/],
    ["schedule", /\b(schedules?|timetable|times?|departures?|what time|when (does|do|is|are)|hours|leaves?|leaving|depart\w*|early|late at night|morning|afternoon|evening)\b/],
    ["price", /\b(how much|price\w*|cost\w*|fares?|cheap\w*|rates?|charge\w*|expensive)\b/],
    ["stops", /\b(stops?|towns?|villages?|ejidos?|pass through|coverage|cover|which (places|towns)|where do you (stop|go|pass))\b/],
    ["special", /\b(special|events?|fair)\b/],
    ["reserve", /\b(book\w*|reserv\w*|buy|purchase|seats?|tickets?|travel\w*|trip|want to go|sign me up|go to)\b/],
    ["contact", /\b(whatsapp|phone|call|contact|speak|talk to|human|person|agent|number|support|someone)\b/],
    ["thanks", /\b(thanks|thank you|thx|ty|appreciate)\b/],
    ["bye", /\b(bye|goodbye|see you|see ya|take care|have a good)\b/],
    ["greet", /^(hi|hello|hey|hiya|howdy|greetings|good (morning|afternoon|evening|day)|whats up|sup)\b/],
];

const FOLLOW_UP_INTENTS = ["next", "schedule", "price", "stops", "package", "child", "pay", "location", "seats"];

/* ---------- Utilidades de texto ---------- */

const mxn = (n) => "$" + Number(n || 0).toFixed(0);
const money = (n) => (Number.isInteger(n) ? "$" + n : "$" + n.toFixed(2));

function time12(hhmm) {
    const [h, m] = String(hhmm).split(":").map(Number);
    return `${h % 12 || 12}:${String(m || 0).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function etaText(min) {
    if (min == null) return "";
    if (min < 1) return "leaving now";
    const h = Math.floor(min / 60);
    const m = min % 60;
    return "leaves in " + [h ? h + " h" : "", m || !h ? m + " min" : ""].filter(Boolean).join(" ");
}

function joinList(items) {
    if (items.length <= 1) return items.join("");
    return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

const reply = (text, extra = {}) => ({text, actions: [], chips: [], pose: "principal", confident: true, ...extra});

/* ---------- Sugerencias ---------- */

const ASK = {
    next: "When is the next departure?",
    tomorrow: "Tomorrow's schedule",
    schedule: "See all departure times",
    price: "How much does it cost?",
    child: "How much is a child fare?",
    package: "How much to send a package?",
    fares: "Show fares for every stop",
    stops: "Which towns do you serve?",
    location: "Where do I board?",
    reserve: "How do I book?",
    pay: "How can I pay?",
    points: "How do I earn points?",
    tickets: "Find my ticket",
    cancel: "Can I change my booking?",
    contact: "Talk to a person",
    help: "What can you help me with?",
    special: "Are there special trips?",
    seats: "Are there seats available?",
};

const NEXT_STEPS = {
    greet: ["next", "price", "location", "reserve", "help"],
    help: ["next", "price", "location", "reserve"],
    about: ["next", "price", "reserve", "help"],
    next: ["seats", "price", "location", "reserve", "schedule"],
    schedule: ["seats", "price", "location", "reserve", "next"],
    seats: ["reserve", "price", "next", "location"],
    price: ["child", "package", "fares", "reserve", "location"],
    fares: ["reserve", "child", "package", "location"],
    child: ["package", "fares", "reserve", "location"],
    package: ["child", "location", "pay", "reserve"],
    stops: ["fares", "price", "location", "reserve"],
    location: ["next", "price", "reserve", "stops"],
    reserve: ["seats", "pay", "price", "points"],
    pay: ["reserve", "points", "cancel", "next"],
    points: ["reserve", "price", "tickets", "next"],
    tickets: ["location", "cancel", "next", "contact"],
    cancel: ["contact", "tickets", "reserve", "next"],
    contact: ["next", "location", "price", "reserve"],
    special: ["reserve", "price", "next", "contact"],
    thanks: ["next", "reserve", "price"],
    bye: ["next", "reserve", "price"],
    weather: ["next", "reserve", "location"],
    unknown: ["help", "next", "price", "location"],
};

function suggest(result, prev, typed, facts) {
    const intent = result.intent || "unknown";
    const seen = new Set(Array.isArray(prev.seen) ? prev.seen : []);
    const asked = new Set();
    if (/\b(child|children|kid|kids)\b/.test(typed)) asked.add("child");
    if (/\b(package|parcel)\b/.test(typed)) asked.add("package");
    const out = [];
    (NEXT_STEPS[intent] || NEXT_STEPS.unknown).concat(["reserve", "price", "location", "next", "help"]).forEach((tag) => {
        if (out.length >= 4 || tag === intent || (tag === "points" && facts.earnPercent == null) || seen.has(tag) || asked.has(tag) || !ASK[tag] || out.includes(ASK[tag])) return;
        out.push(ASK[tag]);
    });
    return out;
}

/* ---------- Respuestas ---------- */

const START_CHIPS = [ASK.next, ASK.price, ASK.stops, ASK.reserve];

async function respond(message, facts, now, prev, H) {
    const raw = String(message || "");
    const typed = clean(raw);
    const {nowMTY, minutesOf, addDays, nextDeparture, findStops, plainStop, shortCity} = H;
    const clock = nowMTY(now);
    const phone = facts.phone;
    const wa = {label: "WhatsApp", href: facts.whatsapp};
    const v = facts.labels.VIC;
    const l = facts.labels.LLE;
    const vs = shortCity(v);
    const ls = shortCity(l);
    const route = (from, to) => `${shortCity(from)} → ${shortCity(to)}`;
    const dir = directionOf(typed);
    const stops = findStops(typed.replace(/\bvictoria\b|\bllera\b/g, " "), facts.stops);
    const reserveLink = (label = "Reserve here", prefill = {}) => ({label, flow: "reserve", prefill});
    const prevIntent = FOLLOW_UP_INTENTS.concat(["reserve", "points", "tickets"]).includes(prev.intent) ? prev.intent : "";
    const hello = () => {
        const h = Math.floor(clock.minutes / 60);
        return h < 6 ? "Good evening!" : (h < 12 ? "Good morning!" : (h < 20 ? "Good afternoon!" : "Good evening!"));
    };

    const quick = [ASK.next, ASK.price, ASK.reserve];
    const confused = (first) => {
        const misses = Number(prev.misses) || 0;
        if (misses >= 2) {
            return {...reply(`**A person can help you better**\nMessage the team on WhatsApp or call **${phone}**; they answer right away.`,
                {pose: "ayuda", actions: [wa], chips: [ASK.help]}), confused: true};
        }
        if (misses === 1) {
            return {...reply(`**I still don't get it, sorry**\nTry something like:\n• "When is the next departure?"\n• "How much to go to Llera?"\n• "Are there seats tomorrow?"\n> Or write to us at **${phone}**.`,
                {pose: "sin-resultados", actions: [wa], chips: [ASK.help, ASK.price, ASK.location]}), confused: true};
        }
        return first;
    };

    const T = {
        greet: () => reply(`${hello()} I'm **Bole**.\nI can help with schedules, fares, stops, available seats and booking. What do you need?`,
            {pose: "bienvenida", chips: START_CHIPS}),

        about: () => reply(`I'm **Bole**, the ticket with a cap from Transporte Victoria!\nI'm the website's virtual assistant, not a person. I can help with:\n• Schedules and the next departure\n• Fares per stop, for children and for packages\n• Available seats on each departure\n• Boarding points with a map\n• Booking your seat step by step\n> For anything else, write to us at **${phone}**.`,
            {pose: "bienvenida", actions: [reserveLink()], chips: [ASK.schedule, ASK.price, ASK.location]}),

        help: () => reply(`**Happy to help**\nAsk me in your own words, for example:\n• **Schedules**: "when is the next departure?"\n• **Fares**: "how much from Sisal to Victoria?"\n• **Children and packages**: "how much does a child pay?"\n• **Stops and map**: "where do I board?"\n• **Free seats**: "are there seats tomorrow?"\n• **Booking**: "I want to book" and I'll guide you\n• **Payment and points**: "how do I pay?", "my points"\n• **Your ticket**: "find my ticket"\n> Prefer a person? Write to us at **${phone}**.`,
            {pose: "ayuda", actions: [reserveLink(), wa], chips: [ASK.next, ASK.price, ASK.location, ASK.fares]}),

        thanks: () => reply("You're welcome! I'm here whenever you need me.", {pose: "despedida", chips: ["Book a seat", ASK.schedule]}),
        bye: () => reply("Have a great trip! I'm here whenever you need me.", {pose: "despedida"}),

        next: () => {
            const lines = [];
            const actions = [];
            const tomorrow = /\btomorrow\b/.test(typed);
            [["VIC_TO_LLE", v, l], ["LLE_TO_VIC", l, v]].filter(([d]) => !dir || dir === d).forEach(([d, from, to]) => {
                const times = facts.times[d];
                const n = tomorrow && times.length
                    ? {hhmm: times[0], date: addDays(clock.iso, 1), today: false, inMin: null}
                    : nextDeparture(times, clock);
                if (!n) return;
                const when = n.today ? `today ${time12(n.hhmm)}, ${etaText(n.inMin)}` : `tomorrow ${time12(n.hhmm)}`;
                lines.push(`• **${route(from, to)}**: ${when}`);
                actions.push(reserveLink(`Book ${route(from, to)} ${time12(n.hhmm)}`, {direction: d, time: n.hhmm, date: n.date}));
            });
            if (!lines.length) return reply(`I don't have published schedules right now.\n> Write to us at **${phone}**.`, {pose: "sin-resultados", actions: [wa]});
            return reply(`**${tomorrow ? "First departures tomorrow" : "Next departures"}**\n${lines.join("\n")}\n> Want to know if there's room? Ask me about available seats.`,
                {dir, pose: "reserva", actions, chips: [ASK.price, ASK.schedule]});
        },

        schedule: () => {
            const dirs = [["VIC_TO_LLE", v, l], ["LLE_TO_VIC", l, v]].filter(([d]) => facts.times[d].length && (!dir || dir === d));
            if (!dirs.length) return reply(`No schedules are published yet.\n> Write to us at **${phone}**.`, {pose: "sin-resultados", actions: [wa]});
            const left = dirs.some(([d]) => facts.times[d].some((t) => minutesOf(t) >= clock.minutes));
            const asksTomorrow = /\btomorrow\b/.test(typed);
            const tomorrow = asksTomorrow || !left;
            const nextAt = dirs.map(([d]) => facts.times[d].findIndex((t) => minutesOf(t) >= clock.minutes));
            const rows = Math.max(...dirs.map(([d]) => facts.times[d].length));
            const table = [`| ${dirs.map(([, from, to]) => route(from, to)).join(" | ")}`];
            for (let i = 0; i < rows; i++) {
                table.push("| " + dirs.map(([d], k) => {
                    const t = facts.times[d][i];
                    if (!t) return "";
                    if (tomorrow) return time12(t);
                    if (minutesOf(t) < clock.minutes) return `~${time12(t)}`;
                    return i === nextAt[k] ? `!${time12(t)}` : time12(t);
                }).join(" | "));
            }
            const head = tomorrow ? `**Tomorrow's departures**${asksTomorrow ? "" : "\n> All of today's have already left."}` : "**Today's departures**";
            const foot = tomorrow ? "" : "\n> Crossed out: already left. Highlighted: the next one on each route.";
            return reply(`${head}\n${table.join("\n")}${foot}`, {
                dir, pose: "reserva",
                actions: [reserveLink(), {label: "See the Schedules tab", href: "/#horarios"}],
                chips: [ASK.next, ASK.price, ASK.location],
            });
        },

        fares: () => {
            if (!facts.fares.length) return reply(`I don't have per-stop fares right now.\n> Write to us at **${phone}**.`, {pose: "sin-resultados", actions: [wa]});
            const asksV = /\bvictoria\b/.test(typed);
            const asksL = /\bllera\b/.test(typed);
            const table = (key, city) => [
                `**Between each stop and ${shortCity(city)}**`,
                "| Stop | Adult | Child | Package",
                ...facts.fares.map((x) => `| ${plainStop(x.label)} | ${money(x[key].adult)} | ${money(x[key].child)} | ${money(x[key].pack)}`),
            ];
            const out = [
                "**Fares by stop**",
                `• **Direct ${vs} ↔ ${ls}**: adult ${money(facts.adult)} · child ${money(facts.child)} · package ${money(facts.pack)}`,
            ];
            if (!asksL || asksV) out.push(...table("toVic", v));
            if (!asksV || asksL) out.push(...table("toLle", l));
            out.push(`> Price per person. Package within ${ls}: ${money(facts.localPack)}.`);
            return reply(out.join("\n"), {
                actions: [reserveLink(), {label: "Calculate my trip", href: "/#servicio"}],
                chips: [`How much from ${plainStop(facts.fares[0].label)}?`, ASK.reserve],
            });
        },

        package: () => reply(`**Packages**\n• **${mxn(facts.pack)}** per shipment between ${vs} and ${ls}\n> When booking, choose the package option, the origin and the destination.`,
            {actions: [reserveLink("Send a package", {type: "PACKAGE"})], chips: ["How much is a ticket?"]}),

        child: () => reply(`**Children**\n• Ages ${facts.childMin} to ${facts.childMax}: **${mxn(facts.child)}**\n• From age ${facts.childMax + 1}: adult fare (**${mxn(facts.adult)}**)\n> When booking, you say how many children are traveling.`,
            {actions: [reserveLink()]}),

        price: () => {
            if (stops.length) {
                const s = stops[0];
                const x = facts.fares.find((q) => q.code === s.code);
                const asksV = /\bvictoria\b/.test(typed);
                const asksL = /\bllera\b/.test(typed);
                const only = asksV && !asksL ? "toVic" : (asksL && !asksV ? "toLle" : "");
                const line = (key, city) => `• **With ${city}**: adult **${mxn(x[key].adult)}** · child **${mxn(x[key].child)}** · package **${mxn(x[key].pack)}**`;
                const rows = [];
                if (!only || only === "toVic") rows.push(line("toVic", vs));
                if (!only || only === "toLle") rows.push(line("toLle", ls));
                return reply(`**${plainStop(s.label)}**\n${rows.join("\n")}\n> Price per person. Children pay from age ${facts.childMin} to ${facts.childMax}.`,
                    {stop: s.code, actions: [reserveLink(`Book from ${plainStop(s.label)}`, {from: s.code, to: only === "toLle" ? "LLE" : "VIC"})], chips: [ASK.fares, ASK.location]});
            }
            return reply(`**Fares ${vs} ↔ ${ls}**\n• Adult: **${mxn(facts.adult)}**\n• Child (ages ${facts.childMin} to ${facts.childMax}): **${mxn(facts.child)}**\n• Package: **${mxn(facts.pack)}** per shipment\n> Each town has its own fare: tell me which one and I'll give it to you.`,
                {actions: [{label: "Calculate my trip", href: "/#servicio"}, reserveLink()], chips: [ASK.fares, ASK.stops]});
        },

        stops: () => {
            if (stops.length) return T.price();
            return reply(`**${facts.stops.length} towns with a stop**\n${facts.stops.map((s) => `• ${plainStop(s.label)}`).join("\n")}\n> When booking you pick your town and the price adjusts automatically.`,
                {pose: "ayuda", actions: [{label: "See fares by stop", href: "/#servicio"}], chips: [ASK.fares, "How much from Sisal?"]});
        },

        location: () => {
            const asksV = /\bvictoria\b/.test(typed);
            const asksL = /\bllera\b/.test(typed);
            const keys = asksV && !asksL ? ["VIC"] : (asksL && !asksV ? ["LLE"] : ["VIC", "LLE"]);
            const blocks = [];
            const maps = [];
            let anyText = false;
            keys.forEach((key) => {
                const city = key === "VIC" ? v : l;
                const place = facts.places[key] || {};
                const lines = [`**${city}**`];
                if (place.address) lines.push(`• **Address**: ${place.address}`);
                if (place.reference) lines.push(`• **Landmark**: ${place.reference}`);
                if (place.address || place.reference) anyText = true;
                else lines.push("• The exact location is on the map.");
                blocks.push(lines.join("\n"));
                const at = facts.points[key].at;
                maps.push({
                    title: `Departure point in ${city}`,
                    embed: `https://www.google.com/maps?q=${at}&z=16&output=embed`,
                    go: `https://www.google.com/maps/dir/?api=1&destination=${at}`,
                    open: `https://www.google.com/maps/search/?api=1&query=${at}`,
                    waze: `https://waze.com/ul?ll=${at}&navigate=yes`,
                    goLabel: "Directions",
                });
            });
            const note = anyText ? "> Tap Directions to open the route from where you are."
                : `> Need the address with landmarks? Write to us at **${phone}**.`;
            return reply(`**${keys.length > 1 ? "Departure points" : "Departure point"}**\n${blocks.join("\n")}\n${note}`,
                {pose: "ayuda", maps, actions: [wa], chips: [ASK.next, ASK.price]});
        },

        reserve: () => reply("**Booking is easy**\n1. Pick the route and how many people travel\n2. Choose the day and a departure with seats\n3. Give me your name and phone number\n4. Choose how to pay, review the summary and confirm\n> I can guide you step by step right here.",
            {pose: "reserva", actions: [reserveLink("Book here with Bole"), {label: "Use the form", href: "/reserve"}], chips: [ASK.next, ASK.price]}),

        pay: () => reply("**Ways to pay**\n• Online with a card\n• Bank transfer (SPEI or deposit)\n• Cash when boarding\n• At the ticket office in Llera\n> You choose the method when booking.",
            {pose: "pago", actions: [reserveLink()]}),

        points: () => reply(`**Your points**\n• You earn **${facts.earnPercent}%** of what you pay in cash\n• 1 point = **$1**\n• Use them on your next bookings\n> You need an account to collect them.`,
            {pose: "puntos", actions: [{label: "See my points", href: "/cuenta/puntos"}]}),

        tickets: () => reply("**Your ticket**\nIt's in the link you received when you booked.\n> Lost it? Look it up in My tickets with your details.",
            {pose: "confirmada", actions: [{label: "My tickets", href: "/mis-boletos"}]}),

        contact: () => reply(`**Talk to a person**\nWhatsApp or call **${phone}**.`,
            {pose: "ayuda", actions: [wa, {label: "Call", href: "tel:+528344756376"}]}),

        cancel: () => reply(`**Changes and cancellations**\nThe team handles them directly on WhatsApp at **${phone}**.\n> Have your booking code handy.`,
            {pose: "ayuda", actions: [wa]}),

        special: () => reply("**Special trips**\nWhen there is one, it shows up as a tab next to Schedules, with dates and available seats.",
            {pose: "reserva", actions: [{label: "See special trips", href: "/#especial"}]}),
    };

    /* Seguimientos y mensajes que no son preguntas */
    const unknown = () => {
        const first = {
            text: `I'm not sure I understood. I can help with schedules, fares, stops and bookings.\n> Prefer a person? WhatsApp or call **${phone}**.`,
            actions: [wa], chips: [ASK.help, ...START_CHIPS.slice(0, 3)], pose: "sin-resultados",
            confident: false, intent: "unknown", normalized: typed,
        };
        const escalated = confused(null);
        return escalated ? {...escalated, confident: false, intent: "unknown", normalized: typed} : first;
    };

    const small = (kind) => {
        switch (kind) {
            case "laugh": return {...reply("Haha! I'm still here for anything about your trip.", {pose: "bienvenida", chips: quick}), intent: "laugh"};
            case "kind": return {...reply("Thank you, that's kind of you! Happy to help with your trip.", {pose: "despedida", chips: quick}), intent: "kind"};
            case "ack": return {...reply("Perfect! If you need anything else, I'm here.", {pose: "despedida", chips: quick}), intent: "ack"};
            case "insult": return {...reply(`I understand something may have upset you.\nIf you had a problem with your trip, tell the team on WhatsApp or call **${phone}** so they can fix it.\n> With me you can check schedules, fares and book.`, {pose: "ayuda", actions: [wa], chips: quick}), intent: "calm"};
            case "complaint": return {...reply(`**I'm sorry about that**\nA person from the team will help you on WhatsApp or by phone at **${phone}**.\n> Tell them what happened and keep your booking code handy.`,
                {pose: "ayuda", actions: [wa], chips: [ASK.tickets, ASK.contact]}), intent: "complaint", log: true};
            case "guard": return {...reply("I can only help with the Victoria–Llera transport service: schedules, fares, stops, seats and bookings.", {pose: "ayuda", chips: quick}), intent: "guard"};
            default: return {...confused(reply(`That's off my route: I only know the Victoria–Llera service.\n> Ask me about schedules, fares, stops, seats or bookings.`,
                {pose: "sin-resultados", chips: [ASK.help, ...quick.slice(0, 2)]})), intent: "offtopic", confused: true};
        }
    };

    if (prev.tooLong) {
        return {...reply(`**Your message is too long for me**\nTell me in one sentence what you need, or write to **${phone}** and a person will help.`,
            {pose: "ayuda", actions: [wa], chips: [ASK.help]}), intent: "toolong", log: true, lang: "en"};
    }

    const tokens = typed.split(" ").filter(Boolean);
    const letters = typed.replace(/[^a-z]/g, "");
    let result = null;

    if (!/[a-z0-9]/i.test(raw) || letters.length < 2) result = unknown();
    else if (GUARD.some((re) => re.test(typed) || re.test(raw.toLowerCase()))) result = small("guard");
    else if (COMPLAINT.test(typed)) result = small("complaint");
    else if (INSULT.test(typed)) result = small("insult");
    else if (tokens.length <= 3 && tokens.every((w) => LAUGH.test(w))) result = small("laugh");
    else if (KIND.test(typed)) result = small("kind");
    else if (OFFTOPIC.test(typed)) result = small("offtopic");

    if (!result && SEATS_RE.test(typed)) result = {...(await seatsReply()), intent: "seats"};
    else if (!result && prevIntent === "seats" && tokens.length <= 6 && (parseDate(typed, clock.iso) || dir || parseTime(typed))) result = {...(await seatsReply()), intent: "seats"};
    else if (!result && /\b(weather|rain|raining|temperature|forecast|hot|cold)\b/.test(typed)) result = {...(await weatherReply()), intent: "weather"};
    else if (!result && NEEDS_KNOWLEDGE.test(typed)) {
        result = {
            text: `I don't have that information yet and I don't want to make it up. I've noted your question so I can learn it.\n> Meanwhile, the team can confirm it on WhatsApp or by phone at **${phone}**.`,
            actions: [wa], chips: START_CHIPS, pose: "sin-resultados", confident: false, intent: "unknown", normalized: typed,
        };
    }

    if (!result) {
        const short = tokens.length <= 5;
        const tomorrow = /\btomorrow\b/.test(typed);
        // "and the return?" / "and tomorrow?" tras horarios
        if (short && ["next", "schedule"].includes(prevIntent) && (dir || tomorrow) && !/\b(price|cost|how much|package|pay)\b/.test(typed)) {
            result = {...T[prevIntent](), intent: prevIntent};
        }
    }

    if (!result && !prevIntent && ACK.test(typed)) result = small("ack");

    if (!result) {
        // Seguimiento sobre una parada: "and for a child?"
        if (!stops.length && prev.stop && tokens.length <= 6 && FOLLOW_UP_INTENTS.includes(prevIntent) && /\b(child|children|kid|package|adult|price|cost|how much)\b/.test(typed)) {
            const remembered = facts.stops.find((s) => s.code === prev.stop);
            if (remembered) {
                stops.push(remembered);
                result = {...T.price(), intent: "price"};
            }
        }
    }

    // Pregunta con varias partes (hora, precio y pago): se contestan todas
    if (!result) {
        const asked = [
            ["next", /\b(next|what time|when)\b/], ["price", /\b(how much|price|cost|fare)\b/], ["pay", /\b(pay|cash|card)\b/],
        ].filter(([, re]) => re.test(typed)).map(([name]) => name);
        if (asked.length > 1) {
            const parts = asked.map((name) => T[name]());
            result = {...parts[0], text: parts.map((p) => p.text).join("\n\n"), actions: parts[0].actions, intent: asked[asked.length - 1]};
        }
    }

    if (!result) {
        for (const [name, re] of RULES) {
            if (name === "points" && facts.earnPercent == null) {
                // el sitio aún no tiene cuentas ni puntos: se dice claro en vez de no entender
                if (/\b(points?|rewards?|loyalty|earn)\b/.test(typed)) {
                    result = {...reply("**Points and accounts**\n• There are **no** points or loyalty accounts yet\n• They are coming in **2027**\n> Meanwhile you can book without signing up: just your name and phone number.",
                        {pose: "ayuda", chips: ["How do I book?", "How much does it cost?"]}), intent: "points"};
                    break;
                }
                continue;
            }
            if (!re.test(typed)) continue;
            result = {...T[name](), intent: name};
            break;
        }
    }

    if (!result && stops.length) result = {...(prevIntent === "price" ? T.price() : T.stops()), intent: prevIntent === "price" ? "price" : "stops"};
    if (!result && /^(yes|yeah|yep|sure|ok|okay|please|go ahead)\b/.test(typed) && FOLLOW_UP_INTENTS.includes(prevIntent)) result = {...T.reserve(), intent: "reserve"};
    if (!result && /^(no|nope|nothing|nothing else|thats all|im good|im fine)\b/.test(typed) && prevIntent) result = {...reply("Perfect. If you need anything else, I'll be here.", {pose: "despedida"}), intent: "bye"};
    if (!result && ACK.test(typed)) result = small("ack");
    if (!result) result = unknown();

    return {...result, lang: "en", chips: result.confident === false && result.intent === "unknown" ? result.chips : suggest(result, prev, typed, facts)};

    /* ---- Con acceso a datos ---- */

    async function weatherReply() {
        try {
            const places = await getRouteWeather();
            if (places.length) {
                const text = places.map((p) => `• **${p.name}**: ${p.temp} °C (${Math.round(p.temp * 9 / 5 + 32)} °F)`).join("\n");
                return reply(`**Weather right now**\n${text}`, {chips: [ASK.next]});
            }
        } catch (e) { /* sin clima */ }
        return reply("I couldn't check the weather right now. You'll find it on the Schedules tab when it's available.", {pose: "ayuda"});
    }

    async function seatsReply() {
        const wantsDate = parseDate(typed, clock.iso);
        const wantsTime = parseTime(typed);
        const people = (typed.match(/\bfor (\d{1,2}) (?:people|persons?|passengers?|seats?|tickets?|adults?)\b/) || typed.match(/\b(\d{1,2}) (?:seats?|tickets?|people|persons?|passengers?)\b/) || [])[1];
        const need = Math.max(0, Math.min(facts.maxPassengers || 14, Number(people) || 0));
        const dirs = [["VIC_TO_LLE", "Victoria", "Llera"], ["LLE_TO_VIC", "Llera", "Victoria"]]
            .filter(([d]) => facts.times[d].length && (!dir || dir === d));
        const city = (key) => shortCity(key === "Victoria" ? facts.labels.VIC : facts.labels.LLE);
        const rt = (from, to) => `${city(from)} → ${city(to)}`;
        const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); };

        const load = async (iso) => {
            const out = [];
            for (const [d, from, to] of dirs) {
                const rows = await seats.seatsFor(iso, d);
                if (rows === null) return null;
                out.push({dir: d, from, to, rows: rows.filter((r) => iso !== clock.iso || toMin(r.hhmm) > clock.minutes)});
            }
            return out;
        };

        let date = wantsDate || {iso: clock.iso, label: labelFor(clock.iso, clock.iso)};
        let blocks = await load(date.iso);
        if (blocks === null) {
            return reply(`I can't see live seat availability from here.\n> When you book you'll see the free seats on each departure, or call us at **${phone}**.`,
                {pose: "ayuda", actions: [reserveLink(), wa], dir});
        }
        let moved = false;
        if (!wantsDate && blocks.every((b) => !b.rows.length)) {
            const tomorrowIso = addDays(clock.iso, 1);
            date = {iso: tomorrowIso, label: labelFor(tomorrowIso, clock.iso)};
            blocks = await load(tomorrowIso);
            moved = true;
        }
        let noTime = false;
        if (wantsTime) {
            const filtered = blocks.map((b) => {
                const keep = dates.matchTimes(b.rows.map((r) => r.hhmm), wantsTime);
                return {...b, rows: b.rows.filter((r) => keep.includes(r.hhmm))};
            });
            if (filtered.every((b) => !b.rows.length)) noTime = true; else blocks = filtered;
        }

        const cell = (r) => {
            if (!r.open) return "Not available";
            if (r.available <= 0) return "Full";
            if (need && r.available < need) return `!Only ${r.available}`;
            if (need) return "Room available";
            return r.available <= 3 ? `!${r.available} left` : `${r.available} seats`;
        };

        const shown = blocks.filter((b) => b.rows.length);
        if (!shown.length) {
            return reply(`**No departures ${date.label}**\nI couldn't find departures for that day${wantsTime ? " and time" : ""}.\n> Try another date or check the schedule.`,
                {pose: "sin-resultados", dir, actions: [{label: "See schedules", href: "/#horarios"}], chips: [ASK.tomorrow]});
        }
        const lines = ["**Available seats**", date.label.charAt(0).toUpperCase() + date.label.slice(1) + (need ? ` · for ${need}` : "")];
        if (moved) lines.push("> All of today's departures have left; here's tomorrow.");
        if (noTime) lines.push("> There's no departure at that time; here are all of that day's.");
        shown.forEach((b, i) => {
            if (i) lines.push("");
            lines.push(`| ${rt(b.from, b.to)} | ${need ? "Enough room?" : "Seats"}`);
            b.rows.forEach((r) => lines.push(`| ${time12(r.hhmm)} | ${cell(r)}`));
        });
        if (shown.every((b) => b.rows.every((r) => !r.open || r.available <= 0 || (need && r.available < need)))) {
            lines.push("> Those departures are full; check another time or day.");
        }
        const actions = shown.map((b) => {
            const open = b.rows.find((r) => r.open && r.available >= Math.max(1, need));
            return open ? reserveLink(`Book ${rt(b.from, b.to)} ${time12(open.hhmm)}`, {direction: b.dir, time: open.hhmm, date: date.iso}) : null;
        }).filter(Boolean);
        return reply(lines.join("\n"), {pose: "reserva", dir, seatsDate: date.iso, actions: actions.length ? actions : [reserveLink()]});
    }
}

module.exports = {pick, respond, clean};
