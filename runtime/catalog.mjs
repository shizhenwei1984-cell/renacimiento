import crypto from "node:crypto";

/**
 * Normalizes a live ADE provider catalog and computes a deterministic catalogDigest.
 */
export function normalizeCatalog(raw = {}) {
  const peers = {};
  for (const [peerId, info] of Object.entries(raw.peers ?? raw).sort(([a], [b]) => a.localeCompare(b))) {
    peers[peerId] = {
      vendor: info.vendor ?? null,
      modelPolicy: info.modelPolicy ?? (Array.isArray(info.models) ? "advertised" : "opaque"),
      models: Array.isArray(info.models) ? [...info.models].sort() : [],
      effortLadder: Array.isArray(info.effortLadder) ? [...info.effortLadder] : [],
      optionKey: info.optionKey ?? "effort",
    };
  }
  const catalogDigest = `sha256:${crypto.createHash("sha256").update(JSON.stringify(peers)).digest("hex")}`;
  return { peers, catalogDigest };
}
