// The supported library surface of logister-cli, published as the package's
// only export. Other Logister packages import this instead of reaching into
// src/. Anything not exported here is internal and may change in any release.
//
// The reader keeps the access token inside this module: callers get request
// results, never the credential. Nothing here writes to stdout or stderr, so
// it is safe inside a process that uses stdout as a protocol channel. It also
// never changes how the user is signed in: it does not write to the credential
// store or the config file.
import { capabilitiesFor, ensureFeature } from "./api/capabilities.js";
import { ApiClient } from "./api/client.js";
import { validateListEnvelope } from "./commands/pagination.js";
import { READ_ENDPOINTS, resourceFeature, resourceNeedsProject, resourceRequest } from "./commands/resources.js";
import { COMMAND_SPECS, validateInvocation } from "./commands/specs.js";
import { legacyStoredTokenStatus, readStoredToken } from "./config/credential-store.js";
import { loadRuntime } from "./config/runtime.js";
import { redactSessionDiagnostics, redactValue } from "./redaction/redact.js";

// The commands move a token saved in the config file into the secure store
// when they load a profile, and then delete it from the file. A reader must
// not: it runs inside other programs, often with no terminal, where that write
// cannot be confirmed and a failed one would lose the sign-in. Reporting the
// store as unavailable makes the runtime use the saved token where it is.
function readOnlyCredentialStore(store = { readStoredToken, legacyStoredTokenStatus }) {
  return {
    readStoredToken: (profileName, origin) => store.readStoredToken(profileName, origin),
    legacyStoredTokenStatus: store.legacyStoredTokenStatus
      ? (profileName) => store.legacyStoredTokenStatus(profileName)
      : undefined,
    writeStoredToken: async () => ""
  };
}

// Options that pick a server, a credential, or CLI output behavior. A read
// request cannot set them; the reader is bound to one server and one profile.
const NON_REQUEST_OPTIONS = new Set([
  "host", "token", "profile", "format", "redact", "color", "allowInsecureHttp",
  "timeoutMs", "retries", "all", "follow", "pollIntervalMs", "help"
]);
// `tail` exists for streaming in a terminal; `list` returns the same records.
const NON_LIBRARY_SUBCOMMANDS = new Set(["tail"]);
const LIST_OPTIONS = new Set(["metrics", "attributes"]);
const PRODUCT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// One entry per read the library can perform:
//   { resource, operation, feature, identifier, paginated, options }
// `feature` is the key in the server capability map that must be true.
// `identifier` names the required id argument, or is null.
// `options` lists every option name `read` accepts for the operation.
export const READ_OPERATIONS = Object.freeze(
  Object.entries(READ_ENDPOINTS).flatMap(([resource, subcommands]) => subcommands
    .filter((operation) => !NON_LIBRARY_SUBCOMMANDS.has(operation))
    .map((operation) => {
      const spec = COMMAND_SPECS[resource].subcommands[operation];
      return Object.freeze({
        resource,
        operation,
        feature: resourceFeature(resource, operation),
        identifier: spec.positional[0] ?? null,
        paginated: spec.paginated,
        options: Object.freeze(spec.options.filter((key) => !NON_REQUEST_OPTIONS.has(key) && (key !== "project" || resourceNeedsProject(resource))))
      });
    }))
);

const OPERATIONS = new Map(READ_OPERATIONS.map((entry) => [`${entry.resource} ${entry.operation}`, entry]));

// Opens a reader bound to one Logister server and one saved profile.
//
//   const reader = await createReader({ client: { name: "logister-mcp", version: "0.1.0" } });
//   const issues = await reader.read("issues", "list", { options: { status: "unresolved", limit: 10 } });
//
// Host, project, and credential come from the same places the CLI uses: the
// arguments here, then LOGISTER_* environment variables, then the saved
// profile written by `logister auth login`.
//
// Errors carry the `exitCode` the CLI would exit with: 2 for an invalid
// request, 3 for a missing or rejected credential, 4 when the server does not
// support the operation, and 1 otherwise. API failures also carry `status`,
// `code`, `requiredScopes`, and `retryAfter`.
export async function createReader({
  client: consumer,
  env = process.env,
  profile,
  host,
  project,
  timeoutMs,
  retries,
  allowInsecureHttp,
  fetchImpl = globalThis.fetch,
  credentialStore
} = {}) {
  const product = userAgentProduct(consumer);
  const runtime = await loadRuntime(
    defined({ profile, host, project, timeoutMs, retries, allowInsecureHttp }),
    env,
    readOnlyCredentialStore(credentialStore)
  );
  const client = new ApiClient({
    host: runtime.host,
    token: runtime.token,
    userAgent: `${product} logister-cli/${runtime.version}`,
    fetchImpl,
    timeoutMs: runtime.timeoutMs,
    retries: runtime.retries,
    allowInsecureHttp: runtime.allowInsecureHttp,
    legacyCredentialPending: runtime.legacyCredentialPending
  });
  // No stderr is passed, so capability checks never print a version warning.
  const contextFor = (signal) => ({ client, runtime, signal });

  // The validated server capability map. Rejects when this library is older
  // than the server's minimum supported CLI version.
  async function capabilities({ signal } = {}) {
    return capabilitiesFor(contextFor(signal), { warn: false });
  }

  // Scopes, expiry, and accessible projects for the current token, with
  // sensitive-looking values redacted.
  async function session({ signal } = {}) {
    return redactSessionDiagnostics(await client.get("/api/v1/cli/session", {}, { signal }));
  }

  // Performs one read with the validation the matching CLI command applies and
  // returns the response with default redaction applied. List operations
  // return one page; pass `options.cursor` to continue.
  async function read(resource, operation, { id, options = {}, signal } = {}) {
    const definition = OPERATIONS.get(`${resource} ${operation}`);
    if (!definition) usageError(`Unknown read operation: ${resource} ${operation}`);

    const requestOptions = requestOptionsFor(definition, options);
    const args = COMMAND_SPECS[resource].defaultSubcommand === "default" ? [] : [operation];
    if (id !== undefined && id !== null) {
      if (typeof id !== "string") usageError("The identifier must be a string.");
      args.push(id);
    }

    const invocation = validateInvocation({ command: resource, args, options: requestOptions });
    const { path, query, feature } = resourceRequest(resource, invocation, { options: requestOptions, runtime });
    await ensureFeature(contextFor(signal), feature);

    const payload = await client.get(path, query, { signal });
    if (definition.paginated) validateListEnvelope(payload, path);
    return redactValue(payload);
  }

  return Object.freeze({
    version: runtime.version,
    host: runtime.host || null,
    project: runtime.project || null,
    profile: runtime.profileName,
    authenticated: Boolean(runtime.token),
    credentialSource: runtime.tokenSource || null,
    savedScopes: Object.freeze([...runtime.scopes]),
    capabilities,
    session,
    read
  });
}

function requestOptionsFor(definition, options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) usageError("Read options must be an object.");

  const requestOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (!definition.options.includes(key)) {
      usageError(`Option '${key}' is not a request option for ${definition.resource} ${definition.operation}.`);
    }
    // A CLI flag is either present or absent, so `false` means "not passed".
    if (value === undefined || value === null || value === false) continue;

    const scalar = (item) => ["string", "number", "boolean"].includes(typeof item);
    const valid = LIST_OPTIONS.has(key) ? Array.isArray(value) && value.every((item) => typeof item === "string") : scalar(value);
    if (!valid) usageError(`Option '${key}' must be ${LIST_OPTIONS.has(key) ? "an array of strings" : "a string, number, or boolean"}.`);
    requestOptions[key] = value;
  }
  return requestOptions;
}

function userAgentProduct(consumer) {
  if (!PRODUCT_TOKEN.test(consumer?.name ?? "") || !PRODUCT_TOKEN.test(consumer?.version ?? "")) {
    throw new TypeError("createReader requires client: { name, version } using letters, numbers, dots, underscores, or hyphens.");
  }
  return `${consumer.name}/${consumer.version}`;
}

function defined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function usageError(message) {
  const error = new Error(message);
  error.exitCode = 2;
  throw error;
}
