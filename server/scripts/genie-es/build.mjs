// build.mjs — makes the Spanish Cruise Genie page from the English one.
//
//   node scripts/genie-es/build.mjs           write server/public/es/vacation-genie.html
//   node scripts/genie-es/build.mjs --check   exit 1 when the page on disk is not what the build makes
//
// One page, two languages: the steps, the rules and the look live in public/vacation-genie.html only, and the
// Spanish words live in strings.txt beside this file. Each entry there names a piece of the English page and
// what stands in its place. An entry must be found exactly as many times as it says (once, unless it says
// otherwise); an English line that was reworded is then a failed build and a failed test, never a Spanish page
// with an English sentence in it. src/lib/genie-es-page.test.ts runs this on every test run.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** strings.txt -> [{ count, en, es }]. An entry: "@@" (or "@@ 3" for three places, "@@ any" for zero or more), the English, "==>", the Spanish. A line that starts with "# " is a note. */
export function readStrings(text) {
  return text.split(/^(?=@@)/m).filter((b) => b.startsWith("@@")).map((block) => {
    const [, head, body] = /^@@[ \t]*([^\n]*)\n([\s\S]*)$/.exec(block);
    const cut = body.split("\n==>\n");
    if (cut.length !== 2) throw new Error(`strings.txt: an entry needs one "==>" line: ${body.slice(0, 80)}`);
    return { count: head.trim() === "any" ? null : Number(head.trim() || 1), en: cut[0], es: cut[1].replace(/^# .*$/gm, "").replace(/\n+$/, "") };
  });
}

/** The English page with every entry applied, in order. Throws, naming each entry that did not fit. */
export function buildSpanish(english, stringsText) {
  let page = english;
  const wrong = [];
  for (const { count, en, es } of readStrings(stringsText)) {
    const parts = page.split(en);
    if (count !== null && parts.length - 1 !== count) { wrong.push(`found ${parts.length - 1}, expected ${count}: ${en.slice(0, 140)}`); continue; }
    page = parts.join(es);
  }
  if (wrong.length) throw new Error(`The English page changed and strings.txt did not follow:\n  ${wrong.join("\n  ")}`);
  return page;
}

export function paths(serverDir) {
  return {
    english: path.join(serverDir, "public", "vacation-genie.html"),
    strings: path.join(serverDir, "scripts", "genie-es", "strings.txt"),
    spanish: path.join(serverDir, "public", "es", "vacation-genie.html"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[1].endsWith("build.mjs")) {
  const p = paths(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const made = buildSpanish(readFileSync(p.english, "utf8"), readFileSync(p.strings, "utf8"));
  if (process.argv.includes("--check")) {
    let had = ""; try { had = readFileSync(p.spanish, "utf8"); } catch { /* not built yet */ }
    if (had !== made) { console.error("es/vacation-genie.html is not what the build makes. Run: node scripts/genie-es/build.mjs"); process.exit(1); }
    console.log("es/vacation-genie.html is up to date");
  } else { writeFileSync(p.spanish, made); console.log(`wrote ${p.spanish}`); }
}
