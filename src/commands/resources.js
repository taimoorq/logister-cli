import { ensureFeature } from "../api/capabilities.js";
import { columnsFor } from "../output/presenters.js";
import { followEvents } from "./follow.js";
import { runPaginatedRequest } from "./pagination.js";
import { validateInvocation } from "./specs.js";

const RESOURCE_ENDPOINTS = {
  projects: {
    list: ({ options }) => ["/api/v1/cli/projects", compact({
      include_archived: options.includeArchived,
      limit: options.limit,
      cursor: options.cursor
    })],
    show: ({ id }) => [`/api/v1/cli/projects/${encoded(id)}`, {}]
  },
  overview: {
    default: ({ options, runtime }) => [projectPath(options, runtime, "summary"), compact({
      since: options.since,
      until: options.until
    })]
  },
  events: {
    correlations: ({ id, options, runtime }) => [`${projectPath(options, runtime, "events")}/${encoded(id)}/correlations`, compact({ from: options.since, to: options.until })],
    list: ({ options, runtime }) => [projectPath(options, runtime, "events"), eventQuery(options)],
    show: ({ id, options, runtime }) => [`${projectPath(options, runtime, "events")}/${encoded(id)}`, {}],
    tail: ({ options, runtime }) => [projectPath(options, runtime, "events"), eventQuery(options)]
  },
  logs: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "events"), { ...eventQuery(options), type: "log" }],
    tail: ({ options, runtime }) => [projectPath(options, runtime, "events"), { ...eventQuery(options), type: "log" }]
  },
  issues: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "error_groups"), compact({
      status: options.status,
      assigned: options.assigned,
      assignee: options.assignee,
      sort: options.sort,
      q: options.query,
      introduced_today: options.introducedToday,
      limit: options.limit,
      cursor: options.cursor
    })],
    show: ({ id, options, runtime }) => [`${projectPath(options, runtime, "error_groups")}/${encoded(id)}`, compact({ related_logs: options.relatedLogs })],
    export: ({ id, options, runtime }) => [`${projectPath(options, runtime, "error_groups")}/${encoded(id)}/export`, compact({ include_occurrences: options.includeOccurrences })],
    context: ({ id, options, runtime }) => [`${projectPath(options, runtime, "error_groups")}/${encoded(id)}/context`, compact({ token_budget: options.tokenBudget })]
  },
  transactions: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "events"), { ...eventQuery(options), type: "transaction" }]
  },
  traces: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "traces"), compact({
      since: options.since,
      until: options.until,
      environment: options.environment,
      release: options.release,
      service: options.service,
      operation: options.operation,
      q: options.query,
      status: options.status,
      min_duration_ms: options.minDurationMs,
      limit: options.limit,
      cursor: options.cursor
    })],
    show: ({ id, options, runtime }) => [`${projectPath(options, runtime, "traces")}/${encoded(id)}`, compact({
      since: options.since,
      until: options.until
    })]
  },
  monitors: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "monitors"), compact({
      environment: options.environment,
      status: options.status,
      q: options.query,
      limit: options.limit,
      cursor: options.cursor
    })],
    show: ({ id, options, runtime }) => [`${projectPath(options, runtime, "monitors")}/${encoded(id)}`, {}]
  },
  deployments: {
    list: ({ options, runtime }) => [projectPath(options, runtime, "deployments"), compact({
      repository: options.repository,
      environment: options.environment,
      source: options.source,
      release: options.release,
      q: options.query,
      since: options.since,
      until: options.until,
      limit: options.limit,
      cursor: options.cursor
    })],
    show: ({ id, options, runtime }) => [`${projectPath(options, runtime, "deployments")}/${encoded(id)}`, {}]
  },
  insights: {
    summary: ({ options, runtime }) => [projectPath(options, runtime, "insights"), compact({
      window: options.window,
      metric: options.metrics,
      environment: options.environment,
      release: options.release,
      attribute: options.attributes
    })]
  },
  metrics: {
    catalog: ({ options, runtime }) => [projectPath(options, runtime, "metrics/catalog"), compact({ window: options.window })],
    query: ({ id, options, runtime }) => [projectPath(options, runtime, "metrics/query"), compact({
      metric: id,
      window: options.window,
      environment: options.environment,
      release: options.release,
      attribute: options.attributes
    })]
  }
};

// Every read resource and subcommand that maps to one API request.
export const READ_ENDPOINTS = Object.freeze(
  Object.fromEntries(Object.entries(RESOURCE_ENDPOINTS).map(([resource, subcommands]) => [resource, Object.freeze(Object.keys(subcommands))]))
);

// The API request a validated read invocation makes, and the server feature it
// needs. Shared by the CLI commands and the library reader so both build the
// same path and query.
export function resourceRequest(resource, { subcommand, id }, { options, runtime }) {
  if (needsProject(resource) && !projectIdentifier(options, runtime)) {
    usageError("Missing project. Pass --project <uuid-or-slug>, set LOGISTER_PROJECT, or save a project in your profile.");
  }

  const handler = RESOURCE_ENDPOINTS[resource]?.[subcommand];
  if (!handler) usageError(`Unknown ${resource} subcommand: ${subcommand}`);
  const [path, query] = handler({ id, options, runtime });
  return { path, query, feature: featureFor(resource, subcommand) };
}

export function resourceNeedsProject(resource) {
  return needsProject(resource);
}

export function resourceFeature(resource, subcommand) {
  return featureFor(resource, subcommand);
}

export async function runResourceCommand(resource, args, context) {
  const invocation = context.invocation || validateInvocation({ command: resource, args, options: context.parsed.options });
  const { subcommand } = invocation;
  const options = context.parsed.options;

  const { path, query, feature } = resourceRequest(resource, invocation, { options, runtime: context.runtime });
  await ensureFeature(context, feature);

  const columns = subcommand === "correlations" ? ["project_name", "type", "operation", "http_status_code", "status", "duration_ms", "duration_scope", "evidence", "environment", "release", "occurred_at"] : columnsFor(resource);

  if (["events", "logs"].includes(resource) && subcommand === "tail" && options.follow) {
    return followEvents({ path, query, context, columns });
  }
  if (invocation.paginated) return runPaginatedRequest({ path, query, context, columns });

  const payload = await context.client.get(path, query, { signal: context.signal });
  if (subcommand === "correlations") {
    if (payload.partial || payload.truncated) context.stderr?.write("Related requests are incomplete; narrow the ISO 8601 time range or check retention coverage.\n");
    if (options.format === "ndjson") {
      const { items, ...metadata } = payload;
      await context.write({ kind: "correlation_summary", ...metadata }, { format: "ndjson" });
    }
  }
  await context.write(payload, {
    format: options.format || defaultFormat(resource, subcommand),
    columns
  });
  return payload;
}

function eventQuery(options) {
  return compact({
    type: options.type || options.eventType,
    level: options.level,
    status: options.status,
    environment: options.environment,
    release: options.release,
    since: options.since,
    until: options.until,
    limit: options.limit,
    cursor: options.cursor,
    q: options.query,
    trace_id: options.traceId,
    request_id: options.requestId,
    min_duration_ms: options.minDurationMs,
    summary: true
  });
}

function needsProject(resource) {
  return resource !== "projects";
}

function projectIdentifier(options, runtime) {
  return options.project || runtime.project;
}

function projectPath(options, runtime, suffix) {
  return `/api/v1/cli/projects/${encoded(projectIdentifier(options, runtime))}/${suffix}`;
}

function featureFor(resource, subcommand) {
  if (resource === "events" && subcommand === "correlations") return "correlations";
  if (resource === "overview") return "project_summary";
  if (resource === "logs") return "logs";
  if (resource === "issues" && subcommand === "context") return "ai_context_bundles";
  if (resource === "issues") return "error_groups";
  if (resource === "transactions") return "events";
  return {
    projects: "projects",
    events: "events",
    traces: "traces",
    monitors: "monitors",
    deployments: "deployments",
    insights: "insights",
    metrics: "metrics"
  }[resource];
}

function defaultFormat(resource, subcommand) {
  if (resource === "issues" && ["export", "context"].includes(subcommand)) return "json";
  return "table";
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ""));
}

function encoded(value) {
  return encodeURIComponent(value);
}

function usageError(message) {
  const error = new Error(message);
  error.exitCode = 2;
  throw error;
}
