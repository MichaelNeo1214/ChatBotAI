/**
 * SSRF guard for every outbound request whose URL a user chose.
 *
 * The rule this enforces: the app may only ever talk to a public internet host
 * over HTTP(S). Anything that could reach the machine it runs on, its private
 * network, another tenant, or a cloud metadata endpoint is refused before a
 * socket is opened.
 *
 * Three things make this more than a regex:
 *
 *   1. Hostnames are RESOLVED, and every answer is checked — a public name that
 *      resolves to 127.0.0.1 is the classic bypass.
 *   2. Redirects are followed by hand, so each hop is validated again. A public
 *      URL that 302s to `http://169.254.169.254/` never gets fetched.
 *   3. Address forms that libraries disagree about (`0177.0.0.1`, `2130706433`,
 *      `0x7f.1`, `::ffff:127.0.0.1`) are normalised or refused outright, rather
 *      than handed to a resolver that might interpret them differently.
 */

import * as dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SsrfError';
    this.code = code;
  }
}

/** Blocked IPv4 ranges, as [network, prefix length]. */
const BLOCKED_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local + cloud metadata
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

/** Hostnames that never need a DNS answer to be known as internal. */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function inV4Range(value: number, network: string, bits: number): boolean {
  const base = ipv4ToInt(network);
  if (base === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

function parseIpv6(address: string): bigint | null {
  let input = address.toLowerCase();
  if (input.startsWith('[') && input.endsWith(']')) input = input.slice(1, -1);

  // Strip a zone id (`fe80::1%eth0`): it names an interface, not an address.
  const zone = input.indexOf('%');
  if (zone !== -1) input = input.slice(0, zone);
  if (input === '' || input.indexOf(':') === -1) return null;

  // An embedded IPv4 tail is written in decimal and counts as two groups.
  let tail: number[] = [];
  const lastColon = input.lastIndexOf(':');
  const maybeV4 = input.slice(lastColon + 1);
  if (maybeV4.includes('.')) {
    const v4 = ipv4ToInt(maybeV4);
    if (v4 === null) return null;
    tail = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    input = `${input.slice(0, lastColon + 1)}0:0`;
  }

  const halves = input.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => {
      if (!/^[0-9a-f]{1,4}$/.test(group)) throw new Error('bad group');
      return Number.parseInt(group, 16);
    });

  let groups: number[];
  try {
    const head = toGroups(halves[0] ?? '');
    const rest = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
    const explicit = head.length + rest.length;
    if (halves.length === 2) {
      if (explicit > 7) return null;
      groups = [...head, ...new Array<number>(8 - explicit).fill(0), ...rest];
    } else {
      groups = head;
    }
  } catch {
    return null;
  }

  groups = groups.slice(0, 8 - tail.length).concat(tail);
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

function inV6Range(value: bigint, network: string, bits: number): boolean {
  const base = parseIpv6(network);
  if (base === null) return false;
  const shift = BigInt(128 - bits);
  return value >> shift === base >> shift;
}

/** True when `address` is any address the app must never connect to. */
export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);

  if (family === 4) {
    const value = ipv4ToInt(address);
    if (value === null) return true;
    return BLOCKED_V4.some(([network, bits]) => inV4Range(value, network, bits));
  }

  if (family === 6) {
    const value = parseIpv6(address);
    if (value === null) return true;

    // :: and ::1
    if (value === 0n || value === 1n) return true;
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible addresses inherit the v4 rules.
    if (inV6Range(value, '::ffff:0:0', 96) || (value >> 32n) === 0n) {
      const mapped = Number(value & 0xffffffffn);
      return BLOCKED_V4.some(([network, bits]) => inV4Range(mapped, network, bits));
    }

    return (
      inV6Range(value, 'fc00::', 7) || // unique local
      inV6Range(value, 'fe80::', 10) || // link-local
      inV6Range(value, 'ff00::', 8) || // multicast
      inV6Range(value, '64:ff9b::', 96) || // NAT64
      inV6Range(value, '2001:db8::', 32) // documentation
    );
  }

  // Not an IP at all: the caller should have treated it as a hostname, and an
  // unparseable address must fail closed.
  return true;
}

export interface ResolveAddress {
  address: string;
  family: number;
}

export type AddressResolver = (hostname: string) => Promise<readonly ResolveAddress[]>;

const defaultResolver: AddressResolver = async (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

export interface HostnameGuard {
  /** Rejects the URL unless it is http(s) and every resolved address is public. */
  assertPublic(rawUrl: string): Promise<URL>;
}

/**
 * How a hostname is judged before it is resolved.
 *
 * A single label (`intranet`, `metadata`) cannot be a public FQDN, and the
 * `.internal`/`.local` suffixes are reserved for private use, so none of them
 * needs a DNS round trip to be refused.
 */
function hostnameLooksInternal(hostname: string): boolean {
  if (hostname === '') return true;
  if (BLOCKED_HOSTNAMES.has(hostname)) return true;
  if (hostname.endsWith('.localhost') || hostname.endsWith('.internal') || hostname.endsWith('.local')) return true;
  if (hostname.endsWith('.home.arpa')) return true;
  // A bare single-label name (no dot) is never a public host.
  if (!hostname.includes('.') && net.isIP(hostname) === 0) return true;
  return false;
}

/** Builds a guard with an injectable resolver, so tests never hit DNS. */
export function createHostnameGuard(resolve: AddressResolver = defaultResolver): HostnameGuard {
  return {
    async assertPublic(rawUrl: string): Promise<URL> {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new SsrfError('invalid_url', 'That is not a valid URL.');
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SsrfError('unsupported_scheme', 'Only http and https URLs can be fetched.');
      }
      if (parsed.username !== '' || parsed.password !== '') {
        throw new SsrfError('credentials_in_url', 'A URL for fetching must not contain credentials.');
      }

      // `URL.hostname` keeps the brackets around an IPv6 literal, which
      // `net.isIP` does not accept; strip them so the address is classified by
      // the IPv6 rules instead of "a single label, therefore internal".
      const hostname = parsed.hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
      if (hostnameLooksInternal(hostname)) {
        throw new SsrfError('private_host', 'That host is not reachable from the public internet.');
      }

      if (net.isIP(hostname) !== 0) {
        if (isPrivateAddress(hostname)) {
          throw new SsrfError('private_address', 'That address is private, loopback or reserved.');
        }
        return parsed;
      }

      let addresses: readonly ResolveAddress[];
      try {
        addresses = await resolve(hostname);
      } catch {
        throw new SsrfError('dns_failed', `The host ${hostname} could not be resolved.`);
      }

      if (addresses.length === 0) {
        throw new SsrfError('dns_failed', `The host ${hostname} has no addresses.`);
      }
      for (const entry of addresses) {
        if (isPrivateAddress(entry.address)) {
          throw new SsrfError('private_address', `${hostname} resolves to a private or reserved address.`);
        }
      }

      return parsed;
    }
  };
}

export interface SafeFetchOptions {
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  /** Extra request headers; User-Agent and Accept are always set. */
  headers?: Record<string, string>;
  guard?: HostnameGuard;
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  response: Response;
  body: Uint8Array;
  finalUrl: string;
  truncated: boolean;
  redirects: string[];
}

const DEFAULT_UA =
  'Mozilla/5.0 (compatible; ChatBotAI/1.0; +https://chat.michaelap.my.id) AppleWebKit/537.36 (KHTML, like Gecko)';

/**
 * Fetches a public URL, validating the URL itself and every redirect target.
 *
 * The body is read here rather than returned as a stream so the byte cap is
 * enforced and the caller cannot accidentally read past it. Redirects are
 * handled manually (`redirect: 'manual'`) precisely so each hop can be checked.
 */
export async function fetchPublicUrl(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const guard = options.guard ?? createHostnameGuard();
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRedirects = options.maxRedirects ?? 4;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;

  let current = await guard.assertPublic(rawUrl);
  const redirects: string[] = [];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en;q=0.8',
          ...(options.headers ?? {}),
        },
      });
    } catch (error) {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        throw new SsrfError('timeout', 'The request took too long.');
      }
      throw new SsrfError('fetch_failed', error instanceof Error ? error.message : 'The request failed.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null || location === '') {
        throw new SsrfError('bad_redirect', 'The server redirected without a location.');
      }
      if (hop === maxRedirects) {
        throw new SsrfError('too_many_redirects', 'Too many redirects.');
      }

      const next = new URL(location, current);
      // Validated again: this is the hop a public URL would use to reach
      // 169.254.169.254 or an internal service.
      current = await guard.assertPublic(next.toString());
      redirects.push(current.toString());

      try {
        await response.body?.cancel();
      } catch {
        // Nothing to release.
      }
      continue;
    }

    if (!response.ok) {
      throw new SsrfError('http_error', `The page answered with HTTP ${response.status}.`);
    }

    const { bytes, truncated } = await readCapped(response, maxBytes);
    return { response, body: bytes, finalUrl: current.toString(), truncated, redirects };
  }

  throw new SsrfError('too_many_redirects', 'Too many redirects.');
}

async function readCapped(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (response.body === null) return { bytes: new Uint8Array(), truncated: false };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  while (true) {
    const step = await reader.read();
    if (step.done) break;

    const chunk = step.value;
    if (total + chunk.length > maxBytes) {
      chunks.push(chunk.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        // Ignore: the cap is already enforced.
      }
      break;
    }
    chunks.push(chunk);
    total += chunk.length;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

export interface SafeRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  guard?: HostnameGuard;
  fetchImpl?: typeof fetch;
}

export interface SafeRequestResult {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  json: unknown | null;
}

/**
 * The non-GET counterpart of `fetchPublicUrl`, for integrations that must POST
 * a message or create an issue.
 *
 * It applies the same hostname/address rules and refuses to follow redirects
 * at all: an integration endpoint that redirects is treated as a failure,
 * because a redirect is how a validated URL would otherwise reach an internal
 * address after the check.
 */
export async function fetchPublicRequest(
  rawUrl: string,
  options: SafeRequestOptions = {},
): Promise<SafeRequestResult> {
  const guard = options.guard ?? createHostnameGuard();
  const fetchImpl = options.fetchImpl ?? fetch;
  const target = await guard.assertPublic(rawUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12_000);
  let response: Response;
  try {
    response = await fetchImpl(target.toString(), {
      method: options.method ?? 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': DEFAULT_UA,
        Accept: 'application/json, text/plain;q=0.9, */*;q=0.5',
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
  } catch (error) {
    if (controller.signal.aborted) throw new SsrfError('timeout', 'The request took too long.');
    throw new SsrfError(
      'fetch_failed',
      error instanceof Error ? error.message : 'The request failed.',
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 300 && response.status < 400) {
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to release.
    }
    throw new SsrfError('redirect_refused', 'Integration endpoints must not redirect.');
  }

  const { bytes } = await readCapped(response, options.maxBytes ?? 1024 * 1024);
  const text = new TextDecoder().decode(bytes);
  let json: unknown | null = null;
  try {
    json = text === '' ? null : (JSON.parse(text) as unknown);
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, json };
}
