// ports.ts — the shared cruise-port gazetteer.
//
// Moved out of routes/weather.ts so the Where's-My-Ship tracker can reuse the
// same coordinates for AIS destination matching and port-call detection. The
// weather route imports from here; the slugs are the public /api/weather?place=
// and /forecast.html?place= keys, so they must stay stable.

export interface CruiseLocation {
  slug: string;
  name: string;
  type: "embarkation" | "destination";
  featured?: boolean;
  lat: number;
  lon: number;
}

export const CRUISE_LOCATIONS: CruiseLocation[] = [
  // ── US EMBARKATION PORTS ─────────────────────────────────────
  { slug:"miami",              name:"Miami, Florida",              type:"embarkation", featured:true, lat:25.7732  ,  lon:-80.1608    },
  { slug:"fort-lauderdale",    name:"Fort Lauderdale, Florida",    type:"embarkation", featured:true, lat:26.1224,  lon:-80.1373  },
  { slug:"port-canaveral",     name:"Port Canaveral, Florida",     type:"embarkation", featured:true, lat:28.4119  ,  lon:-80.6282    },
  { slug:"tampa",              name:"Tampa, Florida",              type:"embarkation", featured:true, lat:27.9467  ,  lon:-82.4433    },
  { slug:"galveston",          name:"Galveston, Texas",            type:"embarkation", featured:true, lat:29.3179  ,  lon:-94.7817    },
  { slug:"new-york",           name:"New York City, New York",     type:"embarkation", featured:true, lat:40.7128,  lon:-74.0060  },
  { slug:"new-orleans",        name:"New Orleans, Louisiana",      type:"embarkation", featured:true, lat:29.9511,  lon:-90.0715  },
  { slug:"seattle",            name:"Seattle, Washington",         type:"embarkation", featured:true, lat:47.6292  ,  lon:-122.384   },
  { slug:"los-angeles",        name:"Los Angeles / San Pedro, CA", type:"embarkation", featured:true, lat:33.7405,  lon:-118.2775 },
  { slug:"honolulu",           name:"Honolulu, Hawaii",            type:"embarkation", featured:true, lat:21.3069,  lon:-157.8583 },
  { slug:"baltimore",          name:"Baltimore, Maryland",         type:"embarkation", featured:true, lat:39.2904,  lon:-76.6122  },
  { slug:"san-francisco",      name:"San Francisco, California",   type:"embarkation", featured:true, lat:37.7749,  lon:-122.4194 },
  { slug:"boston",             name:"Boston, Massachusetts",       type:"embarkation", lat:42.3601,  lon:-71.0589  },
  { slug:"charleston-sc",      name:"Charleston, South Carolina",  type:"embarkation", lat:32.7765,  lon:-79.9311  },
  { slug:"jacksonville",       name:"Jacksonville, Florida",       type:"embarkation", lat:30.3322,  lon:-81.6557  },
  { slug:"norfolk",            name:"Norfolk, Virginia",           type:"embarkation", lat:36.8508,  lon:-76.2859  },
  { slug:"san-diego",          name:"San Diego, California",       type:"embarkation", lat:32.7157,  lon:-117.1611 },
  // ── INTERNATIONAL EMBARKATION ────────────────────────────────
  { slug:"amsterdam",          name:"Amsterdam, Netherlands",      type:"embarkation", lat:52.3676,  lon:4.9041    },
  { slug:"athens-piraeus",     name:"Athens / Piraeus, Greece",    type:"embarkation", lat:37.9420,  lon:23.6469   },
  { slug:"barcelona",          name:"Barcelona, Spain",            type:"embarkation", lat:41.3851,  lon:2.1734    },
  { slug:"buenos-aires",       name:"Buenos Aires, Argentina",     type:"embarkation", lat:-34.6037, lon:-58.3816  },
  { slug:"copenhagen",         name:"Copenhagen, Denmark",         type:"embarkation", lat:55.6761,  lon:12.5683   },
  { slug:"dubai",              name:"Dubai, UAE",                  type:"embarkation", lat:25.2048,  lon:55.2708   },
  { slug:"hong-kong",          name:"Hong Kong",                   type:"embarkation", lat:22.3193,  lon:114.1694  },
  { slug:"rome-civitavecchia", name:"Rome / Civitavecchia, Italy", type:"embarkation", lat:42.0924,  lon:11.7954   },
  { slug:"singapore",          name:"Singapore",                   type:"embarkation", lat:1.3521,   lon:103.8198  },
  { slug:"southampton",        name:"Southampton, England",        type:"embarkation", lat:50.9097,  lon:-1.4044   },
  { slug:"sydney",             name:"Sydney, Australia",           type:"embarkation", lat:-33.8688, lon:151.2093  },
  { slug:"vancouver",          name:"Vancouver, Canada",           type:"embarkation", lat:49.2827,  lon:-123.1207 },
  { slug:"venice",             name:"Venice, Italy",               type:"embarkation", lat:45.4408,  lon:12.3155   },
  { slug:"yokohama",           name:"Yokohama / Tokyo, Japan",     type:"embarkation", lat:35.4437,  lon:139.6380  },

// ── PORT COORDINATES: measured, not looked up ────────────────────────────────
// 2026-09-21. Nine of these were the TOWN, not the cruise berth, and Nassau's
// was 4.17 km out against a PORT_RADIUS_KM of 4 — so a ship alongside Nassau
// could never register a port call even when the feed could hear her. That is
// a second, independent cause of the missed calls behind the false storm
// diversions (see storm-diversion.ts).
//
// The values below are the MEDIAN position of ships actually moored there
// (sog <= 0.5 kn), taken from six real ShipFinder history tracks covering
// ~78,000 fixes over 7 days. Fix counts are in the commit message. If you
// change one, change it from measurement, not from a map search.
//
// Still suspect, NOT changed for want of evidence: halfmoon-cay measured
// 13.47 km off but on only 35 fixes, and costa-maya 2.76 km on 35 — too thin
// to act on. Re-measure when a track for a ship calling there is available.
  // ── CARIBBEAN / BAHAMAS DESTINATIONS ─────────────────────────
  { slug:"nassau",           name:"Nassau, Bahamas",              type:"destination", featured:true, lat:25.0812  ,  lon:-77.343     },
  { slug:"cozumel",          name:"Cozumel, Mexico",              type:"destination", featured:true, lat:20.4825  ,  lon:-86.9759    },
  { slug:"st-thomas",        name:"St. Thomas, USVI",             type:"destination", featured:true, lat:18.3381,  lon:-64.8941  },
  { slug:"grand-cayman",     name:"Grand Cayman",                 type:"destination", featured:true, lat:19.3133,  lon:-81.2546  },
  { slug:"aruba",            name:"Aruba",                        type:"destination", featured:true, lat:12.5211,  lon:-69.9683  },
  { slug:"st-maarten",       name:"St. Maarten",                  type:"destination", featured:true, lat:18.0425,  lon:-63.0548  },
  { slug:"ocho-rios",        name:"Ocho Rios, Jamaica",           type:"destination", featured:true, lat:18.4074,  lon:-77.1031  },
  { slug:"bermuda",          name:"Bermuda",                      type:"destination", featured:true, lat:32.3078,  lon:-64.7505  },
  { slug:"san-juan",         name:"San Juan, Puerto Rico",        type:"destination", featured:true, lat:18.4655,  lon:-66.1057  },
  { slug:"cococay",          name:"CocoCay, Bahamas",             type:"destination", featured:true, lat:25.8170,  lon:-77.9390  },
  { slug:"belize-city",      name:"Belize City, Belize",          type:"destination", featured:true, lat:17.5046,  lon:-88.1962  },
  { slug:"roatan",           name:"Roatán, Honduras",             type:"destination", featured:true, lat:16.3247,  lon:-86.5365  },
  { slug:"amber-cove",       name:"Amber Cove (Puerto Plata), DR",type:"destination", lat:19.8180,  lon:-70.7800  },
  { slug:"antigua",          name:"Antigua",                      type:"destination", lat:17.0608,  lon:-61.7964  },
  { slug:"barbados",         name:"Barbados",                     type:"destination", lat:13.1939,  lon:-59.5432  },
  { slug:"cabo-san-lucas",   name:"Cabo San Lucas, Mexico",       type:"destination", lat:22.8905,  lon:-109.9167 },
  { slug:"cartagena",        name:"Cartagena, Colombia",          type:"destination", lat:10.3910,  lon:-75.4794  },
  { slug:"costa-maya",       name:"Costa Maya, Mexico",           type:"destination", lat:18.7140,  lon:-87.7090  },
  { slug:"curacao",          name:"Curaçao",                      type:"destination", lat:12.1696,  lon:-68.9900  },
  { slug:"falmouth-jamaica", name:"Falmouth, Jamaica",            type:"destination", lat:18.4936,  lon:-77.6559  },
  { slug:"grand-turk",       name:"Grand Turk, Turks & Caicos",   type:"destination", lat:21.4558,  lon:-71.1389  },
  { slug:"great-stirrup",    name:"Great Stirrup Cay, Bahamas",   type:"destination", lat:25.8244,  lon:-77.9120  },
  { slug:"halfmoon-cay",     name:"Half Moon Cay, Bahamas",       type:"destination", lat:24.7520,  lon:-76.2020  },
  { slug:"key-west",         name:"Key West, Florida",            type:"destination", lat:24.5551,  lon:-81.7800  },
  { slug:"labadee",          name:"Labadee, Haiti",               type:"destination", lat:19.7800,  lon:-72.2200  },
  { slug:"montego-bay",      name:"Montego Bay, Jamaica",         type:"destination", lat:18.4762,  lon:-77.8939  },
  { slug:"princess-cays",    name:"Princess Cays, Bahamas",       type:"destination", lat:23.4700,  lon:-75.5400  },
  { slug:"puerto-vallarta",  name:"Puerto Vallarta, Mexico",      type:"destination", lat:20.6534,  lon:-105.2253 },
  { slug:"st-kitts",         name:"St. Kitts",                    type:"destination", lat:17.3578,  lon:-62.7830  },
  { slug:"st-lucia",         name:"St. Lucia",                    type:"destination", lat:13.9094,  lon:-60.9789  },
  { slug:"tortola",          name:"Tortola, BVI",                 type:"destination", lat:18.4315,  lon:-64.6235  },
  { slug:"freeport-bahamas",   name:"Freeport, Grand Bahama",       type:"destination", lat:26.5170,  lon:-78.7780  },
  { slug:"castaway-cay",       name:"Castaway Cay, Bahamas",        type:"destination", lat:26.0850,  lon:-77.5380  },
  { slug:"ocean-cay",          name:"Ocean Cay MSC Marine Reserve, Bahamas", type:"destination", lat:25.4100, lon:-79.2100 },
  { slug:"progreso",           name:"Progreso (Yucatan), Mexico",   type:"destination", lat:21.3395,  lon:-89.6660  },
  { slug:"bonaire",            name:"Bonaire (Kralendijk)",         type:"destination", lat:12.1490,  lon:-68.2775  },
  // ── ALASKA ───────────────────────────────────────────────────
  { slug:"juneau",           name:"Juneau, Alaska",               type:"destination", lat:58.294   ,  lon:-134.4003  },
  { slug:"ketchikan",        name:"Ketchikan, Alaska",            type:"destination", lat:55.3422,  lon:-131.6461 },
  { slug:"skagway",          name:"Skagway, Alaska",              type:"destination", lat:59.4453  ,  lon:-135.3261  },
  // ── MEDITERRANEAN ────────────────────────────────────────────
  { slug:"dubrovnik",        name:"Dubrovnik, Croatia",           type:"destination", lat:42.6507,  lon:18.0944   },
  { slug:"mykonos",          name:"Mykonos, Greece",              type:"destination", lat:37.4467,  lon:25.3289   },
  { slug:"naples",           name:"Naples, Italy",                type:"destination", lat:40.8518,  lon:14.2681   },
  { slug:"santorini",        name:"Santorini, Greece",            type:"destination", lat:36.3932,  lon:25.4615   },
  { slug:"livorno",            name:"Livorno (Florence/Pisa), Italy", type:"destination", lat:43.5545, lon:10.3010  },
  { slug:"marseille",          name:"Marseille, France",            type:"destination", lat:43.3410,  lon:5.3350    },
  { slug:"messina",            name:"Messina (Sicily), Italy",      type:"destination", lat:38.1920,  lon:15.5580   },
  { slug:"salerno",            name:"Salerno (Amalfi Coast), Italy", type:"destination", lat:40.6780, lon:14.7550   },
  { slug:"la-spezia",          name:"La Spezia (Cinque Terre), Italy", type:"destination", lat:44.1035, lon:9.8290  },
  // ── MEXICAN RIVIERA / PACIFIC NORTHWEST (WMS destinations) ───
  { slug:"ensenada",         name:"Ensenada, Mexico",             type:"destination", lat:31.8667,  lon:-116.6167 },
  { slug:"victoria-bc",      name:"Victoria, BC, Canada",         type:"destination", lat:48.4284,  lon:-123.3656 },
  { slug:"sitka",            name:"Sitka, Alaska",                type:"destination", lat:57.0531,  lon:-135.3300 },
  // ── PACIFIC / OTHER ──────────────────────────────────────────
  { slug:"bali",             name:"Bali, Indonesia",              type:"destination", lat:-8.3405,  lon:115.0920  },
  { slug:"bora-bora",        name:"Bora Bora, French Polynesia",  type:"destination", lat:-16.5004, lon:-151.7415 },
  { slug:"phuket",           name:"Phuket, Thailand",             type:"destination", lat:7.8804,   lon:98.3923   },
  { slug:"reykjavik",        name:"Reykjavik, Iceland",           type:"destination", lat:64.1466,  lon:-21.9426  },
  { slug:"bergen",             name:"Bergen, Norway",               type:"destination", lat:60.3975,  lon:5.3140    },
  { slug:"halifax",            name:"Halifax, Nova Scotia",         type:"destination", lat:44.6390,  lon:-63.5640  },
  { slug:"sydney-ns",          name:"Sydney, Nova Scotia",          type:"destination", lat:46.1385,  lon:-60.1975  },
  { slug:"saint-john-nb",      name:"Saint John, New Brunswick",    type:"destination", lat:45.2705,  lon:-66.0640  },
  { slug:"newport-ri",         name:"Newport, Rhode Island",        type:"destination", lat:41.4890,  lon:-71.3190  },
];

const BY_SLUG = new Map(CRUISE_LOCATIONS.map((l) => [l.slug, l]));
export function portBySlug(slug: string): CruiseLocation | undefined {
  return BY_SLUG.get(slug);
}

// ── AIS destination-text matching ────────────────────────────────────────────
// AIS "Destination" is crew-typed free text ("MIAMI", "PORT EVERGLADES",
// "COZUMEL,MEX", "US MIA > BS NAS"). Aliases cover the common port-code and
// nickname forms; the fallback scans for a location-name token match.
const DEST_ALIASES: Record<string, string> = {
  "MIAMI": "miami", "US MIA": "miami", "MIA": "miami", "PORTMIAMI": "miami",
  "PORT EVERGLADES": "fort-lauderdale", "EVERGLADES": "fort-lauderdale",
  "FT LAUDERDALE": "fort-lauderdale", "FORT LAUDERDALE": "fort-lauderdale", "US PEF": "fort-lauderdale",
  "PORT CANAVERAL": "port-canaveral", "CANAVERAL": "port-canaveral", "US PCV": "port-canaveral", "CAPE CANAVERAL": "port-canaveral",
  "TAMPA": "tampa", "GALVESTON": "galveston", "US GLS": "galveston",
  "NEW YORK": "new-york", "NYC": "new-york", "BROOKLYN": "new-york", "MANHATTAN": "new-york", "BAYONNE": "new-york", "CAPE LIBERTY": "new-york",
  "NEW ORLEANS": "new-orleans", "NOLA": "new-orleans",
  "SEATTLE": "seattle", "LOS ANGELES": "los-angeles", "SAN PEDRO": "los-angeles",
  "HONOLULU": "honolulu", "BALTIMORE": "baltimore", "SAN FRANCISCO": "san-francisco",
  "NASSAU": "nassau", "BS NAS": "nassau",
  "COZUMEL": "cozumel", "MX CZM": "cozumel",
  "ST THOMAS": "st-thomas", "CHARLOTTE AMALIE": "st-thomas",
  "GRAND CAYMAN": "grand-cayman", "GEORGETOWN": "grand-cayman", "GEORGE TOWN": "grand-cayman",
  "ARUBA": "aruba", "ORANJESTAD": "aruba",
  "ST MAARTEN": "st-maarten", "PHILIPSBURG": "st-maarten", "SINT MAARTEN": "st-maarten",
  "OCHO RIOS": "ocho-rios", "BERMUDA": "bermuda", "KINGS WHARF": "bermuda",
  "SAN JUAN": "san-juan", "COCOCAY": "cococay", "COCO CAY": "cococay", "PERFECT DAY": "cococay",
  "BELIZE": "belize-city", "ROATAN": "roatan", "MAHOGANY BAY": "roatan",
  "AMBER COVE": "amber-cove", "PUERTO PLATA": "amber-cove", "TAINO BAY": "amber-cove",
  "ANTIGUA": "antigua", "ST JOHNS": "antigua",
  "BARBADOS": "barbados", "BRIDGETOWN": "barbados",
  "CABO": "cabo-san-lucas", "CABO SAN LUCAS": "cabo-san-lucas",
  "CARTAGENA": "cartagena", "COSTA MAYA": "costa-maya", "MAHAHUAL": "costa-maya",
  "CURACAO": "curacao", "WILLEMSTAD": "curacao",
  "FALMOUTH": "falmouth-jamaica", "GRAND TURK": "grand-turk",
  "GREAT STIRRUP": "great-stirrup", "HALF MOON CAY": "halfmoon-cay",
  "KEY WEST": "key-west", "LABADEE": "labadee",
  "MONTEGO BAY": "montego-bay", "PRINCESS CAYS": "princess-cays",
  "PUERTO VALLARTA": "puerto-vallarta", "ST KITTS": "st-kitts", "BASSETERRE": "st-kitts",
  "ST LUCIA": "st-lucia", "CASTRIES": "st-lucia", "TORTOLA": "tortola", "ROAD TOWN": "tortola",
  "JUNEAU": "juneau", "KETCHIKAN": "ketchikan", "SKAGWAY": "skagway",
  "VANCOUVER": "vancouver", "VICTORIA": "victoria-bc", "SITKA": "sitka",
  "ENSENADA": "ensenada", "LONG BEACH": "los-angeles",
  // Three-letter crew shorthand seen in the live feed (2026-09-10): NCL types
  // "GSC" for Great Stirrup Cay, Royal "CZM MX" for Cozumel.
  "GSC": "great-stirrup", "CZM": "cozumel",
  "KRALENDIJK": "bonaire", "BONAIRE": "bonaire", "PROGRESO": "progreso",
  "FREEPORT": "freeport-bahamas", "CASTAWAY": "castaway-cay", "OCEAN CAY": "ocean-cay",
  "HALIFAX": "halifax", "LIVORNO": "livorno", "MARSEILLE": "marseille",
};

// UN/LOCODE forms crews commonly type into the AIS destination field
// ("US JNU", "MX ESE", "US MIA > BS NAS"). Matched on the space-stripped
// text; the LAST code in the string wins (that's the current leg).
const DEST_LOCODES: Record<string, string> = {
  USMIA: "miami", USPEF: "fort-lauderdale", USFLL: "fort-lauderdale",
  USPCV: "port-canaveral", USPCN: "port-canaveral", USTPA: "tampa", USGLS: "galveston",
  USNYC: "new-york", USBAY: "new-york", USMSY: "new-orleans",
  USSEA: "seattle", USLAX: "los-angeles", USLGB: "los-angeles",
  USHNL: "honolulu", USBAL: "baltimore", USSFO: "san-francisco",
  USBOS: "boston", USCHS: "charleston-sc", USJAX: "jacksonville",
  USORF: "norfolk", USSAN: "san-diego", USEYW: "key-west",
  USJNU: "juneau", USKTN: "ketchikan", USSGY: "skagway", USSIT: "sitka",
  CAVAN: "vancouver", CAVIC: "victoria-bc",
  BSNAS: "nassau", MXCZM: "cozumel", MXCSL: "cabo-san-lucas",
  MXPVR: "puerto-vallarta", MXESE: "ensenada",
  JMOCJ: "ocho-rios", JMMBJ: "montego-bay", KYGEC: "grand-cayman",
  PRSJU: "san-juan", SXPHI: "st-maarten", BMBDA: "bermuda",
  BBBGI: "barbados", LCCAS: "st-lucia", KNBAS: "st-kitts",
  AGSJO: "antigua", DOPOP: "amber-cove", TCGDT: "grand-turk",
  HNRTB: "roatan", BZBZE: "belize-city", COCTG: "cartagena",
  CWWIL: "curacao", CWCUR: "curacao", VISTT: "st-thomas", BMKWF: "bermuda",
  // Bahamas private islands as crews type them: COC/CCC CocoCay, PCY/PRI Princess
  // Cays, GOC Castaway Cay (Gorda Cay), OCE Ocean Cay, GBI Freeport (Grand Bahama
  // Island; "US GBI" is a common mis-typed prefix). Seen live 2026-09-10.
  // PCC = "Perfect Day at CocoCay": Oasis of the Seas leaving Nassau, 2026-10-07.
  BSCOC: "cococay", BSCCC: "cococay", BSPCC: "cococay", BSPCY: "princess-cays", BSPRI: "princess-cays",
  BSGOC: "castaway-cay", BSOCE: "ocean-cay", BSFPO: "freeport-bahamas",
  BSGBI: "freeport-bahamas", USGBI: "freeport-bahamas", BQKRA: "bonaire",
  MXPGO: "progreso", HNRTM: "roatan",
  // Canada / New England
  CAHAL: "halifax", CASYD: "sydney-ns", CASJB: "saint-john-nb", USNPT: "newport-ri",
  // Mediterranean / Northern Europe / Australia (registry ships sail there too)
  ITLIV: "livorno", FRMRS: "marseille", ITCVV: "rome-civitavecchia", ITSAL: "salerno",
  ITMSN: "messina", ITSPE: "la-spezia", NOBGO: "bergen", ESBCN: "barcelona", AUSYD: "sydney",
};

function normalizeDest(text: string): string {
  return text.toUpperCase().replace(/[^A-Z ]+/g, " ").replace(/\s+/g, " ").trim();
}

// Crews chain "from" and "to" with arrows of any length: ">", ">>>", "->", "=>", "→", "»".
const LEG_ARROW = /(?:[-=]+)?>+|[»→⇒]+/;

/**
 * The part of a crew-typed AIS destination that says where the ship is HEADED:
 * the text after the last arrow ("SX PHI >>>US PCN" → "US PCN": St. Maarten is
 * where she has been, Port Canaveral is where she is going). With no arrow it is
 * the whole string. An arrow with nothing after it declares no destination → null.
 */
export function declaredLeg(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parts = raw.split(LEG_ARROW);
  const last = (parts[parts.length - 1] ?? "").trim();
  return last || null;
}

/**
 * Match a crew-typed AIS destination string to a known cruise location.
 * AIS destinations sometimes chain legs ("US MIA > BS NAS"): only the LAST leg
 * (the text after the last arrow) is where the ship is headed. If that leg is not
 * one we can read, the answer is null — never an earlier leg's port, which is
 * where she has already been (Star of the Seas, 2026-12-18: "SX PHI >>>US PCN"
 * was shown as St. Maarten, a port she had just left, because "US PCN" was
 * unknown and the scan fell back to the first port in the string).
 */
export function matchDestination(raw: string | null | undefined): CruiseLocation | null {
  const leg = declaredLeg(raw);
  if (!leg) return null;
  const norm = normalizeDest(leg);
  if (!norm) return null;
  // LOCODE pass first — "US JNU" style codes are unambiguous when present.
  const compact = norm.replace(/ /g, "");
  let locodeHit: string | null = null;
  let locodeIdx = -1;
  for (const [code, slug] of Object.entries(DEST_LOCODES)) {
    const idx = compact.lastIndexOf(code);
    if (idx > locodeIdx) { locodeIdx = idx; locodeHit = slug; }
  }
  if (locodeHit) return BY_SLUG.get(locodeHit) ?? null;
  let hit: string | null = null;
  for (const [alias, slug] of Object.entries(DEST_ALIASES)) {
    const idx = norm.lastIndexOf(alias);
    if (idx === -1) continue;
    // Require word boundaries so "MIA" can't match inside "MIAMI"'s neighbors.
    const before = idx === 0 ? " " : norm[idx - 1];
    const after = idx + alias.length >= norm.length ? " " : norm[idx + alias.length];
    if (before !== " " || after !== " ") continue;
    if (hit === null || alias.length > 2) hit = slug;
  }
  if (hit) return BY_SLUG.get(hit) ?? null;
  // Fallback: first location whose leading name token appears in the text.
  for (const loc of CRUISE_LOCATIONS) {
    const token = normalizeDest(loc.name.split(",")[0]);
    if (token.length >= 5 && norm.includes(token)) return loc;
  }
  return null;
}

/**
 * Match a WRITTEN port name — an itinerary line such as "Cabo Rojo-Pedernales,
 * Dominicana" — to a curated location. Same vocabulary as matchDestination,
 * but a hit must be spelled out: the location's own leading name ("Cabo San
 * Lucas") or an alias of five letters or more. The short crew shorthand that
 * the AIS matcher needs ("CABO", "NOLA", "GSC") is never typed on an itinerary,
 * and taken literally it put Cabo Rojo in the Dominican Republic 2,900 nm
 * west at Cabo San Lucas — 27 Caribbean port calls that pinned MSC Poesia,
 * Norwegian Sun, Nieuw Amsterdam and Independence of the Seas to Tropical
 * Storm Vance off Baja (2026-10-29). AIS tracking is untouched.
 */
export function matchPortName(raw: string | null | undefined): CruiseLocation | null {
  const hit = matchDestination(raw);
  if (!hit || !raw) return null;
  const norm = ` ${normalizeDest(raw)} `;
  const spelled = [
    normalizeDest(hit.name.split(",")[0]!.split(" (")[0]!.split(" /")[0]!),
    ...Object.entries(DEST_ALIASES).filter(([a, slug]) => slug === hit.slug && a.replace(/ /g, "").length >= 5).map(([a]) => a),
  ];
  return spelled.some((t) => t && norm.includes(` ${t} `)) ? hit : null;
}

// ── Proximity (port-call detection) ──────────────────────────────────────────
const EARTH_RADIUS_KM = 6371;
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** Nearest known cruise location within `maxKm` of the point, or null. */
export function nearestPort(lat: number, lon: number, maxKm = 4): CruiseLocation | null {
  let best: CruiseLocation | null = null;
  let bestDist = maxKm;
  for (const loc of CRUISE_LOCATIONS) {
    const d = distanceKm(lat, lon, loc.lat, loc.lon);
    if (d <= bestDist) { best = loc; bestDist = d; }
  }
  return best;
}
