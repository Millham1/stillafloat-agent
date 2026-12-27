import { test } from "node:test";
import assert from "node:assert/strict";
import { rowsToTu, toTu } from "./spanish-tu";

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
  assert.deepEqual(rowsToTu([{ cabin: 8184, rank: 1, reason: "Conseguís paz" }, { cabin: 2 }]), [{ cabin: 8184, rank: 1, reason: "Consigues paz" }, { cabin: 2 }]);
  assert.equal(rowsToTu(null), null);
});
