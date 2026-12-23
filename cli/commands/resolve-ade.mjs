import fs from "node:fs";
import { resolveActiveAde } from "../../runtime/ade-resolver.mjs";

export function parseMcpInventoryFlag({ mcpInventoryArg, mcpInventoryFile, mcpNone, stdinText }) {
  if (mcpNone) {
    return { ok: true, mcpInventory: { state: "none", servers: {} } };
  }
  const src = mcpInventoryArg === "-" ? stdinText : mcpInventoryFile ? fs.readFileSync(mcpInventoryFile, "utf8") : null;
  if (src === null) {
    return { ok: true, mcpInventory: { state: "unreported" } };
  }
  try {
    const parsed = JSON.parse(src);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 2, reason: "MCP inventory must be a JSON object mapping server -> tool[]" };
    }
    const servers = parsed.servers && typeof parsed.servers === "object" ? parsed.servers : parsed;
    return { ok: true, mcpInventory: { state: "reported", servers } };
  } catch (err) {
    return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 2, reason: `Invalid MCP inventory JSON: ${err.message}` };
  }
}

export function runResolveAdeCommand({ repoRoot, flags, stdinText }) {
  const parsed = parseMcpInventoryFlag({
    mcpInventoryArg: flags["mcp-inventory"] ?? null,
    mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
    mcpNone: Boolean(flags["mcp-none"]),
    stdinText,
  });
  if (!parsed.ok) return parsed;

  return resolveActiveAde({
    repoRoot,
    explicitAdapter: flags.adapter ?? null,
    explicitRoute: flags.route ?? null,
    env: process.env,
    mcpInventory: parsed.mcpInventory,
    projectRoot: flags.project ?? process.cwd(),
  });
}
