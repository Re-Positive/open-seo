// De meter op de poort van het platform (K3 stap 4, platform-ADR-0005 in Resketch-ai/ai-os-beheer): toetsen met
// platform.toets_voor, boeken met platform.boek_voor, en een fout in de opzet gaat naar Google Chat in plaats van
// alleen naar de log. Draaien: npm test (in aios/meter), met AIOS_BEHEER naar een checkout met platform/014.
import { test } from "node:test";
import assert from "node:assert/strict";
import { klanttoken } from "./meter.ts";
import { METER_SLEUTEL, eigenaar, gezien, heeftPostgres, meldingen, vraag } from "./testopzet.ts";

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
    await eigenaar`revoke execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) from seo_meter`;
    try {
      assert.equal((await vraag(BETAALD, token)).status, 200);
    } finally {
      await eigenaar`grant execute on function platform.boek_voor(text, text, text, numeric, text, boolean, text) to seo_meter`;
    }
    assert.equal((await regels("poort5")).length, 0);
    assert.equal(meldingen.length, 2, "een per taak");
    assert.match(meldingen[0], /poort5.*kostte 0.0101 dollar, maar staat niet in het grootboek/s);
  },
);
