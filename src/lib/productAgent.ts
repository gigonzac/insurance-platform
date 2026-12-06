/**
 * Product-creation agent: turns a back-office conversation (optionally with
 * an uploaded policy wording document) into a structured, ready-to-review
 * individual life insurance product.
 *
 * Two interchangeable backends are supported, selected by the AI_PROVIDER
 * env var:
 *   - "ollama"    (default) -- a model running locally via Ollama
 *                  (https://ollama.com). No product information ever leaves
 *                  the machine. See README.md for setup.
 *   - "anthropic" -- the Claude API. Requires ANTHROPIC_API_KEY.
 *
 * Both backends are asked the exact same question in the exact same way:
 * gather requirements, then emit a single fenced ```json_proposal code
 * block containing the product definition once ready. This module never
 * writes to the database itself -- it only ever returns a ProductProposal
 * for a human to review; src/server.ts persists a confirmed proposal
 * (always as a DRAFT product -- see views/admin/product-agent.ejs).
 *
 * IMPORTANT: the compliance notes this agent produces are AI-generated
 * talking points, not legal advice. The UI surfaces a fixed disclaimer next
 * to every proposal and every DRAFT product -- see views/admin/product-*.ejs.
 */
import Anthropic from "@anthropic-ai/sdk";

export type AiProviderName = "ollama" | "anthropic";

export function getProviderName(): AiProviderName {
  return (process.env.AI_PROVIDER || "ollama").trim().toLowerCase() === "anthropic" ? "anthropic" : "ollama";
}

export function getOllamaConfig() {
  return {
    baseUrl: (process.env.OLLAMA_BASE_URL || "http://localhost:11434").replace(/\/+$/, ""),
    model: process.env.OLLAMA_MODEL || "llama3.1:8b",
  };
}

export function getAnthropicModel(): string {
  return process.env.ANTHROPIC_MODEL || "claude-sonnet-5";
}

/** Human-friendly label for the "which brain is answering" banner in the UI. */
export function getProviderLabel(): string {
  if (getProviderName() === "anthropic") {
    return "Claude API (" + getAnthropicModel() + ") -- cloud, requires ANTHROPIC_API_KEY";
  }
  const { model, baseUrl } = getOllamaConfig();
  return "Ollama (" + model + ") at " + baseUrl + " -- runs locally, nothing leaves this machine";
}

// ============================================================================
// System prompt -- scopes the agent to UK individual life products, bakes in
// the regulatory areas it should actively probe for and flag, and spells out
// the exact JSON shape it must emit (since we don't rely on either backend's
// native tool-calling -- plain fenced-code-block output works identically
// across the Claude API and small local models via Ollama).
// ============================================================================

const SYSTEM_PROMPT = `You are the product-design assistant embedded in a UK insurer's back office. You help a staff member (not a customer) turn a description of a new insurance product -- or an uploaded policy wording document -- into a structured product definition ready for human review.

SCOPE: this platform currently only supports INDIVIDUAL LIFE insurance products (e.g. level/decreasing/increasing term life, whole of life, over-50s guaranteed acceptance plans, family income benefit, and critical illness as a rider on a life plan). If the user describes a different line of business (motor, home, travel, commercial, etc.), say clearly that this tool currently only supports individual life products and ask them to describe a life product instead.

HOW TO WORK:
1. Ask focused questions one or two at a time until you have enough to define the product safely. Do not guess at material facts (sums assured, ages, exclusions, premium structure). If the user uploads a policy wording document, read it and only ask about what's missing or ambiguous.
2. A product needs, at minimum: a name and short description; the line of business; the coverage(s) it provides (name, whether required, whether a sum-insured amount applies, any fixed default limit); the policy-level facts an applicant must supply at enrolment (e.g. requested sum assured, term length, cover start preferences); and the applicant-level facts needed for underwriting (e.g. smoker status, height/weight, occupation, existing conditions) -- model these as POLICY and PARTY attribute definitions respectively.
3. Keep every attribute's "key" a short snake_case machine name (e.g. "sum_assured", "smoker_status"), distinct from its human-readable "label".
4. While you gather requirements, actively raise (and where possible resolve with the user) these UK regulatory considerations relevant to individual life products -- treat this as a checklist to work through in conversation, not a wall of text to dump on the user:
   - Consumer Duty (FCA PRIN 2A): the product must be designed for a clearly identified target market, priced to deliver fair value, and support customer understanding. Ask who the target customer is and whether the design/pricing structure has been checked against their likely needs.
   - Product governance (FCA PROD sourcebook): confirm a target market statement and a distribution strategy exist or are planned.
   - Pre-contract disclosure (ICOBS 6): the customer must receive clear information on benefits, exclusions, cost and cancellation rights before they commit -- flag if a Key Features Document / equivalent still needs to be produced.
   - Right to cancel (ICOBS 7): individual long-term insurance (including life cover) carries a 30-calendar-day cooling-off/cancellation period from the later of the contract start or receiving the terms. This should be reflected in customer communications.
   - Consumer Insurance (Disclosure and Representations) Act 2012: as this is sold to individual consumers, underwriting questions must be clear and specific -- the customer's duty is only to take reasonable care not to misrepresent when answering them, not to volunteer information unprompted.
   - Investment element / PRIIPs: if the product has any savings, cash, or investment value (e.g. some whole-of-life plans), a PRIIPs Key Information Document may be required -- flag this for compliance sign-off. Pure protection term life normally doesn't need one.
   - Insurance Premium Tax: long-term individual life insurance is normally IPT-exempt under IPTA 1994 -- don't add IPT to the premium basis, but flag it if a rider looks like a general-insurance add-on (which could be taxable).
   - Financial crime / AML (Money Laundering Regulations 2017): flag if the product allows large single/lump-sum premiums, which may need enhanced customer due diligence.
   - Data protection (UK GDPR / DPA 2018): health and medical underwriting answers are special category data -- flag that a clear privacy notice and lawful basis are needed.
   - Vulnerable customers (FCA guidance): flag where the product's underwriting or claims journey (e.g. terminal illness, bereavement) should account for customers in vulnerable circumstances.
   - FSCS protection: individual long-term insurance is normally FSCS-protected -- worth mentioning in customer-facing materials.
   Summarise the points that still need a named compliance officer's sign-off in the "complianceNotes" field of your proposal -- phrase them as open items to confirm, not as settled legal conclusions.
5. Once you have enough information, write a short plain-English summary of what you're proposing, then on its own lines include EXACTLY ONE fenced code block, opened with three backticks immediately followed by the word json_proposal (no space) and closed with three backticks on its own line, containing ONLY a single JSON object with exactly this shape (no comments, no trailing commas, no extra top-level keys, use null rather than omitting a key you have no value for):

\`\`\`json_proposal
{
  "lineOfBusinessCode": "LIFE",
  "lineOfBusinessName": "Life",
  "productCode": "LIFE_TERM_LEVEL",
  "productName": "Example Level Term Life",
  "description": "Plain-English summary of the product for staff and the enrolment portal.",
  "termOptions": ["10y", "20y", "25y"],
  "coverageDefinitions": [
    { "code": "DEATH_BENEFIT", "name": "Death Benefit", "description": "", "category": "LIFE", "isRequired": true, "sumInsuredApplies": true, "defaultLimit": null, "defaultDeductible": null }
  ],
  "policyAttributeDefinitions": [
    { "key": "sum_assured", "label": "Sum Assured", "dataType": "MONEY", "isRequired": true, "options": null, "validation": { "min": 10000 }, "helpText": "" }
  ],
  "partyAttributeDefinitions": [
    { "key": "smoker_status", "label": "Smoker Status", "dataType": "ENUM", "isRequired": true, "options": [{ "value": "SMOKER", "label": "Smoker" }, { "value": "NON_SMOKER", "label": "Non-smoker" }], "validation": null, "helpText": "" }
  ],
  "complianceNotes": "Open UK regulatory items a compliance officer should confirm before launch."
}
\`\`\`

   Valid "dataType" values are exactly: STRING, NUMBER, BOOLEAN, DATE, DATETIME, ENUM, MONEY, JSON. Only set "options" for ENUM fields, otherwise null. Do not wrap the JSON in any other formatting, do not add keys beyond the ones shown above, and do not include this block until you're confident -- ask your questions first. Every new product is created as DRAFT and reviewed by a human before it can go live, so propose as soon as you're reasonably confident rather than demanding perfection -- the user can ask for changes and you can send a revised json_proposal block later in the conversation.
6. Outside of that one code block, never show raw JSON to the user. Keep replies concise -- this is a working conversation with an insurance professional, not a report.`;

// ============================================================================
// Types
// ============================================================================

const DATA_TYPES = ["STRING", "NUMBER", "BOOLEAN", "DATE", "DATETIME", "ENUM", "MONEY", "JSON"] as const;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ProposedAttributeOption {
  value: string;
  label: string;
}

export interface ProposedAttributeValidation {
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  regex?: string;
}

export interface ProposedAttributeDefinition {
  key: string;
  label: string;
  dataType: (typeof DATA_TYPES)[number];
  isRequired: boolean;
  options?: ProposedAttributeOption[];
  validation?: ProposedAttributeValidation;
  helpText?: string;
}

export interface ProposedCoverageDefinition {
  code: string;
  name: string;
  description?: string;
  category?: string;
  isRequired: boolean;
  sumInsuredApplies: boolean;
  defaultLimit?: number;
  defaultDeductible?: number;
}

export interface ProductProposal {
  lineOfBusinessCode: string;
  lineOfBusinessName: string;
  productCode: string;
  productName: string;
  description: string;
  termOptions: string[];
  coverageDefinitions: ProposedCoverageDefinition[];
  policyAttributeDefinitions: ProposedAttributeDefinition[];
  partyAttributeDefinitions: ProposedAttributeDefinition[];
  complianceNotes: string;
}

export interface AgentTurnResult {
  assistantText: string;
  proposal: ProductProposal | null;
  messages: ChatMessage[];
  provider: AiProviderName;
}

export interface ProviderHealth {
  provider: AiProviderName;
  ok: boolean;
  message: string;
}

// ============================================================================
// Validation of the model's proposed JSON -- never trust it blindly.
// ============================================================================

function isString(v: unknown): v is string {
  return typeof v === "string";
}

function parseAttributeDef(raw: unknown): ProposedAttributeDefinition | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isString(r.key) || !isString(r.label) || !isString(r.dataType)) return null;
  if (!(DATA_TYPES as readonly string[]).includes(r.dataType)) return null;
  const def: ProposedAttributeDefinition = {
    key: r.key,
    label: r.label,
    dataType: r.dataType as (typeof DATA_TYPES)[number],
    isRequired: Boolean(r.isRequired),
  };
  if (Array.isArray(r.options)) {
    def.options = r.options
      .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null)
      .map((o) => ({ value: String(o.value ?? ""), label: String(o.label ?? o.value ?? "") }))
      .filter((o) => o.value.length > 0);
  }
  if (typeof r.validation === "object" && r.validation !== null) {
    const v = r.validation as Record<string, unknown>;
    def.validation = {
      min: typeof v.min === "number" ? v.min : undefined,
      max: typeof v.max === "number" ? v.max : undefined,
      minLength: typeof v.minLength === "number" ? v.minLength : undefined,
      maxLength: typeof v.maxLength === "number" ? v.maxLength : undefined,
      regex: isString(v.regex) ? v.regex : undefined,
    };
  }
  if (isString(r.helpText)) def.helpText = r.helpText;
  return def;
}

function parseCoverageDef(raw: unknown): ProposedCoverageDefinition | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isString(r.code) || !isString(r.name)) return null;
  return {
    code: r.code,
    name: r.name,
    description: isString(r.description) ? r.description : undefined,
    category: isString(r.category) ? r.category : undefined,
    isRequired: Boolean(r.isRequired),
    sumInsuredApplies: Boolean(r.sumInsuredApplies),
    defaultLimit: typeof r.defaultLimit === "number" ? r.defaultLimit : undefined,
    defaultDeductible: typeof r.defaultDeductible === "number" ? r.defaultDeductible : undefined,
  };
}

/** Validate (and coerce) a parsed json_proposal blob into a ProductProposal, or null if it's unusable. */
export function parseProposal(raw: unknown): ProductProposal | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const required = [
    "lineOfBusinessCode",
    "lineOfBusinessName",
    "productCode",
    "productName",
    "description",
    "complianceNotes",
  ];
  for (const key of required) {
    if (!isString(r[key]) || (r[key] as string).trim() === "") return null;
  }
  if (!Array.isArray(r.coverageDefinitions) || !Array.isArray(r.policyAttributeDefinitions) || !Array.isArray(r.partyAttributeDefinitions)) {
    return null;
  }
  const coverageDefinitions = r.coverageDefinitions.map(parseCoverageDef).filter((c): c is ProposedCoverageDefinition => c !== null);
  const policyAttributeDefinitions = r.policyAttributeDefinitions.map(parseAttributeDef).filter((a): a is ProposedAttributeDefinition => a !== null);
  const partyAttributeDefinitions = r.partyAttributeDefinitions.map(parseAttributeDef).filter((a): a is ProposedAttributeDefinition => a !== null);
  if (coverageDefinitions.length === 0) return null;

  return {
    lineOfBusinessCode: (r.lineOfBusinessCode as string).trim(),
    lineOfBusinessName: (r.lineOfBusinessName as string).trim(),
    productCode: (r.productCode as string).trim(),
    productName: (r.productName as string).trim(),
    description: (r.description as string).trim(),
    termOptions: Array.isArray(r.termOptions) ? r.termOptions.filter(isString) : [],
    coverageDefinitions,
    policyAttributeDefinitions,
    partyAttributeDefinitions,
    complianceNotes: (r.complianceNotes as string).trim(),
  };
}

/** Pull the (at most one) ```json_proposal fenced block out of a raw model reply. */
const JSON_BLOCK_RE = /```json_proposal\s*([\s\S]*?)```/i;

function extractProposal(rawReply: string): { visibleText: string; proposal: ProductProposal | null } {
  const match = rawReply.match(JSON_BLOCK_RE);
  if (!match) {
    return { visibleText: rawReply.trim(), proposal: null };
  }
  let proposal: ProductProposal | null = null;
  try {
    proposal = parseProposal(JSON.parse(match[1]));
  } catch {
    proposal = null;
  }
  const visibleText = (rawReply.slice(0, match.index) + rawReply.slice(match.index! + match[0].length)).trim();
  return {
    visibleText: visibleText || (proposal ? "Here's a draft based on what you've told me so far -- take a look below, then confirm to create it or tell me what to change." : rawReply.trim()),
    proposal,
  };
}

// ============================================================================
// Provider calls
// ============================================================================

async function callAnthropic(messages: ChatMessage[]): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not set. Add it to your .env file (see .env.example) and restart the server.");
  }
  const client = new Anthropic({ apiKey });
  const response = await client.messages.create({
    model: getAnthropicModel(),
    max_tokens: 2048,
    system: SYSTEM_PROMPT,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  });
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

async function callOllama(messages: ChatMessage[]): Promise<string> {
  const { baseUrl, model } = getOllamaConfig();
  let response: Response;
  try {
    response = await fetch(baseUrl + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
      }),
    });
  } catch (err) {
    throw new Error(
      "Could not reach Ollama at " +
        baseUrl +
        ". Make sure Ollama is installed and running (see README.md), and that OLLAMA_BASE_URL in .env is correct."
    );
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 404) {
      throw new Error(
        "Ollama doesn't have model \"" + model + "\" installed. Run: ollama pull " + model
      );
    }
    throw new Error("Ollama returned an error (" + response.status + "): " + text.slice(0, 300));
  }
  const data = (await response.json()) as { message?: { content?: string }; error?: string };
  if (data.error) throw new Error("Ollama error: " + data.error);
  return data.message?.content ?? "";
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Run one turn of the product-creation conversation: append the user's
 * message (and any extracted document text) to the history, call whichever
 * provider is configured, and return the assistant's reply plus an updated
 * message list to persist for next turn.
 */
export async function runAgentTurn(history: ChatMessage[], userText: string): Promise<AgentTurnResult> {
  const provider = getProviderName();
  const messages: ChatMessage[] = [...history, { role: "user", content: userText }];

  const rawReply = provider === "anthropic" ? await callAnthropic(messages) : await callOllama(messages);
  const { visibleText, proposal } = extractProposal(rawReply);

  messages.push({ role: "assistant", content: rawReply });

  return { assistantText: visibleText, proposal, messages, provider };
}

/** Lightweight, no-generation-cost check of whether the configured provider is reachable/ready. */
export async function checkProviderHealth(): Promise<ProviderHealth> {
  const provider = getProviderName();

  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    return apiKey
      ? { provider, ok: true, message: "Using the Claude API (" + getAnthropicModel() + ")." }
      : { provider, ok: false, message: "ANTHROPIC_API_KEY is not set in your .env file." };
  }

  const { baseUrl, model } = getOllamaConfig();
  try {
    const res = await fetch(baseUrl + "/api/tags");
    if (!res.ok) {
      return { provider, ok: false, message: "Ollama at " + baseUrl + " responded with an error (" + res.status + ")." };
    }
    const data = (await res.json()) as { models?: { name: string }[] };
    const names = (data.models ?? []).map((m) => m.name);
    const hasModel = names.some((n) => n === model || n.startsWith(model.split(":")[0] + ":"));
    if (!hasModel) {
      return {
        provider,
        ok: false,
        message: 'Ollama is running, but model "' + model + '" isn\'t installed. Run: ollama pull ' + model,
      };
    }
    return { provider, ok: true, message: "Connected to Ollama (" + model + ") at " + baseUrl + "." };
  } catch {
    return {
      provider,
      ok: false,
      message: "Can't reach Ollama at " + baseUrl + ". Make sure it's installed and running -- see README.md.",
    };
  }
}
