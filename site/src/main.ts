/**
 * The live page: type an ENS name, see who the agent is and which of its published Proof of Call records its name
 * really signed. Everything is read in the browser: ENS through a public RPC, the records from the endpoint the name
 * itself publishes. Nothing here is specific to one name.
 */
import { DEFAULT_ENS_RPC, ENS_CHAINS, viemEnsClient, type EnsChainId } from "../../packages/identity/src/ens.js";
import { lookup } from "./lookup.js";
import { render } from "./render.js";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

async function run(): Promise<void> {
  const name = $<HTMLInputElement>("name").value;
  const chainName = $<HTMLSelectElement>("chain").value === "mainnet" ? "mainnet" : "sepolia";
  const chainId: EnsChainId = ENS_CHAINS[chainName];
  const rpc = $<HTMLInputElement>("rpc").value.trim();
  const status = $("status");
  const button = $<HTMLButtonElement>("go");
  button.disabled = true;
  status.textContent = "Resolving the name and reading its records…";
  $("out").replaceChildren();
  try {
    const params = new URLSearchParams({ name, chain: chainName });
    history.replaceState(null, "", `?${params.toString()}`);
    const ens = viemEnsClient(chainId, /^https:\/\//.test(rpc) ? { rpcUrl: rpc } : {});
    const fetchJson = async (url: string): Promise<unknown> => {
      const response = await fetch(url, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error("not ok");
      const text = await response.text();
      if (text.length > 256 * 1024) throw new Error("too large");
      return JSON.parse(text) as unknown;
    };
    render($("out"), await lookup({ ens, fetchJson }, name, chainId), chainId);
    status.textContent = "";
  } catch {
    status.textContent = "Something went wrong while reading. Nothing was changed anywhere; try again.";
  } finally {
    button.disabled = false;
  }
}

function start(): void {
  const params = new URLSearchParams(location.search);
  const name = params.get("name");
  const chain = params.get("chain");
  if (chain === "mainnet" || chain === "sepolia") $<HTMLSelectElement>("chain").value = chain;
  $<HTMLInputElement>("rpc").placeholder = DEFAULT_ENS_RPC[11155111];
  $("form").addEventListener("submit", (event) => {
    event.preventDefault();
    void run();
  });
  if (name !== null && name.length > 0 && name.length <= 255) {
    $<HTMLInputElement>("name").value = name;
    void run();
  }
}

start();
