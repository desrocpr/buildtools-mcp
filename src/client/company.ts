/**
 * This connector serves ONE company, Moss, by design (owner order 2026-12-16).
 *
 * Moss is leaving BuildTools for JobTread, so the multi-company work that a
 * general BuildTools connector would need was deliberately not built. What
 * replaces "someone could point this at another company" is not a default but
 * a refusal: every path that accepts a company/tenant name (session
 * credentials, enrollment, admin provisioning, the HTTP/stdio config, the
 * credential preload) resolves it HERE. One allowed value, compared once, and
 * config that names anything else makes the process fail closed instead of
 * quietly using it.
 *
 * Only Cambium is multi-tenant. See README.md / docs/ARCHITECTURE.md.
 */

/** The only BuildTools company this connector will talk to. */
export const MOSS_TENANT = "moss";

const norm = (v: string): string => v.trim().toLowerCase();

/**
 * Resolve the company for a request.
 *
 * @param requested  a company/tenant name a caller supplied (undefined = none)
 * @param configured the server's BUILDTOOLS_TENANT (undefined = not set)
 * @throws unless every supplied value is exactly Moss's
 */
export function resolveCompany(
  requested: string | undefined,
  configured: string | undefined = process.env.BUILDTOOLS_TENANT,
): typeof MOSS_TENANT {
  // An EMPTY configured value is a misconfiguration, not "unset": falling back
  // to moss there would hide a broken deploy.
  if (configured !== undefined && norm(configured) !== MOSS_TENANT) {
    throw new Error(
      `BUILDTOOLS_TENANT names a company other than Moss. This connector is ` +
        `single-company (Moss) by design and refuses to start against another one.`,
    );
  }
  if (requested !== undefined && norm(requested) !== MOSS_TENANT) {
    throw new Error(
      "This connector is single-company (Moss) by design. " +
        "Any BuildTools company other than Moss is refused.",
    );
  }
  return MOSS_TENANT;
}
