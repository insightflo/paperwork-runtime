import type { Request } from "express";
import {
  assertCompanyWriteAccess as assertCompanyWriteAccessCore,
  type CompanyAdminAccessChecker,
} from "./authz.js";

export type CompanyWriteAccessChecker = Pick<CompanyAdminAccessChecker, "getMembership">;

/**
 * Enforces company-level write access by delegating to the canonical
 * implementation in `./authz.ts`:
 * - Agents with access to the company are allowed (preserving agent workflows).
 * - `local_implicit` and `isInstanceAdmin` board actors are allowed.
 * - Other board users must have an active company membership with role >= `member`
 *   (blocks `viewer` users with 403).
 */
export async function assertCompanyWriteAccess(
  access: CompanyWriteAccessChecker,
  req: Request,
  companyId: string,
): Promise<void> {
  await assertCompanyWriteAccessCore(access, req, companyId);
}
