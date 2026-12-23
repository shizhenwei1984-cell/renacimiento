import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";
import { installDistribution } from "../distribution/runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U12-1: Paseo auto-discovered via qualified MCP tool signature, enforces workspaceId + SHA pin + in-place deny-only permission, and server_verified attach", async () => {
  // Auto-discovered via qualified 3-tool MCP signature (zero core edits!)
  const res = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: {},
    mcpInventory: {
      state: "reported",
      servers: { "paseo-mcp": ["create_workspace", "create_agent", "list_pending_permissions"] },
    },
  });
  assert.equal(res.status, "RESOLVED");
  assert.equal(res.adapterId, "paseo");
  assert.equal(res.route, "attached_mcp");

  // External CLI route requires explicit Tier 0 (autoBindAllowed: false)
  const extExplicit = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    explicitAdapter: "paseo",
    explicitRoute: "external_cli",
    env: {},
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(extExplicit.status, "RESOLVED");
  assert.equal(extExplicit.route, "external_cli");

  const paseo = await runtime.loadAdapter(REPO_ROOT, "paseo");
  const { createFakePaseoMcp } = await import("./fakes/paseo/fake-paseo-mcp.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u12-paseo-"));
  try {
    const journal = new runtime.HostOperationJournal({ stateRoot: tmp, scopeKind: "run", scopeId: "r-paseo-1" });
    journal.init({ adapterId: "paseo", route: "attached_mcp", command: "dispatch.start" });
    const hostPort = runtime.createJournaledHostPort({ journal, projectRoot: tmp, inProcessMcp: createFakePaseoMcp() });

    // Detached HEAD refused with SOURCE_REF_UNPINNABLE
    const detached = await paseo.driver.prepareSource({ branchRef: null, expectedHeadSha: "abc123", hostPort });
    assert.equal(detached.ok, false);
    assert.equal(detached.code, "SOURCE_REF_UNPINNABLE");

    // Named branch verified against expected HEAD SHA
    const pinned = await paseo.driver.prepareSource({ branchRef: "refs/heads/main", expectedHeadSha: "sha-main-1", hostPort });
    assert.equal(pinned.ok, true);
    assert.ok(pinned.workspaceId);

    // In-place permission checkpoint: coordinator allow forbidden; deny succeeds without rotating deliveryId
    const badAllow = await paseo.driver.respondToRequest({
      agentId: "ag-1",
      nativeRequestId: "perm-1",
      action: "allow",
      responder: "coordinator",
      hostPort,
    });
    assert.equal(badAllow.ok, false);
    assert.equal(badAllow.code, "HUMAN_RESPONSE_REQUIRED");

    const okDeny = await paseo.driver.respondToRequest({
      agentId: "ag-1",
      nativeRequestId: "perm-1",
      action: "deny",
      responder: "coordinator",
      hostPort,
    });
    assert.equal(okDeny.ok, true);
    assert.equal(okDeny.newDeliveryId, null); // preserves existing subscription/delivery!

    // server_verified attachment fails closed with SERVER_VISIBILITY_UNPROVEN when no Paseo server is reachable
    const blockedInst = await installDistribution({
      repoRoot: REPO_ROOT,
      targetDir: path.join(tmp, "skills-blocked"),
      dataRoot: path.join(tmp, "data-blocked"),
      prefix: "rn-",
      attach: ["paseo"],
    });
    assert.equal(blockedInst.status, "BLOCKED");
    assert.equal(blockedInst.code, "SERVER_VISIBILITY_UNPROVEN");

    // With reachable local fake Paseo server binary (outside projectRoot), attachment verifies cleanly without duplicating 59 skills
    const prevBin = process.env.PASEO_SERVER_BIN;
    const hostPaseoBin = path.join(tmp, "paseo-server-bin");
    fs.copyFileSync(path.join(REPO_ROOT, "tests", "fakes", "paseo", "fake-paseo.mjs"), hostPaseoBin);
    fs.chmodSync(hostPaseoBin, 0o755);
    process.env.PASEO_SERVER_BIN = hostPaseoBin;
    try {
      const inst = await installDistribution({
        repoRoot: REPO_ROOT,
        targetDir: path.join(tmp, "skills-root"),
        dataRoot: path.join(tmp, "data"),
        prefix: "rn-",
        attach: ["paseo"],
      });
      assert.equal(inst.status, "INSTALLED");
      assert.equal(inst.skillCount, 59);
      assert.equal(inst.attachments[0].status, "VERIFIED");
    } finally {
      if (prevBin === undefined) delete process.env.PASEO_SERVER_BIN;
      else process.env.PASEO_SERVER_BIN = prevBin;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
