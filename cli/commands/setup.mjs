import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveActiveAde } from "../../runtime/ade-resolver.mjs";
import { normalizeCatalog } from "../../runtime/catalog.mjs";
import { loadAdapter } from "../../runtime/discovery.mjs";
import { resolveConfigRoot, resolveStateRoot } from "../../runtime/ledger-store.mjs";
import { HostOperationJournal } from "../../runtime/host-op.mjs";
import { HostCallPendingError, createJournaledHostPort } from "../../runtime/host-port.mjs";
import { withFileLock, writeFileAtomic } from "../../runtime/refs.mjs";
import { resolveRoleConfig, validateRoleDocument } from "../../runtime/roles.mjs";
import { commitTrust, computeReviewDigest, previewTrust } from "../../runtime/trust.mjs";
import { parseMcpInventoryFlag } from "./resolve-ade.mjs";

function sha256Text(text) {
  return `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function computePlanDigest({ canonicalProjectPath, targetPath, priorDigest, catalogDigest, newBytes }) {
  return sha256Text(
    JSON.stringify({
      canonicalProjectPath,
      targetPath,
      priorDigest,
      catalogDigest,
      newBytesSha256: sha256Text(newBytes),
    })
  );
}

function targetRoleFilePath({ adapterId, scope, projectRoot, configRoot, profile }) {
  const suffix = profile ? `${adapterId}.${profile}` : adapterId;
  if (scope === "user") {
    return path.join(configRoot, `roles.${suffix}.json`);
  }
  return path.join(projectRoot, ".renacimiento", `roles.${suffix}.json`);
}

export async function runSetupCommand({ repoRoot, subcommand, flags, stdinText }) {
  const projectRoot = path.resolve(flags.project ?? process.cwd());
  const configRoot = resolveConfigRoot(process.env);
  const stateRoot = resolveStateRoot(process.env);
  const scope = flags.scope ?? "project";
  const profile = flags.profile ?? null;

  if (subcommand === "trust") {
    const fileKind = flags["file-kind"] ?? (flags.file?.endsWith("ade.json") ? "ade_default" : "role_config");
    const filePath = path.resolve(
      flags.file ??
        (fileKind === "ade_default"
          ? path.join(projectRoot, ".renacimiento", "ade.json")
          : targetRoleFilePath({ adapterId: flags.adapter ?? "se", scope: "project", projectRoot, configRoot, profile }))
    );
    const adapterId = flags.adapter ?? null;
    if (flags.expect) {
      return commitTrust({
        configRoot,
        projectRoot,
        filePath,
        fileKind,
        adapterId,
        profile,
        expectReviewDigest: flags.expect,
      });
    }
    return previewTrust({ configRoot, projectRoot, filePath, fileKind, adapterId, profile });
  }

  if (subcommand === "apply") {
    if (!flags.plan || !flags.expect) {
      return { status: "ERROR", cliExit: 2, reason: "setup apply requires --plan <file> and --expect <digest>" };
    }
    if (!fs.existsSync(flags.plan)) {
      return { status: "BLOCKED", code: "EXPLICIT_CONFIG_MISSING", cliExit: 3, reason: `Plan file not found: ${flags.plan}` };
    }
    const plan = JSON.parse(fs.readFileSync(flags.plan, "utf8"));
    const targetPath = path.resolve(plan.targetPath);
    const targetLock = `${targetPath}.lock`;
    const trustLock = path.join(configRoot, ".trust.lock");

    return withFileLock(
      trustLock,
      () =>
        withFileLock(
          targetLock,
          () => {
            // Recompute & verify planDigest under lock!
            const recomputedDigest = computePlanDigest({
              canonicalProjectPath: plan.canonicalProjectPath,
              targetPath: plan.targetPath,
              priorDigest: plan.priorDigest,
              catalogDigest: plan.catalogDigest,
              newBytes: plan.newBytes,
            });
            if (recomputedDigest !== flags.expect || recomputedDigest !== plan.planDigest) {
              return {
                status: "BLOCKED",
                code: "PLAN_DIGEST_MISMATCH",
                cliExit: 3,
                reason: `Expected planDigest ${flags.expect}, recomputed ${recomputedDigest}`,
              };
            }
            if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
              return { status: "REFUSED", code: "SYMLINK_COLLISION", cliExit: 4, reason: `Refused symlink target: ${targetPath}` };
            }
            const currentPrior = fs.existsSync(targetPath) ? sha256Text(fs.readFileSync(targetPath, "utf8")) : "absent";
            if (currentPrior !== plan.priorDigest) {
              return {
                status: "BLOCKED",
                code: "CONFIG_CHANGED",
                cliExit: 3,
                reason: `Target config changed concurrently (expected prior ${plan.priorDigest}, got ${currentPrior})`,
              };
            }
            const mode = plan.scope === "user" ? 0o600 : 0o644;
            writeFileAtomic(targetPath, plan.newBytes, { mode });

            // Atomically record local-path-scoped project trust when writing project config
            let trustEntry = null;
            if (plan.scope === "project") {
              const tuple = {
                canonicalProjectPath: fs.realpathSync(plan.canonicalProjectPath),
                repoRootCommitSha: null,
                fileKind: plan.fileKind,
                relPath: path.relative(fs.realpathSync(plan.canonicalProjectPath), fs.realpathSync(targetPath)).replaceAll(path.sep, "/"),
                adapterId: plan.adapterId,
                profile: plan.profile ?? null,
              };
              const { sha256, reviewDigest } = computeReviewDigest(tuple, Buffer.from(plan.newBytes, "utf8"));
              const trustFile = path.join(configRoot, "trust.json");
              const store = fs.existsSync(trustFile)
                ? JSON.parse(fs.readFileSync(trustFile, "utf8"))
                : { schemaVersion: 2, entries: [] };
              trustEntry = { ...tuple, sha256, reviewDigest, trustedAt: new Date().toISOString() };
              const filtered = (store.entries ?? []).filter(
                (e) =>
                  !(
                    e.canonicalProjectPath === tuple.canonicalProjectPath &&
                    e.fileKind === tuple.fileKind &&
                    e.relPath === tuple.relPath &&
                    e.adapterId === tuple.adapterId &&
                    e.profile === tuple.profile
                  )
              );
              filtered.push(trustEntry);
              writeFileAtomic(trustFile, JSON.stringify({ schemaVersion: 2, entries: filtered }, null, 2) + "\n", { mode: 0o600 });
            }

            return {
              status: "APPLIED",
              cliExit: 0,
              targetPath,
              planDigest: recomputedDigest,
              trustEntry,
            };
          },
          { code: "INSTALL_LOCKED" }
        ),
      { code: "INSTALL_LOCKED" }
    );
  }

  // Commands below require resolving an active ADE (or explicit --adapter)
  const parsedInv = parseMcpInventoryFlag({
    mcpInventoryArg: flags["mcp-inventory"] ?? null,
    mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
    mcpNone: Boolean(flags["mcp-none"]),
    stdinText,
  });
  if (!parsedInv.ok) return parsedInv;

  const resolved = resolveActiveAde({
    repoRoot,
    explicitAdapter: flags.adapter ?? null,
    explicitRoute: flags.route ?? null,
    env: process.env,
    mcpInventory: parsedInv.mcpInventory,
    projectRoot,
    configRoot,
  });
  if (resolved.status !== "RESOLVED") return resolved;

  const adapter = await loadAdapter(repoRoot, resolved.adapterId);

  if (subcommand === "show") {
    const cfg = resolveRoleConfig({
      adapter: { id: adapter.id, allowUserDefaultRoles: adapter.manifest.allowUserDefaultRoles },
      explicitPath: flags.roles ?? null,
      projectRoot,
      userConfigDir: configRoot,
      configRoot,
      requireProjectTrust: true,
      profile,
    });
    return { status: cfg.status, cliExit: cfg.status === "BLOCKED" ? 3 : 0, adapterId: adapter.id, ...cfg };
  }

  if (subcommand === "ade-default") {
    const targetPath = path.join(projectRoot, ".renacimiento", "ade.json");
    const doc = {
      schemaVersion: 1,
      defaultAdapter: adapter.id,
      ...(profile ? { profile } : {}),
    };
    const newBytes = JSON.stringify(doc, null, 2) + "\n";
    const priorDigest = fs.existsSync(targetPath) ? sha256Text(fs.readFileSync(targetPath, "utf8")) : "absent";
    const canonicalProjectPath = fs.existsSync(projectRoot) ? fs.realpathSync(projectRoot) : projectRoot;
    const planDigest = computePlanDigest({
      canonicalProjectPath,
      targetPath,
      priorDigest,
      catalogDigest: "sha256:ade-default",
      newBytes,
    });
    const plan = {
      schemaVersion: 1,
      fileKind: "ade_default",
      adapterId: adapter.id,
      profile,
      scope: "project",
      canonicalProjectPath,
      targetPath,
      priorDigest,
      catalogDigest: "sha256:ade-default",
      newBytes,
      planDigest,
    };
    if (flags.plan) writeFileAtomic(flags.plan, JSON.stringify(plan, null, 2) + "\n");
    return { status: "PLANNED", cliExit: 0, ...plan };
  }

  if (subcommand === "plan") {
    if (scope === "user" && adapter.manifest.allowUserDefaultRoles !== true) {
      return {
        status: "BLOCKED",
        code: "INVALID_ROLE_CONFIG",
        cliExit: 3,
        reason: `Adapter "${adapter.id}" forbids user-scope role configs (allowUserDefaultRoles=false); use --scope project`,
      };
    }

    const opId = flags.op ?? `setup-${crypto.randomBytes(6).toString("hex")}`;
    const journal = new HostOperationJournal({ stateRoot, scopeKind: "op", scopeId: opId });
    journal.init({ adapterId: adapter.id, route: resolved.route, command: "setup.plan" });
    if (flags.results) {
      const rawResults = flags.results === "-" ? stdinText : fs.readFileSync(flags.results, "utf8");
      const ing = journal.ingestRelayResults(rawResults);
      if (!ing.ok) return { status: "BLOCKED", ...ing };
    }
    const hostPort = createJournaledHostPort({
      journal,
      projectRoot,
      hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    });

    let rawCatalog = {};
    try {
      if (typeof adapter.driver.setup?.fetchCatalog === "function") {
        rawCatalog = await adapter.driver.setup.fetchCatalog({ projectRoot, route: resolved.route, hostPort });
      }
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return err.relay;
      }
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, reason: err.message };
    }

    const { peers, catalogDigest } = normalizeCatalog(rawCatalog);
    const answers = flags.answers ? JSON.parse(fs.readFileSync(flags.answers, "utf8")) : {};
    const draftDoc = {
      schemaVersion: 1,
      adapterId: adapter.id,
      ...(profile ? { profile } : {}),
      budget: answers.budget ?? "medium",
      roles: answers.roles ?? {},
    };
    const valid = validateRoleDocument(draftDoc, adapter.id);
    if (!valid.ok) {
      return { status: "BLOCKED", code: valid.code, cliExit: 3, reason: valid.error };
    }

    const targetPath = targetRoleFilePath({ adapterId: adapter.id, scope, projectRoot, configRoot, profile });
    const priorDigest = fs.existsSync(targetPath) ? sha256Text(fs.readFileSync(targetPath, "utf8")) : "absent";
    const newBytes = JSON.stringify(draftDoc, null, 2) + "\n";
    const canonicalProjectPath = fs.existsSync(projectRoot) ? fs.realpathSync(projectRoot) : projectRoot;
    const planDigest = computePlanDigest({ canonicalProjectPath, targetPath, priorDigest, catalogDigest, newBytes });

    const plan = {
      schemaVersion: 1,
      fileKind: "role_config",
      adapterId: adapter.id,
      profile,
      scope,
      canonicalProjectPath,
      targetPath,
      priorDigest,
      catalogDigest,
      catalogPeers: peers,
      newBytes,
      planDigest,
    };
    if (flags.plan) {
      writeFileAtomic(flags.plan, JSON.stringify(plan, null, 2) + "\n");
    }
    return { status: "PLANNED", cliExit: 0, ...plan };
  }

  return { status: "ERROR", cliExit: 2, reason: `Unknown setup subcommand "${subcommand}"` };
}
