// AI OS (Re:Positive): a fixed address for the connections of a project, so the AI OS can show them on its own
// Connections page (Resketch-ai/werk#970, ADR-0007 in Resketch-ai/ai-os-beheer). open-seo itself reaches this state
// only through server functions whose id changes with every build; this file gives it one stable JSON address,
// `<basispad>/api/aios/koppelingen`, and reuses the services behind those functions unchanged.
//
// Nothing here changes how open-seo works. It is the same check as the server functions: the caller must resolve to
// a user (behind Cloudflare Access: the service token of the AI OS gateway), the project must belong to that user's
// organization, and every change needs the `integration: manage` permission. Signature values never leave here.
import { z } from "zod";
import { resolveUserContextFromHeaders } from "@/middleware/ensure-user/resolve";
import { hasOrgPermission } from "@/lib/org-permissions";
import { asAppError } from "@/server/lib/errors";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";
import { GscService } from "@/server/features/gsc/services/GscService";
import { Ga4Service } from "@/server/features/ga4/services/Ga4Service";
import { CrawlerCredentialService } from "@/server/features/audit/services/CrawlerCredentialService";
import { hasGoogleOAuthConfig } from "@/server/features/google/oauth-config";
import {
  createGoogleAuthorizationUrl,
  GA4_INTEGRATION,
  GSC_INTEGRATION,
} from "@/server/features/google/googleOAuth";
import { getPublicOrigin } from "@/server/mcp/public-origin";
import { saveCrawlerCredentialSchema } from "@/types/schemas/crawlerAccess";
import { AIOS_BASISPAD } from "@/lib/aios-basispad";

export const AIOS_KOPPELINGEN_PAD = `${AIOS_BASISPAD}/api/aios/koppelingen`;

const project = z.string().min(1).max(200);
const google = z.enum(["gsc", "ga4"]);

const actieSchema = z.discriminatedUnion("actie", [
  z.object({
    actie: z.literal("start"),
    project,
    google,
    terug: z.string().min(1).max(2000),
  }),
  z.object({ actie: z.literal("lijst"), project, google }),
  z.object({
    actie: z.literal("kies"),
    project,
    google,
    account: z.string().min(1),
    id: z.string().min(1),
  }),
  z.object({ actie: z.literal("los"), project, google }),
  z.object({
    actie: z.literal("crawler-opslaan"),
    project,
    host: z.string(),
    signatureInput: z.string(),
    signature: z.string(),
  }),
  z.object({ actie: z.literal("crawler-weg"), project, id: z.string().min(1) }),
]);
export type KoppelingActie = z.infer<typeof actieSchema>;

type Context = Awaited<ReturnType<typeof resolveUserContextFromHeaders>>;

// What the AI OS shows for one project. Dates are ISO strings as open-seo stores them.
export type KoppelingenStand = {
  beheren: boolean;
  googleIngesteld: boolean;
  gsc: {
    gekoppeld: boolean;
    property: string | null;
    sinds: string | null;
    door: string | null;
    toegang: boolean;
  };
  ga4: {
    gekoppeld: boolean;
    property: string | null;
    propertyId: string | null;
    sinds: string | null;
    door: string | null;
    toegang: boolean;
  };
  crawler: {
    id: string;
    host: string;
    sinds: string;
    verloopt: string | null;
  }[];
};

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
const fout = (status: number, code: string, tekst?: string) =>
  json({ ok: false, fout: code, ...(tekst ? { tekst } : {}) }, status);

async function stand(
  ctx: Context,
  projectId: string,
): Promise<KoppelingenStand> {
  const [gsc, gscToegang, ga4, ga4Toegang, ingesteld, crawler] =
    await Promise.all([
      GscService.getConnection(projectId),
      GscService.userHasGrant(ctx.userId),
      Ga4Service.getConnection(projectId),
      Ga4Service.userHasGrant(ctx.userId),
      hasGoogleOAuthConfig(),
      CrawlerCredentialService.listCrawlerCredentials(ctx.organizationId),
    ]);
  return {
    beheren: hasOrgPermission(ctx.role, { integration: ["manage"] }),
    googleIngesteld: ingesteld,
    gsc: {
      gekoppeld: Boolean(gsc),
      property: gsc?.siteUrl ?? null,
      sinds: gsc?.createdAt ?? null,
      door: gsc?.connectedAccountEmail ?? null,
      toegang: gscToegang,
    },
    ga4: {
      gekoppeld: Boolean(ga4),
      property: ga4?.propertyDisplayName ?? null,
      propertyId: ga4?.propertyId ?? null,
      sinds: ga4?.createdAt ?? null,
      door: ga4?.connectedAccountEmail ?? null,
      toegang: ga4Toegang,
    },
    crawler: crawler
      .filter((c) => c.projectId === projectId)
      .map((c) => ({
        id: c.id,
        host: c.host,
        sinds: c.createdAt,
        verloopt: c.expiresAt,
      })),
  };
}

// The properties the connected Google accounts can choose from, in one shape for Search Console and Analytics.
async function lijst(ctx: Context, projectId: string, soort: "gsc" | "ga4") {
  if (soort === "gsc") {
    const [{ accounts }, nu] = await Promise.all([
      GscService.listSitesForUserWithGrantStatus(ctx.userId),
      GscService.getConnection(projectId),
    ]);
    return accounts.map((a) => ({
      account: a.accountId,
      email: a.email,
      opnieuw: a.requiresReconnect,
      onbeschikbaar: a.propertiesUnavailable || a.apiDisabled,
      properties: a.sites.map((s) => ({
        id: s.siteUrl,
        naam: s.siteUrl,
        kiesbaar: s.permissionLevel !== "siteUnverifiedUser",
        gekozen:
          nu?.siteUrl === s.siteUrl &&
          (!nu.gscAccountId || nu.gscAccountId === a.accountId),
      })),
    }));
  }
  const [{ accounts }, nu] = await Promise.all([
    Ga4Service.listPropertiesForUserWithGrantStatus(ctx.userId),
    Ga4Service.getConnection(projectId),
  ]);
  return accounts.map((a) => ({
    account: a.accountId,
    email: a.email,
    opnieuw: a.requiresReconnect,
    onbeschikbaar: a.propertiesUnavailable,
    properties: a.properties.map((p) => ({
      id: p.propertyId,
      naam: p.displayName,
      kiesbaar: true,
      gekozen:
        nu?.ga4AccountId === a.accountId && nu.propertyId === p.propertyId,
    })),
  }));
}

async function voerUit(
  request: Request,
  ctx: Context,
  a: KoppelingActie,
): Promise<Response> {
  if (!hasOrgPermission(ctx.role, { integration: ["manage"] }))
    return fout(403, "FORBIDDEN");
  switch (a.actie) {
    case "start": {
      const url = await createGoogleAuthorizationUrl({
        integration: a.google === "gsc" ? GSC_INTEGRATION : GA4_INTEGRATION,
        userId: ctx.userId,
        callbackURL: a.terug,
        publicOrigin: getPublicOrigin(request),
      });
      return json({ ok: true, url });
    }
    case "lijst":
      return json({
        ok: true,
        accounts: await lijst(ctx, a.project, a.google),
      });
    case "kies":
      if (a.google === "gsc") {
        await GscService.setSite({
          projectId: a.project,
          organizationId: ctx.organizationId,
          accountId: a.account,
          siteUrl: a.id,
          userId: ctx.userId,
        });
      } else {
        if (!/^properties\/\d+$/.test(a.id))
          return fout(400, "VALIDATION_ERROR");
        await Ga4Service.setProperty({
          projectId: a.project,
          organizationId: ctx.organizationId,
          accountId: a.account,
          propertyId: a.id,
          userId: ctx.userId,
        });
      }
      return json({ ok: true, stand: await stand(ctx, a.project) });
    case "los":
      if (a.google === "gsc")
        await GscService.disconnect({ projectId: a.project });
      else await Ga4Service.disconnect({ projectId: a.project });
      return json({ ok: true, stand: await stand(ctx, a.project) });
    case "crawler-opslaan": {
      const geldig = saveCrawlerCredentialSchema.safeParse({
        projectId: a.project,
        host: a.host,
        signatureInput: a.signatureInput,
        signature: a.signature,
      });
      // The messages are open-seo's own (English); the AI OS shows its own text per field.
      if (!geldig.success) {
        const veld = geldig.error.issues[0]?.path[0];
        const verlopen = geldig.error.issues.some((i) =>
          i.message.includes("expired"),
        );
        return fout(
          400,
          verlopen ? "SIGNATURE_EXPIRED" : "VALIDATION_ERROR",
          typeof veld === "string" ? veld : undefined,
        );
      }
      const r = await CrawlerCredentialService.saveCrawlerCredential({
        organizationId: ctx.organizationId,
        projectId: a.project,
        userId: ctx.userId,
        host: geldig.data.host,
        signatureInput: geldig.data.signatureInput,
        signature: geldig.data.signature,
      });
      if ("problem" in r)
        return json(
          { ok: false, fout: "SIGNATURE_PROBLEM", probleem: r.problem },
          400,
        );
      return json({ ok: true, stand: await stand(ctx, a.project) });
    }
    case "crawler-weg": {
      const van = (
        await CrawlerCredentialService.listCrawlerCredentials(
          ctx.organizationId,
        )
      ).find((c) => c.id === a.id && c.projectId === a.project);
      if (!van) return fout(404, "NOT_FOUND");
      await CrawlerCredentialService.deleteCrawlerCredential({
        organizationId: ctx.organizationId,
        id: a.id,
      });
      return json({ ok: true, stand: await stand(ctx, a.project) });
    }
  }
}

// GET ?project=<id>: the state. POST with a JSON action: change something, answered with the new state.
export async function handleAiosKoppelingen(
  request: Request,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST")
    return fout(405, "METHOD_NOT_ALLOWED");
  let ctx: Context;
  try {
    ctx = await resolveUserContextFromHeaders(request.headers);
  } catch {
    return fout(401, "UNAUTHENTICATED");
  }
  try {
    let projectId: string;
    let actie: KoppelingActie | null = null;
    if (request.method === "GET") {
      const p = project.safeParse(
        new URL(request.url).searchParams.get("project"),
      );
      if (!p.success) return fout(400, "VALIDATION_ERROR");
      projectId = p.data;
    } else {
      const body = actieSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!body.success) return fout(400, "VALIDATION_ERROR");
      actie = body.data;
      projectId = actie.project;
    }
    if (
      !(await ProjectRepository.getProjectForOrganization(
        projectId,
        ctx.organizationId,
      ))
    )
      return fout(404, "NOT_FOUND");
    if (!actie) return json({ ok: true, stand: await stand(ctx, projectId) });
    return await voerUit(request, ctx, actie);
  } catch (err) {
    const app = asAppError(err);
    if (!app)
      console.error(
        "aios.koppelingen_failed",
        err instanceof Error ? err.name : "UnknownError",
      );
    const code = app?.code ?? "INTERNAL_ERROR";
    return fout(
      code === "NOT_FOUND" ? 404 : code === "FORBIDDEN" ? 403 : app ? 400 : 500,
      code,
    );
  }
}
