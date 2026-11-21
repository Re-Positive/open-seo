// De naad van de uitrol naar de AI OS (os.resketch.nl, Resketch-ai/ai-os-beheer): de schema's platform en
// seo in het Supabase-project AI OS (migraties in Re-Positive/seo-engine, db/), en een sessie voor de
// rooktest. De klanten van de portal (public.tenants) staan nog in de portal-Supabase. De database-URL's en
// de sessiesleutel staan in Doppler resketch-ai, en het Doppler-token is per map gescoped: daarom draait
// alles vanuit die map.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const AI_OS = fileURLToPath(
  new URL(
    "../../../../../02-resketch/OtherWorlds/ai-os-beheer",
    import.meta.url,
  ),
);
const PSQL = "/opt/homebrew/opt/libpq/bin/psql";
/** Waar de AI OS de installaties toont (de SEO-poort); ook het adres van de Google-redirects. */
export const AI_OS_ORIGIN = "https://os.resketch.nl";

const DATABASE = {
  // Het project AI OS, eigenaarsrol, al in pooler-vorm.
  aiOs: '"$AI_OS_PLATFORM_DB_URL"',
  // De portal-Supabase, alleen nog voor public.tenants.
  portal: '"$(scripts/db-url.py "$CLIENT_PORTAL_DB_URL")"',
};

// SQL naar de AI OS (of, met `portal`, naar de portal-Supabase). De waarden gaan als psql-variabelen mee
// (`:'naam'`), nooit in de tekst van de SQL. Geeft de regels van `returning` terug.
export function aiOsSql(
  sql: string,
  waarden: Record<string, string>,
  database: keyof typeof DATABASE = "aiOs",
) {
  const vars = Object.keys(waarden).flatMap((naam, i) => [
    "-v",
    `${naam}=\${${i + 1}}`,
  ]);
  const uitkomst = spawnSync(
    "doppler",
    [
      "run",
      "-p",
      "resketch-ai",
      "-c",
      "prd",
      "--",
      "bash",
      "-c",
      `exec ${PSQL} ${DATABASE[database]} -X -q -At -v ON_ERROR_STOP=1 ${vars
        .map((v) => (v === "-v" ? v : `"${v}"`))
        .join(" ")}`,
      "aios-sql",
      ...Object.values(waarden),
    ],
    { cwd: AI_OS, input: sql, encoding: "utf8" },
  );
  if (uitkomst.status !== 0) {
    throw new Error(
      `${database === "aiOs" ? "AI OS" : "portal"}: ${uitkomst.stderr.trim() || `exit ${uitkomst.status}`}`,
    );
  }
  return uitkomst.stdout.trim().split("\n").filter(Boolean);
}

/** Een sessiecookie van de AI OS voor `email`, om de rooktest door de SEO-poort te laten lopen. */
export function aiOsSessie(email: string): string {
  const uitkomst = spawnSync(
    "doppler",
    [
      "run",
      "-p",
      "resketch-ai",
      "-c",
      "prd",
      "--",
      "node",
      "--experimental-strip-types",
      "--no-warnings",
      "--input-type=module",
      "-e",
      'const { maakSessie } = await import("./lib/sessie.ts"); process.stdout.write(await maakSessie(process.argv[1]) ?? "");',
      email,
    ],
    { cwd: AI_OS, encoding: "utf8" },
  );
  const sessie = uitkomst.stdout.trim();
  if (uitkomst.status !== 0 || sessie.split(".").length !== 3) {
    throw new Error(
      `Geen sessie van de AI OS voor ${email}: ${uitkomst.stderr.trim()}`,
    );
  }
  return sessie;
}

// De padencontrole van de AI OS (ai-os-beheer, docs/seo-menu.md): legt de pagina's van deze fork naast het
// SEO-menu. Dat menu staat niet hier maar in ai-os-beheer (lib/seo/submenu.ts), dus zonder deze stap weet
// `bijwerken` niet dat open-seo er een pagina bij kreeg, er een weghaalde of er een verplaatste. Het script en
// de vastgelegde stand komen uit origin/main van ai-os-beheer en niet uit de werkmap: die checkout loopt
// vaak achter op wat live staat, en origin/main is wat live staat.
const PADEN_BESTANDEN = [
  "scripts/seo-paden.ts",
  "lib/seo/paden.ts",
  "lib/seo/submenu.ts",
  "lib/zijmenu.ts",
  "docs/seo-paden-open-seo.json",
  "docs/seo-menu.md",
];

/**
 * `code`: 0 geen verschil, 1 er is iets veranderd om na te lezen, 2 er is eerst een besluit nodig, hoger: de
 * controle kon niet draaien. `stand`: de commit van ai-os-beheer waar de controle uit komt.
 */
export type PadenUitkomst = { code: number; verslag: string; stand: string };

export function padenControle(
  fork: string,
  aiOs: string = AI_OS,
): PadenUitkomst {
  const git = [
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
  ];
  // Bijhalen als het kan. Lukt dat niet (geen netwerk, geen login), dan telt wat er lokaal van origin/main
  // bekend is, en dat staat erbij.
  const bijgehaald =
    spawnSync("git", [...git, "fetch", "--quiet", "origin", "main"], {
      cwd: aiOs,
      encoding: "utf8",
    }).status === 0;
  const commit = spawnSync(
    "git",
    ["log", "-1", "--format=%h van %cs", "origin/main"],
    { cwd: aiOs, encoding: "utf8" },
  );
  if (commit.status !== 0) {
    throw new Error(
      `De padencontrole vindt origin/main van ai-os-beheer niet in ${aiOs}.`,
    );
  }
  const stand = `${commit.stdout.trim()}${bijgehaald ? "" : ", niet bijgehaald"}`;
  const map = mkdtempSync(join(tmpdir(), "aios-paden-"));
  try {
    const archief = spawnSync(
      "git",
      ["archive", "origin/main", ...PADEN_BESTANDEN],
      { cwd: aiOs, maxBuffer: 64 * 1024 * 1024 },
    );
    if (archief.status !== 0) {
      throw new Error(
        `De padencontrole staat niet in origin/main van ai-os-beheer (${stand}). ` +
          `Haal die repo bij: git -C ${aiOs} fetch origin main.`,
      );
    }
    const uitgepakt = spawnSync("tar", ["-x", "-C", map], {
      input: archief.stdout,
    });
    if (uitgepakt.status !== 0) {
      throw new Error(
        `De padencontrole uitpakken mislukte: ${uitgepakt.stderr?.toString().trim()}`,
      );
    }
    const uitkomst = spawnSync(
      "node",
      [
        "--experimental-strip-types",
        "--no-warnings",
        join(map, "scripts", "seo-paden.ts"),
        fork,
      ],
      { encoding: "utf8" },
    );
    if (uitkomst.status === null) {
      throw new Error(
        `De padencontrole startte niet: ${uitkomst.error?.message ?? "onbekende fout"}`,
      );
    }
    return {
      code: uitkomst.status,
      verslag: `${uitkomst.stdout}${uitkomst.stderr}`.trim(),
      stand,
    };
  } finally {
    rmSync(map, { recursive: true, force: true });
  }
}

/**
 * Wat `bijwerken` met de uitkomst van de padencontrole doet. Bij 0 en 1 gaat hij door; bij 1 staat er iets om
 * na te lezen. Bij 2 (een pagina zonder plek, een botsing met een eigen pagina van de AI OS, of een regel in
 * het menu die nergens meer heen wijst) en als de controle niet kon draaien, stopt hij voordat er iets live
 * gaat. `overslaan` (AIOS_PADEN=overslaan) is de bewuste uitweg: dan gaat hij toch door, met de melding erbij.
 */
export function padenOordeel(
  code: number,
  overslaan: boolean,
): { door: boolean; nalezen: boolean; melding: string } {
  if (code === 0) {
    return {
      door: true,
      nalezen: false,
      melding: "Pagina's: geen verschil met het SEO-menu van de AI OS.",
    };
  }
  if (code === 1) {
    return {
      door: true,
      nalezen: true,
      melding:
        "Pagina's: bij open-seo is iets veranderd dat geen besluit vraagt. Lees het verslag hierboven na.",
    };
  }
  const wat =
    code === 2
      ? "Pagina's: er is eerst een besluit nodig. Pas het SEO-menu aan in ai-os-beheer (lib/seo/submenu.ts, " +
        "uitleg in docs/seo-menu.md), zet dat live en draai bijwerken opnieuw."
      : "Pagina's: de controle tegen het SEO-menu van de AI OS kon niet draaien (zie hierboven).";
  return overslaan
    ? {
        door: true,
        nalezen: true,
        melding: `${wat} Overgeslagen met AIOS_PADEN=overslaan: kijk het na de uitrol zelf na.`,
      }
    : {
        door: false,
        nalezen: true,
        melding: `${wat} Bewust toch doorgaan kan met AIOS_PADEN=overslaan.`,
      };
}
