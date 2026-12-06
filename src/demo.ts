/**
 * Small runnable demo of the customization engine — no database required.
 *
 * It mirrors prisma/seed.ts: two insurers' products (Auto, Home) each
 * declare their own AttributeDefinition rows, and we validate sample
 * Policy `customFields` payloads against them using the same
 * validateCustomFields() function the real app would call before saving
 * a Policy row.
 *
 * Run: npx ts-node src/demo.ts
 */
import { validateCustomFields, AttributeDefinitionLike } from "./lib/customFields";

const autoPolicyFields: AttributeDefinitionLike[] = [
  {
    key: "vehicle_vin",
    label: "Vehicle VIN",
    dataType: "STRING",
    isRequired: true,
    validation: { minLength: 17, maxLength: 17 },
    isActive: true,
  },
  {
    key: "annual_mileage",
    label: "Annual Mileage",
    dataType: "NUMBER",
    isRequired: false,
    validation: { min: 0, max: 200000 },
    isActive: true,
  },
];

const homePolicyFields: AttributeDefinitionLike[] = [
  {
    key: "square_footage",
    label: "Square Footage",
    dataType: "NUMBER",
    isRequired: true,
    validation: { min: 1 },
    isActive: true,
  },
  {
    key: "construction_type",
    label: "Construction Type",
    dataType: "ENUM",
    isRequired: true,
    options: [
      { value: "FRAME", label: "Frame" },
      { value: "MASONRY", label: "Masonry" },
      { value: "FIRE_RESISTIVE", label: "Fire Resistive" },
    ],
    isActive: true,
  },
];

function show(title: string, defs: AttributeDefinitionLike[], input: Record<string, unknown>) {
  console.log(`\n--- ${title} ---`);
  console.log("input:", input);
  const result = validateCustomFields(defs, input);
  console.log("valid:", result.valid);
  if (!result.valid) {
    console.log("errors:", result.errors);
  } else {
    console.log("stored customFields:", result.values);
  }
}

// 1. A valid Auto policy submission.
show("AUTO policy — valid", autoPolicyFields, {
  vehicle_vin: "1HGCM82633A004352",
  annual_mileage: 12000,
});

// 2. An invalid Auto policy: VIN too short, mileage out of range.
show("AUTO policy — invalid", autoPolicyFields, {
  vehicle_vin: "SHORTVIN",
  annual_mileage: 999999,
});

// 3. A valid Home policy submission — completely different fields,
//    same validation engine, same Policy table.
show("HOME policy — valid", homePolicyFields, {
  square_footage: 2200,
  construction_type: "MASONRY",
});

// 4. An invalid Home policy: missing required field, bad enum value.
show("HOME policy — invalid", homePolicyFields, {
  construction_type: "LOG_CABIN",
});
