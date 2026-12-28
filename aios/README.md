# AI OS-fork van open-seo

Deze fork (Re-Positive/open-seo) is open-seo van every-app, met zo min mogelijk aanpassingen, zodat
het in de AI OS van Re:Positive draait als de module SEO. Waarom: ADR-0008 in Re-Positive/seo-engine.
Spec: Re-Positive/seo-engine#12.

## Branches

- `main` volgt upstream (`every-app/open-seo`) en krijgt van ons geen commits.
- `aios` is een release-tag van upstream plus onze commits. Elke commit die de code van open-seo
  raakt, begint met `schil:`. Wat in `aios/` staat, is van ons en raakt hun code niet.

## Aanpassingen in hun code

1. **Basispad** (`schil: basispad`, seo-engine#13). Met `AIOS_BASISPAD=/seo` bij de build draait de
   app onder `/seo`: router, assets (in `seo/assets`, omdat Workers static assets op bestandspad
   zoeken), serverfuncties, de sessie van Better Auth, en de terugkeer-URL's van de Google-koppelingen.
   Zonder `AIOS_BASISPAD` werkt alles zoals upstream. Pictogrammen en het manifest blijven op de root:
   die levert de AI OS zelf.
   - Niet onder het basispad (buiten scope, staat uit bij ons): de chatagent SAM (`/agents/...`), de
     MCP-server (`/mcp`) en de OAuth-toestemming voor MCP.
2. **Adres van DataForSEO instelbaar** (`schil: adres DataForSEO instelbaar`, seo-engine#16). Met
   `DATAFORSEO_API_URL` en `DATAFORSEO_SANDBOX_URL` gaan alle calls naar de kostenmeter. Het lezen
   gebeurt in een eigen bestand (`src/server/lib/dataforseo/aios-adres.ts`), zodat hun tests die
   `runtime-env` nadoen ongemoeid blijven. Zonder die variabelen werkt het zoals upstream.
3. **Servicetoken** (`schil: servicetoken van Cloudflare Access als vaste gebruiker`, seo-engine#14).
   De SEO-poort komt binnen met een Access-servicetoken. Dat JWT heeft geen sub en geen e-mail, alleen
   `common_name`; open-seo weigerde het. Nu wordt het een vaste gebruiker
   `servicetoken-<common_name>`. De Access-policy blijft de grens. Een derde aanpassing, buiten de twee
   uit de spec: besloten door Donny op 19 oktober 2026, omdat `local_noauth` achter Access de app zelf
   niets meer liet toetsen.
4. **Koppelingen op een vast adres** (`schil: koppelingen op een vast adres`, Resketch-ai/werk#970). De pagina
   Koppelingen van de AI OS toont Search Console, Analytics en de crawler-toegang van een project en
   bedient ze (koppelen, property wisselen, loskoppelen, crawler-signatuur opslaan of weghalen). open-seo
   kent die stand alleen via serverfuncties met een id dat per build verandert; daarom staat er nu één vast
   JSON-adres, `/seo/api/aios/koppelingen` (GET `?project=`, POST met een `actie`). Alles staat in eigen
   bestanden (`src/server/aios/koppelingen.ts` en de toets ernaast) en hergebruikt hun services ongewijzigd;
   in hun code staat alleen de doorverwijzing in `src/server.ts` (drie regels plus de import). Dezelfde
   toetsen als de serverfuncties: een gebruiker (het servicetoken), het project van zijn organisatie, en
   `integration: manage` voor elke wijziging. Signatuurwaarden komen nooit in een antwoord. Besloten door
   Donny op 14 december 2026 (ADR-0007 in Resketch-ai/ai-os-beheer).
5. **Zoekprestaties op een vast adres** (`schil: zoekprestaties uit Search Console op een vast adres`,
   Resketch-ai/werk#1163). De wekelijkse keyword research van de SEO-motor draait centraal en leest hier per
   project de zoekvragen uit Search Console: GET `/seo/api/aios/zoekprestaties?project=&dagen=` (1 tot 90,
   standaard 28) geeft per zoekvraag en pagina de klikken, vertoningen en positie, in een venster dat eindigt
   waar het eigen 28-dagenvenster van open-seo eindigt (met de vertraging van Search Console). Het adres leest
   alleen: geen wijziging, dus geen `integration: manage`, wel een gebruiker en het project van zijn
   organisatie. Het hergebruikt `GscService.getPerformance` ongewijzigd, met hoogstens 25.000 rijen (het
   maximum van Google per aanroep; `afgekapt` is true als die grens bereikt is). Eigen
   bestanden (`src/server/aios/zoekprestaties.ts` en de toets ernaast);
   in hun code alleen de doorverwijzing in `src/server.ts`. Foutcodes: `GSC_NIET_GEKOPPELD`,
   `GSC_OPNIEUW_KOPPELEN` (ook bij een property die weg is), `GSC_NIET_INGESTELD` (ook als de API uit staat in het
   Cloud-project) (409) en `GSC_FOUT` (502).

## Uitrol

`aios/uitrol/uitrol.ts` zet per klant een eigen installatie op Cloudflare (Worker, D1, KV, R2):

```bash
node aios/uitrol/uitrol.ts nieuwe klant <client_id> [eerste domein]   # bv. 86c7h8f96 voor Re:Positive
node aios/uitrol/uitrol.ts nieuwe site <client_id> <domein>
```

- Klant en site komen uit `clients` van het client-dashboard (zelfde `client_id`, ADR-0005 in seo-engine),
  of voor een klant van Resketch uit `tenants` van de portal. Daar is de `client_id` het subdomein met `_`
  in plaats van `-`, bv. `evd_group` (seo-engine#19). Is de website van de klant niet de site die SEO krijgt,
  geef dan de eerste site mee: `nieuwe klant evd_group lumenix-beamers.nl`.
- Cloudflare-gegevens uit Doppler `repositive-ai/prd`: `CLOUDFLARE_API_TOKEN` (Workers, D1, KV, R2,
  Access-apps en -servicetokens, Secrets Store), `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ACCESS_TEAM`.
  Alleen lezen (logs van de workers, facturering): `CLOUDFLARE_READ_API_TOKEN`.
- Het account moet op Workers Paid staan. Onder Free krijgt een audit maximaal 50 subrequests per aanroep,
  en een Worker-versie die onder Free is geüpload, houdt die limiet ook na de upgrade (26-10, werk#582).
- Per klant schrijft hij naar Doppler: `SEO_<ID>_URL`, `SEO_<ID>_ACCESS_CLIENT_ID`,
  `SEO_<ID>_ACCESS_CLIENT_SECRET`.
- De Access-applicatie laat alleen het servicetoken van die klant door; de deploy gebruikt die app
  (`TEAM_DOMAIN` + `POLICY_AUD`) in plaats van de e-mailpolicy van open-seo.
- De installatie krijgt nooit onze DataForSEO-sleutel, maar een klanttoken en het adres van de kostenmeter.
- AI-zichtbaarheid (de instelstap en het voorstellen van prompts) vraagt een taalmodel via OpenRouter. Zonder
  sleutel mislukt die stap, en open-seo toont dan een melding over gebruikscredits die de verkeerde kant op wijst
  (13-11). De installatie krijgt de sleutel uit Doppler: `SEO_<ID>_OPENROUTER_API_KEY`, per klant, in het
  dashboard van OpenRouter gemaakt met een limiet in dollars per maand. Die limiet is het plafond, want deze kosten
  lopen niet via de kostenmeter. `SEO_OPENROUTER_MODEL` kiest een ander model, voor alle klanten. Of de sleutel
  aankwam, zegt de statuspagina van de installatie: `/seo/api/health` door de SEO-poort, onder `ai`.
- Telemetrie staat uit. Herhalen mag: wat er al staat, blijft staan.
- Beide schrijven klant en site naar het Supabase-project AI OS (`platform.klanten`, `seo.installatie`,
  `seo.site`; migraties in Re-Positive/seo-engine, `db/`). Alleen de klantnaam van een Resketch-klant komt
  nog uit `tenants` in de portal-Supabase. psql draait daarvoor vanuit `02-resketch/OtherWorlds/ai-os-beheer`
  met Doppler `resketch-ai/prd`, want het Doppler-token is per map gescoped. Waarden gaan als
  psql-variabelen mee, nooit in de SQL-tekst. Wie de klant ziet (`seo.gebruiker`) blijft handwerk.
- `nieuwe site` (seo-engine#18) voegt een project (NL, nl) toe in de D1 van een bestaande installatie en
  zet het project-id in `seo.site`; de SEO-poort toont hem in het keuzemenu van de kopbalk. Het domein
  wordt schoongemaakt (`domeinVan`, getest in `aios/uitrol/domein.test.ts`). Hij deployt niets, dus de
  classifier laat hem door.
- Vanuit een agent-sessie blokkeert de classifier het deployen; draai hem dan via het wizard-paneel
  (actie op klik) of in een eigen terminal.

Na de uitrol: `pnpm exec playwright test -c aios/playwright.live.config.ts` toetst de echte installatie
(403 zonder token, `/seo` met token, project NL/nl, telemetrie uit).

## Bijwerken naar een nieuwe versie van open-seo

```bash
node aios/uitrol/uitrol.ts bijwerken <tag>     # bv. v0.1.14
```

`bijwerken` (seo-engine#20) doet in deze volgorde, en stopt bij de eerste fout:

1. Toetst dat de fork op `aios` staat met een schone werkmap, haalt `upstream --tags` op en merget de
   tag. Botst de merge, dan draait hij hem terug en noemt hij de bestanden. Conflicten horen alleen in
   bestanden met een `schil:`-commit te zitten.
2. **De pagina's naast het SEO-menu.** Ons SEO-menu staat niet in deze fork maar in ai-os-beheer
   (`lib/seo/submenu.ts`). De padencontrole van die repo (`scripts/seo-paden.ts`, uitleg in
   `docs/seo-menu.md` daar) legt de pagina's van de fork naast het menu en naast de stand die daar is
   vastgelegd. Exitcode 0: niets veranderd. 1: er is iets veranderd om na te lezen (een nieuwe pagina onder
   een bestaande regel, een andere naam in het menu van open-seo); het verslag staat in de uitvoer en de
   update gaat door. 2: er is eerst een besluit nodig (een nieuwe pagina zonder plek, een botsing met een
   eigen pagina van de AI OS, of een regel in ons menu die naar een verdwenen pagina wijst); dan stopt het
   hier en is er nog niets uitgerold. Pas het menu aan in ai-os-beheer, zet dat live en draai `bijwerken`
   opnieuw. Het script komt uit `origin/main` van ai-os-beheer, niet uit de werkmap van die checkout; kan
   de controle niet draaien, dan stopt de update ook. `AIOS_PADEN=overslaan` is de bewuste uitweg voor
   beide gevallen: gebruik hem alleen als je het zelf hebt nagekeken.
3. `tsc --noEmit` en `vitest run`.
4. De woordenlijst: `open-seo-lokaal/schil/teksten.mjs --schrijf` zet nieuwe Engelse teksten met een lege
   waarde in `nl.json`. Vertaal ze daar en maak daarna `public/seo-schil/nl.js` in ai-os-beheer opnieuw.
5. Uitrollen bij Re:Positive (`86c7h8f96`) en de rooktest (`aios/tests-live/rooktest.spec.ts`).
6. Slaagt die, dan dezelfde build bij de andere klanten uit `seo.installatie`. Faalt hij, dan blijven zij op
   de vorige versie.
7. De fork naar origin, en de top 15 van de gemiste teksten. Veranderde er iets, dan zegt de laatste regel
   dat je de nieuwe stand van de pagina's vastlegt in ai-os-beheer
   (`node --experimental-strip-types scripts/seo-paden.ts <deze map> --leg-vast`, en de twee bestanden
   committen): anders meldt de volgende update dezelfde verschillen nog een keer.

Wil je vooraf weten wat een nieuwe versie doet zonder iets te mergen, kijk dan op de tag zelf:
`git worktree add /tmp/open-seo-nakijken <tag>`, daarna de padencontrole op die map (zie `docs/seo-menu.md`
in ai-os-beheer), en de worktree weer weg.

De **rooktest** loopt door de SEO-poort op os.resketch.nl, met een sessie voor `AIOS_EMAIL` (standaard
rex@repositive.nl) die `aios/uitrol/aios.ts` maakt. Hij opent elke pagina uit het SEO-menu (de regels in het
zijmenu en de tabbladen in de kopbalk): er mag geen foutscherm en nergens "OpenSEO" staan. Daarna zoekt hij op `leadgeneratie`. open-seo houdt dat resultaat 24 uur in zijn
cache, dus hij kost hoogstens één betaalde call per dag. Los draaien:
`pnpm exec playwright test -c aios/playwright.live.config.ts rooktest`.

Op 19-10-2026 is de keten één keer echt doorlopen met `v0.1.13`. Er was geen nieuwere release, dus de
merge veranderde niets; de rest van de keten heeft wel echt gedraaid.

## Gemiste teksten

De schil meldt Engelse teksten die een gebruiker zag aan de SEO-poort, en die zet ze per klant in
`seo.gemiste_tekst` (seo-engine#21, migratie 014 in ai-os-beheer). `onvertaald` staat in de woordenlijst zonder
vertaling; `onbekend` staat er niet in. Het overzicht over alle klanten, de vaakst geziene eerst:

```bash
node aios/uitrol/uitrol.ts gemist [aantal]     # standaard 50
```

## Tests

`aios/tests/` test onze aanpassingen op een productiebuild (`vite build` plus `vite preview`):

- `basispad.spec.ts`: de app opent onder `/seo`, elke pagina uit het menu laadt, klikken blijft onder
  `/seo`, en er gaat geen verzoek naar de root.

Draaien: `pnpm exec playwright test -c aios/playwright.config.ts` (bouwt eerst, duurt ongeveer een minuut).

## Kostenmeter

`aios/meter/` is een eigen Cloudflare Worker, `aios-seo-meter.repositive.workers.dev`, met een eigen
`package.json` los van open-seo. Elke installatie stuurt er zijn DataForSEO-calls heen. De meter:

- herkent de klant aan het klanttoken, `base64(<client_id>:<HMAC onder SEO_METER_SLEUTEL>)`, zonder
  een tokenlijst;
- stuurt de call door met onze sleutel;
- boekt elke taak met `cost > 0` in `platform.usage_events` (module `seo`) in het project AI OS. Dat boeken gebeurt na het
  antwoord (`waitUntil`). Gratis calls en de sandbox worden niet geboekt.

Het grootboek is append-only: een trigger weigert update, delete en truncate. De rol `seo_meter` mag
alleen invoegen, en alleen met module `seo` (RLS). Een boeking hoort bij een klant in `platform.klanten`. De Worker bereikt Supabase via Hyperdrive, met `verify-full` tegen de CA van
Supabase (`supabase-ca.pem`).

Uitrollen, eenmalig en daarna herhaalbaar:

```bash
node aios/meter/uitrol-meter.ts sleutels   # SEO_METER_SLEUTEL en SEO_METER_DB_WACHTWOORD in Doppler
bash aios/meter/grootboek-db.sh            # migraties en het wachtwoord van seo_meter in AI OS
node aios/meter/uitrol-meter.ts            # CA, Hyperdrive, Worker met secrets, SEO_METER_URL
```

**Zoekdatabudget** (seo-engine#17) werkt per klant, per kalendermaand, en wordt ingesteld met
`bash aios/meter/budget.sh <client_id> <dollar>`. Zonder budget of met een vol budget gaat er geen
betaalde call door. Gratis naslag en de sandbox gaan altijd door. Een geweigerde call krijgt een 401
in DataForSEO-vorm; de schil op os.resketch.nl toont dan "Het SEO-budget van deze maand is op". Bij 80%
en bij 100% gaat er per maand één melding naar Google Chat (`REX_GOOGLE_CHAT_WEBHOOK`). Calls die
tegelijk lopen, kunnen samen iets over het budget heen gaan. De proefklant `rooktest` heeft budget 0.

Testen: `cd aios/meter && npm install && npm test` (`meter.test.ts`, `budget.test.ts`; naad 2: nep-DataForSEO en een wegwerp-Postgres).

## Licentie

MIT, Copyright (c) 2026 Ben Senescu (zie `LICENSE`). De naam OpenSEO, hun logo's en de beelden in
`web/public/` gebruiken we niet.
