import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, promisify } from "node:util";
// Imported by package name on purpose: this is the path other packages use.
import * as library from "logister-cli";
import { ApiClient } from "../src/api/client.js";
import { runResourceCommand } from "../src/commands/resources.js";
import { saveProfileLogin } from "../src/config/runtime.js";
import { packageInfo } from "../src/version/package.js";
import { startHttpFixture } from "./helpers/http-fixture.js";

const { createReader, READ_OPERATIONS } = library;
const execFile = promisify(execFileCallback);
const TOKEN = "library-test-credential-0001";
const CONSUMER = Object.freeze({ name: "library-test", version: "0.0.1" });
const UUID = "0b9d4c3e-6a51-4f0e-9c1d-2f7a8e5b4c3d";
const ALL_FEATURES = Object.freeze({
  projects: true, project_summary: true, events: true, logs: true, error_groups: true, ai_context_bundles: true,
  correlations: true, traces: true, monitors: true, deployments: true, insights: true, metrics: true
});

test("the package exports only the library entry point", async () => {
  assert.deepEqual(Object.keys(library).sort(), ["READ_OPERATIONS", "createReader"]);
  await assert.rejects(() => import("logister-cli/src/api/client.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  await assert.rejects(() => import("logister-cli/src/config/runtime.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });

  const manifest = createRequire(import.meta.url)("logister-cli/package.json");
  assert.equal(manifest.version, packageInfo.version);
});

test("the read operation table is a stable contract", () => {
  assert.deepEqual(
    READ_OPERATIONS.map(({ resource, operation, feature, identifier, paginated }) => [resource, operation, feature, identifier, paginated]),
    [
      ["projects", "list", "projects", null, true],
      ["projects", "show", "projects", "project", false],
      ["overview", "default", "project_summary", null, false],
      ["events", "correlations", "correlations", "event-id", false],
      ["events", "list", "events", null, true],
      ["events", "show", "events", "event-id", false],
      ["logs", "list", "logs", null, true],
      ["issues", "list", "error_groups", null, true],
      ["issues", "show", "error_groups", "group-id", false],
      ["issues", "export", "error_groups", "group-id", false],
      ["issues", "context", "ai_context_bundles", "group-id", false],
      ["transactions", "list", "events", null, true],
      ["traces", "list", "traces", null, true],
      ["traces", "show", "traces", "trace-id", false],
      ["monitors", "list", "monitors", null, true],
      ["monitors", "show", "monitors", "monitor-uuid", false],
      ["deployments", "list", "deployments", null, true],
      ["deployments", "show", "deployments", "deployment-uuid", false],
      ["insights", "summary", "insights", null, false],
      ["metrics", "catalog", "metrics", null, false],
      ["metrics", "query", "metrics", "metric", false]
    ]
  );

  const forbidden = ["host", "token", "profile", "format", "redact", "color", "allowInsecureHttp", "timeoutMs", "retries", "all", "follow", "pollIntervalMs", "help"];
  for (const entry of READ_OPERATIONS) {
    assert.deepEqual(entry.options.filter((key) => forbidden.includes(key)), [], `${entry.resource} ${entry.operation}`);
    assert.equal(entry.options.includes("project"), entry.resource !== "projects", `${entry.resource} ${entry.operation}`);
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.options));
  }
  assert.ok(Object.isFrozen(READ_OPERATIONS));
});

test("createReader requires a client name and version", async () => {
  for (const client of [undefined, {}, { name: "mcp" }, { name: "has space", version: "1.0.0" }, { name: "mcp", version: "1.0.0\r\nX-Injected: 1" }]) {
    await assert.rejects(() => createReader({ client, env: {}, credentialStore: memoryStore() }), TypeError);
  }
});

test("the reader sends the saved profile credential and returns redacted data", async () => {
  await withLogister({
    routes: {
      "/api/v1/cli/projects/api/error_groups": {
        items: [{
          uuid: UUID,
          title: "Checkout failed for Bearer abc123DEF456ghi789",
          user_email: "person@example.com",
          api_key: "should-not-appear",
          count: 4
        }],
        next_cursor: "next-page"
      }
    }
  }, async ({ fixture, reader }) => {
    assert.equal(reader.host, fixture.host);
    assert.equal(reader.project, "api");
    assert.equal(reader.profile, "default");
    assert.equal(reader.authenticated, true);
    assert.equal(reader.credentialSource, "memory");
    assert.deepEqual(reader.savedScopes, ["errors:read", "projects:read"]);
    assert.equal(reader.version, packageInfo.version);

    const page = await reader.read("issues", "list", { options: { status: "unresolved", limit: 5, query: "checkout" } });
    assert.deepEqual(page, {
      items: [{
        uuid: UUID,
        title: "Checkout failed for Bearer [REDACTED]",
        user_email: "[REDACTED]",
        api_key: "[REDACTED]",
        count: 4
      }],
      next_cursor: "next-page"
    });

    const request = fixture.requests.at(-1);
    assert.equal(request.method, "GET");
    assert.equal(request.path, "/api/v1/cli/projects/api/error_groups");
    assert.equal(request.query.toString(), "status=unresolved&q=checkout&limit=5");
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.headers["user-agent"], `library-test/0.0.1 logister-cli/${packageInfo.version}`);

    const capabilityRequest = fixture.requests.find((entry) => entry.path === "/api/v1/cli/capabilities");
    assert.equal(capabilityRequest.headers.authorization, undefined);
  });
});

test("the reader keeps its credential out of the returned object", async () => {
  await withLogister({}, async ({ reader }) => {
    assert.ok(Object.isFrozen(reader));
    assert.equal(JSON.stringify(reader).includes(TOKEN), false);
    assert.equal(inspect(reader, { depth: 10, showHidden: true }).includes(TOKEN), false);
    assert.deepEqual(
      Object.keys(reader).sort(),
      ["authenticated", "capabilities", "credentialSource", "host", "profile", "project", "read", "savedScopes", "session", "version"]
    );
  });
});

test("the reader makes the same request as the CLI command for every read operation", async () => {
  const samples = {
    "projects list": { options: { limit: 5, cursor: "page-2", includeArchived: true } },
    "projects show": { id: "api" },
    "overview default": { options: { since: "24h", until: "2026-01-02T00:00:00Z" } },
    "events correlations": { id: UUID, options: { since: "2026-01-01T00:00:00Z", until: "2026-01-02T00:00:00Z" } },
    "events list": {
      options: {
        limit: 10, type: "error", level: "error", status: "500", environment: "production", release: "1.2.3",
        query: "timeout", traceId: "trace-1", requestId: "request-1", minDurationMs: 250, since: "7d"
      }
    },
    "events show": { id: UUID },
    "logs list": { options: { level: "warn", query: "disk" } },
    "issues list": { options: { status: "unresolved", assigned: "me", sort: "last_seen", query: "boom", limit: 3, cursor: "page-3" } },
    "issues show": { id: UUID, options: { relatedLogs: true } },
    "issues export": { id: UUID, options: { includeOccurrences: true } },
    "issues context": { id: UUID, options: { tokenBudget: 4000 } },
    "transactions list": { options: { minDurationMs: 100, environment: "production" } },
    "traces list": { options: { service: "web", operation: "GET /checkout", status: "error", minDurationMs: 10, query: "slow" } },
    "traces show": { id: "trace-1", options: { since: "24h" } },
    "monitors list": { options: { status: "missed", query: "nightly", environment: "production" } },
    "monitors show": { id: UUID },
    "deployments list": { options: { repository: "org/app", source: "api", release: "1.2.3", since: "2w" } },
    "deployments show": { id: UUID },
    "insights summary": { options: { window: "24h", metrics: ["http.server.duration"], attributes: ["region=us", "tier=paid"], environment: "production" } },
    "metrics catalog": { options: { window: "7d" } },
    "metrics query": { id: "http.server.duration", options: { window: "1h", attributes: ["region=us"], release: "1.2.3" } }
  };
  assert.deepEqual(Object.keys(samples), READ_OPERATIONS.map((entry) => `${entry.resource} ${entry.operation}`));

  await withLogister({ fallback: { items: [], next_cursor: null } }, async ({ fixture, reader }) => {
    const cliClient = new ApiClient({ host: fixture.host, token: TOKEN, userAgent: "cli-parity-test", fetchImpl: fetch });

    for (const entry of READ_OPERATIONS) {
      const { id, options = {} } = samples[`${entry.resource} ${entry.operation}`];
      const label = `${entry.resource} ${entry.operation}`;

      await reader.read(entry.resource, entry.operation, { id, options });
      const fromLibrary = fixture.requests.at(-1);

      const args = entry.operation === "default" ? [] : [entry.operation];
      if (id) args.push(id);
      await runResourceCommand(entry.resource, args, {
        client: cliClient,
        parsed: { options: { project: "api", format: "json", ...options } },
        runtime: { project: "", version: packageInfo.version },
        write() {}
      });
      const fromCli = fixture.requests.at(-1);

      assert.notEqual(fromLibrary, fromCli, label);
      assert.equal(fromLibrary.path, fromCli.path, label);
      assert.equal(fromLibrary.query.toString(), fromCli.query.toString(), label);
      assert.ok(fromLibrary.path.startsWith("/api/v1/cli/projects"), label);
    }
  });
});

test("the reader refuses options that choose a server, a credential, or CLI output behavior", async () => {
  await withLogister({}, async ({ fixture, reader }) => {
    const before = fixture.requests.length;
    for (const key of ["host", "token", "profile", "format", "redact", "allowInsecureHttp", "timeoutMs", "retries", "all", "follow", "help"]) {
      await assert.rejects(
        () => reader.read("events", "list", { options: { [key]: "value" } }),
        (error) => error.exitCode === 2 && error.message.includes(`Option '${key}' is not a request option`),
        key
      );
    }
    await assert.rejects(() => reader.read("projects", "list", { options: { project: "api" } }), { exitCode: 2 });
    await assert.rejects(() => reader.read("events", "list", { options: ["limit"] }), { exitCode: 2 });
    await assert.rejects(() => reader.read("events", "list", { options: { query: { $ne: "" } } }), { exitCode: 2 });
    await assert.rejects(() => reader.read("insights", "summary", { options: { metrics: "http.server.duration" } }), { exitCode: 2 });
    assert.equal(fixture.requests.length, before);
  });
});

test("the reader applies the CLI's validation before any request", async () => {
  await withLogister({}, async ({ fixture, reader }) => {
    const before = fixture.requests.length;
    const invalid = [
      ["events", "tail", {}],
      ["artifacts", "upload-android", {}],
      ["auth", "login", {}],
      ["issues", "list", { options: { limit: 500 } }],
      ["issues", "list", { options: { status: "exploded" } }],
      ["issues", "show", { id: "not-a-uuid" }],
      ["issues", "show", {}],
      ["issues", "show", { id: 42 }],
      ["issues", "context", { id: UUID, options: { tokenBudget: 0 } }],
      ["events", "list", { options: { since: "yesterday" } }],
      ["events", "list", { options: { project: ".." } }],
      ["traces", "show", { id: "../../admin" }],
      ["projects", "show", { id: ".." }],
      ["metrics", "catalog", { options: { window: "30d" } }]
    ];
    for (const [resource, operation, request] of invalid) {
      await assert.rejects(() => reader.read(resource, operation, request), { exitCode: 2 }, `${resource} ${operation} ${JSON.stringify(request)}`);
    }
    assert.equal(fixture.requests.length, before);
  });

  await withLogister({ project: "" }, async ({ reader }) => {
    await assert.rejects(() => reader.read("events", "list"), (error) => error.exitCode === 2 && /Missing project/.test(error.message));
  });
});

test("the reader refuses an operation the server has not enabled", async () => {
  await withLogister({ features: { ...ALL_FEATURES, traces: false, ai_context_bundles: false } }, async ({ fixture, reader }) => {
    await assert.rejects(
      () => reader.read("traces", "list"),
      (error) => error.exitCode === 4 && error.message.includes("does not support CLI feature 'traces'")
    );
    await assert.rejects(() => reader.read("issues", "context", { id: UUID }), { exitCode: 4 });
    assert.deepEqual(fixture.requests.map((request) => request.path), ["/api/v1/cli/capabilities"]);

    const capabilities = await reader.capabilities();
    assert.equal(capabilities.features.traces, false);
    assert.equal(capabilities.features.events, true);
  });
});

test("the reader refuses a server that requires a newer CLI", async () => {
  await withLogister({ capabilities: { minimum_cli_version: "99.0.0" } }, async ({ reader }) => {
    await assert.rejects(() => reader.capabilities(), (error) => error.exitCode === 4 && /older than this server's minimum/.test(error.message));
    await assert.rejects(() => reader.read("projects", "list"), { exitCode: 4 });
  });
});

test("the reader reports scope, sign-in, and rate-limit failures with machine-readable fields", async () => {
  await withLogister({
    retries: 0,
    routes: {
      "/api/v1/cli/projects/api/traces": () => ({
        status: 403,
        body: { code: "insufficient_scope", message: "Token is missing required scopes.", required_scopes: ["traces:read"] }
      }),
      "/api/v1/cli/projects/api/monitors": () => ({ status: 401, body: { code: "invalid_token", message: "Token expired." } }),
      "/api/v1/cli/projects/api/deployments": () => ({
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7" },
        body: { code: "rate_limited", message: "Too many requests." }
      })
    }
  }, async ({ reader }) => {
    await assert.rejects(() => reader.read("traces", "list"), (error) => {
      assert.equal(error.exitCode, 3);
      assert.equal(error.status, 403);
      assert.equal(error.code, "insufficient_scope");
      assert.deepEqual(error.requiredScopes, ["traces:read"]);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
    await assert.rejects(() => reader.read("monitors", "list"), { exitCode: 3, status: 401, code: "invalid_token" });
    await assert.rejects(() => reader.read("deployments", "list"), { exitCode: 1, status: 429, code: "rate_limited", retryAfter: 7000 });
  });
});

test("the reader rejects a list response without an items array", async () => {
  await withLogister({ routes: { "/api/v1/cli/projects/api/events": { records: [] } } }, async ({ reader }) => {
    await assert.rejects(() => reader.read("events", "list"), (error) => error.exitCode === 1 && /expected an items array/.test(error.message));
  });
});

test("the reader's session keeps token metadata readable and masks secret-looking values", async () => {
  await withLogister({
    routes: {
      "/api/v1/cli/session": {
        token: { uuid: UUID, name: "laptop", scopes: ["projects:read", "errors:read"], expires_at: "2027-01-01T00:00:00Z", all_projects: false },
        accessible_project_count: 1,
        accessible_project_uuids: [UUID],
        accessible_projects_truncated: false,
        missing_recommended_scopes: ["traces:read"],
        owner_email: "person@example.com"
      }
    }
  }, async ({ reader }) => {
    const session = await reader.session();
    assert.deepEqual(session.token.scopes, ["projects:read", "errors:read"]);
    assert.equal(session.token.expires_at, "2027-01-01T00:00:00Z");
    assert.equal(session.token.all_projects, false);
    assert.deepEqual(session.accessible_project_uuids, [UUID]);
    assert.deepEqual(session.missing_recommended_scopes, ["traces:read"]);
    assert.equal(session.owner_email, "[REDACTED]");
  });
});

test("the reader withholds a saved credential from a different host", async () => {
  const other = await logisterFixture({ fallback: { items: [], next_cursor: null } });
  try {
    await withLogister({ readerOptions: { host: other.host } }, async ({ fixture, reader }) => {
      assert.equal(reader.host, other.host);
      assert.equal(reader.authenticated, false);
      assert.equal(reader.credentialSource, null);
      assert.deepEqual(reader.savedScopes, []);
      assert.equal(reader.project, null);

      await assert.rejects(() => reader.read("projects", "list"), (error) => error.exitCode === 3 && /Missing Logister token/.test(error.message));
      assert.deepEqual(fixture.requests, []);
      assert.deepEqual(other.requests.map((request) => request.path), ["/api/v1/cli/capabilities"]);
      assert.equal(other.requests.some((request) => request.headers.authorization), false);
    });
  } finally {
    await other.close();
  }
});

test("a profile written by login is readable by the reader", async () => {
  const fixture = await logisterFixture({ fallback: { items: [{ uuid: UUID, name: "API" }], next_cursor: null } });
  const temp = await mkdtemp(join(tmpdir(), "logister-library-login-"));
  try {
    const env = { LOGISTER_CONFIG: join(temp, "config.json") };
    const credentialStore = memoryStore();
    await saveProfileLogin("work", {
      host: fixture.host, token: TOKEN, project: "api", scopes: ["projects:read", "events:read"], expiresAt: "2027-01-01T00:00:00Z"
    }, env, credentialStore);

    const saved = await readFile(env.LOGISTER_CONFIG, "utf8");
    assert.equal(saved.includes(TOKEN), false);
    assert.deepEqual(Object.keys(JSON.parse(saved).profiles.work).sort(), ["expires_at", "host", "project", "scopes", "token_type"]);

    const reader = await createReader({ client: CONSUMER, env, profile: "work", credentialStore });
    assert.equal(reader.authenticated, true);
    assert.equal(reader.profile, "work");
    assert.equal(reader.project, "api");
    assert.deepEqual(reader.savedScopes, ["projects:read", "events:read"]);

    const page = await reader.read("projects", "list");
    assert.equal(page.items[0].name, "API");
    assert.equal(fixture.requests.at(-1).headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    await fixture.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("the reader writes nothing to stdout or stderr", async () => {
  // A server that recommends a newer CLI makes the command-line tool print a
  // warning. A library caller may own stdout as a protocol channel.
  const fixture = await logisterFixture({
    capabilities: { recommended_cli_version: "99.0.0" },
    fallback: { items: [{ uuid: UUID }], next_cursor: null }
  });
  const temp = await mkdtemp(join(tmpdir(), "logister-library-silent-"));
  try {
    const script = [
      "import { createReader } from 'logister-cli';",
      "const reader = await createReader({ client: { name: 'silent-test', version: '0.0.1' } });",
      "await reader.capabilities();",
      "const page = await reader.read('events', 'list', { options: { limit: 1 } });",
      "if (page.items.length !== 1) process.exit(9);",
      "await reader.read('traces', 'show', { id: '..' }).catch(() => {});"
    ].join("\n");
    const result = await execFile(process.execPath, ["--input-type=module", "-e", script], {
      cwd: new URL("..", import.meta.url),
      env: {
        PATH: process.env.PATH,
        LOGISTER_CONFIG: join(temp, "config.json"),
        LOGISTER_DISABLE_KEYCHAIN: "1",
        LOGISTER_HOST: fixture.host,
        LOGISTER_TOKEN: TOKEN,
        LOGISTER_PROJECT: "api"
      }
    });
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.equal(fixture.requests.at(-1).headers.authorization, `Bearer ${TOKEN}`);
  } finally {
    await fixture.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("the reader uses a token saved in the config file and leaves the sign-in as it found it", async () => {
  const fixture = await logisterFixture({ fallback: { items: [], next_cursor: null } });
  const temp = await mkdtemp(join(tmpdir(), "logister-library-plaintext-"));
  try {
    const env = { LOGISTER_CONFIG: join(temp, "config.json") };
    const before = JSON.stringify({
      defaultProfile: "default",
      profiles: { default: { host: fixture.host, token: TOKEN, scopes: ["projects:read"] } }
    });
    await writeFile(env.LOGISTER_CONFIG, before);
    const writes = [];
    const credentialStore = {
      ...memoryStore(),
      async writeStoredToken(...args) {
        writes.push(args);
        return "memory";
      }
    };

    const reader = await createReader({ client: CONSUMER, env, credentialStore });
    assert.equal(reader.authenticated, true);
    assert.equal(reader.credentialSource, "config-file");
    await reader.read("projects", "list");
    assert.equal(fixture.requests.at(-1).headers.authorization, `Bearer ${TOKEN}`);

    assert.deepEqual(writes, [], "the reader must not write to the credential store");
    assert.equal(await readFile(env.LOGISTER_CONFIG, "utf8"), before, "the reader must not rewrite the config file");
  } finally {
    await fixture.close();
    await rm(temp, { recursive: true, force: true });
  }
});

async function withLogister({ routes, fallback, features, capabilities, project = "api", retries, readerOptions = {} }, callback) {
  const fixture = await logisterFixture({ routes, fallback, features, capabilities });
  const temp = await mkdtemp(join(tmpdir(), "logister-library-"));
  try {
    const env = { LOGISTER_CONFIG: join(temp, "config.json") };
    await writeFile(env.LOGISTER_CONFIG, JSON.stringify({
      defaultProfile: "default",
      profiles: { default: { host: fixture.host, project: project || undefined, scopes: ["errors:read", "projects:read"] } }
    }));
    const credentialStore = memoryStore({ [`default ${fixture.host}`]: TOKEN });
    const reader = await createReader({ client: CONSUMER, env, credentialStore, retries, ...readerOptions });
    await callback({ fixture, reader, env, credentialStore });
  } finally {
    await fixture.close();
    await rm(temp, { recursive: true, force: true });
  }
}

function logisterFixture({ routes = {}, fallback, features = ALL_FEATURES, capabilities = {} } = {}) {
  return startHttpFixture(({ url }) => {
    if (url.pathname === "/api/v1/cli/capabilities") {
      return {
        body: {
          server: "logister",
          server_version: "4.1.2",
          api_contract_version: "4.1",
          minimum_cli_version: "1.0.0",
          recommended_cli_version: "1.0.0",
          features,
          ...capabilities
        }
      };
    }
    const route = routes[url.pathname];
    if (typeof route === "function") return route({ url });
    if (route) return { body: route };
    if (fallback) return { body: fallback };
    return { status: 404, body: { code: "not_found", message: "Not found" } };
  });
}

// Stands in for the macOS Keychain: tokens live outside the config file.
function memoryStore(initial = {}) {
  const tokens = new Map(Object.entries(initial));
  return {
    async readStoredToken(profile, origin) {
      const token = tokens.get(`${profile} ${origin}`) || "";
      return { token, source: token ? "memory" : "" };
    },
    async writeStoredToken(profile, origin, token) {
      tokens.set(`${profile} ${origin}`, token);
      return "memory";
    },
    async deleteStoredToken() {
      return { status: "not-found" };
    },
    async legacyStoredTokenStatus() {
      return "not-applicable";
    }
  };
}
