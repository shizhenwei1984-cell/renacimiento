import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/hosts/octopus/v1/tools.json"
);

export function createFakeOctopusMcp({ fault = null } = {}) {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
  const validTools = new Set(fixture.tools);
  let seq = 1;
  const tasks = new Map();

  return {
    async listTools() {
      return { server: fixture.server, tools: [...fixture.tools] };
    },

    async call({ tool, args = {} }) {
      if (!validTools.has(tool)) {
        throw new Error(`FakeOctopusMcp contract violation: unknown tool "${tool}"`);
      }

      if (tool === "list_peers") {
        return {
          caller_session_id: "fake-caller-session-1",
          available_agents: [
            { agent_id: "codex", supports_acp: true, default_surface: "gui", model_vendor: "openai" },
            { agent_id: "devin", supports_acp: true, default_surface: "gui", model_vendor: "cognition" },
          ],
        };
      }

      if (tool === "orchestrator_capabilities") {
        return { strict_isolation: false };
      }

      if (tool === "prepare_source_snapshot") {
        return { source_snapshot_id: "snap-fake-1", dirty: false, head_sha: "abc1234" };
      }

      if (tool === "batch_open") {
        return { batch_id: `batch_fake_${seq++}`, state: "open", join_policy: args.join_policy, wake_policy: args.wake_policy, deduplicated: false };
      }

      if (tool === "delegate_task") {
        const id = seq++;
        const taskId = `task_fake_${id}`;
        const dlv = `dlv_fake_${id}`;
        tasks.set(taskId, { taskId, target: args.target, status: "running" });
        return {
          task_id: taskId,
          session_id: `sess_fake_${id}`,
          thread_id: `thr_fake_${id}`,
          delivery_id: dlv,
          surface: args.surface ?? "gui",
          permission_mode: fault === "widened-permission" ? "full" : args.permission ?? "full",
          isolation_enforced: false,
          working_directory: "/tmp/fake-oct-worktree",
          deduplicated: fault === "dedup-fresh-seat",
        };
      }

      if (tool === "batch_seal") {
        return {
          batch_id: args.batch_id,
          state: "sealed",
          wake_delivered: false,
          wake_delivery_state: fault === "lost-wake" ? "failed" : null,
        };
      }

      if (tool === "read_delegated_artifact") {
        const content = `# Artifact ${args.path} from ${args.task_id}\n`;
        return {
          content,
          sha256: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
        };
      }

      if (tool === "await_events") {
        return { events: [], next_cursor: seq };
      }

      return { ok: true };
    },
  };
}
