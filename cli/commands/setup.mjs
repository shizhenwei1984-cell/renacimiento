import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { validateNameComponent } from "../../distribution/safety.mjs";
import { resolveActiveAde } from "../../runtime/ade-resolver.mjs";
import { normalizeCatalog } from "../../runtime/catalog.mjs";
import { loadAdapter } from "../../runtime/discovery.mjs";
import { HostOperationJournal } from "../../runtime/host-op.mjs";
import { HostCallPendingError, createJournaledHostPort } from "../../runtime/host-port.mjs";
import { resolveConfigRoot, resolveStateRoot } from "../../runtime/ledger-store.mjs";
import { withFileLock, writeFileAtomic } from "../../runtime/refs.mjs";
import { planRoleBindings, resolveRoleConfig, validateRoleDocument } from "../../runtime/roles.mjs";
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

function realpathDeepestAncestor(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  let cur = abs;
  const suffix = [];
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
    suffix.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  if (fs.existsSync(cur)) {
    return path.join(fs.realpathSync(cur), ...suffix);
  }
  return abs;
}

/**
 * Checks that neither targetPath nor any ancestor inside baseRoot is a symlink, and targetPath stays contained (C02).
 */
function assertContainedNoSymlinkPath(baseRoot, targetPath) {
  const realBase = realpathDeepestAncestor(baseRoot);
  const absBase = path.resolve(baseRoot);
  const absTarget = path.resolve(targetPath);
  let rel = path.relative(absBase, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    const normTarget = realpathDeepestAncestor(absTarget);
    rel = path.relative(realBase, normTarget);
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, code: "INVALID_NAME_COMPONENT", cliExit: 4, reason: `Target "${targetPath}" escapes root "${baseRoot}"` };
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realBase;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (fs.existsSync(cur) || isSymlink(cur)) {
      if (isSymlink(cur)) {
        return { ok: false, code: "SYMLINK_COLLISION", cliExit: 4, reason: `Refused symlink along path: ${cur}` };
      }
    }
  }
  return { ok: true, resolvedTarget: cur };
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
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

  // Validate --profile grammar upfront before ANY path construction (C02)
  if (profile !== null) {
    const profCheck = validateNameComponent(profile, { allowEmpty: false, label: "profile" });
    if (!profCheck.ok) return { status: "REFUSED", cliExit: 4, ...profCheck };
  }

  if (subcommand === "trust") {
    const fileKind = flags["file-kind"] ?? (flags.file?.endsWith("ade.json") ? "ade_default" : "role_config");
    const filePath = path.resolve(
      flags.file ??
        (fileKind === "ade_default"
          ? path.join(projectRoot, ".renacimiento", "ade.json")
          : targetRoleFilePath({ adapterId: flags.adapter ?? "se", scope: "project", projectRoot, configRoot, profile }))
    );
    const contain = assertContainedNoSymlinkPath(projectRoot, filePath);
    if (!contain.ok) return { status: "REFUSED", ...contain };

    // Infer adapterId from ade.json / role config when --adapter is omitted (C21)
    let adapterId = flags.adapter ?? null;
    if (!adapterId && fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        adapterId = fileKind === "ade_default" ? parsed.defaultAdapter ?? null : parsed.adapterId ?? null;
      } catch (err) {
        return { status: "BLOCKED", code: "INVALID_ROLE_CONFIG", cliExit: 3, reason: `Malformed JSON in ${filePath}: ${err.message}` };
      }
    }
    if (!adapterId) {
      return { status: "BLOCKED", code: "INVALID_ROLE_CONFIG", cliExit: 3, reason: "Could not determine adapterId for trust; pass --adapter <id>" };
    }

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
    const baseRoot = plan.scope === "user" ? configRoot : plan.canonicalProjectPath;
    const contain = assertContainedNoSymlinkPath(baseRoot, targetPath);
    if (!contain.ok) return { status: "REFUSED", ...contain };

    const targetLock = `${targetPath}.lock`;
    const trustLock = path.join(configRoot, ".trust.lock");

    return withFileLock(
      trustLock,
      () =>
        withFileLock(
          targetLock,
          () => {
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
            const recheckContain = assertContainedNoSymlinkPath(baseRoot, targetPath);
            if (!recheckContain.ok) return { status: "REFUSED", ...recheckContain };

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

  // If continuing an existing setup plan --op <opId>, recover pinned adapterId, route & target params from journal BEFORE resolveActiveAde! (C20)
  let resolvedAdapterId = flags.adapter ?? null;
  let resolvedRoute = flags.route ?? null;
  let effectiveProjectRoot = projectRoot;
  let effectiveScope = scope;
  let effectiveProfile = profile;
  let effectivePlanPath = flags.plan ?? null;
  let effectiveAnswersPath = flags.answers ?? null;
  let existingOpJournal = null;
  if (subcommand === "plan" && flags.op) {
    const j = new HostOperationJournal({ stateRoot, scopeKind: "op", scopeId: flags.op });
    existingOpJournal = j.load();
    if (existingOpJournal) {
      resolvedAdapterId = existingOpJournal.adapterId;
      resolvedRoute = existingOpJournal.route;
      const pinned = existingOpJournal.pinnedDomain ?? {};
      if (!flags.project && pinned.projectRoot) effectiveProjectRoot = pinned.projectRoot;
      if (!flags.scope && pinned.scope) effectiveScope = pinned.scope;
      if (!flags.profile && pinned.profile !== undefined) effectiveProfile = pinned.profile;
      if (!flags.plan && pinned.planPath) effectivePlanPath = pinned.planPath;
      if (!flags.answers && pinned.answersPath) effectiveAnswersPath = pinned.answersPath;
    }
  }

  if (!existingOpJournal) {
    const parsedInv = parseMcpInventoryFlag({
      mcpInventoryArg: flags["mcp-inventory"] ?? null,
      mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
      mcpNone: Boolean(flags["mcp-none"]),
      stdinText,
    });
    if (!parsedInv.ok) return parsedInv;

    const resolved = resolveActiveAde({
      repoRoot,
      explicitAdapter: resolvedAdapterId,
      explicitRoute: resolvedRoute,
      env: process.env,
      mcpInventory: parsedInv.mcpInventory,
      projectRoot,
      configRoot,
    });
    if (resolved.status !== "RESOLVED") return resolved;
    resolvedAdapterId = resolved.adapterId;
    resolvedRoute = resolved.route;
  }

  const adapter = await loadAdapter(repoRoot, resolvedAdapterId);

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
    const contain = assertContainedNoSymlinkPath(projectRoot, targetPath);
    if (!contain.ok) return { status: "REFUSED", ...contain };

    const doc = {
      schemaVersion: 1,
      defaultAdapter: adapter.id,
      ...(resolvedRoute ? { route: resolvedRoute } : {}),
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
      route: resolvedRoute,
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
    if (effectiveScope === "user" && adapter.manifest.allowUserDefaultRoles !== true) {
      return {
        status: "BLOCKED",
        code: "INVALID_ROLE_CONFIG",
        cliExit: 3,
        reason: `Adapter "${adapter.id}" forbids user-scope role configs (allowUserDefaultRoles=false); use --scope project`,
      };
    }

    const targetPath = targetRoleFilePath({
      adapterId: adapter.id,
      scope: effectiveScope,
      projectRoot: effectiveProjectRoot,
      configRoot,
      profile: effectiveProfile,
    });
    const baseRoot = effectiveScope === "user" ? configRoot : effectiveProjectRoot;
    const contain = assertContainedNoSymlinkPath(baseRoot, targetPath);
    if (!contain.ok) return { status: "REFUSED", ...contain };

    const opId = flags.op ?? `setup-${crypto.randomBytes(6).toString("hex")}`;
    const journal = new HostOperationJournal({ stateRoot, scopeKind: "op", scopeId: opId });
    journal.init({
      adapterId: adapter.id,
      route: resolvedRoute,
      command: "setup.plan",
      pinnedDomain: {
        projectRoot: effectiveProjectRoot,
        scope: effectiveScope,
        profile: effectiveProfile,
        planPath: effectivePlanPath,
        answersPath: effectiveAnswersPath,
      },
    });
    if (flags.results) {
      const rawResults = flags.results === "-" ? stdinText : fs.readFileSync(flags.results, "utf8");
      const ing = journal.ingestRelayResults(rawResults);
      if (!ing.ok) return { status: "BLOCKED", ...ing };
    }
    const hostPort = createJournaledHostPort({
      journal,
      projectRoot: effectiveProjectRoot,
      hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    });

    let rawCatalog = {};
    try {
      if (typeof adapter.driver.setup?.fetchCatalog === "function") {
        rawCatalog = await adapter.driver.setup.fetchCatalog({ projectRoot: effectiveProjectRoot, route: resolvedRoute, hostPort });
      }
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return err.relay;
      }
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, reason: err.message };
    }

    const { peers, catalogDigest } = normalizeCatalog(rawCatalog);
    const answers = effectiveAnswersPath ? JSON.parse(fs.readFileSync(effectiveAnswersPath, "utf8")) : {};
    const draftDoc = {
      schemaVersion: 1,
      adapterId: adapter.id,
      ...(effectiveProfile ? { profile: effectiveProfile } : {}),
      budget: answers.budget ?? "medium",
      roles: answers.roles ?? {},
    };
    const valid = validateRoleDocument(draftDoc, adapter.id);
    if (!valid.ok) {
      return { status: "BLOCKED", code: valid.code, cliExit: 3, reason: valid.error };
    }
    // Validate answers against live advertised catalog (rejects unadvertised effort -> ROLE_OPTION_STALE, C22)
    const planned = planRoleBindings({ config: draftDoc, advertisedCatalog: peers });
    if (planned.status === "BLOCKED") {
      return { status: "BLOCKED", code: planned.code, cliExit: 3, reason: planned.error };
    }

    const priorDigest = fs.existsSync(targetPath) ? sha256Text(fs.readFileSync(targetPath, "utf8")) : "absent";
    const newBytes = JSON.stringify(draftDoc, null, 2) + "\n";
    const canonicalProjectPath = fs.existsSync(effectiveProjectRoot) ? fs.realpathSync(effectiveProjectRoot) : effectiveProjectRoot;
    const planDigest = computePlanDigest({ canonicalProjectPath, targetPath, priorDigest, catalogDigest, newBytes });

    const plan = {
      schemaVersion: 1,
      fileKind: "role_config",
      adapterId: adapter.id,
      profile: effectiveProfile,
      scope: effectiveScope,
      canonicalProjectPath,
      targetPath,
      priorDigest,
      catalogDigest,
      catalogPeers: peers,
      newBytes,
      planDigest,
    };
    if (effectivePlanPath) {
      writeFileAtomic(effectivePlanPath, JSON.stringify(plan, null, 2) + "\n");
    }
    return { status: "PLANNED", cliExit: 0, ...plan };
  }

  return { status: "ERROR", cliExit: 2, reason: `Unknown setup subcommand "${subcommand}"` };
}
