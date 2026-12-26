import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

/**
 * The import boundary is enforced, not implied by a folder name: the real eslint.config.mjs lints
 * synthetic files at application paths, and the server modules are checked for the `server-only` marker
 * that turns any surviving client import into a build error.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** A repository-relative path with forward slashes, whatever the platform's separator (Windows: `\`). */
const toPosix = (relativePath: string) =>
  relativePath.split(path.sep).join("/");
const eslint = new ESLint({
  cwd: ROOT,
  overrideConfigFile: path.join(ROOT, "eslint.config.mjs"),
});

async function errorRulesFor(
  relativePath: string,
  code: string,
): Promise<string[]> {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(ROOT, relativePath),
  });
  return result.messages
    .filter((message) => message.severity === 2)
    .map((message) => message.ruleId ?? "(fatal)");
}

const CLIENT_RULE = "aalishaan/no-server-import-in-client-module";
const IMPORT_RULE = "no-restricted-imports";
const SYNTAX_RULE = "no-restricted-syntax";
const USE_CLIENT = '"use client";\n';

/**
 * Every way a source file can read one of the server-only names from process.env — the names of eslint.config.mjs
 * `SERVER_ONLY_NAMES` (since S1.4 the catalogue's revalidation secret too; since S1.6 the checkout's four — the
 * sales mode, the Razorpay key secret, the order-link secret and the Turnstile secret; since S1.7 the Razorpay
 * webhook secret; a test below checks each is covered).
 */
const SERVER_ONLY_NAMES =
  "SUPABASE_SECRET_KEY|S0_2_PROOF_TOKEN|SUPABASE_(?:TEST|PROD)_PROJECT_REF|UPSTASH_REDIS_REST_(?:URL|TOKEN)|CATALOGUE_REVALIDATION_SECRET|SALES_MODE|RAZORPAY_KEY_SECRET|RAZORPAY_WEBHOOK_SECRET|ORDER_TOKEN_SECRET|TURNSTILE_SECRET_KEY|CRON_SECRET|EMAIL_API_KEY|EMAIL_FROM_ADDRESS|EMAIL_TEST_RECIPIENT";
const SERVER_ONLY_READ = new RegExp(
  `process\\.env(?:\\.|\\[\\s*["'\`])(?:${SERVER_ONLY_NAMES})\\b|\\{[^}]*\\b(?:${SERVER_ONLY_NAMES})\\b[^}]*\\}\\s*=\\s*process\\.env`,
);

describe(
  "eslint.config.mjs — server-only modules stay out of client code",
  { timeout: 120_000 },
  () => {
    it.each([
      [
        "a client component importing the privileged client by alias",
        "src/components/client.tsx",
        `${USE_CLIENT}import { createPrivilegedClient } from "@/lib/server/supabase";\nexport const x = createPrivilegedClient;\n`,
      ],
      [
        "a client page importing health by a deep relative path",
        "src/app/(store)/deep/page.tsx",
        `${USE_CLIENT}import { checkHealth } from "../../../lib/server/health";\nexport const x = checkHealth;\n`,
      ],
      [
        "a client component importing the server folder index",
        "src/components/x.tsx",
        `${USE_CLIENT}import * as server from "@/lib/server";\nexport const x = server;\n`,
      ],
      [
        "a client component importing the server-only marker",
        "src/components/x.tsx",
        `${USE_CLIENT}import "server-only";\nexport const x = 1;\n`,
      ],
      [
        "a client component importing the SDK",
        "src/components/x.tsx",
        `${USE_CLIENT}import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n`,
      ],
      [
        "a client component importing the cookie session package (S1.2)",
        "src/app/admin/login/enrol/enrol-form.tsx",
        `${USE_CLIENT}import { createServerClient } from "@supabase/ssr";\nexport const x = createServerClient;\n`,
      ],
      [
        "a client component importing the staff session module (S1.2)",
        "src/app/admin/login/enrol/enrol-form.tsx",
        `${USE_CLIENT}import { guardAction } from "@/lib/server/staff-session";\nexport const x = guardAction;\n`,
      ],
      [
        "a client component re-exporting a server module",
        "src/components/x.tsx",
        `${USE_CLIENT}export { checkHealth } from "@/lib/server/health";\n`,
      ],
      [
        "a client component re-exporting everything from a server module",
        "src/components/x.tsx",
        `${USE_CLIENT}export * from "../lib/server/health";\n`,
      ],
      [
        "a client component importing a server module dynamically",
        "src/components/x.tsx",
        `${USE_CLIENT}export const load = () => import("@/lib/server/health");\n`,
      ],
      [
        "a client component importing a server module through a template-literal dynamic import",
        "src/components/x.tsx",
        `${USE_CLIENT}export const load = () => import(\`@/lib/server/health\`);\n`,
      ],
      [
        "a client component with a comment before the directive",
        "src/components/x.tsx",
        `// a comment\n${USE_CLIENT}import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n`,
      ],
      [
        'a client module whose directive follows "use strict" in the prologue',
        "src/components/x.tsx",
        `"use strict";\n${USE_CLIENT}import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n`,
      ],
      [
        "a client component with a single-quoted directive",
        "src/components/x.tsx",
        `'use client';\nimport { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n`,
      ],
    ])("reports %s", async (_label, file, code) => {
      expect(await errorRulesFor(file, code)).toContain(CLIENT_RULE);
    });

    it.each([
      [
        "the public config module importing a server module",
        "src/lib/supabase/config.ts",
        'import { checkHealth } from "../server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "the browser factory importing a server module",
        "src/lib/supabase/browser.ts",
        'import { createPrivilegedClient } from "@/lib/server/supabase";\nexport const x = createPrivilegedClient;\n',
      ],
      [
        "a deep public module importing the server folder as a sibling",
        "src/lib/supabase/deep/thing.ts",
        'import { checkHealth } from "../../server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "the public config module importing the marker",
        "src/lib/supabase/config.ts",
        'import "server-only";\nexport const x = 1;\n',
      ],
      [
        "a public module other than the factory importing the SDK",
        "src/lib/supabase/config.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "the browser instrumentation hook importing a server module",
        "src/instrumentation-client.ts",
        'import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "a page creating an SDK client directly",
        "src/app/page.tsx",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "a route handler creating an SDK client directly",
        "src/app/api/health/route.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "a server module other than the factory creating an SDK client",
        "src/lib/server/health.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "a page importing an SDK sub-package",
        "src/app/page.tsx",
        'import { PostgrestClient } from "@supabase/postgrest-js";\nexport const x = PostgrestClient;\n',
      ],
      [
        "an Admin page creating the cookie session client directly (S1.2)",
        "src/app/admin/page.tsx",
        'import { createServerClient } from "@supabase/ssr";\nexport const x = createServerClient;\n',
      ],
      [
        "a server module other than the staff session module importing the cookie session package (S1.2)",
        "src/lib/server/staff-access.ts",
        'import { createServerClient } from "@supabase/ssr";\nexport const x = createServerClient;\n',
      ],
      [
        "the proxy creating the cookie session client directly (S1.2)",
        "src/proxy.ts",
        'import { createServerClient } from "@supabase/ssr";\nexport const x = createServerClient;\n',
      ],
      [
        "the staff session module importing the SDK itself — its exemption is for @supabase/ssr alone (S1.2)",
        "src/lib/server/staff-session.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "the staff session module importing another SDK sub-package (S1.2)",
        "src/lib/server/staff-session.ts",
        'import { GoTrueClient } from "@supabase/auth-js";\nexport const x = GoTrueClient;\n',
      ],
      [
        "a browse helper importing the catalogue reader (S1.4: src/lib/catalogue is browser-shared)",
        "src/lib/catalogue/browse-model.ts",
        'import { getPublicCatalogue } from "@/lib/server/catalogue";\nexport const x = getPublicCatalogue;\n',
      ],
      [
        "a browse helper importing a server module by a relative path (S1.4)",
        "src/lib/catalogue/filters.ts",
        'import { CATALOGUE_TAG } from "../server/catalogue";\nexport const x = CATALOGUE_TAG;\n',
      ],
      [
        "a browse helper importing the SDK (S1.4)",
        "src/lib/catalogue/saved-artworks.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
    ])("reports %s", async (_label, file, code) => {
      expect(await errorRulesFor(file, code)).toContain(IMPORT_RULE);
    });

    it.each([
      [
        "a server component page importing a server module",
        "src/app/page.tsx",
        'import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "an async server component outside app/ importing a server module",
        "src/components/orders-table.tsx",
        'import { checkHealth } from "../lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "a server action module importing the privileged client",
        "src/app/checkout/actions.ts",
        '"use server";\nimport { createPrivilegedClient } from "@/lib/server/supabase";\nexport const x = createPrivilegedClient;\n',
      ],
      [
        "a route handler importing a server module",
        "src/app/api/health/route.ts",
        'import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "a nested route handler importing by a relative path",
        "src/app/api/setup-proof/route.ts",
        'import { handleSetupProof } from "../../../lib/server/setup-proof";\nexport const x = handleSetupProof;\n',
      ],
      [
        "a server module importing a sibling",
        "src/lib/server/health.ts",
        'import { createPrivilegedClient } from "./supabase";\nexport const x = createPrivilegedClient;\n',
      ],
      [
        "the privileged factory creating the SDK client",
        "src/lib/server/supabase.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "the browser factory creating the SDK client",
        "src/lib/supabase/browser.ts",
        'import { createClient } from "@supabase/supabase-js";\nexport const x = createClient;\n',
      ],
      [
        "the staff session module creating the cookie session client (S1.2)",
        "src/lib/server/staff-session.ts",
        'import { createServerClient } from "@supabase/ssr";\nexport const x = createServerClient;\n',
      ],
      [
        "the staff session module importing an SDK type (S1.2)",
        "src/lib/server/staff-session.ts",
        'import type { SupabaseClient } from "@supabase/supabase-js";\nexport type X = SupabaseClient;\n',
      ],
      [
        "the proxy importing the staff session module (S1.2)",
        "src/proxy.ts",
        'import { refreshStaffSessionCookies } from "@/lib/server/staff-session";\nexport const x = refreshStaffSessionCookies;\n',
      ],
      [
        "an Admin server action importing the guard (S1.2)",
        "src/app/admin/login/actions.ts",
        '"use server";\nimport { guardAction } from "@/lib/server/staff-session";\nexport const x = guardAction;\n',
      ],
      [
        "a client component importing the browser factory",
        "src/components/x.tsx",
        `${USE_CLIENT}import { createBrowserSupabaseClient } from "@/lib/supabase/browser";\nexport const x = createBrowserSupabaseClient;\n`,
      ],
      [
        "a client component importing an unrelated sibling module",
        "src/components/x.tsx",
        `${USE_CLIENT}import { y } from "./y";\nexport const x = y;\n`,
      ],
      [
        'a server module whose "use client" string sits after a statement (not a directive)',
        "src/components/x.tsx",
        'const first = 1;\n"use client";\nimport { checkHealth } from "@/lib/server/health";\nexport const x = [first, checkHealth];\n',
      ],
      [
        "the server instrumentation hook importing a server module",
        "src/instrumentation.ts",
        'import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "a unit test importing a server module",
        "tests/unit/example.test.ts",
        'import { checkHealth } from "@/lib/server/health";\nexport const x = checkHealth;\n',
      ],
      [
        "a browse helper importing the site-image registry (S1.4)",
        "src/lib/catalogue/browse-model.ts",
        'import { catalogueImage } from "@/lib/site-images";\nexport const x = catalogueImage;\n',
      ],
      [
        "the revalidation module importing a browse helper (S1.4)",
        "src/lib/server/catalogue-revalidation.ts",
        'import { CATALOGUE_PAGE_PATHS } from "@/lib/catalogue/browse-model";\nexport const x = CATALOGUE_PAGE_PATHS;\n',
      ],
    ])("allows %s", async (_label, file, code) => {
      const rules = await errorRulesFor(file, code);
      expect(rules).not.toContain(CLIENT_RULE);
      expect(rules).not.toContain(IMPORT_RULE);
    });

    it.each([
      [
        "a page",
        "src/app/page.tsx",
        "export const k = process.env.SUPABASE_SECRET_KEY;\n",
      ],
      [
        "a component reading the proof token",
        "src/components/x.tsx",
        "export const k = process.env.S0_2_PROOF_TOKEN;\n",
      ],
      [
        "a component reading a ref",
        "src/components/x.tsx",
        "export const k = process.env.SUPABASE_PROD_PROJECT_REF;\n",
      ],
      [
        "the browser factory",
        "src/lib/supabase/browser.ts",
        "export const k = process.env.SUPABASE_SECRET_KEY;\n",
      ],
      [
        "a route handler (server modules read the names, routes do not)",
        "src/app/api/health/route.ts",
        "export const k = process.env.SUPABASE_SECRET_KEY;\n",
      ],
      [
        "a page reading the secret with a computed key",
        "src/app/page.tsx",
        'export const k = process.env["SUPABASE_SECRET_KEY"];\n',
      ],
      [
        "a component destructuring the token from process.env",
        "src/components/x.tsx",
        "const { S0_2_PROOF_TOKEN } = process.env;\nexport const k = S0_2_PROOF_TOKEN;\n",
      ],
      [
        "next.config.ts (its env block is inlined into every bundle)",
        "next.config.ts",
        "const config = { env: { SECRET: process.env.SUPABASE_SECRET_KEY } };\nexport default config;\n",
      ],
      [
        "an Admin page reading the Upstash token (S1.2)",
        "src/app/admin/login/page.tsx",
        "export const k = process.env.UPSTASH_REDIS_REST_TOKEN;\n",
      ],
      [
        "a server action destructuring the Upstash URL (S1.2)",
        "src/app/admin/login/actions.ts",
        "const { UPSTASH_REDIS_REST_URL } = process.env;\nexport const k = UPSTASH_REDIS_REST_URL;\n",
      ],
      [
        "the proxy reading the Upstash URL (S1.2)",
        "src/proxy.ts",
        "export const k = process.env.UPSTASH_REDIS_REST_URL;\n",
      ],
      [
        "the revalidation route handler (S1.4 — the server module behind it reads the secret, the route does not)",
        "src/app/api/revalidate/catalogue/route.ts",
        "export const k = process.env.CATALOGUE_REVALIDATION_SECRET;\n",
      ],
      [
        "a browse helper destructuring the revalidation secret (S1.4)",
        "src/lib/catalogue/browse-model.ts",
        "const { CATALOGUE_REVALIDATION_SECRET } = process.env;\nexport const k = CATALOGUE_REVALIDATION_SECRET;\n",
      ],
    ])(
      "reports a server-only environment name read in %s",
      async (_label, file, code) => {
        expect(await errorRulesFor(file, code)).toContain(SYNTAX_RULE);
      },
    );

    it.each([
      [
        "a public name in a page",
        "src/app/page.tsx",
        "export const k = process.env.NEXT_PUBLIC_SUPABASE_URL;\n",
      ],
      [
        "a public name destructured in a page",
        "src/app/page.tsx",
        "const { NEXT_PUBLIC_SUPABASE_URL } = process.env;\nexport const k = NEXT_PUBLIC_SUPABASE_URL;\n",
      ],
      [
        "a server-only name inside a server module",
        "src/lib/server/setup-proof.ts",
        "export const k = process.env.S0_2_PROOF_TOKEN;\n",
      ],
      [
        "a server-only name inside the privileged factory",
        "src/lib/server/supabase.ts",
        "export const k = process.env.SUPABASE_SECRET_KEY;\n",
      ],
      [
        "a computed read of a server-only name inside a server module",
        "src/lib/server/supabase.ts",
        'export const k = process.env["SUPABASE_SECRET_KEY"];\n',
      ],
      [
        "the Upstash names inside the throttle module (S1.2)",
        "src/lib/server/login-throttle.ts",
        "export const k = [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN];\n",
      ],
      [
        "the revalidation secret inside the revalidation module (S1.4)",
        "src/lib/server/catalogue-revalidation.ts",
        "export const k = process.env.CATALOGUE_REVALIDATION_SECRET;\n",
      ],
    ])("allows %s", async (_label, file, code) => {
      expect(await errorRulesFor(file, code)).not.toContain(SYNTAX_RULE);
    });

    it("the sweep's server-only names are eslint.config.mjs's, every one of them", async () => {
      const config = readFileSync(path.join(ROOT, "eslint.config.mjs"), "utf8");
      const listed = /const SERVER_ONLY_NAMES =\s*"\^\(([^)]*)\)\$";/.exec(
        config,
      );
      expect(
        listed,
        "eslint.config.mjs lists SERVER_ONLY_NAMES",
      ).not.toBeNull();
      const names = listed![1]!.split("|");
      expect(names).toContain("CATALOGUE_REVALIDATION_SECRET");
      // S1.6: the checkout's server-only names.
      for (const name of [
        "SALES_MODE",
        "RAZORPAY_KEY_SECRET",
        "ORDER_TOKEN_SECRET",
        "TURNSTILE_SECRET_KEY",
      ])
        expect(names).toContain(name);
      // S1.7: the webhook's own secret — never the API key secret, and never read outside src/lib/server.
      expect(names).toContain("RAZORPAY_WEBHOOK_SECRET");
      // S1.8: the worker's secret and what the email needs.
      for (const name of [
        "CRON_SECRET",
        "EMAIL_API_KEY",
        "EMAIL_FROM_ADDRESS",
        "EMAIL_TEST_RECIPIENT",
      ])
        expect(names).toContain(name);
      const mirrored = new RegExp(`^(?:${SERVER_ONLY_NAMES})$`);
      for (const name of names) {
        expect(name, "mirrored by the sweep").toMatch(mirrored);
        expect(
          `export const k = process.env.${name};\n`,
          "read in a source file",
        ).toMatch(SERVER_ONLY_READ);
        expect(
          await errorRulesFor(
            "src/components/x.tsx",
            `export const k = process.env.${name};\n`,
          ),
          `${name} is reported outside src/lib/server`,
        ).toContain(SYNTAX_RULE);
      }
    });
  },
);

describe("transitive protection — the marker the bundler enforces", () => {
  const serverDir = path.join(ROOT, "src", "lib", "server");
  const serverFiles = readdirSync(serverDir).filter((name) =>
    name.endsWith(".ts"),
  );

  it("has the expected server modules", () => {
    expect(serverFiles.sort()).toEqual([
      "bag-throttle.ts",
      "bag.ts",
      "catalogue-revalidation.ts",
      "catalogue.ts",
      "checkout-throttle.ts",
      "health.ts",
      "login-throttle.ts",
      // S1.7: the order behind a confirmation link, and the proxy's answer for an unknown token.
      "order-confirmation.ts",
      "razorpay.ts",
      "staff-access.ts",
      "staff-audit.ts",
      "staff-session.ts",
      "supabase.ts",
      "turnstile.ts",
    ]);
  });

  // S1.6: the checkout's own folder — the gate, the tokens, the database adapter and the flow.
  const checkoutDir = path.join(serverDir, "checkout");
  const checkoutFiles = readdirSync(checkoutDir).filter((name) =>
    name.endsWith(".ts"),
  );

  // S1.7: the payments' folder — the payment gate, the two signatures, the database adapter and its client, the
  // provider check and the webhook.
  const paymentsDir = path.join(serverDir, "payments");
  const paymentsFiles = readdirSync(paymentsDir).filter((name) =>
    name.endsWith(".ts"),
  );

  it("has the expected modules in each server folder, and no other folder", () => {
    expect(checkoutFiles.sort()).toEqual([
      "flow.ts",
      "gate.ts",
      "store.ts",
      "tokens.ts",
    ]);
    expect(paymentsFiles.sort()).toEqual([
      "client.ts",
      "config.ts",
      "reconcile.ts",
      "signature.ts",
      "store.ts",
      "webhook.ts",
    ]);
    expect(
      readdirSync(serverDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["checkout", "email", "jobs", "payments", "receipts"]);
  });

  // S1.8: the worker, the email it sends and the receipts it makes.
  const WORKER_MODULES = {
    email: ["config.ts", "confirmation-template.ts", "resend.ts"],
    jobs: ["route.ts", "store.ts", "tasks.ts", "worker.ts"],
    receipts: ["pdf.tsx", "read.ts", "storage.ts"],
  };
  it.each(Object.entries(WORKER_MODULES))(
    '%s/ holds exactly its modules, and each starts with import "server-only"',
    (folder, names) => {
      const dir = path.join(serverDir, folder);
      expect(
        readdirSync(dir)
          .filter((name) => /\.tsx?$/.test(name))
          .sort(),
      ).toEqual(names);
      for (const name of names)
        expect(
          readFileSync(path.join(dir, name), "utf8")
            .trimStart()
            .startsWith('import "server-only";'),
          `${folder}/${name}`,
        ).toBe(true);
    },
  );

  it("the email's values and the worker's secret are each read in one place", () => {
    // Every file is read once, not once per name: on a busy disk four passes outlast the 5 s limit.
    const sources = (
      readdirSync(path.join(ROOT, "src"), { recursive: true }) as string[]
    )
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => ({
        file: toPosix(file),
        text: readFileSync(path.join(ROOT, "src", file), "utf8"),
      }));
    const readers = (name: string) =>
      sources
        .filter(({ text }) => text.includes(`process.env.${name}`))
        .map(({ file }) => file);
    for (const name of [
      "EMAIL_API_KEY",
      "EMAIL_FROM_ADDRESS",
      "EMAIL_TEST_RECIPIENT",
    ])
      expect(readers(name), name).toEqual(["lib/server/email/config.ts"]);
    expect(readers("CRON_SECRET")).toEqual(["lib/server/jobs/route.ts"]);
  });

  it.each(checkoutFiles)(
    'checkout/%s starts with import "server-only"',
    (name) => {
      const source = readFileSync(path.join(checkoutDir, name), "utf8");
      expect(source.trimStart().startsWith('import "server-only";')).toBe(true);
    },
  );

  it.each(paymentsFiles)(
    'payments/%s starts with import "server-only"',
    (name) => {
      const source = readFileSync(path.join(paymentsDir, name), "utf8");
      expect(source.trimStart().startsWith('import "server-only";')).toBe(true);
    },
  );

  it("the webhook secret is read in one place — the sales gate's reader — and the payments folder reads no environment itself", () => {
    const reads = (file: string) =>
      /process.env/.test(readFileSync(file, "utf8"));
    for (const name of paymentsFiles)
      expect(reads(path.join(paymentsDir, name)), `payments/${name}`).toBe(
        false,
      );
    expect(
      readFileSync(path.join(checkoutDir, "gate.ts"), "utf8").match(
        /process.env.RAZORPAY_WEBHOOK_SECRET/g,
      ),
    ).toHaveLength(1);
    expect(reads(path.join(serverDir, "order-confirmation.ts"))).toBe(false);
  });

  it("only the staff session module imports the cookie session package", () => {
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          if (/from "@supabase\/ssr"/.test(readFileSync(full, "utf8")))
            importers.push(toPosix(path.relative(ROOT, full)));
        }
      }
    };
    walk(path.join(ROOT, "src"));
    expect(importers).toEqual(["src/lib/server/staff-session.ts"]);
  });

  it.each(serverFiles)('%s starts with import "server-only"', (name) => {
    const source = readFileSync(path.join(serverDir, name), "utf8");
    expect(source.trimStart().startsWith('import "server-only";')).toBe(true);
  });

  it("the public modules import no server module and read no server-only name", () => {
    for (const name of ["config.ts", "browser.ts"]) {
      const source = readFileSync(
        path.join(ROOT, "src", "lib", "supabase", name),
        "utf8",
      );
      // Import specifiers only: a doc comment may name the server module, an import may not.
      const specifiers = [...source.matchAll(/from "([^"]+)"/g)].map(
        (match) => match[1],
      );
      for (const specifier of specifiers) {
        expect(specifier, `${name} imports ${specifier}`).not.toMatch(
          /(^|\/)server(\/|$)|^server-only$/,
        );
      }
      expect(source).not.toMatch(SERVER_ONLY_READ);
    }
  });

  it("the browse helpers (src/lib/catalogue — browser-shared since S1.4) import no server module or SDK and read no server-only name", () => {
    const dir = path.join(ROOT, "src", "lib", "catalogue");
    const names = readdirSync(dir).filter((name) => /\.(ts|tsx)$/.test(name));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const source = readFileSync(path.join(dir, name), "utf8");
      // Import specifiers only — `from "…"` and a bare `import "…"` — as above.
      const specifiers = [...source.matchAll(/(?:from|import) "([^"]+)"/g)].map(
        (match) => match[1],
      );
      for (const specifier of specifiers) {
        expect(specifier, `${name} imports ${specifier}`).not.toMatch(
          /(^|\/)server(\/|$)|^server-only$|^@supabase\//,
        );
      }
      expect(source).not.toMatch(SERVER_ONLY_READ);
    }
  });

  it("the bag's browser API (src/lib/bag — browser-shared since S1.5) and its wire schema import no server module or SDK and read no server-only name", () => {
    const dir = path.join(ROOT, "src", "lib", "bag");
    const files: string[] = [];
    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    walk(dir);
    expect(files.length).toBeGreaterThan(0);
    files.push(path.join(ROOT, "src", "lib", "schemas", "bag.ts"));
    for (const full of files) {
      const name = toPosix(path.relative(ROOT, full));
      const source = readFileSync(full, "utf8");
      // Import specifiers only — `from "…"` and a bare `import "…"` — as above.
      const specifiers = [...source.matchAll(/(?:from|import) "([^"]+)"/g)].map(
        (match) => match[1],
      );
      for (const specifier of specifiers) {
        expect(specifier, `${name} imports ${specifier}`).not.toMatch(
          /(^|\/)server(\/|$)|^server-only$|^@supabase\//,
        );
      }
      expect(source).not.toMatch(SERVER_ONLY_READ);
    }
  });

  it("no application file outside src/lib/server, and not next.config.ts, reads a server-only name", () => {
    const offenders: string[] = [];
    const check = (full: string) => {
      const source = readFileSync(full, "utf8");
      if (SERVER_ONLY_READ.test(source))
        offenders.push(path.relative(ROOT, full));
    };
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full !== serverDir) walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          check(full);
        }
      }
    };
    walk(path.join(ROOT, "src"));
    check(path.join(ROOT, "next.config.ts"));
    expect(offenders).toEqual([]);
  });

  it("every route handler, page and layout in src/app is a server module (no client directive)", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/^(route|page|layout)\.tsx?$/.test(entry.name)) {
          const source = readFileSync(full, "utf8");
          if (/^\s*["']use client["'];/m.test(source))
            offenders.push(path.relative(ROOT, full));
        }
      }
    };
    walk(path.join(ROOT, "src", "app"));
    expect(offenders).toEqual([]);
  });

  it("the enrolment form is the only client module under src/app/admin", () => {
    const clientModules: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) {
          // The directive counts only as the file's first statement.
          if (/^\s*["']use client["'];/.test(readFileSync(full, "utf8")))
            clientModules.push(toPosix(path.relative(ROOT, full)));
        }
      }
    };
    walk(path.join(ROOT, "src", "app", "admin"));
    expect(clientModules).toEqual(["src/app/admin/login/enrol/enrol-form.tsx"]);
  });
});
