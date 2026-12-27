// genie-es.ts — the Cruise Genie's own lines in Spanish: why a ship fits, and what to fix when a step is refused.
//
// Mark's ruling #8 on the site review (2026-12-26: "build the spanish version"). The English lines stay where they
// are, in genie-interview.ts and routes/genie.ts, and are the key here: a line is chosen in English by the same code
// for both languages and put into Spanish on its way out. genie-es.test.ts fails when an English line a visitor can
// be shown has no Spanish one here, so a reworded line cannot reach the Spanish page in English.
//
// Copy rules: neutral wording (es-419), "tú"; never tells the traveler what they said or asked for
// (lib/no-you-said.ts); names of lines, ships and their products stay in English (lib/spanish-names.ts).

import { fareSaid } from "./genie-pricing";

export type GenieLang = "en" | "es";

const LINES: Readonly<Record<string, string>> = {
  // ── why she fits ──
  "She does not own an indoor voice, and the party is still going when the bakers clock in.": "Este barco no conoce la voz baja, y la fiesta sigue cuando los panaderos llegan a trabajar.",
  "Bedtime is a suggestion aboard her, and a widely ignored one.": "La hora de dormir es una sugerencia a bordo, y casi nadie le hace caso.",
  "Lively, minus the chaos. A conga line may form; nobody gets drafted into it.": "Animado, sin el caos. Puede que se arme una conga, pero a nadie lo reclutan.",
  "Enough going on to feel like a party, with an exit always in sight.": "Hay suficiente ambiente para sentirse de fiesta, con la salida siempre a la vista.",
  "Quiet enough to hear your own book. The loudest thing aboard is the ice machine.": "Tan tranquilo que se oye pasar la página del libro. Lo más ruidoso a bordo es la máquina de hielo.",
  "A calm ship. Her idea of a wild night is a second dessert.": "Un barco en calma. Su idea de una noche loca es un segundo postre.",
  "Eating is what she does best. Pack the stretchy pants and call it research.": "Comer es lo que mejor se hace a bordo. Empaca los pantalones con elástico y llámalo investigación.",
  "Her kitchens are the main event. The gym exists mostly as a rumor.": "Las cocinas son el evento principal. Del gimnasio solo se oyen rumores.",
  "The food is good and it knows its place: dinner, not a second job.": "La comida es buena y sabe cuál es su lugar: una cena, no un segundo trabajo.",
  "Good meals, no homework. Nobody needs a spreadsheet to eat well aboard her.": "Se come bien y sin tarea. Nadie necesita una hoja de cálculo para cenar rico a bordo.",
  "She keeps the food simple, so nobody pays for a restaurant they would walk past on the way to the pizza.": "Comida sencilla, para que nadie pague por un restaurante que se iba a saltar camino a la pizza.",
  "Simple food, done right, and the fare is not padded with restaurants that go unvisited.": "Comida sencilla y bien hecha, y la tarifa no viene inflada con restaurantes que nadie visita.",
  "More to do than one week can hold. A nap has to be booked like a dentist appointment.": "Hay más que hacer de lo que cabe en una semana. La siesta se agenda como una cita con el dentista.",
  "Her daily schedule reads like a dare. Nobody finishes it; a few brave souls try.": "El programa del día parece un reto. Nadie lo termina, aunque unos cuantos valientes lo intentan.",
  "Plenty to do, and plenty of deck chairs for pretending it isn't there.": "Hay mucho que hacer, y muchas sillas de cubierta para fingir que no.",
  "Busy when the mood strikes, and a deck chair with no agenda when it doesn't.": "Actividad cuando hay ganas, y una silla de cubierta sin agenda cuando no las hay.",
  "Her main activity is the horizon. It runs all day and nobody takes attendance.": "La actividad principal es el horizonte. Funciona todo el día y nadie pasa lista.",
  "Doing nothing is a full-day event aboard her, and it never sells out.": "No hacer nada es un evento de día completo a bordo, y nunca se agotan los lugares.",
  "She runs on set times, so the day comes pre-assembled. No decisions before coffee.": "Todo tiene su horario, así que el día ya viene armado. Cero decisiones antes del café.",
  "Dinner at a set time, shows at a set time. The only thing left to plan is the nap.": "La cena a su hora, el show a su hora. Lo único que queda por planear es la siesta.",
  "Set times for anyone who loves a schedule, and nobody checks who skipped.": "Horarios fijos para quien los disfruta, y nadie revisa quién faltó.",
  "A schedule for the planners, with plenty of room to ignore it.": "Un programa para los que planean, con espacio de sobra para ignorarlo.",
  "Eat when hungry, show up whenever. Her schedule is more of a rumor.": "Se come cuando hay hambre y se llega cuando se llega. El horario es más bien un rumor.",
  "No bells, no set tables. Dinner happens when the stomach files a complaint.": "Sin campanas ni mesas asignadas. Se cena cuando el estómago presenta una queja.",
  "She is one of the big ones. Getting lost on the way to dinner counts as an excursion.": "Es de los grandes. Perderse camino a la cena cuenta como excursión.",
  "A small floating city. Dinner is a short commute.": "Una pequeña ciudad flotante. Ir a cenar es un trayecto corto.",
  "Big enough for choices, small enough to learn by day two.": "Grande para tener de dónde escoger, pequeño para aprendérselo al segundo día.",
  "The right-sized ship: options every night, and no map needed by midweek.": "El tamaño justo: opciones cada noche, y a media semana ya nadie necesita el mapa.",
  "A smaller ship: shorter lines, and by midweek the bartender knows the order.": "Un barco más pequeño: filas más cortas, y a media semana el bartender ya se sabe el trago de cada quien.",
  "Fewer people, shorter waits, and the elevator shows up empty now and then.": "Menos gente, menos espera, y de vez en cuando el ascensor llega vacío.",
  "Her crowd talks to strangers. By day three the elevator is a reunion.": "Aquí la gente habla con desconocidos. Al tercer día, el ascensor es un reencuentro.",
  "Strangers turn into dinner plans aboard her. Bring a few extra stories.": "Los desconocidos se vuelven compañeros de cena. Lleva un par de anécdotas de más.",
  "Nobody aboard gets pushed into joining anything. The trivia host takes no for an answer.": "A nadie lo empujan a participar en nada. El de la trivia acepta un no por respuesta.",
  "A crowd that minds its own business, and does it politely.": "Gente que anda en lo suyo, y con muy buenos modales.",
  "Her fares sit at the low end, which leaves money for the drinks that come with umbrellas in them.": "Sus tarifas están entre las más bajas, y eso deja dinero para los tragos con sombrillita.",
  "Easy on the wallet. The savings can go toward the shore day, or toward a second shore day.": "Amable con el bolsillo. Lo que se ahorra puede ir al día en puerto, o a un segundo día en puerto.",
  "A step up in polish, for a trip where \"good enough\" was never on the menu.": "Un escalón más de elegancia, para un viaje en el que el \"más o menos\" nunca estuvo en el menú.",
  "Polished from the lobby up. She is where a no-compromise trip belongs.": "Impecable desde el lobby hasta la última cubierta. Aquí es donde va un viaje sin concesiones.",
  "Built for kids, top to bottom. The grown-ups get to finish a sentence.": "Hecho para los niños, de punta a punta. Los adultos logran terminar una frase.",
  "A kid factory in the best sense. They disappear after breakfast and come back tired.": "El paraíso de los niños. Desaparecen después del desayuno y regresan cansados.",
  "She leans adult. The pool is a cannonball-free zone.": "De ambiente más adulto. En la piscina nadie se tira de bomba.",
  "Grown-up by design. The loudest splash is an ice cube.": "Pensado para adultos. El chapuzón más ruidoso es el de un hielo en el vaso.",

  // ── the one place she is furthest off (after "En qué no coincide del todo:") ──
  "she runs louder than the brief; earplugs cover the late show": "es más ruidoso de lo que pide este viaje; unos tapones para los oídos resuelven el show de la noche",
  "she is louder than the brief, mostly after dark": "hace más ruido del que pide este viaje, sobre todo de noche",
  "she runs quieter than the brief; the midnight crowd is mostly the moon": "es más tranquilo de lo que pide este viaje; a medianoche, la única despierta es la luna",
  "her food is plainer than a food lover would pick": "su comida es más sencilla de lo que elegiría un amante de la buena mesa",
  "she has more going on than this trip needs, and ignoring it is free": "tiene más movimiento del que necesita este viaje, e ignorarlo es gratis",
  "she has less to do than a go-getter would pick": "tiene menos que hacer de lo que elegiría alguien que no se queda quieto",
  "she is looser than a planner would pick, with fewer set times": "es más relajado de lo que elegiría quien planea todo, con menos horarios fijos",
  "she runs on a schedule more than a free spirit would pick": "se rige por horarios más de lo que elegiría un espíritu libre",
  "she is a bigger ship than the brief; bring walking shoes": "es un barco más grande de lo que pide este viaje; lleva zapatos cómodos",
  "she is a smaller ship than the brief": "es un barco más pequeño de lo que pide este viaje",
  "her crowd is chattier than a quiet table would pick": "su gente es más conversadora de lo que elegiría una mesa tranquila",
  "her fares run higher than the number on the table": "sus tarifas están por encima del número que hay sobre la mesa",
  "her fares sit above the number on the table": "sus tarifas quedan más arriba del número que hay sobre la mesa",

  // ── the trip, when something in it needs fixing (genie-interview parseTrip) ──
  "Tell me how many adults are going (1 to 12).": "Dime cuántos adultos van (de 1 a 12).",
  "That is more children than one booking holds here. Put the number in the note and I will work it by hand.": "Son más niños de los que caben en una sola reserva aquí. Escribe el número en la nota y lo trabajo a mano.",
  "Each child needs an age from 0 to 17, as of the sailing date.": "Falta la edad de cada niño, de 0 a 17 años, en la fecha de salida.",
  "Tell me how many rooms you need (1 to 8).": "Dime cuántos camarotes necesitas (de 1 a 8).",
  "There are more rooms than there are travelers. Lower the rooms or add the travelers.": "Hay más camarotes que viajeros. Baja el número de camarotes o agrega viajeros.",
  "Every room needs at least one adult in it. Lower the rooms or add an adult.": "Cada camarote necesita al menos un adulto. Baja el número de camarotes o agrega un adulto.",
  "That is more than five people to a room. Add a room.": "Son más de cinco personas por camarote. Agrega un camarote.",
  "Pick the first and last day you could sail.": "Elige el primer y el último día en que podrías zarpar.",
  "The first day you could sail has already passed. Pick a later one.": "El primer día elegido ya pasó. Elige uno más adelante.",
  "The last day you could sail is before the first. Swap them.": "El último día quedó antes que el primero. Intercámbialos.",
  "Tell me how long a trip you want, in nights (2 to 30).": "Dime cuántas noches debe durar el viaje (de 2 a 30).",
  "Pick where you want to go, or pick Surprise me.": "Elige un destino, o elige Sorpréndeme.",
  "Tell me how you picture using your room, or pick No idea.": "Dime cómo te imaginas usando tu habitación, o elige Ni idea.",
  "Pick what matters most once you are aboard.": "Elige qué es lo que más importa ya a bordo.",
  "Pick how the trip budget works.": "Elige cómo anda el presupuesto del viaje.",

  // ── the steps, when one is refused (routes/genie.ts) ──
  "Too many requests. Give it a few minutes and try again.": "Demasiadas solicitudes seguidas. Espera unos minutos e intenta de nuevo.",
  "This interview has expired. Start again from the top.": "Esta entrevista ya venció. Empieza de nuevo desde el principio.",
  "Too many tries from this connection. Give it an hour, or email mark@stillafloatcruising.com.": "Demasiados intentos desde esta conexión. Espera una hora, o escríbeme a mark@stillafloatcruising.com.",
  "Add your first name.": "Falta tu nombre.",
  "Add your last name.": "Falta tu apellido.",
  "That email address does not look right. Check it and try again.": "Ese correo no parece correcto. Revísalo e intenta de nuevo.",
  "The spam check did not pass. Refresh the page and try again.": "La verificación contra spam no pasó. Actualiza la página e intenta de nuevo.",
  "Something broke on my end. Email mark@stillafloatcruising.com and I will take it from there.": "Algo falló de mi lado. Escríbeme a mark@stillafloatcruising.com y yo sigo desde ahí.",
  "One of the questions about you has no answer. Go back and pick one.": "Una de las preguntas sobre ti quedó sin respuesta. Regresa y elige una.",
  "I could not match a ship just now. Try again in a minute.": "No pude encontrar tu barco en este momento. Intenta de nuevo en un minuto.",
  "Answer the trip questions first.": "Primero contesta las preguntas del viaje.",
  "Pick a ship first.": "Primero elige un barco.",
  "I do not know that ship.": "No conozco ese barco.",
  "I could not read the sailing list just now. Try again in a minute.": "No pude leer la lista de salidas en este momento. Intenta de nuevo en un minuto.",
  "Pick one of the sailing dates on the list.": "Elige una de las fechas de salida de la lista.",
  "I could not get the fare just now. Try again in a minute.": "No pude obtener la tarifa en este momento. Intenta de nuevo en un minuto.",
  "Your answers did not send. Try the button again, or email mark@stillafloatcruising.com.": "Tus respuestas no se enviaron. Prueba el botón otra vez, o escríbeme a mark@stillafloatcruising.com.",
};

/** Is there a Spanish line for this English one? */
export const hasSpanish = (line: string): boolean => Object.hasOwn(LINES, line);

/** A line a visitor reads, in the page's language. A line with no Spanish comes back as it is: the test is what stops that. */
export const genieLine = (line: string, lang: GenieLang): string => (lang === "es" && hasSpanish(line) ? LINES[line]! : line);

/** Every Spanish line, for the copy checks. */
export const spanishLines = (): string[] => Object.values(LINES);

/**
 * The shared ship picker (routes/cabins.ts suggestShips) words its Spanish for "la naviera" ("Las elegí…", "Quizá no la
 * tenías en el radar"). On the Genie the line sits under "Dos barcos en los que yo te embarcaría", so it speaks of the ship.
 */
export const ofTheShip = (text: string, lang: GenieLang): string => (lang === "en" ? text : text
  .replace(/^Las elegí /, "Los elegí ").replace(/^La elegí /, "Lo elegí ")
  .replace("no la tenías en el radar", "no lo tenías en el radar").replace("reseña la pone", "reseña lo pone"));

/** A ship's fit lines, in the page's language. Chosen (and varied) in English first, so both languages show the same reasons. */
export function fitIn<T extends { fits: readonly string[]; miss: string | null }>(fit: T, lang: GenieLang): T {
  if (lang === "en") return fit;
  return { ...fit, fits: fit.fits.map((f) => genieLine(f, lang)), miss: fit.miss === null ? null : genieLine(fit.miss, lang) };
}

/** "2027-05-01" -> "sábado, 1 de mayo de 2027". */
export function spanishDay(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("es-US", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** The words of a fare with no figure ("Sold Out."), in the page's language. Fares are read, cached and saved in English for Mark. */
const saidIn = (said: string | null | undefined, lang: GenieLang) => {
  if (!said || lang === "en") return said;
  const status = said === fareSaid({ price: null, status: "sold_out" }, "en") ? "sold_out" : "unavailable";
  return fareSaid({ price: null, status }, lang);
};

/** A fare list as the page shows it. */
export const faresIn = <F extends { said?: string | null }>(fares: readonly F[], lang: GenieLang): F[] =>
  lang === "en" ? [...fares] : fares.map((f) => ({ ...f, said: saidIn(f.said, lang) }));

/** A sailing on the list as the page shows it: its own fares, and the words for the suggested room when it has no figure. */
export function sailingIn<S>(sailing: S, lang: GenieLang): S {
  if (lang === "en") return sailing;
  const s = sailing as S & { wantedSaid?: string | null; fares?: { said?: string | null }[] };
  return { ...s, ...(s.wantedSaid !== undefined ? { wantedSaid: saidIn(s.wantedSaid, lang) } : {}), ...(s.fares ? { fares: faresIn(s.fares, lang) } : {}) };
}
