// De padencontrole als stap van `uitrol bijwerken`: het script komt uit origin/main van ai-os-beheer, zijn
// exitcode bepaalt of de update doorgaat. Hier met een nagemaakte ai-os-beheer; de laatste toets gebruikt de
// echte, als die ernaast staat. Draaien: node --test --experimental-strip-types aios/uitrol/paden.test.ts
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AI_OS, padenControle, padenOordeel } from "./aios.ts";

const FORK = fileURLToPath(new URL("../..", import.meta.url));
let nep = "";

function git(map: string, ...args: string[]) {
  const uitkomst = spawnSync(
    "git",
    ["-c", "user.name=toets", "-c", "user.email=toets@example.com", ...args],
    { cwd: map, encoding: "utf8" },
  );
  assert.equal(uitkomst.status, 0, `git ${args.join(" ")}: ${uitkomst.stderr}`);
  return uitkomst.stdout.trim();
}

// Een nagemaakt script: zegt welke fork het kreeg en dat het de vastgelegde stand naast zich vindt, en eindigt
// met de exitcode uit NEP_CODE.
const SCRIPT = `import { readFileSync } from "node:fs";
const stand = JSON.parse(readFileSync(new URL("../docs/seo-paden-open-seo.json", import.meta.url), "utf8"));
console.log("fork=" + process.argv[2] + " stand=" + stand.tag);
console.error("naar stderr");
process.exit(Number(process.env.NEP_CODE ?? 0));
`;

function schrijf(map: string, pad: string, inhoud: string) {
  mkdirSync(dirname(join(map, pad)), { recursive: true });
  writeFileSync(join(map, pad), inhoud);
}

before(() => {
  nep = mkdtempSync(join(tmpdir(), "nep-ai-os-"));
  git(nep, "init", "-q", "-b", "main");
  schrijf(nep, "scripts/seo-paden.ts", SCRIPT);
  schrijf(nep, "lib/seo/paden.ts", "export {};\n");
  schrijf(nep, "lib/seo/submenu.ts", "export {};\n");
  schrijf(nep, "lib/zijmenu.ts", "export {};\n");
  schrijf(nep, "docs/seo-paden-open-seo.json", '{"tag":"v9.9.9"}\n');
  schrijf(nep, "docs/seo-menu.md", "# menu\n");
  git(nep, "add", "-A");
  git(nep, "commit", "-q", "-m", "padencontrole");
  // Wat live staat: origin/main. Er is geen echte remote, dus bijhalen mislukt en de lokale stand telt.
  git(nep, "update-ref", "refs/remotes/origin/main", "HEAD");
});
after(() => {
  rmSync(nep, { recursive: true, force: true });
  delete process.env.NEP_CODE;
});

const tijdelijk = () =>
  readdirSync(tmpdir()).filter((n) => n.startsWith("aios-paden-")).length;

test("de exitcode en het verslag van het script komen terug, met de stand van ai-os-beheer", () => {
  for (const code of [0, 1, 2]) {
    process.env.NEP_CODE = String(code);
    const uitkomst = padenControle("/pad/naar/fork", nep);
    assert.equal(uitkomst.code, code);
    assert.equal(
      uitkomst.verslag,
      "fork=/pad/naar/fork stand=v9.9.9\nnaar stderr",
    );
    assert.match(
      uitkomst.stand,
      /^[0-9a-f]{7,} van \d{4}-\d{2}-\d{2}, niet bijgehaald$/,
    );
  }
});

test("het script komt uit origin/main, niet uit de werkmap van ai-os-beheer", () => {
  // De werkmap loopt achter of is aangepast: dat mag de controle niet veranderen.
  schrijf(nep, "scripts/seo-paden.ts", "process.exit(9);\n");
  schrijf(nep, "docs/seo-paden-open-seo.json", '{"tag":"werkmap"}\n');
  process.env.NEP_CODE = "0";
  const uitkomst = padenControle("/fork", nep);
  assert.equal(uitkomst.code, 0);
  assert.match(uitkomst.verslag, /stand=v9\.9\.9/);
  git(nep, "checkout", "-q", "--", ".");
});

test("er blijft geen tijdelijke map achter, ook niet als het script faalt", () => {
  const voor = tijdelijk();
  process.env.NEP_CODE = "2";
  padenControle("/fork", nep);
  assert.equal(tijdelijk(), voor);
});

test("staat de padencontrole niet in origin/main, dan zegt de fout wat er moet gebeuren", () => {
  const oud = mkdtempSync(join(tmpdir(), "nep-ai-os-oud-"));
  try {
    git(oud, "init", "-q", "-b", "main");
    schrijf(oud, "README.md", "van voor de padencontrole\n");
    git(oud, "add", "-A");
    git(oud, "commit", "-q", "-m", "oud");
    git(oud, "update-ref", "refs/remotes/origin/main", "HEAD");
    const voor = tijdelijk();
    assert.throws(
      () => padenControle("/fork", oud),
      /staat niet in origin\/main van ai-os-beheer .*Haal die repo bij: git -C .* fetch origin main/,
    );
    assert.equal(tijdelijk(), voor);
    // Een map die geen repo is, of zonder origin/main.
    assert.throws(
      () => padenControle("/fork", tmpdir()),
      /vindt origin\/main van ai-os-beheer niet/,
    );
  } finally {
    rmSync(oud, { recursive: true, force: true });
  }
});

test("bijwerken gaat door bij 0 en 1, en stopt bij een besluit of als de controle niet kon draaien", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 127].map((code) => {
      const o = padenOordeel(code, false);
      return [code, o.door, o.nalezen];
    }),
    [
      [0, true, false],
      [1, true, true],
      [2, false, true],
      [3, false, true],
      [127, false, true],
    ],
  );
  assert.match(
    padenOordeel(2, false).melding,
    /eerst een besluit nodig.*AIOS_PADEN=overslaan/,
  );
  assert.match(padenOordeel(3, false).melding, /kon niet draaien/);
});

test("met AIOS_PADEN=overslaan gaat bijwerken toch door, en dat staat in de melding", () => {
  for (const code of [2, 3]) {
    const o = padenOordeel(code, true);
    assert.equal(o.door, true);
    assert.equal(o.nalezen, true);
    assert.match(o.melding, /Overgeslagen met AIOS_PADEN=overslaan/);
  }
  // Bij 0 en 1 verandert de uitweg niets.
  assert.deepEqual(padenOordeel(0, true), padenOordeel(0, false));
  assert.deepEqual(padenOordeel(1, true), padenOordeel(1, false));
});

// Met de echte ai-os-beheer, als die naast de fork staat en de padencontrole al op zijn origin/main heeft. Alleen
// lezen: het script vergelijkt de routes van deze fork met de vastgelegde stand.
test("de echte padencontrole draait tegen deze fork en geeft een uitslag", (t) => {
  const heeft =
    existsSync(AI_OS) &&
    spawnSync("git", ["cat-file", "-e", "origin/main:scripts/seo-paden.ts"], {
      cwd: AI_OS,
    }).status === 0;
  if (!heeft) {
    t.skip(
      "ai-os-beheer staat niet naast de fork, of heeft de padencontrole nog niet",
    );
    return;
  }
  delete process.env.NEP_CODE;
  const uitkomst = padenControle(FORK);
  assert.ok(
    [0, 1, 2].includes(uitkomst.code),
    `exitcode ${uitkomst.code}: ${uitkomst.verslag}`,
  );
  assert.match(uitkomst.verslag, /vastgelegde stand/);
});
