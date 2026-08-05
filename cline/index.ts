import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { type AgentPlugin, createTool } from "@cline/sdk";
import { safeJsonStringify } from "@cline/shared";

const execFileAsync = promisify(execFile);

// Resolved from this module's own location, not the target workspace: the
// `cadre` CLI lives at <this repository's root>/bin/cadre regardless of which
// project's rootPath the tool is invoked against. Resolving it relative to
// rootPath instead (as a bare "./bin/cadre" with `cwd: rootPath`) only works
// when rootPath happens to be this repository itself, and fails closed with
// ENOENT in every other consumer project.
//
// One level up, not two: this plugin sits at cline/ in the plugin repository,
// whose root *is* the packaged Cadre plugin, so bin/cadre is its sibling. (It
// was two levels before the split, when this lived at plugins/cline/ in the
// register repository and reached that repository's own source CLI.) The
// packaged wrapper exposes `select` and resolves its suite/ runtime relative
// to itself, so this needs no source checkout.
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const CADRE_BIN = path.resolve(PLUGIN_DIR, "..", "bin", "cadre");
// The pre-generated per-role AGENT.md wrappers live alongside bin/ in the
// plugin package. Resolved relative to this module so it works both from a
// source checkout and from the installed plugin location under
// ~/.cline/plugins/_installed/.../package/.
const AGENTS_DIR = path.resolve(PLUGIN_DIR, "..", "agents");

const AgentsSelectInputSchema = z.object({
  task: z
    .string()
    .describe("Task objective used for deterministic routing (required)."),
  files: z
    .string()
    .optional()
    .describe("Changed path, or comma-separated paths, to scope the plan to."),
  base: z
    .string()
    .optional()
    .describe("Git base ref used with <base>...HEAD for committed changes."),
  taskId: z
    .string()
    .optional()
    .describe("Stable caller-supplied task identifier. Omit to let the selector derive one."),
  classification: z
    .string()
    .optional()
    .describe("Authorized knowledge classification for this task, if known."),
  requireSdlc: z
    .boolean()
    .optional()
    .describe("Fail instead of degrading to standalone mode if Agentic SDLC isn't available."),
});

type AgentsSelectInput = z.infer<typeof AgentsSelectInputSchema>;

interface AgentsSelectError {
  error: string;
  stderr?: string;
}

const AgentsGetDefinitionInputSchema = z.object({
  roleId: z
    .string()
    .describe("Agent role identifier (e.g. \"frontend-engineer\", \"code-reviewer\")."),
});

type AgentsGetDefinitionInput = z.infer<typeof AgentsGetDefinitionInputSchema>;

interface AgentsGetDefinitionError {
  error: string;
}

export type { AgentsGetDefinitionInput, AgentsGetDefinitionError };

function buildSelectArgs(input: AgentsSelectInput, rootPath: string): string[] {
  const args = ["select", "--root", rootPath, "--task", input.task];
  if (input.files) args.push("--files", input.files);
  if (input.base) args.push("--base", input.base);
  if (input.taskId) args.push("--task-id", input.taskId);
  if (input.classification) args.push("--classification", input.classification);
  if (input.requireSdlc) args.push("--require-sdlc");
  return args;
}

type SetupFn = NonNullable<AgentPlugin["setup"]>;
export type SetupApi = Parameters<SetupFn>[0];
export type SetupContext = Parameters<SetupFn>[1];
export type { AgentsSelectInput, AgentsSelectError };

/**
 * Read a single agent's AGENT.md from the plugin bundle.
 * Returns the full markdown content (including frontmatter) so the caller can
 * use it as a system prompt for spawn_agent or team_spawn_teammate.
 */
function readAgentDefinition(roleId: string): string | AgentsGetDefinitionError {
  // Validate roleId — only lowercase alphanumeric and hyphens are allowed in
  // our catalog, preventing path traversal via ".." or similar tricks.
  if (!/^[a-z0-9-]+$/.test(roleId)) {
    return {
      error: `Invalid role ID "${roleId}": role IDs must be lowercase alphanumeric with hyphens only.`,
    };
  }
  const filePath = path.join(AGENTS_DIR, `${roleId}.md`);
  try {
    return readFileSync(filePath, "utf-8");
  } catch (err) {
    const nodeErr = err as { code?: string };
    if (nodeErr.code === "ENOENT") {
      return {
        error: `Agent definition not found for role "${roleId}". ` +
          "The role may not exist in this plugin's catalog, or the catalog " +
          "may be out of date. Use agents_select to discover available roles.",
      };
    }
    return {
      error: `Failed to read agent definition for "${roleId}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Sanitize a tool result to ensure it is fully JSON-serializable without
 * circular references, hidden properties, or non-JSON values (functions,
 * symbols, undefined). Uses the SDK's safeJsonStringify which detects and
 * replaces cycles with "[Circular]" rather than throwing.
 */
function sanitizeToolResult(input: unknown): Record<string, unknown> | AgentsSelectError {
  try {
    return JSON.parse(safeJsonStringify(input)) as Record<string, unknown>;
  } catch {
    return { error: "agents_select failed: result could not be serialized" };
  }
}

const setup = (api: SetupApi, ctx: SetupContext) => {
  const rootPath = ctx.workspaceInfo?.rootPath;

  api.registerTool(
    createTool({
      name: "agents_select",
      description:
        "Get a deterministic, reviewable agent dispatch plan from this repository's Cadre catalog " +
        "(routes, primary/reviewer/support roles, quality gates). Plan only: never invokes agents, retrieves " +
        "knowledge, merges, deploys, or mutates infrastructure or approvals. Requires the current workspace to " +
        "be a checkout of the deagy/cadre repository (or a project with its own catalog.yaml). This plugin " +
        "does not (and, with the Cline plugin API as currently published, cannot) dispatch the selected " +
        "role(s) itself — a Cline plugin's setup(api, ctx) only exposes registerTool/registerCommand/etc., " +
        "not the session's spawn-agent or team primitives. After calling this tool, the orchestrating Cline " +
        "session must dispatch manually: see the \"## Cline\" section of " +
        ".agents/skills/run-agent-orchestration/references/runner-adapters.md for the current manual-" +
        "injection workaround and /team limitations.",
      // Converted to plain JSON Schema with this plugin's own zod, rather than
      // handed to createTool() as a raw ZodObject. createTool() only converts
      // a Zod schema on its own via `instanceof ZodType`, checked against the
      // *host's* bundled zod, not this plugin's. A Cline plugin runs in a
      // separate installation from its host, so even a version-matching zod is
      // a different module instance there — the instanceof check silently fails,
      // the conversion is skipped, and the raw ZodObject (which has circular
      // internal refs) is passed straight through as if it were already JSON
      // Schema, breaking serialization of the tool declaration itself for every
      // call. Converting here removes the dependency on that cross-realm check
      // entirely.
      inputSchema: z.toJSONSchema(AgentsSelectInputSchema),
      execute: async (rawInput: unknown): Promise<Record<string, unknown> | AgentsSelectError> => {
        const input = AgentsSelectInputSchema.parse(rawInput);
        if (!rootPath) {
          return {
            error:
              "Could not resolve the workspace root from the host session; agents_select requires a known " +
              "workspace root and will not fall back to the process's current directory.",
          };
        }

        try {
          const { stdout } = await execFileAsync(
            CADRE_BIN,
            buildSelectArgs(input, rootPath),
            { cwd: rootPath },
          );
          return sanitizeToolResult(JSON.parse(stdout));
        } catch (caught) {
          const err = caught as { message?: string; stderr?: string };
          return sanitizeToolResult({
            error: [err.stderr?.trim(), err.message].filter(Boolean).join("\n") || "agents_select failed",
            stderr: err.stderr,
          }) as AgentsSelectError;
        }
      },
    }),
  );

  // agents_get_definition — reads a role's AGENT.md from the plugin bundle
  // so the orchestrator can use it as a system prompt for spawn_agent or
  // team_spawn_teammate. This bridges the gap between "agents_select returned
  // a plan naming roles" and "actually dispatching those roles on Cline where
  // no spawn-by-role-name primitive exists."
  api.registerTool(
    createTool({
      name: "agents_get_definition",
      description:
        "Retrieve the full AGENT.md definition for a specific role from this plugin's catalog. " +
        "Use the roleId from an agents_select dispatch plan (e.g. \"frontend-engineer\", " +
        "\"code-reviewer\"). Returns the complete markdown including frontmatter (name, description, " +
        "tools, model, effort) and the role's system prompt body. The caller should pass this " +
        "content as the systemPrompt when calling spawn_agent or team_spawn_teammate.",
      inputSchema: z.toJSONSchema(AgentsGetDefinitionInputSchema),
      execute: async (rawInput: unknown): Promise<Record<string, unknown> | AgentsGetDefinitionError> => {
        const input = AgentsGetDefinitionInputSchema.parse(rawInput);
        const result = readAgentDefinition(input.roleId);
        if (typeof result === "string") {
          return {
            roleId: input.roleId,
            definition: result,
          };
        }
        return result;
      },
    }),
  );
};

const plugin: AgentPlugin = {
  name: "cadre",
  manifest: { capabilities: ["tools"] },
  setup,
};

export { plugin };
export default plugin;
