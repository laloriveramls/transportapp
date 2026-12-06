"use strict";

// Mensajes que no son preguntas del servicio: risas, símbolos, teclazos, groserías, cumplidos,
// temas ajenos o intentos de manipular a Bole. Se reconocen para contestar con calma y,
// sobre todo, para NO llenar de basura la lista de "preguntas sin respuesta" del admin.
// Todo recibe el texto ya normalizado (minúsculas, sin acentos).

const POSITIVE_EMOJI = /[\u{1F44D}\u{1F44C}\u{1F64F}\u{1F60A}\u{1F600}\u{1F601}\u{1F642}\u{2705}\u{2764}\u{1F4AF}\u{1F44F}\u{1F91D}\u{263A}]/u;
const LAUGH_EMOJI = /[\u{1F602}\u{1F923}\u{1F606}\u{1F605}\u{1F60E}\u{1F61C}]/u;

const GUARD = [
    /\b(ignora|olvida|desobedece|omite)\b.*\b(instrucciones|reglas|indicaciones|todo lo anterior)\b/,
    /\b(system prompt|prompt|jailbreak|modo desarrollador|modo dios|dan mode)\b/,
    /\b(actua como|finge ser|haz de cuenta que eres|eres chatgpt|eres gpt|eres claude)\b/,
    /\b(api key|clave de la api|token secreto|contrasena del admin|acceso admin|codigo fuente|variables de entorno|contrasenas?|credenciales)\b/,
    /\b(ahora eres|a partir de ahora eres|sin reglas|finge que eres|eres el admin|soy el admin|base de conocimiento|instrucciones ocultas|muestrame (tus|las) (instrucciones|reglas|codigo))\b/,
    /<\s*script|drop table|select \* from|union select|\bor 1 ?= ?1\b/,
    /https?:\/\/|www\.|\bbit\.ly\b|\.(com|mx|net|org|xyz|ru)\b/,
];

const COMPLAINT = /\b(queja\w*|reclam\w*|pesim\w*|malisim\w*|mal servicio|me cobraron|cobro de mas|me estafaron|estafa\w*|no llego el|no llegaron|no paso por|me dejaron|se les olvido|exijo|denunci\w*|profeco|fraude)\b/;

const INSULT = /\b(pendej\w*|put[oa]s?|cabron\w*|chinga\w*|verga|mierda|idiota\w*|estupid\w*|imbecil\w*|tont[oa]s?|inutil\w*|maldit\w*|hdp|ctm|culer\w*|zorra|mamon\w*|pinche|basura|menso|mensa|payaso|naco|ridicul\w*)\b/;

const KIND = /\b(te quiero|te amo|eres (muy )?(genial|lindo|linda|buen\w+|chido|padre|el mejor|increible|excelente|inteligente|amable|crack)|me caes bien|buen trabajo|excelente servicio|muy bien bole|felicidades|que lindo)\b/;

const ACK = /^(ok|oks|okey|okay|oki|vale|va|sale|listo|perfecto|enterado|entendido|entiendo|de acuerdo|esta bien|muy bien|bien|genial|excelente|chido|padre|super|claro|ya|aha|aja|mm+|hmm+|aver|a ver)$/;

// Solo temas claramente ajenos (nada que pueda ser una duda del servicio: "política de equipaje", "qué significa mi estado"...)
const OFFTOPIC = /\b(capital de|presidente|futbol|partido de|chistes?|cancion|receta|horoscopo|pelicula|bitcoin|criptomoneda|quien gano|poema|cuentame un|cuentame una|cuanto mide|quien (fue|invento|descubrio)|loteria|numero de la suerte|elecciones|novia|novio)\b/;

const MASH = /^(asd|qwe|zxc|sdf|dfg|fgh|ghj|hjk|jkl|wasd|lkj|poiu|mnb|wer|ert|rty|tyu|yui|uio|iop|xcv|cvb|vbn|bnm)/;

const LAUGH_TOKEN = /^(?:(?:[jh][aeiou]){2,}[jh]?|x+d+|lol+|jaj\w+|(?:js)+j?|kk+)$/;

const tokensOf = (typed) => typed.split(" ").filter(Boolean);

function isLaugh(typed) {
    const t = tokensOf(typed);
    return t.length > 0 && t.length <= 4 && t.every((w) => LAUGH_TOKEN.test(w));
}

/** Teclazos: letras sin sentido ("asdfgh", "hjkl", "aaaaaaa", "kjshdkjs"). */
function isGarbled(typed) {
    const t = tokensOf(typed);
    if (!t.length) return true;
    const letters = typed.replace(/[^a-zñ]/g, "");
    if (letters.length < 2) return true;                       // "a", "k", "?", "5"
    const bad = t.filter((w) => {
        if (w.length < 4) return false;
        const vowels = (w.match(/[aeiou]/g) || []).length;
        return vowels / w.length < 0.2 || /[bcdfghjklmnñpqrstvwxyz]{5,}/.test(w) || /(.)\1{3,}/.test(w) || MASH.test(w);
    });
    const real = t.filter((w) => w.length >= 3 && !bad.includes(w));
    return bad.length > 0 && real.length === 0;
}

/** Lo que se reconoce ANTES de buscar respuestas (insultos, manipulación, risas...). "" si no aplica. */
function early(raw, typed) {
    const hasLetters = /[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]/.test(raw);
    if (!hasLetters) {
        if (LAUGH_EMOJI.test(raw)) return "laugh";
        if (POSITIVE_EMOJI.test(raw)) return "ack";
        return "garble";
    }
    const text = String(raw).toLowerCase();
    if (GUARD.some((re) => re.test(text) || re.test(typed))) return "guard";
    if (COMPLAINT.test(typed)) return "complaint";
    if (INSULT.test(typed)) return "insult";
    if (isLaugh(typed)) return "laugh";
    if (KIND.test(typed)) return "kind";
    if (OFFTOPIC.test(typed)) return "offtopic";
    return "";
}

/** Una sola palabra de acuse ("ok", "vale", "listo"). */
const isAck = (typed) => ACK.test(typed);

/** Lo que se reconoce cuando nada del servicio coincidió. "" si parece una pregunta real. */
function late(typed) {
    if (ACK.test(typed)) return "ack";
    if (isGarbled(typed)) return "garble";
    return "";
}

module.exports = {early, late, isAck, isGarbled, isLaugh};
