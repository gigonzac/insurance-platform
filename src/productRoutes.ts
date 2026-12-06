/**
 * Back office PRODUCT CONFIGURATION (/admin/products) -- Jira epic MFSD-1.
 *
 *   GET  /admin/products                 every product, grouped by code, with the version in force (?asOf=YYYY-MM-DD)
 *   GET  /admin/products/create          blank product form                         (MFSD-2)
 *   POST /admin/products/create          create version 1 as a DRAFT                (MFSD-2)
 *   GET  /admin/products/:id/copy        product form pre-filled from :id           (MFSD-2 / epic: "copied to start a new product")
 *   GET  /admin/products/:id             one version + its version history (?asOf= shows the version in force that day)
 *   GET  /admin/products/:id/edit        product form pre-filled from :id           (MFSD-3)
 *   POST /admin/products/:id/edit        edit a draft, or create version N+1 of a live product (MFSD-3)
 *   POST /admin/products/:id/activate    put a draft live (closes the previous version)
 *   POST /admin/products/:id/terminate   stop selling from a date                   (MFSD-4)
 *   POST /admin/products/:id/discard     delete a draft nothing was sold on
 *
 * The AI agent screen stays at GET /admin/products/new (see server.ts).
 * Business rules live in src/lib/productCatalog.ts.
 */
import express, { NextFunction, Request, Response } from "express";
import { Tenant } from "@prisma/client";
import { prisma } from "./lib/prisma";
import {
  EDITABLE_DATA_TYPES,
  ProductInput,
  ProductRuleError,
  activateProduct,
  availabilityOn,
  createProduct,
  discardDraft,
  formatDateOnly,
  getProduct,
  listVersions,
  parseDateOnly,
  parseProductForm,
  pickVersionAt,
  productToFormInput,
  startOfDayUtc,
  terminateProduct,
  updateProduct,
} from "./lib/productCatalog";

export interface ProductRouterOptions {
  getTenant: () => Promise<Tenant>;
  /** Injectable clock so tests can pin "today". */
  now?: () => Date;
}

type FormMode = "create" | "copy" | "edit";

export function createProductRouter(opts: ProductRouterOptions) {
  const router = express.Router();
  const now = opts.now ?? (() => new Date());

  const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

  async function renderForm(res: Response, mode: FormMode, input: ProductInput, errors: string[], product: { id: string; status: string; version: number; policies: number } | null, status = 200) {
    const tenant = await opts.getTenant();
    const linesOfBusiness = await prisma.lineOfBusiness.findMany({ where: { tenantId: tenant.id }, orderBy: { name: "asc" } });
    res.status(status).render("admin/product-form", {
      mode,
      input,
      errors,
      product,
      linesOfBusiness,
      dataTypes: EDITABLE_DATA_TYPES,
      formatDateOnly,
      today: formatDateOnly(startOfDayUtc(now())),
    });
  }

  function blankInput(): ProductInput {
    return {
      code: "",
      name: "",
      description: null,
      lineOfBusinessCode: "",
      lineOfBusinessName: "",
      effectiveFrom: startOfDayUtc(now()),
      coverages: [],
      attributes: [],
      copiedFromId: null,
    };
  }

  // ---- list ---------------------------------------------------------------
  router.get(
    "/",
    wrap(async (req, res) => {
      const asOf = parseDateOnly(req.query.asOf) ?? startOfDayUtc(now());
      const all = await prisma.product.findMany({
        include: { lineOfBusiness: true, coverageDefinitions: true, _count: { select: { policies: true } } },
        orderBy: [{ code: "asc" }, { version: "desc" }],
      });
      const groups = new Map<string, typeof all>();
      for (const p of all) groups.set(p.tenantId + "|" + p.code, [...(groups.get(p.tenantId + "|" + p.code) ?? []), p]);
      const rows = [...groups.values()].map((versions) => {
        const inForce = pickVersionAt(versions, asOf);
        const latest = versions[0];
        const shown = inForce ?? latest;
        const hasLaterActive = (v: (typeof versions)[number]) => versions.some((o) => o.version > v.version && o.status !== "DRAFT");
        return {
          product: shown,
          latest,
          inForce,
          versionCount: versions.length,
          pendingDraft: latest.status === "DRAFT" && latest.id !== shown.id ? latest : null,
          availability: availabilityOn(shown, asOf, hasLaterActive(shown)),
          policies: versions.reduce((n, v) => n + v._count.policies, 0),
        };
      });
      rows.sort((a, b) => a.product.name.localeCompare(b.product.name));
      res.render("admin/products", { rows, asOf: formatDateOnly(asOf), isToday: asOf.getTime() === startOfDayUtc(now()).getTime(), formatDateOnly });
    }),
  );

  // ---- create (MFSD-2) ------------------------------------------------------
  router.get(
    "/create",
    wrap(async (_req, res) => renderForm(res, "create", blankInput(), [], null)),
  );

  router.post(
    "/create",
    wrap(async (req, res) => {
      const { input, errors } = parseProductForm(req.body);
      const mode: FormMode = input.copiedFromId ? "copy" : "create";
      if (errors.length) return renderForm(res, mode, input, errors, null, 400);
      try {
        const tenant = await opts.getTenant();
        const created = await createProduct(tenant.id, input);
        res.redirect(303, "/admin/products/" + created.id + "?flash=created");
      } catch (err) {
        if (err instanceof ProductRuleError) return renderForm(res, mode, input, [err.message], null, 400);
        throw err;
      }
    }),
  );

  router.get(
    "/:id/copy",
    wrap(async (req, res) => {
      const source = await getProduct(req.params.id);
      if (!source) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
      const input = productToFormInput(source);
      input.code = (source.code + "_COPY").slice(0, 40);
      input.name = source.name + " (copy)";
      input.effectiveFrom = startOfDayUtc(now());
      input.copiedFromId = source.id;
      await renderForm(res, "copy", input, [], null);
    }),
  );

  // ---- detail ---------------------------------------------------------------
  router.get(
    "/:id",
    wrap(async (req, res) => {
      const product = await getProduct(req.params.id);
      if (!product) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
      const today = startOfDayUtc(now());
      const asOf = parseDateOnly(req.query.asOf);
      const versions = await listVersions(product.tenantId, product.code);
      const hasLaterActive = (v: { version: number }) => versions.some((o) => o.version > v.version && o.status !== "DRAFT");
      const history = versions.map((v) => ({ ...v, availability: availabilityOn(v, today, hasLaterActive(v)) }));
      const asOfVersion = asOf ? pickVersionAt(versions, asOf) : null;
      const latest = versions[0];
      res.render("admin/product-detail", {
        product,
        history,
        isLatest: latest.id === product.id,
        availability: availabilityOn(product, today, hasLaterActive(product)),
        asOf: asOf ? formatDateOnly(asOf) : "",
        asOfVersion,
        today: formatDateOnly(today),
        flash: String(req.query.flash ?? ""),
        error: String(req.query.error ?? ""),
        formatDateOnly,
      });
    }),
  );

  // ---- modify (MFSD-3) ------------------------------------------------------
  router.get(
    "/:id/edit",
    wrap(async (req, res) => {
      const product = await getProduct(req.params.id);
      if (!product) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
      const input = productToFormInput(product);
      if (product.status === "ACTIVE") {
        // A change to a live product starts a new version: default it to tomorrow.
        const tomorrow = startOfDayUtc(now());
        tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
        input.effectiveFrom = product.effectiveFrom && product.effectiveFrom >= tomorrow ? new Date(product.effectiveFrom.getTime() + 86400000) : tomorrow;
      }
      await renderForm(res, "edit", input, [], { id: product.id, status: product.status, version: product.version, policies: product._count.policies });
    }),
  );

  router.post(
    "/:id/edit",
    wrap(async (req, res) => {
      const product = await getProduct(req.params.id);
      if (!product) return void res.status(404).render("admin/not-found", { policyId: req.params.id });
      const meta = { id: product.id, status: product.status, version: product.version, policies: product._count.policies };
      const body = { ...req.body, code: product.code };
      const { input, errors } = parseProductForm(body);
      if (errors.length) return renderForm(res, "edit", input, errors, meta, 400);
      try {
        const result = await updateProduct(product.id, input, now());
        res.redirect(303, "/admin/products/" + result.product.id + "?flash=" + (result.newVersion ? "new-version" : "saved"));
      } catch (err) {
        if (err instanceof ProductRuleError) return renderForm(res, "edit", input, [err.message], meta, 400);
        throw err;
      }
    }),
  );

  // ---- lifecycle --------------------------------------------------------------
  const action = (fn: (id: string, req: Request) => Promise<unknown>, flash: string, redirectToList = false) =>
    wrap(async (req, res) => {
      try {
        await fn(req.params.id, req);
        res.redirect(303, redirectToList ? "/admin/products?flash=" + flash : "/admin/products/" + req.params.id + "?flash=" + flash);
      } catch (err) {
        if (err instanceof ProductRuleError) {
          res.redirect(303, "/admin/products/" + req.params.id + "?error=" + encodeURIComponent(err.message));
          return;
        }
        throw err;
      }
    });

  router.post("/:id/activate", action((id) => activateProduct(id, now()), "activated"));

  router.post(
    "/:id/terminate",
    action(async (id, req) => {
      const date = parseDateOnly(req.body.terminationDate);
      if (!date) throw new ProductRuleError("Enter a valid termination date.");
      return terminateProduct(id, date, now());
    }, "terminated"),
  );

  router.post("/:id/discard", action((id) => discardDraft(id), "discarded", true));

  return router;
}
