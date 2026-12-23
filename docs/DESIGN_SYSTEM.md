# Sistema de diseño

Reglas visuales del sitio público (portada, reserva, pago, boleto, Mis boletos) y del asistente Bole. El panel de administración
usa `public/css/admin.css`, comparte la paleta, los iconos y el radio único, y tiene sus propias reglas de datos (ver «Panel de administración»).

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
| círculo (`50%` o `999px`) | — | Solo indicadores: puntos de estado, medidores y barras de avance, interruptores (su pista y su perilla), botones redondos del chat de Bole y piezas de la escena de la carretera |

- Nada de píldoras (`999px`) ni radios de 9, 10, 12, 14, 16 o 20 px en botones, etiquetas, campos, pestañas, avisos ni tarjetas.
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

## Panel de administración

`public/css/admin.css` se carga **después** de `ui-radius.css`, así que el radio único se escribe ahí con `var(--ui-radius, 8px)`; no se confía en el archivo global.

- **Controles** (botones, pastillas, buscadores, campos, selectores, etiquetas de estado, avisos, pestañas del menú y el recuadro que envuelve la página): `--ui-radius`.
- **Datos** (tablas, listas de reservas, franjas de resumen, filtros por estado con cifras, días de la semana, recuadros de «sin resultados»): esquinas rectas, `border-radius: 0`.
- **Indicadores** (puntos, medidores, barras de avance, interruptores): circulares, como en la tabla de Forma.
- **Ida y vuelta:** la etiqueta `.admin-leg` (Ida en vino, Vuelta en púrpura, esquinas rectas) acompaña la ruta en Registros y el nombre en la pantalla de la salida; viene de `round_trip_leg`.
- **Banner en celular** (≤720 px): una sola fila con el logo y los botones Inicio y Salir compactos, para que el contenido empiece arriba.
- Para sobreescribir un estilo heredado de `home.css` (por ejemplo `.home-tabs .nav-tabs.home-seg`) hay que igualar o superar su especificidad.

## Bole (asistente)

Estilos en `public/css/bole-chat.css`; lógica en `public/js/bole-chat.js`, `bole-reserve.js` y `bole-cursor.js`.

- **Excepción de forma**: el chat es una superficie flotante de mensajería y conserva sus propias formas (panel y burbujas de 14 px, chips y botones redondos). No se copian a otras páginas; todo lo demás sigue `--ui-radius`.
- **Panel**: 396 px de ancho en escritorio; a pantalla completa en celular, con la cabecera compacta y respetando las zonas seguras.
- **Botones de la cabecera** (conversación nueva y cerrar): redondos, 34 px en escritorio y 40 px en celular, iconos Lucide de 18 px.
- **Burbujas**: 13.6 px en escritorio y 14.4 px en celular, relleno 7 × 11 px, hasta 92–94 % del ancho. Un avatar por racha de mensajes.
- **Sugerencias**: una sola fila con desplazamiento horizontal, chips de 32 px (36 px en celular). Se pliegan en «Sugerencias» tras dos preguntas y se reemplazan por el autocompletado mientras se escribe. No se repiten las ya hechas.
- **Opciones de un flujo** (horarios, días, resumen): chips pequeños que se acomodan solos, máximo 92 px de alto (108 px en celular).
- **Scroll**: una respuesta más alta que el chat se queda mostrando su inicio; si cabe, baja al último mensaje. El botón redondo de flecha aparece cuando hay contenido oculto abajo.
- **Cerrar** (celular): el botón «atrás» del teléfono cierra el chat, deslizar la cabecera hacia abajo también; el panel entra desde abajo con una animación corta.
- **Llenado guiado** (solo escritorio, en `/reserve`): una barra bajo la cabecera con «Llenado guiado», el paso y el botón **Salir**; el campo de escribir toma borde vino mientras dura. En celular no se ofrece porque el chat taparía el formulario.
- **Cursor de Bole**: flecha vino con la etiqueta «Bole» y recuadro del campo; hace clic, escribe letra por letra y deja un destello al terminar cada campo. Se aparta si la persona toca el formulario y respeta `prefers-reduced-motion`.
- **Voz**: tuteo en español de México, frases cortas con una sola instrucción, día relativo («hoy», «mañana») y rutas con flecha («Victoria → Llera»). Cada tipo de mensaje tiene varias variantes que no se repiten seguidas. Nunca promete avisos que el sitio no envía.

## Temporadas

Navidad, Año Nuevo, Día de Reyes y San Valentín se calculan por solicitud en `src/season.js`; Año Nuevo reemplaza a Navidad y Reyes y San Valentín reemplazan a ambas mientras duran.

- Día de Reyes: del 2 al 6 de enero (`public/css/reyes.css`: oro y púrpura, Estrella de Belén, polvo dorado, corona sobre el logo). San Valentín: del 7 al 14 de febrero (`public/css/san-valentin.css`: corazones rosa, corazón sobre el logo). Se fuerzan con `HOME_REYES=1` y `HOME_SAN_VALENTIN=1`.
- Comparten la base `tp-*` (cielo `partials/temporada-hero`, adorno `temporada-hat`, saludo `temporada-saludo`, adorno de la camioneta `temporada-auto` y la caravana de los Reyes Magos `temporada-reyes-caravana`); en `<body>` llevan `is-reyes` o `is-san-valentin`. Iconos: `crown`, `star` y `heart` de Lucide.

- Todas las páginas con banner incluyen `partials/season-head` (hoja de estilos de la temporada) y `partials/season-hero` (decoración del banner), y ponen `seasonClass` en el `<body>`. Así los banners se sincronizan solos.
- El saludo de la portada usa cristal oscuro con el icono en círculo vino; sin subtítulo.
- Lo decorativo (gorro, fuegos artificiales, letrero del año) vive en los CSS de temporada, nunca en las hojas de página.

### Viajes especiales (Especiales, Viaje del día, Salida)

- **Lista** (`.evx`): un panel por viaje con encabezado (icono en cuadro, nombre, ruta y días, etiquetas «Solo admin» o «Público» y «Activo»), franja de cuatro indicadores (`.evx-kpis`) y tabla de fechas (`.evx-table`). Esquinas rectas; etiquetas y botones a `--ui-radius`.
- **Acciones secundarias** (Activar, Duplicar, Eliminar) van en el menú «Más» (`.evx-menu`, un `<details>`); Eliminar en rojo y con confirmación. Habilitar o deshabilitar una fecha es un botón de solo icono con `title` y `aria-label`.
- **Fechas:** una fila de 56 px por fecha (fecha, estado, ocupación con barra, acciones). Se muestran 8 y el resto queda tras «Ver las N fechas restantes»; las pasadas van al final.
- **Formularios largos:** lo esencial arriba y lo demás en secciones plegables (`.esp-more`) con icono y chevron de Lucide; nunca el triángulo nativo de `<details>`. Los campos numéricos no muestran las flechas nativas.
- **Viaje del día** (`.dia-leg`): una tarjeta por tramo (ida y regreso) con estado, lugares, tarifas y reservas por parada. Indicador de salida (`.trip-go`) en verde si ya se realiza y en ámbar si faltan lugares.
- **Selección:** opciones tipo chip (`.trip-chip-opt`) y fechas seleccionadas se rellenan de vino con texto blanco; nunca anillo ni sombra de color.

## Patrones de página

- Contenedor `.container`, máximo 1200 px. Margen lateral mínimo 16 px en móvil.
- Puntos de corte: 560, 720, 820, 920 y 1100 px. Móvil primero: una columna y luego dos o tres.
- Portada: hero con foto y tarjeta de cristal «Próximas salidas», contenedor de pestañas (Horarios, Mapa, Info),
  carretera y pie. La dirección (`#horarios`, `#mapa`, `#info`) siempre sigue a la pestaña visible.
- Botones del banner: solo la acción propia de la página (no repetir lo que ya está en la barra superior).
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

## Ida y vuelta

- Selector "Solo ida | Ida y vuelta" con `.seg-pills` dentro de la ruta (solo pasaje). El regreso (`.return-block`) reutiliza la tira de días (`.date-strip`, que parte de la fecha de ida) y los horarios (`.slot-pill`).
- Se guardan dos reservas ligadas por `round_trip_group` (tramos `OUT` y `BACK`), con folio y boleto propios y un solo cobro. En pago y checkout el otro tramo se muestra en `.pay-leg` / `.rs-return`, separado con una línea tenue (sin franjas de color).
