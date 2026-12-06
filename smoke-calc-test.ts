import { runCalculations, computeAge, validateFormula } from "./src/lib/calculationEngine";

const rules = [
  { kind: "PREMIUM" as const, key: "base_premium", label: "Base premium", formula: "sum_assured * 0.0008 * (age < 40 ? 1 : 1.5)" },
  { kind: "PREMIUM" as const, key: "smoker_loading", label: "Smoker loading", formula: "is_smoker ? sum_assured * 0.0004 : 0" },
  { kind: "ELIGIBILITY" as const, key: "min_age", label: "Minimum age", formula: "age >= 18", failureMessage: "Applicant must be at least 18." },
  { kind: "ELIGIBILITY" as const, key: "max_sum_assured", label: "Max cover", formula: "sum_assured <= 1000000", failureMessage: "Cover cannot exceed £1,000,000." },
  { kind: "DERIVED" as const, key: "annual_equivalent", label: "Annual premium", formula: "round(base_monthly * 12 * 100) / 100", resultField: "annualPremium" },
];

const scope = { sum_assured: 250000, is_smoker: false, age: computeAge("1990-06-15")!, base_monthly: 45.5 };
console.log("age:", scope.age);
console.log(JSON.stringify(runCalculations(rules, scope), null, 2));
