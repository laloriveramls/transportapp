# Sistema de diseño

Reglas visuales del sitio público (portada, reserva, pago, boleto, Mis boletos). El panel de administración
usa `public/css/admin.css` y sigue sus propias reglas, pero comparte la paleta y los iconos.

Los valores viven en `public/css/theme.css` como variables CSS; `public/css/ui-radius.css` (cargada al final del `<head>`) impone el radio único en las páginas que aún tienen reglas propias. **No se escriben colores, radios ni tamaños sueltos
en una página si ya existe el token.** Si falta un token, se agrega en `theme.css` y aquí.

## Principios

1. **Sobrio y legible.** Poco adorno: una acción principal por pantalla, información agrupada en tarjetas planas.
2. **Una sola forma.** Un solo radio, un solo grosor de borde, una sola escala de espacio.
3. **El vino es la marca, no un decorado.** Se usa en acciones, estado activo y precios. No como franja, barra de
   acento ni sombra de color en tarjetas o correos.
4. **Sin duplicar.** Un dato se muestra en un solo lugar de la página.
5. **Claro y oscuro** desde el inicio: todo color sale de un token que tiene su variante oscura.

## Color

| Token | Claro | Oscuro | Uso |
| --- | --- | --- | --- |
| `--wine` | `#6a0f1f` | igual | Marca, botón principal, pestaña activa, precios |
| `--wine-2` | `#8b1530` | igual | Hover del botón principal, bordes del vino |
| `--bg` | `#eef0f5` | `#0b0b0f` | Fondo de página |
| `--card` | `#ffffff` | `#111218` | Fondo de tarjetas, campos y menús |
| `--text` | `#0b1220` | `#f1f5f9` | Texto principal |
| `--muted` | `#526077` | `#a3adc2` | Texto secundario, ayudas, leyendas |
| `--border` | `rgba(15,23,42,.16)` | `rgba(255,255,255,.10)` | Bordes y separadores |
| `--chip-bg` / `--chip-text` | vino al 10 % / `#5a0d1a` | vino al 22 % / `#ffd6de` | Etiquetas de marca |
| `--ok` | `#1e8e4e` | `#4ade80` | Confirmado, pagado, con lugar |
| `--warn` | `#b45309` | `#fbbf24` | Pendiente, pocos lugares |
| `--danger` | `#b91c1c` | `#f87171` | Error, cancelado, sin lugar |

Reglas:

- Superficies tenues se hacen mezclando: `color-mix(in srgb, var(--text) 3%, var(--card))`. No se inventan grises.
- En tema oscuro el vino como texto o icono se aclara a `#ffb3c1`; como fondo de botón se mantiene.
- El texto sobre foto (hero) es blanco y va sobre cristal translúcido: `rgba(255,255,255,.10)` con borde
  `rgba(255,255,255,.16)`.

## Tipografía

- Familia: **Outfit** (`--font-ui`) en la portada; `system-ui` en el resto mientras no se migre.
- Pesos: 400 texto, 600 etiquetas y controles, 700 títulos de bloque, 800 cifras y precios.
- Escala: `--text-xs` .75 · `--text-sm` .875 · `--text-md` 1 · `--text-lg` 1.125 · `--text-xl` 1.5 · `--text-2xl` 2 (rem).
- Cifras que cambian (hora, total, contadores): `font-variant-numeric: tabular-nums`.
- Títulos de pestaña y asuntos de correo: sin barra `|` ni sufijos.
- Líneas de más de 75 caracteres se evitan; el texto de ayuda va en `--muted`.

## Forma

| Token | Valor | Uso |
| --- | --- | --- |
| `--ui-radius` | `8px` | **Todo**: tarjetas, botones, etiquetas, campos, contadores, iconos en cuadro, mapa |
| círculo (`50%`) | — | Solo puntos indicadores (hora actual, pulso, marca) y piezas de la escena de la carretera |

- Nada de píldoras (`999px`) ni radios de 12, 16 o 20 px.
- Los contenedores que parten en secciones (barra de pestañas con su cuerpo) recortan con `overflow: hidden`
  y sus piezas interiores van sin radio.
- Borde: `1px solid var(--border)`. No hay bordes dobles ni anillos de color.

## Espaciado

Escala de 4 px: `--space-1` .25 · `--space-2` .5 · `--space-3` .75 · `--space-4` 1 · `--space-5` 1.5 · `--space-6` 2 (rem).

- Relleno de tarjeta: `--space-4` (compacto) a 1.2 rem.
- Separación entre tarjetas: `--space-3`/`--space-4`.
- Objetivo táctil mínimo `--tap-min` (44 px); altura estándar de control `--control-h` (40 px).

## Elevación

- `--elev-1`: tarjetas sobre fondo. En la mayoría de los casos basta el borde y no hay sombra.
- `--elev-2`: solo para lo que flota (contenedor de pestañas sobre el hero, diálogos, menús).
- Prohibido: sombras o halos de color vino, y franjas laterales o superiores de acento en tarjetas.

## Iconos

- **Solo Lucide.** En EJS: `<%- include('partials/icon', { name: 'calendar', size: 16 }) %>`; en JS: `Icons.svg('calendar', { size: 16 })`.
- Trazo 2, `currentColor`, tamaños 14, 16, 18 y 24. Color por CSS (`color`), nunca por atributo.
- Sin emojis en la interfaz. Los iconos en cuadro (`.home-block-ico`) llevan borde y fondo tenue, icono en vino.

## Componentes

**Botón** (`.btn`)
- Principal `.btn-wine`: fondo `--wine`, texto blanco, hover `--wine-2`. Uno por bloque.
- Secundario `.btn-ghost`: borde `--border`, fondo transparente.
- Alto 40–44 px, radio `--ui-radius`, icono 16 px a la izquierda del texto.
- Foco visible siempre: `outline: 3px solid var(--ring)` con `outline-offset: 2px`.

**Pestañas** (`.home-seg`)
- Barra con borde, pestaña activa rellena de vino con texto blanco, resto en `--muted`.
- Cada pestaña lleva icono + nombre. `role="tablist"`, `aria-selected` y paneles con `role="tabpanel"`.

**Tarjeta**
- Fondo `--card`, borde `--border`, radio `--ui-radius`, sin sombra. Encabezado con icono en cuadro, título 1 rem a 700 y línea inferior.

**Etiqueta / chip** (`.home-stop-chip`, `.chip-time`)
- Borde `--border`, fondo `--card`, texto 600. Seleccionada o próxima: fondo vino y texto blanco. Hover: borde teñido de vino.

**Estado** (`.pill`, `.pill--ok`, `.pill--warn`, `.pill--bad`)
- Mezcla del color de estado al 18 % con `--card`; texto del color al 68–70 % con `--text`.

**Contador** (`.home-stepper`)
- Botones − y + de 34–40 px, valor centrado con cifras tabulares, límites 0 a 10.

**Campo de formulario**
- Alto 40–44 px, borde `--border`, radio `--ui-radius`, foco con `--ring`.

**Mapa**
- Selector de punto a la izquierda, mapa a la derecha (min. 440 px de alto en escritorio), acciones al fondo.

## Patrones de página

- Contenedor `.container`, máximo 1200 px. Margen lateral mínimo 16 px en móvil.
- Puntos de corte: 560, 720, 820, 920 y 1100 px. Móvil primero: una columna y luego dos o tres.
- Portada: hero con foto y tarjeta de cristal «Próximas salidas», contenedor de pestañas (Horarios, Mapa, Info),
  carretera y pie.
- Información que cambia con la hora (próxima salida, tiempo restante) se recalcula cada 30 s.

## Contenido

- Español de México, tono directo y en sentencia: «Reservar», «Elige tu salida».
- La misma acción se llama igual en todo el flujo.
- Precios con `$` y sin decimales; horas en formato 12 h con «a. m.» / «p. m.».
- Los ejidos no tienen paradas fijas ni horas de paso: no se anuncian como tales.

## Accesibilidad

- Contraste mínimo AA en ambos temas; el texto secundario nunca baja de `--muted`.
- Foco de teclado visible en todo elemento interactivo; orden de tabulación igual al visual.
- `prefers-reduced-motion`: se desactivan animaciones decorativas.
- Los iconos decorativos llevan `aria-hidden="true"`; los botones solo con icono, `aria-label`.

## Cómo agregar algo nuevo

1. ¿Existe ya un componente o token? Úsalo.
2. Si no, construye con tokens (`--ui-radius`, `--space-*`, `--text-*`, colores) y agrégalo a este documento.
3. Revisa en claro y oscuro, en escritorio y a 390 px de ancho.
4. Nada de radios, colores o tamaños nuevos escritos a mano.
