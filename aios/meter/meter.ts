// De kostenmeter van de module SEO (Re-Positive/seo-engine#16, spec #12). Elke installatie van open-seo
// stuurt zijn DataForSEO-calls hierheen (DATAFORSEO_API_URL, schil-commit in de fork) met een
// klanttoken als sleutel. De meter herkent de klant, stuurt de call met onze echte sleutel door, en
// boekt wat DataForSEO rekende in platform.usage_events (module seo) van het project AI OS. Onze sleutel staat alleen hier.
//
// Het klanttoken is base64("<client_id>:<hmac>"), met de HMAC-SHA256 over de client_id onder
// METER_SLEUTEL. Zo hoeft de meter geen tokenlijst op te zoeken, en heeft een token dezelfde vorm als
// een DataForSEO-sleutel (login:password), die open-seo verwacht.
import type { Sql } from "postgres";

export type MeterOmgeving = {
  dataforseoUrl: string;
  sandboxUrl: string;
  dataforseoSleutel: string;
  meterSleutel: string;
  sql: Sql;
  // Boeken gebeurt na het antwoord (ctx.waitUntil in de Worker), zodat grote antwoorden doorstromen.
  naBoeking(boeking: Promise<unknown>): void;
  // Ander werk na het antwoord (ook ctx.waitUntil): een melding bij een weigering, zodat een trage of haperende
  // Google Chat het antwoord aan open-seo niet ophoudt.
  naAntwoord(werk: Promise<unknown>): void;
  // Een melding naar Google Chat: een fout in de opzet (geen Maandgrens, betaald maar niet geboekt).
  meld(tekst: string): Promise<void>;
  // Alleen voor toetsen: de pauze vóór een nieuwe poging om te boeken. Standaard een echte timer.
  pauze?(ms: number): Promise<void>;
  // Alleen voor toetsen: kortere tijdslimieten (ms) dan TOETSLIMIET en BOEKLIMIET, zodat een toets snel blijft.
  limieten?: { toets?: number; boeken?: number };
};

// Hoe lang de toets vooraf mag duren: daarna wacht de gebruiker niet langer en krijgt hij de weigering, zoals bij een
// toets die faalt. Ruim boven een gewone toets (milliseconden via Hyperdrive), ver onder de 30 s van postgres.js.
export const TOETSLIMIET = 4000;
// Hoe lang het boeken van één verzoek mag duren, alle regels en pogingen samen. waitUntil geeft na het antwoord ongeveer
// 30 s; met 20 s blijft er tijd over om de melding naar Google Chat te sturen voordat de Worker wordt afgebroken.
export const BOEKLIMIET = 20000;

class Tijdslimiet extends Error {}

// Weigert na ms met een Tijdslimiet. De query zelf loopt door: komt hij daarna nog aan, dan is dat bij boek_voor geen
// probleem (dezelfde sleutel boekt niet dubbel) en bij toets_voor niet te zien.
async function binnen<T>(p: PromiseLike<T>, ms: number, wat: string): Promise<T> {
  let klok: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, nee) => {
        klok = setTimeout(() => nee(new Tijdslimiet(`${wat} duurde langer dan ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(klok);
  }
}

type Taak = { id?: unknown; cost?: unknown };

const tekst = new TextEncoder();

function hex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sleutel(geheim: string) {
  return crypto.subtle.importKey(
    "raw",
    tekst.encode(geheim),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function klanttoken(
  meterSleutel: string,
  clientId: string,
): Promise<string> {
  const hmac = hex(
    await crypto.subtle.sign(
      "HMAC",
      await sleutel(meterSleutel),
      tekst.encode(clientId),
    ),
  );
  return Buffer.from(`${clientId}:${hmac}`).toString("base64");
}

// De client_id bij een geldig token, anders null. Vergelijken gebeurt via verify (vaste tijd).
async function klantVan(
  authorization: string | null,
  meterSleutel: string,
): Promise<string | null> {
  const basic = authorization?.match(/^Basic\s+([A-Za-z0-9+/=]+)$/);
  if (!basic) return null;
  const [clientId, hmac, ...rest] = Buffer.from(basic[1], "base64")
    .toString("utf8")
    .split(":");
  if (
    rest.length ||
    !clientId ||
    !/^[A-Za-z0-9_]+$/.test(clientId) ||
    !/^[0-9a-f]{64}$/.test(hmac ?? "")
  )
    return null;
  const bytes = new Uint8Array(hmac.match(/../g)!.map((h) => parseInt(h, 16)));
  return (await crypto.subtle.verify(
    "HMAC",
    await sleutel(meterSleutel),
    bytes,
    tekst.encode(clientId),
  ))
    ? clientId
    : null;
}

// Zoals DataForSEO zelf een verkeerde sleutel weigert, zodat open-seo het als fout toont. Ook een vol
// budget antwoordt zo: alleen een 401 toont open-seo in elk onderdeel met dezelfde tekst, en die tekst
// vervangt de schil door de Nederlandse budgetmelding (seo-engine#17). De log zegt welke van de twee.
function geweigerd() {
  return Response.json(
    {
      status_code: 40100,
      status_message: "You are not authorized to access this resource.",
    },
    { status: 401 },
  );
}

// Gratis bij DataForSEO: naslag (saldo, locaties, talen) en het ophalen van al betaalde taken. Die
// gaan ook bij een vol budget door.
function gratis(pad: string) {
  return (
    pad.startsWith("/v3/appendix/") ||
    /\/(locations|languages|tasks_ready|id_list|errors)(\/|$)/.test(pad) ||
    pad.includes("/task_get/")
  );
}

// De poort van het platform (platform/014, platform-ADR-0005): platform.toets_voor vóór een betaalde call,
// platform.boek_voor erna. De meter kent de prijs van een DataForSEO-call niet vooraf, dus toetst hij met de kleinste
// lijstprijs (één micro-dollar): een call gaat door zolang de Maandgrens nog niet op is, zoals voorheen.
const LIJSTPRIJS = 0.000001;

// Wat platform.toets_voor teruggeeft als hij weigert (check_violation met de reden in DETAIL).
type Weigering = "geen_maandgrens" | "maandgrens_bereikt" | "onbekende_handeling";

function weigering(fout: unknown): Weigering | null {
  const f = fout as { code?: unknown; detail?: unknown };
  if (
    f?.code === "23514" &&
    (f.detail === "geen_maandgrens" ||
      f.detail === "maandgrens_bereikt" ||
      f.detail === "onbekende_handeling")
  )
    return f.detail;
  return null;
}

// Een fout in de opzet (geen Maandgrens, een pad zonder handeling, de rol mag niet, betaald maar niet geboekt) blijft
// niet in de log van de Worker hangen: hij gaat ook naar Google Chat. Eén keer per soort, klant en pad per isolate,
// zodat een reeks calls geen reeks meldingen geeft.
const gemeld = new Set<string>();
async function meldOpzet(o: MeterOmgeving, sleutel: string, tekst: string) {
  if (gemeld.has(sleutel)) return;
  gemeld.add(sleutel);
  try {
    await o.meld(tekst);
  } catch (fout) {
    console.error(`melding naar Google Chat mislukt:`, fout);
  }
}

// null: de call mag door. Anders de reden waarom niet. Een andere fout (de rol mag niet, de database is weg) gaat door.
async function toets(
  o: MeterOmgeving,
  clientId: string,
  pad: string,
): Promise<Weigering | null> {
  try {
    await binnen(
      o.sql`select platform.toets_voor(${clientId}, 'seo', ${pad}, ${LIJSTPRIJS}::numeric)`,
      o.limieten?.toets ?? TOETSLIMIET,
      "de toets",
    );
    return null;
  } catch (fout) {
    const w = weigering(fout);
    if (!w) throw fout;
    return w;
  }
}

type Regel = { bedrag: number; taak: string | null; sleutel: string };

// De regels van een antwoord: per taak met kosten één, anders één voor de hele call. De sleutel is uniek per call
// (een uuid per verzoek) en per regel, en hetzelfde bij de herhaling van diezelfde boeking.
async function regelsVan(
  antwoord: Response,
  clientId: string,
  endpoint: string,
  o: MeterOmgeving,
): Promise<Regel[]> {
  let body: { cost?: unknown; tasks?: Taak[] };
  try {
    body = await antwoord.json();
  } catch (fout) {
    // Geen JSON: wat DataForSEO rekende is niet te lezen, dus misschien betaald zonder boeking. Niet stil laten.
    console.error(`grootboek: antwoord voor ${clientId} op ${endpoint} is geen JSON, niets geboekt:`, fout);
    await meldOpzet(
      o,
      `json:${clientId}:${endpoint}`,
      `AI OS SEO: het antwoord van DataForSEO voor klant ${clientId} op ${endpoint} was geen JSON (${(fout as Error).message}), dus de meter kon niet zien wat er gerekend is en heeft niets geboekt. Kijk in het DataForSEO-dashboard of er kosten waren en boek die met de hand na.`,
    );
    return [];
  }
  const call = crypto.randomUUID();
  const taken = Array.isArray(body.tasks) ? body.tasks : [];
  const regels: Regel[] = taken
    .filter((t) => typeof t.cost === "number" && t.cost > 0)
    .map((t, i) => ({
      bedrag: t.cost as number,
      taak: typeof t.id === "string" ? t.id : null,
      sleutel: `meter:${call}:${i}`,
    }));
  if (!regels.length && typeof body.cost === "number" && body.cost > 0) {
    regels.push({ bedrag: body.cost, taak: null, sleutel: `meter:${call}:0` });
  }
  return regels;
}

// De pauzes vóór de tweede en de derde poging om te boeken: een korte hapering van de database (Hyperdrive die opnieuw
// verbindt) gaat zo meestal voorbij. Meer niet: het loopt na het antwoord, binnen de tijd die waitUntil de Worker geeft.
export const BOEKPAUZES = [250, 1000];
const wacht = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Boekt elke regel via platform.boek_voor, en bij een fout nog twee keer na een pauze (zelfde sleutel, dus niet dubbel).
// Lukt het dan nog niet, dan is er betaald zonder boeking en is die boeking zoek: de log en Google Chat geven alles om hem
// met de hand na te boeken (klant, endpoint, bedrag, taak, sleutel en tijd, plus de aanroep zelf).
// Alles samen mag niet langer duren dan BOEKLIMIET: een database die hangt (niet weigert) zou anders de tijd van waitUntil
// opmaken voordat er iets gemeld is. Loopt de limiet af, dan krijgt elke regel die nog niet zeker geboekt is dezelfde
// melding, met erbij dat hij mogelijk toch geboekt is (een poging kan nog onderweg zijn).
async function boek(
  antwoord: Response,
  clientId: string,
  endpoint: string,
  o: MeterOmgeving,
) {
  const pauze = o.pauze ?? wacht;
  const regels = await regelsVan(antwoord, clientId, endpoint, o);
  // Wanneer elke regel aan de beurt kwam, en welke klaar zijn: zeker geboekt, of al gemeld als definitief mislukt.
  const tijden = new Map<Regel, string>();
  const klaar = new Set<Regel>();
  let verlopen = false;

  const meldNietGeboekt = (r: Regel, tijd: string, fout: unknown, mogelijk: boolean) => {
    const q = (s: string | null) => (s === null ? "null" : `'${s.replaceAll("'", "''")}'`);
    const naboeken = `select platform.boek_voor(${q(clientId)}, 'seo', ${q(endpoint)}, ${r.bedrag}, ${q(r.taak)}, false, ${q(r.sleutel)})`;
    const wat = `klant ${clientId}, endpoint ${endpoint}, bedrag ${r.bedrag} dollar, taak ${r.taak ?? "geen"}, sleutel ${r.sleutel}, tijd ${tijd}`;
    const waarom = mogelijk
      ? `niet bevestigd binnen de tijdslimiet (${(fout as Error).message}); mogelijk staat hij er toch, kijk eerst of de sleutel in platform.usage_events staat`
      : `ook niet na ${BOEKPAUZES.length + 1} pogingen (${(fout as Error).message})`;
    console.error(`grootboek: niet geboekt, ${waarom} (${wat}):`, fout);
    return meldOpzet(
      o,
      `boek:${r.sleutel}`,
      `AI OS SEO: een DataForSEO-call is betaald maar staat niet in het grootboek, ${waarom}. ${wat}. Met de hand naboeken als eigenaar (dezelfde sleutel boekt niet dubbel): ${naboeken}`,
    );
  };

  const alles = async () => {
    for (const r of regels) {
      if (verlopen) return;
      const tijd = new Date().toISOString();
      tijden.set(r, tijd);
      let fout: unknown = null;
      for (let poging = 0; poging <= BOEKPAUZES.length; poging++) {
        if (poging > 0) await pauze(BOEKPAUZES[poging - 1]);
        if (verlopen) return;
        try {
          await o.sql`select platform.boek_voor(${clientId}, 'seo', ${endpoint}, ${r.bedrag}::numeric, ${r.taak}, false, ${r.sleutel})`;
          fout = null;
          break;
        } catch (e) {
          fout = e;
        }
      }
      if (verlopen) return;
      klaar.add(r);
      if (fout !== null) await meldNietGeboekt(r, tijd, fout, false);
    }
  };

  try {
    await binnen(alles(), o.limieten?.boeken ?? BOEKLIMIET, "het boeken");
  } catch (fout) {
    if (!(fout instanceof Tijdslimiet)) throw fout;
    verlopen = true;
    const nu = new Date().toISOString();
    for (const r of regels)
      if (!klaar.has(r)) await meldNietGeboekt(r, tijden.get(r) ?? nu, fout, true);
  }
}

export async function meter(req: Request, o: MeterOmgeving): Promise<Response> {
  const clientId = await klantVan(
    req.headers.get("authorization"),
    o.meterSleutel,
  );
  if (!clientId) return geweigerd();

  const url = new URL(req.url);
  const sandbox = url.pathname.startsWith("/sandbox/");
  const pad = sandbox ? url.pathname.slice("/sandbox".length) : url.pathname;
  if (!pad.startsWith("/v3/"))
    return Response.json(
      { status_code: 40400, status_message: "Not Found." },
      { status: 404 },
    );

  // De Maandgrens: geen grens of een volle grens, dan gaat een betaalde call niet door. Calls die
  // tegelijk lopen, kunnen er samen nog iets overheen gaan; dat ziet het grootboek wel.
  if (!sandbox && !gratis(pad)) {
    let w: Weigering | null;
    try {
      w = await toets(o, clientId, pad);
    } catch (fout) {
      // De rol mag niet, of de database is weg: niet doorlaten, en niet stil.
      // De melding na het antwoord (naAntwoord): ligt Google Chat ook plat, dan wacht open-seo daar niet op.
      console.error(`maandgrens: toets voor ${clientId} op ${pad} mislukt:`, fout);
      o.naAntwoord(
        meldOpzet(
          o,
          `toets:${clientId}:${(fout as Error).message}`,
          `AI OS SEO: de meter kon de Maandgrens van klant ${clientId} niet toetsen (${(fout as Error).message}). Betaalde zoekacties van die klant gaan niet door.`,
        ),
      );
      return geweigerd();
    }
    if (w) {
      console.warn(`maandgrens: ${clientId} geweigerd op ${pad} (${w})`);
      if (w === "geen_maandgrens")
        o.naAntwoord(
          meldOpzet(
            o,
            `${w}:${clientId}`,
            `AI OS SEO: klant ${clientId} heeft geen Maandgrens voor SEO, dus gaan zijn betaalde zoekacties niet door. Zet er een met platform/db/maandgrens.sh.`,
          ),
        );
      if (w === "onbekende_handeling")
        o.naAntwoord(
          meldOpzet(
            o,
            `${w}:${pad}`,
            `AI OS SEO: ${pad} heeft geen handeling in platform.handelingen, dus gaat hij niet door. Voeg een rij toe.`,
          ),
        );
      return geweigerd();
    }
  }

  const heen = new Headers({ authorization: `Basic ${o.dataforseoSleutel}` });
  for (const naam of ["content-type", "accept"]) {
    const waarde = req.headers.get(naam);
    if (waarde) heen.set(naam, waarde);
  }
  const antwoord = await fetch(
    new URL(pad + url.search, sandbox ? o.sandboxUrl : o.dataforseoUrl),
    {
      method: req.method,
      headers: heen,
      body:
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : await req.arrayBuffer(),
    },
  );

  if (!sandbox && antwoord.ok) {
    // De drempelmelding (80 en 100 procent) doet sinds K3 stap 4 de verbruiksronde in ai-os-beheer, niet de meter.
    o.naBoeking(
      boek(antwoord.clone(), clientId, pad, o)
        .catch((fout) => {
          console.error(
            `grootboek: boeking voor ${clientId} op ${pad} mislukt:`,
            fout,
          );
        }),
    );
  }
  const terug = new Headers(antwoord.headers);
  terug.delete("content-encoding");
  terug.delete("content-length");
  return new Response(antwoord.body, {
    status: antwoord.status,
    headers: terug,
  });
}
