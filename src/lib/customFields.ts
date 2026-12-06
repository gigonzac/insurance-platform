/**
 * Custom field validation engine.
 *
 * This is what makes the data model "customizable by insurance companies
 * themselves": insurers create rows in AttributeDefinition (no code change,
 * no migration) to declare extra fields on a Policy, Party, Coverage, or
 * Endorsement. This module validates a record's `customFields` JSON blob
 * against those insurer-defined rules before it's saved.
 *
 * Usage:
 *   const defs = await prisma.attributeDefinition.findMany({
 *     where: { tenantId, entityType: "POLICY", OR: [{ productId }, { productId: null }] },
 *   });
 *   const result = validateCustomFields(defs, policy.customFields);
 *   if (!result.valid) throw new Error(JSON.stringify(result.errors));
 */

export type AttributeDataType =
  | "STRING"
  | "NUMBER"
  | "BOOLEAN"
  | "DATE"
  | "DATETIME"
  | "ENUM"
  | "MONEY"
  | "JSON";

export interface AttributeOption {
  value: string;
  label: string;
}

export interface AttributeValidationRules {
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  regex?: string;
}

/** Minimal shape needed from a Prisma AttributeDefinition row. */
export interface AttributeDefinitionLike {
  key: string;
  label: string;
  dataType: AttributeDataType;
  isRequired: boolean;
  defaultValue?: unknown;
  options?: AttributeOption[] | null;
  validation?: AttributeValidationRules | null;
  isActive: boolean;
}

export interface FieldError {
  key: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: FieldError[];
  /** Input merged with any declared default values for missing fields. */
  values: Record<string, unknown>;
}

function typeMatches(dataType: AttributeDataType, value: unknown): boolean {
  switch (dataType) {
    case "STRING":
    case "ENUM":
      return typeof value === "string";
    case "NUMBER":
    case "MONEY":
      return typeof value === "number" && !Number.isNaN(value);
    case "BOOLEAN":
      return typeof value === "boolean";
    case "DATE":
    case "DATETIME":
      return typeof value === "string" && !Number.isNaN(Date.parse(value));
    case "JSON":
      return value !== undefined;
    default:
      return false;
  }
}

/**
 * Validate (and fill in defaults for) a customFields object against a set
 * of insurer-defined AttributeDefinition rows for one entity type/product.
 */
export function validateCustomFields(
  definitions: AttributeDefinitionLike[],
  input: Record<string, unknown> | null | undefined
): ValidationResult {
  const errors: FieldError[] = [];
  const values: Record<string, unknown> = { ...(input ?? {}) };

  for (const def of definitions) {
    if (!def.isActive) continue;

    const hasValue = Object.prototype.hasOwnProperty.call(values, def.key) &&
      values[def.key] !== undefined &&
      values[def.key] !== null;

    if (!hasValue) {
      if (def.defaultValue !== undefined && def.defaultValue !== null) {
        values[def.key] = def.defaultValue;
        continue;
      }
      if (def.isRequired) {
        errors.push({ key: def.key, message: `"${def.label}" is required.` });
      }
      continue;
    }

    const value = values[def.key];

    if (!typeMatches(def.dataType, value)) {
      errors.push({
        key: def.key,
        message: `"${def.label}" must be of type ${def.dataType}.`,
      });
      continue;
    }

    if (def.dataType === "ENUM" && def.options?.length) {
      const allowed = def.options.map((o) => o.value);
      if (!allowed.includes(value as string)) {
        errors.push({
          key: def.key,
          message: `"${def.label}" must be one of: ${allowed.join(", ")}.`,
        });
      }
    }

    const rules = def.validation;
    if (rules) {
      if (typeof value === "number") {
        if (rules.min !== undefined && value < rules.min) {
          errors.push({ key: def.key, message: `"${def.label}" must be >= ${rules.min}.` });
        }
        if (rules.max !== undefined && value > rules.max) {
          errors.push({ key: def.key, message: `"${def.label}" must be <= ${rules.max}.` });
        }
      }
      if (typeof value === "string") {
        if (rules.minLength !== undefined && value.length < rules.minLength) {
          errors.push({
            key: def.key,
            message: `"${def.label}" must be at least ${rules.minLength} characters.`,
          });
        }
        if (rules.maxLength !== undefined && value.length > rules.maxLength) {
          errors.push({
            key: def.key,
            message: `"${def.label}" must be at most ${rules.maxLength} characters.`,
          });
        }
        if (rules.regex && !new RegExp(rules.regex).test(value)) {
          errors.push({ key: def.key, message: `"${def.label}" is not in the expected format.` });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, values };
}

/**
 * Convert a raw value coming from an HTML form (always a string, or
 * undefined for an unchecked checkbox) into the JS type validateCustomFields
 * expects for a given AttributeDefinition. Used by the enrolment portal to
 * turn req.body strings into the typed customFields JSON stored on
 * Policy/Party before validation.
 */
export function coerceFormValue(
  dataType: AttributeDataType,
  raw: string | undefined
): unknown {
  switch (dataType) {
    case "BOOLEAN":
      // Checkboxes are omitted from the form body entirely when unchecked.
      return raw !== undefined;
    case "NUMBER":
    case "MONEY": {
      if (raw === undefined || raw === "") return undefined;
      const n = Number(raw);
      return Number.isNaN(n) ? raw : n;
    }
    case "JSON": {
      if (raw === undefined || raw === "") return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    case "STRING":
    case "ENUM":
    case "DATE":
    case "DATETIME":
    default:
      if (raw === undefined || raw === "") return undefined;
      return raw;
  }
}
