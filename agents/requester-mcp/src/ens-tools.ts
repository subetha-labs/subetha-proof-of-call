/**
 * Witness design 6.4: `resolve_worker`, read-only. Shows the snapshot of an ENS-named worker (section 8) without
 * writing anything or contacting the worker. Needs `ENS_RPC_URL` (and optionally `ENS_UNIVERSAL_RESOLVER`).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { resolveWorkerView, type EnsResolutionPort } from "../../requester/src/hire-ens.js";

type Answer = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string; readonly detail: string };

function textOf(result: Answer): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(result.ok ? result.value : { error: result.error, detail: result.detail }, null, 2) }], ...(result.ok ? {} : { isError: true }) };
}

/**
 * `guard` is the requester core's last check of every result (`RequesterCore.guarded`): the ENS records are written by
 * whoever controls the name, so a result that would carry a secret of this process or of any task is not sent.
 */
export function registerResolveWorker(server: McpServer, resolve: EnsResolutionPort | undefined, guard: (result: Answer) => Answer, view?: (name: string) => Promise<Answer>): void {
  server.registerTool(
    "resolve_worker",
    {
      title: "Look up a worker by ENS name",
      description:
        "Read-only: resolves an ENS name on Sepolia at one pinned block (CCIP-Read off) and shows the snapshot a hire would record: name, chain, signing address, block number and hash, the worker's MCP endpoint and its agent-context text (untrusted). Writes nothing, contacts no worker, costs nothing.",
      inputSchema: { name: z.string().min(3).max(255).describe("The worker's ENS name, e.g. research.subetha-agents.eth.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ name }) => {
      // `poc mcp` in front of a running `poc serve`: the daemon resolves (and guards) it.
      if (view !== undefined) return textOf(await view(name));
      if (resolve === undefined) return textOf({ ok: false, error: "ens_not_configured", detail: "No ENS RPC is configured: set ENS_RPC_URL (a Sepolia https RPC), or for the toolkit run poc setup --ens-rpc-url <url>." });
      return textOf(guard(await resolveWorkerView(resolve, name)));
    },
  );
}
