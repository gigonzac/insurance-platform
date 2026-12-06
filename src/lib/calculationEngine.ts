/**
 * Safe formula evaluation for per-product CalculationRule rows.
 *
 * This is deliberately NOT a code-execution feature. A "formula" is a short
 * math/logic expression (e.g. `sum_assured * 0.002 * (age < 30 ? 1.0 : 1.3)`)
 * parsed and evaluated by expr-eval-fork, a maintained fork of expr-eval
 * that fixes a prototype-pollution/code-injection CVE present in the
 * original library (GHSA-8gw3-rxh4-v6jx / GHSA-jc85-fpwf-qm7x).
 *
 * Defense in depth, on top of using a restricted-grammar library at all:
 *   1. `allowMemberAccess: false` -- formulas can never write `a.b` or
 *      `a["b"]`, which structurally rules out prototype-pollution payloads
 *      (`__proto__`, `constructor.constructor`, etc.) at PARSE time, not
 *      just at eval time.
 *   2. `assignment`, `concatenate`, `in`, and `fndef` operators disabled --
 *      no way to assign, define a function, or build strings/arrays.
 *   3. Every variable a formula references is checked against an explicit
 *      allow-list (the product's own attribute keys, plus "age") before the
 *      formula is accepted -- see validateFormula(). A formula can only
 *      read the specific fields the insurer/agent defined for that product.
 *   4. No custom JS functions are ever registered with the parser -- only
 *      the library's built-in, side-effect-free math functions (round,
 *      min, max, sqrt, etc.) are callable.
 *   5. Every parse/evaluate call is wrapped so a malformed or failing
 *      formula degrades to "can't compute yet" rather than throwing into
 *      request handling code.
 *
 * Nothing in this module ever writes to a file, makes a network call, or
 * touches anything outside the plain data values it's given.
 */
import { Parser, Expression } from "expr-eval-fork";

const SAFE_PARSER = new Parser({
  allowMemberAccess: false,
  operators: {
    assignment: false,
    concatenate: false,
    in: false,
    fndef: false,
  },
});

export type CalculationKind = "PREMIUM" | "ELIGIBILITY" | "DERIVED";

/** Minimal shape needed from a Prisma CalculationRule row. */
export interface CalculationRuleLike {
  kind: CalculationKind;
  key: string;
  label: string;
  formula: string;
  resultField?: string | null;
  failureMessage?: string | null;
  isActive?: boolean;
}

export type EvalScope = Record<string, number | string | boolean>;

export interface FormulaValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Parse a formula and check it only references names in `allowedVars`
 * (case-sensitive exact match) with no member/array access. Used when a
 * proposal is validated, so a bad formula never reaches the database.
 */
export function validateFormula(formula: string, allowedVars: ReadonlySet<string>): FormulaValidationResult {
  if (!formula || !formula.trim()) {
    return { valid: false, error: "Formula is empty." };
  }
  let expression: Expression;
  try {
    expression = SAFE_PARSER.parse(formula);
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : "Could not parse formula." };
  }
  const vars = expression.variables({ withMembers: true });
  for (const v of vars) {
    if (v.includes(".") || v.includes("[")) {
      return { valid: false, error: 'Formula references "' + v + '", but field paths are not allowed -- only plain field names.' };
    }
    if (!allowedVars.has(v)) {
      return { valid: false, error: 'Formula references an unknown field "' + v + '".' };
    }
  }
  return { valid: true };
}

interface EvalOutcome {
  ok: boolean;
  value?: unknown;
  missing?: string[];
  error?: string;
}

function safeEvaluate(formula: string, scope: EvalScope): EvalOutcome {
  let expression: Expression;
  try {
    expression = SAFE_PARSER.parse(formula);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not parse formula." };
  }
  const required = expression.variables();
  const missing = required.filter((v) => {
    const val = scope[v];
    return val === undefined || val === null || val === "";
  });
  if (missing.length > 0) {
    return { ok: false, missing };
  }
  try {
    // expr-eval-fork's types are conservative about boolean scope values,
    // but it fully supports them at runtime (used for ELIGIBILITY rules).
    const value = expression.evaluate(scope as unknown as Record<string, number | string>);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not evaluate formula." };
  }
}

export interface CalculationRunResult {
  /** Sum of all PREMIUM rules that could be fully evaluated, rounded to 2dp, or null if none could run yet. */
  premium: number | null;
  /** One entry per PREMIUM rule that evaluated, so callers can show or allocate each component. */
  premiumBreakdown: { key: string; label: string; amount: number }[];
  eligible: boolean;
  eligibilityMessages: string[];
  /** DERIVED rule outputs, keyed by resultField (or key if resultField is unset). */
  derived: Record<string, unknown>;
  /** Field keys still needed before every rule can be evaluated -- useful for "fill in X to see your quote" UI. */
  pendingFields: string[];
  errors: { key: string; message: string }[];
}

/**
 * Evaluate every active rule against a scope of known field values (policy
 * + party attribute values, plus a computed "age"). Never throws -- a rule
 * that can't run yet (missing fields) or fails to evaluate is skipped and
 * reported rather than blowing up the caller.
 */
export function runCalculations(rules: CalculationRuleLike[], scope: EvalScope): CalculationRunResult {
  const result: CalculationRunResult = {
    premium: null,
    premiumBreakdown: [],
    eligible: true,
    eligibilityMessages: [],
    derived: {},
    pendingFields: [],
    errors: [],
  };

  let premiumSum = 0;
  let premiumComputed = false;
  const pending = new Set<string>();

  for (const rule of rules) {
    if (rule.isActive === false) continue;
    const outcome = safeEvaluate(rule.formula, scope);

    if (!outcome.ok) {
      if (outcome.missing && outcome.missing.length > 0) {
        outcome.missing.forEach((m) => pending.add(m));
      } else if (outcome.error) {
        result.errors.push({ key: rule.key, message: outcome.error });
      }
      continue;
    }

    if (rule.kind === "PREMIUM") {
      const n = Number(outcome.value);
      if (Number.isFinite(n)) {
        premiumSum += n;
        premiumComputed = true;
        result.premiumBreakdown.push({ key: rule.key, label: rule.label, amount: Math.round(n * 100) / 100 });
      } else {
        result.errors.push({ key: rule.key, message: "Premium formula did not produce a number." });
      }
    } else if (rule.kind === "ELIGIBILITY") {
      if (!outcome.value) {
        result.eligible = false;
        result.eligibilityMessages.push(rule.failureMessage || '"' + rule.label + '" was not met.');
      }
    } else if (rule.kind === "DERIVED") {
      const field = rule.resultField || rule.key;
      result.derived[field] = outcome.value;
    }
  }

  result.premium = premiumComputed ? Math.round(premiumSum * 100) / 100 : null;
  result.pendingFields = Array.from(pending);
  return result;
}

/** Age in whole years as of today, or undefined if dateOfBirth is missing/invalid. Used as the "age" scope variable. */
export function computeAge(dateOfBirth: Date | string | null | undefined): number | undefined {
  if (!dateOfBirth) return undefined;
  const dob = typeof dateOfBirth === "string" ? new Date(dateOfBirth) : dateOfBirth;
  if (Number.isNaN(dob.getTime())) return undefined;
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
    age--;
  }
  return age;
}
