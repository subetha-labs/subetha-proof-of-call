/**
 * What the live page does with an ENS name (specs/ens-identity.md section 3.5), as one function with injected
 * network access so it is tested without a browser: resolve the name, read the published records from the endpoint
 * named in the name's own record, and check every record's signature against the resolved address.
 */
import { recordsIndexUrl, resolveWorker, type EnsChainId, type EnsClient, type ResolvedWorker, type ResolveRefusal } from "../../packages/identity/src/ens.js";
import { checkPublicRecord, type RecordCheck } from "../../packages/identity/src/sign.js";
import { parsePublicIndex } from "../../packages/protocol/src/identity.js";

export type FetchJson = (url: string) => Promise<unknown>;

export interface CheckedRecord {
  readonly path: string;
  readonly url: string;
  readonly check: RecordCheck | { readonly state: "unreachable" };
}

export type LookupResult =
  | { readonly state: "refused"; readonly reason: ResolveRefusal; readonly ensName?: string; readonly address?: string }
  | { readonly state: "no_records"; readonly worker: ResolvedWorker; readonly indexUrl: string; readonly why: "index_unreachable" | "index_malformed" | "index_for_another_name" | "index_empty" }
  | { readonly state: "records"; readonly worker: ResolvedWorker; readonly indexUrl: string; readonly records: readonly CheckedRecord[] };

const MAX_RECORDS = 20;

export async function lookup(deps: { readonly ens: EnsClient; readonly fetchJson: FetchJson }, input: string, chainId: EnsChainId): Promise<LookupResult> {
  const resolved = await resolveWorker(deps.ens, input, chainId);
  if (!resolved.ok) return { state: "refused", reason: resolved.reason, ...(resolved.ensName === undefined ? {} : { ensName: resolved.ensName }), ...(resolved.address === undefined ? {} : { address: resolved.address }) };
  const { worker } = resolved;
  const indexUrl = recordsIndexUrl(worker.endpoints.web);
  let rawIndex: unknown;
  try {
    rawIndex = await deps.fetchJson(indexUrl);
  } catch {
    return { state: "no_records", worker, indexUrl, why: "index_unreachable" };
  }
  const index = parsePublicIndex(rawIndex);
  if (index === undefined) return { state: "no_records", worker, indexUrl, why: "index_malformed" };
  // An index copied from another agent's endpoint does not become this name's track record.
  if (index.ensName !== worker.ensName) return { state: "no_records", worker, indexUrl, why: "index_for_another_name" };
  if (index.records.length === 0) return { state: "no_records", worker, indexUrl, why: "index_empty" };
  const records: CheckedRecord[] = [];
  for (const recordPath of index.records.slice(0, MAX_RECORDS)) {
    // Record paths were validated as `<taskId>/call-<n>.json`: they stay under the index's directory.
    const url = new URL(recordPath, indexUrl).toString();
    let raw: unknown;
    try {
      raw = await deps.fetchJson(url);
    } catch {
      records.push({ path: recordPath, url, check: { state: "unreachable" } });
      continue;
    }
    records.push({ path: recordPath, url, check: await checkPublicRecord(raw, worker.ensName, worker.address) });
  }
  return { state: "records", worker, indexUrl, records };
}
