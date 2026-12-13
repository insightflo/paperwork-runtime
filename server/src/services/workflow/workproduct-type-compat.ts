import { and, eq, ne } from "drizzle-orm";
import { issueWorkProducts, type Db } from "@paperwork/db";

/** Exact-match-first `document` <-> `artifact` compatibility for selector-vs-product type gates.
 *  A pure switch (not an object lookup) keeps prototype keys such as `toString`/`__proto__` fail-closed. */
export function workProductTypeFallback(declaredType: string): "document" | "artifact" | undefined {
  switch (declaredType) {
    case "document": return "artifact";
    case "artifact": return "document";
    default: return undefined;
  }
}

export function isWorkProductTypeCompatible(selectorType: string, productType: string): boolean {
  return selectorType === productType || workProductTypeFallback(selectorType) === productType;
}

export interface ExactSelectorWorkProductScope {
  companyId: string;
  issueId: string;
  type: string;
  title: string;
  status: "active" | "non_archived";
}

/** True when a row of the selector's exact declared type and title already exists on the producer issue.
 *  Lock-free by design: no row locks, so lock order of callers is preserved and SELECT-only callers stay SELECT-only.
 *  An incomplete scope fails closed (reports an exact row, which forbids the fallback). */
export async function hasExactSelectorWorkProduct(db: Pick<Db, "select">, scope: ExactSelectorWorkProductScope): Promise<boolean> {
  if (!scope.companyId || !scope.issueId || !scope.type || !scope.title) return true;
  const rows = await db.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, scope.companyId), eq(issueWorkProducts.issueId, scope.issueId),
    eq(issueWorkProducts.type, scope.type), eq(issueWorkProducts.title, scope.title),
    scope.status === "active" ? eq(issueWorkProducts.status, "active") : ne(issueWorkProducts.status, "archived"),
  )).limit(1);
  return rows.length > 0;
}

export interface SelectorMatchOptions {
  exactMatchWins: () => Promise<boolean>;
  /** The consumer already pinned this exact product id, so exact-row shadowing no longer applies. */
  pinnedMatch?: boolean;
}

/** Title must match; identical type is accepted with zero DB calls; the document/artifact fallback is accepted
 *  only when pinned to this product or when no exact-type row for the selector exists. */
export async function matchesSelectorWorkProduct(
  selector: { type: string; title: string } | null | undefined,
  product: { type: string; title: string },
  options: SelectorMatchOptions,
): Promise<boolean> {
  if (!selector || selector.title !== product.title) return false;
  if (selector.type === product.type) return true;
  if (workProductTypeFallback(selector.type) !== product.type) return false;
  if (options.pinnedMatch === true) return true;
  return !(await options.exactMatchWins());
}
