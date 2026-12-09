# Insurance Policy Data Model

PostgreSQL schema (Prisma) for the back office + portal. Same schema for every insurer; each insurer customizes products, coverages, and fields purely through data -- no migrations needed.

## Stack

Node.js / TypeScript, PostgreSQL, Prisma ORM, Express + EJS for the web UI.

## Layout

```
prisma/schema.prisma       - the data model
prisma/seed.ts             - example: Auto + Home products + a sample policy, configured via data
src/lib/customFields.ts    - validates a record's customFields JSON against insurer-defined rules
src/lib/productAgent.ts    - the AI product-creation agent: system prompt, Ollama/Claude backends, JSON proposal parsing
src/lib/documentExtract.ts - extracts text from an uploaded PDF/DOCX policy wording for the agent
src/server.ts              - local web server: back office (/admin) + customer portal (/portal)
views/                     - back office and portal page templates
Install.bat                    - first-time setup (double-click)
Start Insurance Platform.bat   - launches the server + opens your browser (double-click)
Start Back Office (Desktop).bat - opens the back office desktop app (own window, starts the server itself)
Create Desktop Shortcut.vbs    - adds an "Insurance Back Office" desktop icon for the desktop app (double-click once)
desktop/main.js                - the desktop app (Electron): runs the server, shows /admin, sends portal links to the browser
Reseed Example Data.bat        - wipes and reloads the example data
```

## Core entities

- **Tenant** -- one insurance company. Everything customizable is scoped here.
- **LineOfBusiness** -- insurer-defined taxonomy (Auto, Home, Life, ...), stored as data, not an enum.
- **Product** -- a versioned policy template (e.g. "Auto Plus v3"). Policies always reference the exact version they were written under.
- **AttributeDefinition** -- the customization engine. An insurer adds a row here to get a new field on Policy, Party, Coverage, or Endorsement (key, label, data type, required, validation, enum options), scoped to a product or tenant-wide. No code change.
- **CoverageDefinition** -- coverages a product offers (limits, deductibles, category), insurer-defined per product.
- **Party** -- any person or organization (policyholder, insured, beneficiary, agent, broker...). One table, discriminated by type, reused across roles.
- **Policy** -- the contract: core fields only (dates, status, premium, currency). Everything product-specific lives in `customFields`.
- **PolicyParty** -- join table: which parties play which role on a policy.
- **Coverage** -- an actual coverage line on a policy, instantiated from a CoverageDefinition.
- **Endorsement** -- tracked amendment to a policy; `changes` stores a generic before/after diff so any field can be amended without a new table per endorsement type.
- **Installment** -- billing schedule.
- **Document** -- files attached to a policy/party.
- **Address** -- attached to a party and/or directly to a policy (for risk location, e.g. an insured property).

## How customization works

Every customizable entity carries a `customFields Json` column. An insurer defines what's allowed in that column via `AttributeDefinition` rows (per product, or tenant-wide). `src/lib/customFields.ts` validates incoming data against those rows -- required fields, data types, enum options, min/max, regex -- before it's saved. `prisma/seed.ts` shows this in practice: Auto gets `vehicle_vin` and `annual_mileage`; Home gets `square_footage` and `construction_type`; both share the same tables.

To add a third line of business (e.g. Pet, Cyber, Travel), an insurer creates a `LineOfBusiness`, `Product`, `CoverageDefinition` rows, and `AttributeDefinition` rows -- zero schema changes.

## Creating products with the AI agent

The back office has a **"New product (AI agent)"** screen (`/admin/products/new`) that turns a conversation -- or an uploaded policy wording document (PDF or DOCX) -- into a product. Two interchangeable backends are supported, chosen with `AI_PROVIDER` in `.env`:

| | `AI_PROVIDER=ollama` (default) | `AI_PROVIDER=anthropic` |
|---|---|---|
| Where it runs | Entirely on this computer, via [Ollama](https://ollama.com) | Anthropic's cloud (Claude API) |
| Data leaves the machine? | No -- this is the confidential/offline option | Yes -- product descriptions and any uploaded document text are sent to Anthropic |
| Setup | Install Ollama, pull a model (see below) | Add `ANTHROPIC_API_KEY` to `.env` |
| Quality | Depends on the local model/hardware -- generally weaker at following complex instructions and structured output than Claude | Consistently strong |
| Cost | Free | Pay-as-you-go API pricing (new accounts get a small free credit) |

**Setting up the local option (Ollama), recommended for confidentiality:**

1. Install Ollama for Windows from https://ollama.com/download and run it (it starts a local server on `http://localhost:11434`).
2. Open a terminal and pull a model that follows instructions well and isn't too large for a typical laptop: `ollama pull llama3.1:8b` (about 4.7 GB; needs roughly 8 GB of free RAM to run smoothly). If your machine is lower-spec, try the smaller `ollama pull llama3.2:3b` instead and set `OLLAMA_MODEL=llama3.2:3b` in `.env`.
3. In `.env`, leave `AI_PROVIDER=ollama` (the default) and set `OLLAMA_MODEL` to whichever model you pulled.
4. Restart the server. The "New product" screen shows a status banner confirming it can reach Ollama and see the model, or a specific error (not running / model not pulled / wrong URL) if not.

**Setting up the cloud option (Claude API):** set `AI_PROVIDER=anthropic` and add `ANTHROPIC_API_KEY` to `.env` (get a key at https://console.anthropic.com/). Only use this if you're comfortable with product descriptions and any uploaded document text being sent to Anthropic's API.

- **Scope:** the agent is scoped to individual life insurance products (this platform's current focus) -- term life, whole of life, over-50s plans, family income benefit, critical illness riders. It will ask clarifying questions rather than guess at material facts (sums assured, ages, exclusions, premium structure).
- **UK compliance prompts:** the agent is instructed to actively raise relevant UK regulatory considerations while it gathers requirements -- Consumer Duty (target market, fair value), ICOBS pre-contract disclosure and the 30-day cancellation right, the Consumer Insurance (Disclosure and Representations) Act 2012, PRIIPs applicability, IPT exemption, AML/CDD, UK GDPR, vulnerable customers, and FSCS protection -- and summarizes open items in a "Compliance notes" field. Smaller local models may follow this less reliably than Claude.
- **Human review by default:** every product the agent proposes is created as **DRAFT** and does *not* appear on the enrolment portal. Review the coverages, questions, and compliance notes on the product's page in `/admin/products`, then click "Activate" once someone suitably qualified has signed off. **The agent's compliance notes are AI-generated talking points, not legal advice** -- they don't replace review by a qualified UK compliance/legal professional.
- **How it works technically:** both backends are given the identical system prompt and asked to emit a fenced ` ```json_proposal ` code block once ready, parsed and validated by `src/lib/productAgent.ts` (no native "tool calling" API is required, so it works with plain local models too). `POST /admin/api/agent/message` runs one turn of the conversation; `GET /admin/api/agent/health` powers the connection-status banner; `POST /admin/api/agent/confirm` persists the last proposed draft as a `LineOfBusiness` (upserted)/`Product`/`CoverageDefinition`/`AttributeDefinition` set. Conversations are held in memory per browser session and are lost on server restart -- fine for a single-user local tool, but not durable.

## Running it on your computer

**First time only:**

1. Install [Node.js LTS](https://nodejs.org) and [PostgreSQL](https://www.postgresql.org/download/) if you don't already have them.
2. Double-click **`Install.bat`** in this folder. It creates `.env` from `.env.example` (edit `DATABASE_URL` in `.env` to match your Postgres setup if needed), installs dependencies, creates the database tables, and offers to load example Auto/Home policy data.

**Every time after that:**

Double-click **`Start Insurance Platform.bat`**. It starts the local server and opens two browser tabs automatically:

- **Back office:** `http://localhost:4717/admin` -- policies, plus a Products tab (`/admin/products`) listing every product and a "New product (AI agent)" screen to create more.
- **Customer portal:** `http://localhost:4717/portal` -- shows every ACTIVE product as a card (one card per product); pick one to fill out the enrolment form. Already enrolled? Use "Find my policy" (`/portal/lookup`, try `POL-100001` / last name `Smith` with the example data).

The enrolment form on each product's card is built dynamically from that product's `AttributeDefinition` rows (plus core applicant/address fields), validated with `src/lib/customFields.ts`, and creates a `Party` + `Policy` (status `QUOTED`) for the back office to review.

Closing that window stops the server. (The desktop icon made by `Create Desktop Shortcut.vbs` opens the back office desktop app below instead.)

### Back office desktop app

The back office also runs as a Windows desktop app, in its own window instead of a browser tab:

- Double-click **`Start Back Office (Desktop).bat`** (the first time, it installs the app with `npm install` if `Install.bat` was run before the desktop app existed). For a desktop icon, double-click **`Create Desktop Shortcut.vbs`** once; the "Insurance Back Office" icon then opens the desktop app directly.
- The app starts the local server in the background (no console window) and opens `/admin`. Closing the window stops the server. If the server is already running (e.g. from `Start Insurance Platform.bat`), the app just connects to it and leaves it running.
- Menus: **Go** (Policies / Products / Billing, Ctrl+1/2/3), **Member portal** (open the portal in your browser, or show its address including the one for other devices on your network), **View** (reload, zoom, restart server, open the server log), **File > Print**.
- The member portal stays in the web browser: any link to `/portal` opens there.
- If something fails (e.g. PostgreSQL not running), the window shows the last lines of the server log. The full log is at `%APPDATA%\insurance-platform\server.log`.
- Developers: `npm run desktop` does the same thing.

**From another device on your home network:** find this computer's local IP (e.g. `192.168.1.23` -- run `ipconfig` and look for "IPv4 Address"), then visit `http://192.168.1.23:4717/portal`. This only works while the server is running and both devices are on the same network; it is not reachable from the internet.

**To reload the example data:** double-click `Reseed Example Data.bat` (this erases existing data first).

## Billing (back office)

The **Billing** tab (`/admin/billing`) covers the money side of a policy:

- **Payment schedule** -- on a policy's billing page, enter the total premium, billing frequency and first due date to split the premium into instalments across the cover term. The schedule is locked once an invoice has been issued or a payment received.
- **Invoices** -- issue an invoice per instalment (or in bulk for everything due in the next 30 days). Each invoice is stored in the `invoices` table with its own number (`INV-<policy number>-<instalment>`), issue date and amount, and can be printed or saved as PDF.
- **Payments** -- record full or part payments with date, method and reference. Each one is a row in the `payments` table; the instalment's `paidAmount`/`paidDate` are kept as running totals.
- **Overdue** -- unpaid instalments are flagged OVERDUE the day after their due date and listed with days late and the amount outstanding.

Code: `src/billingRoutes.ts`, `src/lib/billing.ts`, `views/admin/billing/`.

## Not yet covered

Claims, underwriting/rating engine, and authentication/user accounts are separate modules layered on top of this -- this build covers policy administration (list/detail) and a no-login portal lookup only. The portal has no login yet, so it identifies a policy by policy number + last name; add real authentication before exposing this beyond your own network.

## Premium calculation at enrolment

When a member submits the portal enrolment form, the product's active
`CalculationRule` rows are run through `src/lib/calculationEngine.ts`
(wired in via `src/lib/enrolmentPricing.ts`). The formulas can use every
policy and party custom field of the product, plus `age` (from date of birth).

- **ELIGIBILITY** rules that evaluate to false stop the enrolment and show
  their failure message on the form.
- **PREMIUM** rules are added up into the policy's annual `totalPremium`. A
  PREMIUM rule whose key matches a coverage code (e.g. key `collision` for
  coverage `COLLISION`) also sets that coverage's premium.
- **DERIVED** rules are stored in the policy's custom fields under `resultField`.
- Every coverage the product defines is added to the policy with its default
  limit and deductible.
- An instalment schedule is created from the payment frequency: 1, 2, 4 or 12
  instalments over the 12-month term, the first due on the cover start date.
  Rounding cents go on the first instalment.
- If any PREMIUM rule can't run (a field it needs was left blank, or the
  formula is broken), no premium or schedule is created and the member is told
  the team will confirm the price.

First-version assumptions to revisit: premiums are annual; all coverages are
included because the portal can't pick optional ones yet; the first payment is
due on the start date. The example data (`prisma/seed.ts`) includes sample
rules for both demo products. Products created by the AI product agent don't
get calculation rules yet, so they enrol without a premium.

## Product Configuration (Jira epic MFSD-1)

Back office → **Products**:

- **+ New product** (`/admin/products/create`): create a product by hand: code, name, line of business, effective date, coverages and enrolment questions. It is saved as a **draft** (version 1) and goes on the portal once you click **Activate**. (MFSD-2)
- **Copy** (on the list and on each product): opens the same form pre-filled from an existing product, so you can start a new product from it. Pricing rules are copied too. (MFSD-2)
- **Modify** (MFSD-3): a draft is edited in place. A live product is never changed: your changes are saved as **version N+1** (a draft) starting on the date you choose. The current version keeps selling until you activate the new one, and its end date is then set automatically. Policies stay on the version they were sold on.
- **State on a date**: the product list and each product's version history can show which version was (or will be) in force on any date.
- **Terminate** (MFSD-4): stop selling a product from a date. It disappears from the member portal on that date; existing policies are unaffected. Terminating today retires it at once.

## Automated tests

Every test drives the real app in a real browser (Chromium, through Playwright), the way a back-office user or a member would: it clicks the buttons, fills in the forms and checks what is on screen. Nothing calls the code or the database behind the user's back.

One-time setup:

```
npx playwright install chromium
createdb insurance_test
set DATABASE_URL=postgresql://postgres:postgres@localhost:5432/insurance_test?schema=public
npx prisma migrate deploy
```

Then:

```
npm test              # runs every test (starts its own server on port 4790)
npm run test:headed   # same, with the browser window visible
npm run test:report   # runs them, then opens the HTML report
```

The tests **wipe the test database** before each test and reload the example data. They use `TEST_DATABASE_URL` if set, otherwise `insurance_test` on localhost, and refuse to run on a database whose name doesn't contain `test`. Results are also written to `test-results/junit.xml`, which Jira test tools can import.

Each test name starts with its Jira test case (`TC-01` … `TC-16`) and story (`[MFSD-2]` etc.). Tests live in `e2e/`, with the shared user steps in `e2e/ui.ts`.
