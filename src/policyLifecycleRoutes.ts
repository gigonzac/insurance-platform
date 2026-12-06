/**
 * Back-office routes for the policy lifecycle actions (bind, issue, cancel,
 * amend, renew). Kept out of server.ts so it stays easy to read; server.ts
 * only calls registerPolicyLifecycleRoutes(app, ...).
 *
 * The policy detail page shows the action buttons through the
 * views/admin/partials/policy-actions.ejs partial, which reads
 * `lifecycle` from res.locals (filled in by the middleware below).
 */
import express from "express";
import { prisma } from "./lib/prisma";
import { coerceFormValue, AttributeDefinitionLike } from "./lib/customFields";
import {
  allowedActions,
  bindPolicy,
  issuePolicy,
  cancelPolicy,
  amendPolicy,
  renewPolicy,
  LifecycleError,
} from "./lib/policyLifecycle";

/** GUESS: starter list of amendment types; staff can also type their own. */
export const AMENDMENT_TYPES = [
  "CHANGE_OF_DETAILS",
  "COVERAGE_CHANGE",
  "SUM_INSURED_CHANGE",
  "PREMIUM_ADJUSTMENT",
  "OTHER",
];

async function policyFieldDefs(tenantId: string, productId: string): Promise<AttributeDefinitionLike[]> {
  const defs = await prisma.attributeDefinition.findMany({
    where: { tenantId, isActive: true, entityType: "POLICY", OR: [{ productId }, { productId: null }] },
    orderBy: { displayOrder: "asc" },
  });
  return defs as unknown as AttributeDefinitionLike[];
}

function backTo(res: express.Response, policyId: string, kind: "notice" | "error", message: string) {
  res.redirect("/admin/policies/" + policyId + "?" + kind + "=" + encodeURIComponent(message));
}

export function registerPolicyLifecycleRoutes(
  app: express.Express,
  nextPolicyNumber: (tenantId: string) => Promise<string>,
) {
  // Runs before the existing GET /admin/policies/:id handler and adds the
  // data the actions partial needs, then hands over with next().
  app.get("/admin/policies/:id", async (req, res, next) => {
    try {
      const policy = await prisma.policy.findUnique({
        where: { id: req.params.id },
        include: {
          renewals: { select: { id: true, policyNumber: true, status: true } },
          renewedFrom: { select: { id: true, policyNumber: true, status: true } },
        },
      });
      if (policy) {
        const hasOpenRenewal = policy.renewals.some((r) => r.status !== "CANCELLED");
        res.locals.lifecycle = {
          actions: allowedActions(policy, hasOpenRenewal),
          fieldDefs: await policyFieldDefs(policy.tenantId, policy.productId),
          renewals: policy.renewals,
          renewedFrom: policy.renewedFrom,
          amendmentTypes: AMENDMENT_TYPES,
          today: new Date().toISOString().slice(0, 10),
          notice: typeof req.query.notice === "string" ? req.query.notice : null,
          error: typeof req.query.error === "string" ? req.query.error : null,
        };
      }
      next();
    } catch (err) {
      next(err);
    }
  });

  const handle =
    (fn: (req: express.Request) => Promise<{ redirectId?: string; notice: string }>) =>
    async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      try {
        const result = await fn(req);
        backTo(res, result.redirectId ?? req.params.id, "notice", result.notice);
      } catch (err) {
        if (err instanceof LifecycleError) {
          backTo(res, req.params.id, "error", err.message);
          return;
        }
        next(err);
      }
    };

  app.post(
    "/admin/policies/:id/bind",
    handle(async (req) => {
      const p = await bindPolicy(req.params.id, { premium: Number(req.body.premium) });
      return { notice: `Policy ${p.policyNumber} is bound and now ACTIVE.` };
    }),
  );

  app.post(
    "/admin/policies/:id/issue",
    handle(async (req) => {
      const p = await issuePolicy(req.params.id);
      return { notice: `Policy ${p.policyNumber} has been issued.` };
    }),
  );

  app.post(
    "/admin/policies/:id/cancel",
    handle(async (req) => {
      const p = await cancelPolicy(req.params.id, {
        cancellationDate: new Date(String(req.body.cancellationDate ?? "")),
        reason: String(req.body.reason ?? ""),
      });
      return { notice: `Policy ${p.policyNumber} is cancelled.` };
    }),
  );

  app.post(
    "/admin/policies/:id/amend",
    handle(async (req) => {
      const policy = await prisma.policy.findUnique({ where: { id: req.params.id } });
      if (!policy) throw new LifecycleError("Policy not found.");
      const fieldDefs = await policyFieldDefs(policy.tenantId, policy.productId);
      const raw = (req.body.policyFields ?? {}) as Record<string, string>;
      const customFields: Record<string, unknown> = {};
      for (const def of fieldDefs) {
        const v = coerceFormValue(def.dataType, raw[def.key]);
        if (v !== undefined) customFields[def.key] = v;
      }
      const typeChoice = String(req.body.type ?? "");
      const e = await amendPolicy(req.params.id, {
        type: typeChoice === "OTHER" && req.body.otherType ? String(req.body.otherType) : typeChoice,
        effectiveDate: new Date(String(req.body.effectiveDate ?? "")),
        description: String(req.body.description ?? ""),
        premiumChange: req.body.premiumChange ? Number(req.body.premiumChange) : 0,
        customFields,
        fieldDefs,
      });
      return { notice: `Amendment #${e.endorsementNumber} applied.` };
    }),
  );

  app.post(
    "/admin/policies/:id/renew",
    handle(async (req) => {
      const renewal = await renewPolicy(req.params.id, nextPolicyNumber);
      return {
        redirectId: renewal.id,
        notice: `Renewal ${renewal.policyNumber} created as a quote. Check the premium, then bind it.`,
      };
    }),
  );
}
