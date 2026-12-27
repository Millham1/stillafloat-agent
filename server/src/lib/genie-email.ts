// genie-email.ts — what a traveler is sent when they finish the Cruise Genie, in the language of the page they used.
// Pure: routes/genie.ts sends it, genie-es.test.ts reads it.
import { callWhenText } from "./flexpay-call";
import { spanishDay, type GenieLang } from "./genie-es";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export interface GenieEmailFacts {
  lang: GenieLang;
  firstName: string;
  shipName: string | null;
  /** The sailing's first day, "2027-05-01". null when no sailing was picked. */
  sailingStart: string | null;
  /** The call as it was put on the calendar, or null when nothing was added. */
  callStart: string | null;
  phone: string | null;
}

export function genieClientEmail(f: GenieEmailFacts): { fromName: string; subject: string; html: string } {
  if (f.lang === "es") {
    const ship = f.shipName ? `, junto con el ${esc(f.shipName)}${f.sailingStart ? `, que zarpa el ${esc(spanishDay(f.sailingStart))}` : ""}` : "";
    const call = f.callStart ? `
<p>Nuestra llamada queda para el ${esc(callWhenText(f.callStart, "es").replace(/ a las 1:/, " a la 1:"))}${f.phone ? `. Te llamo al ${esc(f.phone)}` : ""}.</p>` : "";
    return {
      fromName: "Mark de Still Afloat",
      subject: "Ya tengo tu viaje. Esto es lo que sigue",
      html: `<div lang="es-419" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#07183f;max-width:560px">
<p>Hola, ${esc(f.firstName)}:</p>
<p>Tus respuestas me llegaron${ship}. Voy a revisarlo todo yo mismo, y después me pongo en contacto para repasarlo contigo.</p>${call}
<p>La tarifa de la pantalla es el precio que la naviera anuncia hoy. Antes de darte un número final la comparo con las tarifas de grupo y los extras que puedo conseguirte, así que tu cotización puede salir mejor de lo que mostraba la pantalla.</p>
<p>No hay nada reservado y no se debe nada. Si se te ocurre algo más que yo deba saber, responde a este correo.</p>
<p>Mark Millham<br>Still Afloat Cruising</p></div>`,
    };
  }
  return {
    fromName: "Mark at Still Afloat",
    subject: "I have your trip. Here is what happens next",
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#07183f;max-width:560px">
<p>Hi ${esc(f.firstName)},</p>
<p>Your answers came through${f.shipName ? `, along with ${esc(f.shipName)}${f.sailingStart ? ` on ${esc(f.sailingStart)}` : ""}` : ""}. I will go through all of it myself and then get in touch to walk it with you.</p>${f.callStart ? `
<p>I have us down for a phone call on ${esc(callWhenText(f.callStart, "en"))}${f.phone ? `. I will ring you at ${esc(f.phone)}` : ""}.</p>` : ""}
<p>The fare you saw is the cruise line's advertised price today. Before I give you a final number I check it against the group rates and extras I can get you, so your quote may come back better than what the screen showed.</p>
<p>Nothing is booked and nothing is owed. If you think of something you forgot to tell me, reply to this email.</p>
<p>Mark Millham<br>Still Afloat Cruising</p></div>`,
  };
}
