export function createFakePaseoMcp() {
  return {
    async listTools() {
      return {
        server: "paseo-mcp",
        tools: ["create_workspace", "create_agent", "list_pending_permissions", "respond_permission", "list_agents", "list_providers"],
      };
    },
    async call({ tool, args = {} }) {
      if (tool === "create_workspace") {
        return { workspaceId: "ws-fake-1", path: "/tmp/paseo-ws-1", headSha: "sha-main-1", baseRef: args.baseRef };
      }
      if (tool === "create_agent") {
        return { agentId: "ag-fake-1", subscriptionId: "sub-1", workingDirectory: "/tmp/paseo-ws-1" };
      }
      if (tool === "respond_permission") {
        return { ok: true, decision: args.decision };
      }
      if (tool === "list_agents") {
        return { agents: [] };
      }
      if (tool === "list_providers") {
        return { peers: { codex: { vendor: "openai", models: ["m1"], effortLadder: ["low", "high"], optionKey: "thinkingOptionId" } } };
      }
      return { ok: true };
    },
  };
}
