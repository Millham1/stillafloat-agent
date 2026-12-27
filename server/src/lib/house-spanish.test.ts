import { test } from "node:test";
import assert from "node:assert/strict";
import { houseSpanish, isEnglish, rowsInHouseSpanish, toTu } from "./house-spanish";

test("the sentences read on dev come back in tú", () => {
  assert.equal(toTu("sin sacrificar nada de la paz que buscás"), "sin sacrificar nada de la paz que buscas");
  assert.equal(toTu("cuando necesitás escapar sin salir del buque"), "cuando necesitas escapar sin salir del buque");
  assert.equal(toTu("nadie juzga si te sentás en pijama"), "nadie juzga si te sientas en pijama");
  assert.equal(toTu("Es un lugar donde podés pasar la tarde, encima o debajo de vos."), "Es un lugar donde puedes pasar la tarde, encima o debajo de ti.");
});

test("vos after a preposition, with con, and alone", () => {
  assert.equal(toTu("Va con vos. Para vos y para mí. Vos decides; si vos quieres."), "Va contigo. Para ti y para mí. Tú decides; si tú quieres.");
  assert.equal(toTu("Querés paz: sos de los que seguís el sol."), "Quieres paz: eres de los que sigues el sol.");
});

test("tú text, futures, ordinary words and names are left as they are", () => {
  for (const s of [
    "Estás más atrás, detrás del bufé; además, quizás jamás lo notarás.",
    "Tendrás luz y sentirás el mar a través del balcón después del café.",
    "El interés del país; Tomás y Nicolás van a París. Un SOS no hace falta.",
    "Verás el revés de los bufés cuando estés a bordo. Yo lo elegí. Buscas paz y tienes balcón.",
    "Camarote 8184 · Cubierta 8, The Haven, Perfect Day at CocoCay.",
  ]) assert.equal(toTu(s), s);
});

test("a stored list: only the words change, and a list that is not one passes through", () => {
  assert.deepEqual(rowsInHouseSpanish([{ cabin: 8184, rank: 1, reason: "Conseguís paz" }, { cabin: 2 }]), [{ cabin: 8184, rank: 1, reason: "Consigues paz" }, { cabin: 2 }]);
  assert.equal(rowsInHouseSpanish(null), null);
});

test("the English words read on dev come back in Spanish", () => {
  assert.equal(houseSpanish("Cabin 10182 te pone en un balcón; el Deck 10 está bien, y en Deck 7 estás en medio."), "Camarote 10182 te pone en un balcón; la Cubierta 10 está bien, y en Cubierta 7 estás en medio.");
  assert.equal(houseSpanish("está donde va en serio la steadiness: cubierta 4"), "está donde va en serio la estabilidad: cubierta 4");
  assert.equal(houseSpanish("Interior midship en Cubierta 2, donde la motion es estable. Es el trade-off."), "Interior a mitad del barco en Cubierta 2, donde el movimiento es estable. Es el intercambio.");
  assert.equal(houseSpanish("Cubierta media, starboard, ventana. El lifeboat está cerca, así que el tie-breaker es la vista."), "Cubierta media, estribor, ventana. El bote salvavidas está cerca, así que el desempate es la vista.");
});

test("text that is English whole is refused; Spanish with room names in it is not", () => {
  for (const s of ["Quiet midship cabin where steadiness and sleep go together", "Midship stillness, one deck higher, cleaner underfoot", "Stability in the middle of Deck 8, cabins above and below your wall"]) {
    assert.equal(isEnglish(s), true, s);
    assert.equal(houseSpanish(s), "", s);
  }
  for (const s of ["Edge Infinite Veranda", "Family Suite baja en el barco", "Balcón Yacht Club en la Cubierta 11", "Perfect Day at CocoCay queda a un paso de tu balcón", "Midship Balcony en la Cubierta 9, con vista al mar"]) assert.equal(houseSpanish(s), s);
});
