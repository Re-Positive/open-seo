import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KoppelingenStand } from "./koppelingen";

const m = vi.hoisted(() => ({
  resolve: vi.fn(),
  project: vi.fn(),
  gsc: {
    getConnection: vi.fn(),
    userHasGrant: vi.fn(),
    listSitesForUserWithGrantStatus: vi.fn(),
    setSite: vi.fn(),
    disconnect: vi.fn(),
  },
  ga4: {
    getConnection: vi.fn(),
    userHasGrant: vi.fn(),
    listPropertiesForUserWithGrantStatus: vi.fn(),
    setProperty: vi.fn(),
    disconnect: vi.fn(),
  },
  crawler: {
    listCrawlerCredentials: vi.fn(),
    saveCrawlerCredential: vi.fn(),
    deleteCrawlerCredential: vi.fn(),
  },
  authUrl: vi.fn(),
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
  GscService: m.gsc,
}));
vi.mock("@/server/features/ga4/services/Ga4Service", () => ({
  Ga4Service: m.ga4,
}));
vi.mock("@/server/features/audit/services/CrawlerCredentialService", () => ({
  CrawlerCredentialService: m.crawler,
}));
vi.mock("@/server/features/google/oauth-config", () => ({
  hasGoogleOAuthConfig: async () => true,
}));
vi.mock("@/server/features/google/googleOAuth", () => ({
  createGoogleAuthorizationUrl: m.authUrl,
  GSC_INTEGRATION: { id: "gsc" },
  GA4_INTEGRATION: { id: "ga4" },
}));
vi.mock("@/server/mcp/public-origin", () => ({
  getPublicOrigin: () => "https://os.resketch.nl",
}));

const { handleAiosKoppelingen, AIOS_KOPPELINGEN_PAD } =
  await import("./koppelingen");

type Antwoord = {
  stand: KoppelingenStand;
  url: string;
  fout: string;
  accounts: { properties: unknown[] }[];
};
const lees = (r: Response): Promise<Antwoord> => r.json();

const ADRES = `https://installatie.example${AIOS_KOPPELINGEN_PAD}`;
const ctx = (role = "owner") => ({
  userId: "u1",
  userEmail: "servicetoken-x",
  emailVerified: true,
  organizationId: "org1",
  role,
});
const post = (body: unknown) =>
  new Request(ADRES, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.resolve.mockResolvedValue(ctx());
  m.project.mockResolvedValue({ id: "p1" });
  m.gsc.getConnection.mockResolvedValue({
    siteUrl: "sc-domain:lumenix-beamers.nl",
    gscAccountId: "a1",
    createdAt: "2026-11-02T10:00:00.000Z",
    connectedAccountEmail: "rex@example.nl",
  });
  m.gsc.userHasGrant.mockResolvedValue(true);
  m.ga4.getConnection.mockResolvedValue(null);
  m.ga4.userHasGrant.mockResolvedValue(false);
  m.crawler.listCrawlerCredentials.mockResolvedValue([
    {
      id: "c1",
      projectId: "p1",
      host: "lumenix-beamers.nl",
      provider: "shopify",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
    {
      id: "c2",
      projectId: "p2",
      host: "ander.nl",
      provider: "shopify",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: null,
    },
  ]);
});

describe("aios koppelingen", () => {
  it("ligt onder het basispad", () => {
    expect(AIOS_KOPPELINGEN_PAD).toBe("/seo/api/aios/koppelingen");
  });

  it("geeft de stand van een project, met alleen de crawler-signaturen van dat project", async () => {
    const r = await handleAiosKoppelingen(new Request(`${ADRES}?project=p1`));
    expect(r.status).toBe(200);
    const body = await lees(r);
    expect(body.stand.gsc).toEqual({
      gekoppeld: true,
      property: "sc-domain:lumenix-beamers.nl",
      sinds: "2026-11-02T10:00:00.000Z",
      door: "rex@example.nl",
      toegang: true,
    });
    expect(body.stand.ga4.gekoppeld).toBe(false);
    expect(body.stand.crawler).toEqual([
      {
        id: "c1",
        host: "lumenix-beamers.nl",
        sinds: "2026-12-01T00:00:00.000Z",
        verloopt: "2027-01-01T00:00:00.000Z",
      },
    ]);
    expect(body.stand.beheren).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/signature/i);
  });

  it("weigert zonder gebruiker", async () => {
    m.resolve.mockRejectedValue(new Error("geen"));
    expect(
      (await handleAiosKoppelingen(new Request(`${ADRES}?project=p1`))).status,
    ).toBe(401);
  });

  it("weigert een project van een andere organisatie", async () => {
    m.project.mockResolvedValue(null);
    expect(
      (await handleAiosKoppelingen(new Request(`${ADRES}?project=p9`))).status,
    ).toBe(404);
    expect(m.gsc.getConnection).not.toHaveBeenCalled();
  });

  it("laat een wijziging alleen toe met integration:manage", async () => {
    m.resolve.mockResolvedValue(ctx("member"));
    const r = await handleAiosKoppelingen(
      post({ actie: "los", project: "p1", google: "gsc" }),
    );
    expect(r.status).toBe(403);
    expect(m.gsc.disconnect).not.toHaveBeenCalled();
  });

  it("start de Google-koppeling met het terugadres van de AI OS", async () => {
    m.authUrl.mockResolvedValue(
      "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    );
    const r = await handleAiosKoppelingen(
      post({
        actie: "start",
        project: "p1",
        google: "ga4",
        terug: "/seo/p/p1/koppelingen?google=ga4",
      }),
    );
    expect((await lees(r)).url).toContain("accounts.google.com");
    expect(m.authUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        integration: { id: "ga4" },
        userId: "u1",
        callbackURL: "/seo/p/p1/koppelingen?google=ga4",
      }),
    );
  });

  it("kiest een GA4-property en geeft de nieuwe stand", async () => {
    const r = await handleAiosKoppelingen(
      post({
        actie: "kies",
        project: "p1",
        google: "ga4",
        account: "a1",
        id: "properties/11",
      }),
    );
    expect(r.status).toBe(200);
    expect(m.ga4.setProperty).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p1",
        organizationId: "org1",
        accountId: "a1",
        propertyId: "properties/11",
      }),
    );
  });

  it("weigert een GA4-id dat geen property is", async () => {
    const r = await handleAiosKoppelingen(
      post({
        actie: "kies",
        project: "p1",
        google: "ga4",
        account: "a1",
        id: "x",
      }),
    );
    expect(r.status).toBe(400);
  });

  it("zet de lijst van Search Console om naar één vorm", async () => {
    m.gsc.listSitesForUserWithGrantStatus.mockResolvedValue({
      accounts: [
        {
          accountId: "a1",
          email: "rex@example.nl",
          requiresReconnect: false,
          propertiesUnavailable: false,
          apiDisabled: false,
          sites: [
            {
              siteUrl: "sc-domain:lumenix-beamers.nl",
              permissionLevel: "siteOwner",
            },
            { siteUrl: "https://x.nl/", permissionLevel: "siteUnverifiedUser" },
          ],
        },
      ],
    });
    const body = await lees(
      await handleAiosKoppelingen(
        post({ actie: "lijst", project: "p1", google: "gsc" }),
      ),
    );
    expect(body.accounts[0].properties).toEqual([
      {
        id: "sc-domain:lumenix-beamers.nl",
        naam: "sc-domain:lumenix-beamers.nl",
        kiesbaar: true,
        gekozen: true,
      },
      {
        id: "https://x.nl/",
        naam: "https://x.nl/",
        kiesbaar: false,
        gekozen: false,
      },
    ]);
  });

  it("verwijdert alleen een crawler-signatuur van dit project", async () => {
    expect(
      (
        await handleAiosKoppelingen(
          post({ actie: "crawler-weg", project: "p1", id: "c2" }),
        )
      ).status,
    ).toBe(404);
    expect(m.crawler.deleteCrawlerCredential).not.toHaveBeenCalled();
    expect(
      (
        await handleAiosKoppelingen(
          post({ actie: "crawler-weg", project: "p1", id: "c1" }),
        )
      ).status,
    ).toBe(200);
    expect(m.crawler.deleteCrawlerCredential).toHaveBeenCalledWith({
      organizationId: "org1",
      id: "c1",
    });
  });

  it("meldt een verlopen signatuur met een eigen code", async () => {
    const r = await handleAiosKoppelingen(
      post({
        actie: "crawler-opslaan",
        project: "p1",
        host: "lumenix-beamers.nl",
        signatureInput: 'sig1=("@authority");created=1;expires=2;keyid="k"',
        signature: "sig1=:abc:",
      }),
    );
    expect(r.status).toBe(400);
    expect((await lees(r)).fout).toBe("SIGNATURE_EXPIRED");
    expect(m.crawler.saveCrawlerCredential).not.toHaveBeenCalled();
  });

  it("geeft een probleem met de signatuur door", async () => {
    m.crawler.saveCrawlerCredential.mockResolvedValue({
      problem: { reason: "invalid", host: "lumenix-beamers.nl" },
    });
    const verloopt = Math.floor(Date.now() / 1000) + 86400 * 30;
    const r = await handleAiosKoppelingen(
      post({
        actie: "crawler-opslaan",
        project: "p1",
        host: "lumenix-beamers.nl",
        signatureInput: `sig1=("@authority");created=1;expires=${verloopt};keyid="k"`,
        signature: "sig1=:abc:",
      }),
    );
    expect(r.status).toBe(400);
    expect(await lees(r)).toMatchObject({
      fout: "SIGNATURE_PROBLEM",
      probleem: { reason: "invalid" },
    });
  });
});
