// AI OS (Re:Positive): the Search Console rows of a project at a fixed address, so the weekly keyword research of the
// AI OS SEO engine can read them (Resketch-ai/werk#1163). open-seo reaches this data only through server functions
// whose id changes with every build; this file gives it one stable JSON address, `<basispad>/api/aios/zoekprestaties`,
// and reuses `GscService.getPerformance` (the path behind get_search_console_performance) unchanged.
//
// Read only. Same check as koppelingen.ts: the caller must resolve to a user (the service token of the AI OS gateway)
// and the project must belong to that user's organization. Tokens and rows are never logged.
import { z } from "zod";
import { resolveUserContextFromHeaders } from "@/middleware/ensure-user/resolve";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";
import { GscService } from "@/server/features/gsc/services/GscService";
import { resolveDateRange } from "@/server/features/gsc/searchAnalytics";
import { hasGoogleOAuthConfig } from "@/server/features/google/oauth-config";
import {
  GscApiError,
  GscNotConnectedError,
  GscTokenError,
} from "@/server/lib/gscErrors";
import { AIOS_BASISPAD } from "@/lib/aios-basispad";

export const AIOS_ZOEKPRESTATIES_PAD = `${AIOS_BASISPAD}/api/aios/zoekprestaties`;

// Google's own maximum per call; getPerformance allows it for app consumers.
const MAX_RIJEN = 25000;

const vraagSchema = z.object({
  project: z.string().min(1).max(200),
  dagen: z.coerce.number().int().min(1).max(90).default(28),
});

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
const fout = (status: number, code: string) =>
  json({ ok: false, fout: code }, status);

// `dagen` days (inclusive) ending where open-seo's own last-28-days window ends, so the GSC data lag is theirs.
function venster(dagen: number): { van: string; tot: string } {
  const { endDate } = resolveDateRange({ dateRange: "last_28_days" });
  const start = new Date(`${endDate}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - (dagen - 1));
  return { van: start.toISOString().slice(0, 10), tot: endDate };
}

// GET ?project=<id>&dagen=<1..90>: the query+page rows of the connected Search Console property.
export async function handleAiosZoekprestaties(
  request: Request,
): Promise<Response> {
  if (request.method !== "GET") return fout(405, "METHOD_NOT_ALLOWED");
  let organizationId: string;
  try {
    ({ organizationId } = await resolveUserContextFromHeaders(request.headers));
  } catch {
    return fout(401, "UNAUTHENTICATED");
  }
  const params = new URL(request.url).searchParams;
  const vraag = vraagSchema.safeParse({
    project: params.get("project") ?? undefined,
    dagen: params.get("dagen") ?? undefined,
  });
  if (!vraag.success) return fout(400, "VALIDATION_ERROR");
  const { project, dagen } = vraag.data;
  try {
    if (
      !(await ProjectRepository.getProjectForOrganization(
        project,
        organizationId,
      ))
    )
      return fout(404, "NOT_FOUND");
    if (!(await hasGoogleOAuthConfig())) return fout(409, "GSC_NIET_INGESTELD");
    const { van, tot } = venster(dagen);
    const result = await GscService.getPerformance({
      projectId: project,
      dimensions: ["query", "page"],
      startDate: van,
      endDate: tot,
      type: "web",
      rowLimit: MAX_RIJEN,
    });
    return json({
      ok: true,
      property: result.siteUrl,
      // Google gives at most MAX_RIJEN rows per call; at the limit the tail with few impressions is missing.
      afgekapt: result.rows.length >= MAX_RIJEN,
      van: result.request.startDate,
      tot: result.request.endDate,
      rijen: result.rows.map((r) => ({
        zoekvraag: r.keys?.[0] ?? "",
        pagina: r.keys?.[1] ?? "",
        klikken: r.clicks,
        vertoningen: r.impressions,
        positie: Number.isFinite(r.position)
          ? Math.round(r.position * 10) / 10
          : null,
      })),
    });
  } catch (err) {
    if (err instanceof GscNotConnectedError)
      return fout(409, "GSC_NIET_GEKOPPELD");
    // The Search Console API is off in the Google Cloud project of the installation: a setup fault, not the grant.
    if (err instanceof GscApiError && err.apiDisabled)
      return fout(409, "GSC_NIET_INGESTELD");
    // No token, Google refused the grant (401, 403), or the property is gone (404): connect again.
    if (
      err instanceof GscTokenError ||
      (err instanceof GscApiError &&
        (err.status === 401 || err.status === 403 || err.status === 404))
    )
      return fout(409, "GSC_OPNIEUW_KOPPELEN");
    if (err instanceof GscApiError) return fout(502, "GSC_FOUT");
    console.error(
      "aios.zoekprestaties_failed",
      err instanceof Error ? err.name : "UnknownError",
    );
    return fout(500, "INTERNAL_ERROR");
  }
}
