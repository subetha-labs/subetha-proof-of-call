/**
 * Server-side fetch guard for a requester talking to a worker's MCP endpoint (specs/witness-design.md section 8,
 * requirements N-4, AT-11).
 *
 * - The hostname is resolved once (all addresses, both families). Every address is normalized first: IPv4-mapped
 *   (`::ffff:a.b.c.d`), IPv4-compatible (`::a.b.c.d`), NAT64 well-known-prefix (`64:ff9b::/96`) and 6to4
 *   (`2002:wwxx:yyzz::/48`) IPv6 addresses are classified as the embedded IPv4 address; an IP-literal hostname goes
 *   through the same normalization.
 * - If any address is forbidden the host is refused. Otherwise one checked address is pinned, and every request of
 *   the hire (MCP initialization and every later exchange) connects only to that address: the connection's `lookup`
 *   returns the pinned address and nothing else, so a DNS answer that changes later cannot move the connection
 *   (no rebinding). TLS SNI and `Host` stay the hostname and the certificate is validated for it.
 * - No redirects, response body at most 256 KiB, 15 s per request.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import type { LookupFunction } from "node:net";

export const SAFE_FETCH_MAX_BYTES = 256 * 1024;
export const SAFE_FETCH_TIMEOUT_MS = 15_000;

export type SafeFetchRefusal = "host_invalid" | "dns_failed" | "address_forbidden";

/** A parsed address: 4 or 16 bytes. */
interface RawAddress {
  readonly family: 4 | 6;
  readonly bytes: readonly number[];
}

function parseIPv4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    out.push(value);
  }
  return out;
}

function parseIPv6(text: string): number[] | undefined {
  if (text.includes("%") || text.length === 0 || text.length > 45) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string): number[] | undefined => {
    if (part === "") return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index]!;
      if (index === pieces.length - 1 && piece.includes(".")) {
        const v4 = parseIPv4(piece);
        if (v4 === undefined) return undefined;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  if (head === undefined || tail === undefined) return undefined;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return undefined;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return undefined;
  return groups.flatMap((group) => [group >> 8, group & 0xff]);
}

function rawAddress(text: string): RawAddress | undefined {
  const unbracketed = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  const v4 = parseIPv4(unbracketed);
  if (v4 !== undefined) return { family: 4, bytes: v4 };
  const v6 = parseIPv6(unbracketed);
  if (v6 !== undefined) return { family: 6, bytes: v6 };
  return undefined;
}

function allZero(bytes: readonly number[], from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) if (bytes[index] !== 0) return false;
  return true;
}

/**
 * The address as it is classified: an IPv6 address embedding an IPv4 address (mapped, compatible, NAT64 well-known
 * prefix, 6to4) becomes that IPv4 address. `undefined` when the text is not an IP address.
 */
export function normalizeAddress(text: string): { readonly family: 4 | 6; readonly address: string; readonly bytes: readonly number[] } | undefined {
  const raw = rawAddress(text);
  if (raw === undefined) return undefined;
  const v4 = (bytes: readonly number[]) => ({ family: 4 as const, address: bytes.join("."), bytes });
  if (raw.family === 4) return v4(raw.bytes);
  const b = raw.bytes;
  // ::ffff:a.b.c.d (IPv4-mapped)
  if (allZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return v4(b.slice(12));
  // ::a.b.c.d (IPv4-compatible); :: and ::1 stay IPv6 (both are refused as IPv6 anyway)
  if (allZero(b, 0, 12) && !(allZero(b, 12, 15) && (b[15] === 0 || b[15] === 1))) return v4(b.slice(12));
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && allZero(b, 4, 12)) return v4(b.slice(12));
  // 2002::/16 (6to4): the IPv4 address is bytes 2..5
  if (b[0] === 0x20 && b[1] === 0x02) return v4(b.slice(2, 6));
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) groups.push(((b[index]! << 8) | b[index + 1]!).toString(16));
  return { family: 6, address: groups.join(":"), bytes: b };
}

function inV4(bytes: readonly number[], base: readonly number[], prefix: number): boolean {
  let left = prefix;
  for (let index = 0; index < 4; index += 1) {
    if (left <= 0) return true;
    const bits = Math.min(8, left);
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((bytes[index]! & mask) !== (base[index]! & mask)) return false;
    left -= bits;
  }
  return true;
}
function inV6(bytes: readonly number[], base: readonly number[], prefix: number): boolean {
  let left = prefix;
  for (let index = 0; index < 16; index += 1) {
    if (left <= 0) return true;
    const bits = Math.min(8, left);
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((bytes[index]! & mask) !== ((base[index] ?? 0) & mask)) return false;
    left -= bits;
  }
  return true;
}

/** Design 8: refused IPv4 ranges (metadata 169.254.169.254 and 100.100.100.200 fall inside them). */
const FORBIDDEN_V4: readonly (readonly [readonly number[], number])[] = [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
];
/**
 * Design 8: refused IPv6 ranges (`::`, `::1`, unique-local incl. the fd00:ec2::254 metadata address, link-local,
 * multicast), plus tunnel and local-use prefixes whose destination cannot be classified (Teredo, local-use NAT64,
 * deprecated site-local).
 */
const FORBIDDEN_V6: readonly (readonly [readonly number[], number])[] = [
  [[], 128],
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 128],
  [[0xfc], 7],
  [[0xfe, 0x80], 10],
  [[0xfe, 0xc0], 10],
  [[0xff], 8],
  [[0x20, 0x01, 0x00, 0x00], 32],
  [[0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48],
];

/** True when a connection to this address must not be made (after normalization). Not an IP address → true. */
export function isForbiddenAddress(text: string): boolean {
  const normalized = normalizeAddress(text);
  if (normalized === undefined) return true;
  if (normalized.family === 4) {
    const b = normalized.bytes;
    if (b.every((byte) => byte === 255)) return true;
    return FORBIDDEN_V4.some(([base, prefix]) => inV4(b, base, prefix));
  }
  return FORBIDDEN_V6.some(([base, prefix]) => inV6(normalized.bytes, base, prefix));
}

/** The one checked address every request of a hire connects to. */
export interface PinnedHost {
  readonly hostname: string;
  /** The address as resolved (the socket destination). */
  readonly address: string;
  readonly family: 4 | 6;
}

export type Resolve = (hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>;

const systemResolve: Resolve = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export interface PinOptions {
  /** DNS resolution; the system resolver by default. Called once per pin. */
  readonly resolve?: Resolve;
  /** Tests only: replaces the classifier (to let a loopback test server through). */
  readonly isForbidden?: (address: string) => boolean;
}

/**
 * Resolves `hostname` once and pins one address. Refused when the name resolves to nothing, or when ANY of its
 * addresses is forbidden (a mixed answer is a refusal, not a choice).
 */
export async function pinHost(hostname: string, options: PinOptions = {}): Promise<{ readonly ok: true; readonly pin: PinnedHost } | { readonly ok: false; readonly reason: SafeFetchRefusal }> {
  const forbidden = options.isForbidden ?? isForbiddenAddress;
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (bare.length === 0 || bare.length > 253) return { ok: false, reason: "host_invalid" };
  if (isIP(bare) !== 0) {
    if (forbidden(bare)) return { ok: false, reason: "address_forbidden" };
    return { ok: true, pin: { hostname: bare, address: bare, family: isIP(bare) === 6 ? 6 : 4 } };
  }
  if (!/^[a-z0-9.-]+$/.test(bare)) return { ok: false, reason: "host_invalid" };
  let answers: readonly { readonly address: string; readonly family: number }[];
  try {
    answers = await (options.resolve ?? systemResolve)(bare);
  } catch {
    return { ok: false, reason: "dns_failed" };
  }
  if (answers.length === 0) return { ok: false, reason: "dns_failed" };
  for (const answer of answers) {
    if (isIP(answer.address) === 0 || forbidden(answer.address)) return { ok: false, reason: "address_forbidden" };
  }
  const chosen = answers[0]!;
  return { ok: true, pin: { hostname: bare, address: chosen.address, family: isIP(chosen.address) === 6 ? 6 : 4 } };
}

/** Resolves and pins the host of an endpoint URL (which the caller has already checked, e.g. with `isAgentEndpoint`). */
export async function pinEndpoint(endpoint: string, options: PinOptions = {}): Promise<{ readonly ok: true; readonly pin: PinnedHost } | { readonly ok: false; readonly reason: SafeFetchRefusal }> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, reason: "host_invalid" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "host_invalid" };
  return pinHost(url.hostname, options);
}

export interface PinnedFetchOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** The only port requests may use; 443 by default (N-4). Tests pass their server's port. */
  readonly port?: number;
  /** Tests only: an extra trust anchor (PEM). The default is the system's roots. */
  readonly ca?: string;
  /** Observes each connection's actual remote address (tests, logs). */
  readonly onConnect?: (remoteAddress: string) => void;
}

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

function headerEntries(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function bodyBytes(body: RequestInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  throw new Error("safe_fetch_body_type");
}

/**
 * A `fetch` that only talks to `pin`: the URL must be `https:` on the allowed port with exactly the pinned hostname;
 * the socket connects to the pinned address (checked again on connect); redirects are errors; the body is bounded.
 * Usable as the MCP client transport's `fetch`. The response body is buffered (the worker answers with JSON).
 */
export function pinnedFetch(pin: PinnedHost, options: PinnedFetchOptions = {}): FetchLike {
  const timeoutMs = options.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? SAFE_FETCH_MAX_BYTES;
  const allowedPort = options.port ?? 443;
  const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    // Never re-resolves: the answer is the pinned address, whatever the name resolves to now.
    if (typeof lookupOptions === "object" && lookupOptions !== null && (lookupOptions as { all?: boolean }).all === true) {
      (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: pin.address, family: pin.family }]);
    } else {
      callback(null, pin.address, pin.family);
    }
  };
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(typeof input === "string" ? input : input.toString());
      } catch {
        reject(new Error("safe_fetch_url"));
        return;
      }
      const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
      const port = url.port === "" ? 443 : Number(url.port);
      if (url.protocol !== "https:" || hostname !== pin.hostname || port !== allowedPort || url.username !== "" || url.password !== "") {
        reject(new Error("safe_fetch_destination"));
        return;
      }
      // Redirects are never followed, whatever `init.redirect` asks for (a 3xx answer is an error below).
      let body: Buffer | undefined;
      try {
        body = bodyBytes(init?.body);
      } catch (error) {
        reject(error as Error);
        return;
      }
      const headers = headerEntries(init);
      headers["host"] = url.host;
      if (body !== undefined) headers["content-length"] = String(body.length);
      const isLiteral = isIP(pin.hostname) !== 0;
      const request = https.request({
        protocol: "https:",
        hostname: pin.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: init?.method ?? "GET",
        headers,
        agent: false,
        lookup: pinnedLookup,
        ...(isLiteral ? {} : { servername: pin.hostname }),
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        rejectUnauthorized: true,
        timeout: timeoutMs,
      });
      let settled = false;
      const fail = (reason: string): void => {
        if (settled) return;
        settled = true;
        request.destroy();
        reject(new Error(reason));
      };
      const timer = setTimeout(() => fail("safe_fetch_timeout"), timeoutMs);
      const signal = init?.signal;
      if (signal) {
        if (signal.aborted) fail("safe_fetch_aborted");
        signal.addEventListener("abort", () => fail("safe_fetch_aborted"), { once: true });
      }
      request.on("socket", (socket) => {
        socket.once("connect", () => {
          const remote = socket.remoteAddress ?? "";
          options.onConnect?.(remote);
          const normalizedRemote = normalizeAddress(remote)?.address;
          const normalizedPin = normalizeAddress(pin.address)?.address;
          if (normalizedRemote === undefined || normalizedRemote !== normalizedPin) fail("safe_fetch_socket_destination");
        });
      });
      request.on("timeout", () => fail("safe_fetch_timeout"));
      request.on("error", () => fail("safe_fetch_network"));
      request.on("response", (response) => {
        const status = response.statusCode ?? 0;
        // Fetch's Response accepts 200..599 only; anything else is refused here, never thrown from a callback.
        if (!Number.isInteger(status) || status < 200 || status > 599) {
          response.resume();
          fail("safe_fetch_bad_status");
          return;
        }
        if (status >= 300 && status < 400) {
          response.resume();
          fail("safe_fetch_redirect_refused");
          return;
        }
        const declared = Number(response.headers["content-length"] ?? "0");
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.resume();
          fail("safe_fetch_too_large");
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            fail("safe_fetch_too_large");
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", () => fail("safe_fetch_network"));
        response.on("end", () => {
          if (settled) return;
          let built: Response;
          try {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (value === undefined) continue;
              for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(key, item);
            }
            const nullBody = status === 204 || status === 205 || status === 304;
            // The status text is not passed on (it is the peer's free text and Response validates it).
            built = new Response(nullBody ? null : Buffer.concat(chunks), { status, headers: responseHeaders });
          } catch {
            fail("safe_fetch_bad_response");
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(built);
        });
      });
      // A protocol upgrade (101) is never accepted, and a connection that closes before a complete response always
      // rejects: no path leaves the promise pending.
      request.on("upgrade", (_response, socket) => {
        socket.destroy();
        fail("safe_fetch_upgrade_refused");
      });
      request.on("close", () => {
        clearTimeout(timer);
        fail("safe_fetch_closed");
      });
      request.end(body);
    });
}
