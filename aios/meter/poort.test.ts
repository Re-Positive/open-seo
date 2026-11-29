// De meter op de poort van het platform (K3 stap 4, platform-ADR-0005 in Resketch-ai/ai-os-beheer): toetsen met
// platform.toets_voor, boeken met platform.boek_voor, en een fout in de opzet gaat naar Google Chat in plaats van
// alleen naar de log. Draaien: npm test (in aios/meter), met AIOS_BEHEER naar een checkout met platform/014.
import { test } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { BOEKPAUZES, klanttoken } from "./meter.ts";
import { METER_SLEUTEL, chat, dbUrl, eigenaar, gezien, heeftPostgres, laatste, limieten, meldingen, pauzes, vraag } from "./testopzet.ts";

const BETAALD = "/v3/serp/google/organic/live/advanced";

async function klant(id: string, grens: number | null) {
  await eigenaar`insert into platform.klanten (client_id, naam) values (${id}, ${id}) on conflict do nothing`;
  if (grens !== null)
    await eigenaar`insert into platform.maandgrens (client_id, module, bedrag, gezet_door) values (${id}, 'seo', ${grens}, 'toets')
                   on conflict (client_id, module) do update set bedrag = excluded.bedrag`;
  return klanttoken(METER_SLEUTEL, id);
}

const regels = (id: string) =>
  eigenaar`select endpoint, bedrag::text, taak_id, naboeking, sleutel from platform.usage_events where client_id = ${id} order by id`;

test(
  "boekt elke taak via platform.boek_voor, met een eigen sleutel per call en per taak; zonder INSERT-recht",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort1", 5);
    await eigenaar`revoke insert on platform.usage_events from seo_meter`;
    try {
      await vraag(BETAALD, token);
      await vraag(BETAALD, token);
    } finally {
      await eigenaar`grant insert (client_id, module, endpoint, bedrag, taak_id) on platform.usage_events to seo_meter`;
    }
    const r = await regels("poort1");
    assert.deepEqual(
      r.map((x) => [x.endpoint, x.bedrag, x.taak_id, x.naboeking]),
      [
        [BETAALD, "0.010100", "taak-1", false],
        [BETAALD, "0.020000", "taak-2", false],
        [BETAALD, "0.010100", "taak-1", false],
        [BETAALD, "0.020000", "taak-2", false],
      ],
    );
    const sleutels = r.map((x) => x.sleutel as string);
    assert.equal(new Set(sleutels).size, 4, "elke regel een eigen sleutel");
    for (const s of sleutels) assert.match(s, /^meter:[0-9a-f-]{36}:[01]$/);
  },
);

test(
  "geen Maandgrens: geweigerd vóór DataForSEO, en één melding, niet een per call",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort2", null);
    meldingen.length = 0;
    gezien.length = 0;
    assert.equal((await vraag(BETAALD, token)).status, 401);
    assert.equal((await vraag(BETAALD, token)).status, 401);
    assert.equal(gezien.length, 0);
    assert.equal(meldingen.length, 1);
    assert.match(meldingen[0], /poort2 heeft geen Maandgrens voor SEO/);
  },
);

test(
  "grens bereikt: geweigerd zonder melding (de verbruiksronde meldt 100 procent)",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort3", 0.03);
    meldingen.length = 0;
    assert.equal((await vraag(BETAALD, token)).status, 200);
    assert.equal((await vraag(BETAALD, token)).status, 401);
    assert.deepEqual(meldingen, []);
    // Precies op de grens is op, zoals voorheen (verbruikt >= budget): de meter toetst met één micro-dollar.
    const vol = await klant("poort3b", 1);
    await eigenaar`insert into platform.usage_events (client_id, module, endpoint, bedrag) values ('poort3b', 'seo', '/v3/serp/x', 1)`;
    assert.equal((await vraag(BETAALD, vol)).status, 401);
  },
);

test(
  "de rol mag niet toetsen: geweigerd, en een melding",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort4", 5);
    meldingen.length = 0;
    await eigenaar`revoke execute on function platform.toets_voor(text, text, text, numeric) from seo_meter`;
    try {
      assert.equal((await vraag(BETAALD, token)).status, 401);
    } finally {
      await eigenaar`grant execute on function platform.toets_voor(text, text, text, numeric) to seo_meter`;
    }
    assert.equal(meldingen.length, 1);
    assert.match(meldingen[0], /kon de Maandgrens van klant poort4 niet toetsen.*permission denied/s);
  },
);

test(
  "betaald maar niet te boeken (ook niet na één herhaling): de call slaagt, en een melding zegt het",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort5", 5);
    meldingen.length = 0;
    pauzes.length = 0;
    await eigenaar`revoke execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) from seo_meter`;
    try {
      assert.equal((await vraag(BETAALD, token)).status, 200);
    } finally {
      await eigenaar`grant execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) to seo_meter`;
    }
    assert.equal((await regels("poort5")).length, 0);
    assert.equal(meldingen.length, 2, "een per taak");
    assert.deepEqual(pauzes.splice(0), [...BOEKPAUZES, ...BOEKPAUZES], "per taak een pauze vóór elke nieuwe poging");
    // De melding heeft alles om met de hand na te boeken, en die aanroep boekt precies de regel die ontbrak.
    const m = meldingen[0];
    assert.match(m, /betaald maar staat niet in het grootboek/);
    assert.match(m, new RegExp(`klant poort5, endpoint ${BETAALD}, bedrag 0.0101 dollar, taak taak-1, sleutel meter:[0-9a-f-]{36}:0, tijd \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z`));
    const naboeken = m.match(/(select platform\.boek_voor\(.*\))$/)?.[1];
    assert.ok(naboeken, "de aanroep om na te boeken staat in de melding");
    await eigenaar.unsafe(naboeken);
    await eigenaar.unsafe(naboeken);
    const r = await regels("poort5");
    assert.deepEqual(r.map((x) => [x.endpoint, x.bedrag, x.taak_id]), [[BETAALD, "0.010100", "taak-1"]]);
    assert.equal(r[0].sleutel, m.match(/sleutel (meter:\S+),/)?.[1]);
  },
);

test(
  "een boeking die één keer hapert, lukt na de pauze: geen melding, niets dubbel",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort6", 5);
    meldingen.length = 0;
    pauzes.length = 0;
    await eigenaar`revoke execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) from seo_meter`;
    // In de eerste pauze komt de database terug.
    chat.naPauze = () => eigenaar`grant execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) to seo_meter`;
    try {
      assert.equal((await vraag(BETAALD, token)).status, 200);
    } finally {
      chat.naPauze = null;
      await eigenaar`grant execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) to seo_meter`;
    }
    assert.deepEqual(pauzes.splice(0), [BOEKPAUZES[0]]);
    assert.deepEqual(meldingen, []);
    assert.deepEqual((await regels("poort6")).map((x) => x.bedrag), ["0.010100", "0.020000"]);
  },
);

test(
  "de toets kan niet en Google Chat antwoordt niet: open-seo krijgt toch meteen zijn 401",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort7", 5);
    meldingen.length = 0;
    chat.hangt = true;
    await eigenaar`revoke execute on function platform.toets_voor(text, text, text, numeric) from seo_meter`;
    try {
      const traag = new Promise<never>((_, nee) => setTimeout(() => nee(new Error("het antwoord wachtte op de melding")), 2000).unref());
      assert.equal((await Promise.race([vraag(BETAALD, token), traag])).status, 401);
      // Een klant zonder grens net zo.
      const zonder = await klant("poort7b", null);
      assert.equal((await Promise.race([vraag(BETAALD, zonder), traag])).status, 401);
    } finally {
      chat.hangt = false;
      await eigenaar`grant execute on function platform.toets_voor(text, text, text, numeric) to seo_meter`;
    }
    assert.equal(meldingen.length, 2, "de meldingen gingen wel op weg");
  },
);

// Een database die hangt in plaats van weigert: een eigen verbinding zet een tabel op slot, zodat de query van de meter
// erop blijft wachten. Na twee seconden gaat het slot vanzelf los, zodat een toets zonder tijdslimiet rood wordt in
// plaats van te blijven hangen. Geeft een functie die het slot loslaat.
async function opSlot(opdracht: string) {
  const db = postgres(dbUrl, { max: 1, onnotice: () => {} });
  let los!: () => void;
  const vrij = new Promise<void>((r) => (los = r));
  let gezet!: () => void;
  const vast = new Promise<void>((r) => (gezet = r));
  const tx = db.begin(async (t) => {
    await t.unsafe(opdracht);
    gezet();
    await vrij;
  });
  await vast;
  const nood = setTimeout(los, 2000);
  return async () => {
    clearTimeout(nood);
    los();
    await tx;
    await db.end();
  };
}

const LIMIET = 300;

test(
  "het boeken hangt: binnen de limiet een melding per regel, en het antwoord wacht er niet op",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort8", 5);
    meldingen.length = 0;
    limieten.boeken = LIMIET;
    const los = await opSlot("lock table platform.usage_events in exclusive mode");
    const start = Date.now();
    try {
      assert.equal((await vraag(BETAALD, token)).status, 200);
      const duur = Date.now() - start;
      assert.ok(laatste.antwoordMs < LIMIET, `het antwoord wachtte ${laatste.antwoordMs} ms`);
      assert.ok(duur < LIMIET + 500, `boeken en melden duurde ${duur} ms`);
      assert.equal(meldingen.length, 2, "een per regel die niet zeker geboekt is");
      for (const m of meldingen) {
        assert.match(m, /betaald maar staat niet in het grootboek, niet bevestigd binnen de tijdslimiet \(het boeken duurde langer dan 300 ms\); mogelijk staat hij er toch/);
        assert.match(m, /select platform\.boek_voor\(.*\)$/);
      }
      assert.match(meldingen[0], /taak taak-1/);
      assert.match(meldingen[1], /taak taak-2/);
    } finally {
      limieten.boeken = undefined;
      await los();
    }
  },
);

test(
  "een boeking die net na de limiet alsnog landt, staat er één keer, ook na naboeken met de melding",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort9", 5);
    meldingen.length = 0;
    limieten.boeken = LIMIET;
    const los = await opSlot("lock table platform.usage_events in exclusive mode");
    try {
      assert.equal((await vraag(BETAALD, token)).status, 200);
    } finally {
      limieten.boeken = undefined;
      await los();
    }
    // De eerste poging stond nog op het slot te wachten en landt nu; een nieuwe poging komt er niet.
    for (let i = 0; i < 40 && (await regels("poort9")).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual((await regels("poort9")).map((x) => x.taak_id), ["taak-1"]);
    assert.equal(meldingen.length, 2);
    // Wie met de hand naboekt, boekt de geland regel niet nog eens en de ontbrekende wel.
    for (const m of meldingen) {
      const naboeken = m.match(/(select platform\.boek_voor\(.*\))$/)![1];
      await eigenaar.unsafe(naboeken);
      await eigenaar.unsafe(naboeken);
    }
    assert.deepEqual(
      (await regels("poort9")).map((x) => [x.taak_id, x.bedrag]),
      [["taak-1", "0.010100"], ["taak-2", "0.020000"]],
    );
  },
);

test(
  "de toets vooraf hangt: binnen de limiet de weigering en een melding, en niets naar DataForSEO",
  { skip: !heeftPostgres },
  async () => {
    const token = await klant("poort10", 5);
    meldingen.length = 0;
    gezien.length = 0;
    limieten.toets = LIMIET;
    const los = await opSlot("lock table platform.maandgrens in access exclusive mode");
    try {
      assert.equal((await vraag(BETAALD, token)).status, 401);
      assert.ok(laatste.antwoordMs < LIMIET + 500, `de weigering wachtte ${laatste.antwoordMs} ms`);
    } finally {
      limieten.toets = undefined;
      await los();
    }
    assert.equal(gezien.length, 0);
    assert.equal(meldingen.length, 1);
    assert.match(meldingen[0], /kon de Maandgrens van klant poort10 niet toetsen \(de toets duurde langer dan 300 ms\)/);
  },
);
