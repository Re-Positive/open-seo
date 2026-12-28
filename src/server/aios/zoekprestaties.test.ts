import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GscApiError,
  GscNotConnectedError,
  GscTokenError,
} from "@/server/lib/gscErrors";
import {
  AIOS_ZOEKPRESTATIES_PAD,
  handleAiosZoekprestaties,
} from "./zoekprestaties";

const m = vi.hoisted(() => ({
  resolve: vi.fn(),
  project: vi.fn(),
  ingesteld: vi.fn(),
  getPerformance: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@/lib/aios-basispad", () => ({
  AIOS_BASISPAD: "/seo",
  AIOS_ORIGIN: "",
}));
vi.mock("@/middleware/ensure-user/resolve", () => ({
  resolveUserContextFromHeaders: m.resolve,
}));
vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: { getProjectForOrganization: m.project },
}));
vi.mock("@/server/features/gsc/services/GscService", () => ({
  GscService: { getPerformance: m.getPerformance },
}));
vi.mock("@/server/features/google/oauth-config", () => ({
  hasGoogleOAuthConfig: m.ingesteld,
}));

const ADRES = `https://installatie.example${AIOS_ZOEKPRESTATIES_PAD}`;
const vraag = (query = "?project=p1", method = "GET") =>
  handleAiosZoekprestaties(new Request(`${ADRES}${query}`, { method }));
type Antwoord = {
  property: string;
  afgekapt: boolean;
  van: string;
  tot: string;
  rijen: unknown[];
  fout: string;
};
const lees = (r: Response): Promise<Antwoord> => r.json();
const foutVan = async (r: Response) => (await lees(r)).fout;

beforeEach(() => {
  m.resolve.mockResolvedValue({ organizationId: "org1" });
  m.project.mockResolvedValue({ id: "p1" });
  m.ingesteld.mockResolvedValue(true);
  m.getPerformance.mockImplementation(
    async (input: { startDate: string; endDate: string }) => ({
      siteUrl: "sc-domain:lumenix-beamers.nl",
      request: { startDate: input.startDate, endDate: input.endDate },
      rows: [
        {
          keys: ["beamer kopen", "https://lumenix-beamers.nl/beamers"],
          clicks: 12,
          impressions: 340,
          ctr: 0.035,
          position: 4.26,
        },
      ],
    }),
  );
});

describe("aios zoekprestaties", () => {
  it("ligt onder het basispad", () => {
    expect(AIOS_ZOEKPRESTATIES_PAD).toBe("/seo/api/aios/zoekprestaties");
  });

  it("geeft zoekvraag en pagina over 28 dagen, zonder CTR", async () => {
    const r = await vraag();
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    const body = await lees(r);
    expect(body).toMatchObject({
      ok: true,
      property: "sc-domain:lumenix-beamers.nl",
    });
    expect(body.afgekapt).toBe(false);
    expect(body.rijen).toEqual([
      {
        zoekvraag: "beamer kopen",
        pagina: "https://lumenix-beamers.nl/beamers",
        klikken: 12,
        vertoningen: 340,
        positie: 4.3,
      },
    ]);
    const dagen =
      (Date.parse(body.tot) - Date.parse(body.van)) / 86_400_000 + 1;
    expect(dagen).toBe(28);
    expect(m.getPerformance).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p1",
        dimensions: ["query", "page"],
        type: "web",
        rowLimit: 25000,
      }),
    );
  });

  it("weigert een andere methode, zonder gebruiker en met ongeldige dagen", async () => {
    expect((await vraag("?project=p1", "POST")).status).toBe(405);
    expect((await vraag("?project=p1&dagen=91")).status).toBe(400);
    m.resolve.mockRejectedValue(new Error("geen"));
    expect((await vraag()).status).toBe(401);
  });

  it("weigert een project van een andere organisatie", async () => {
    m.project.mockResolvedValue(null);
    expect((await vraag("?project=p9")).status).toBe(404);
    expect(m.getPerformance).not.toHaveBeenCalled();
  });

  it("meldt dat Google niet is ingesteld op de installatie", async () => {
    m.ingesteld.mockResolvedValue(false);
    const r = await vraag();
    expect(r.status).toBe(409);
    expect(await foutVan(r)).toBe("GSC_NIET_INGESTELD");
  });

  it.each([
    [new GscNotConnectedError("p1"), 409, "GSC_NIET_GEKOPPELD"],
    [new GscTokenError("verlopen"), 409, "GSC_OPNIEUW_KOPPELEN"],
    [new GscApiError(403, "ingetrokken"), 409, "GSC_OPNIEUW_KOPPELEN"],
    [new GscApiError(404, "property weg"), 409, "GSC_OPNIEUW_KOPPELEN"],
    [
      new GscApiError(403, "uit", "SERVICE_DISABLED"),
      409,
      "GSC_NIET_INGESTELD",
    ],
    [new GscApiError(429, "te veel"), 502, "GSC_FOUT"],
    [new Error("stuk"), 500, "INTERNAL_ERROR"],
  ])("vertaalt %o", async (fout, status, code) => {
    m.getPerformance.mockRejectedValue(fout);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await vraag();
    expect(r.status).toBe(status);
    expect(await foutVan(r)).toBe(code);
  });
});
