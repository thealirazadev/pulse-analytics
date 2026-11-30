/**
 * Host comparison shared by the origin check and referrer reduction.
 *
 * A site is registered under one hostname, but most sites answer on both the
 * apex and its `www.` alias (one usually redirecting to the other), and the
 * operator cannot be expected to know which one the snippet will run on.
 * `example.com` and `www.example.com` are therefore the same site; every other
 * subdomain is not, so `blog.example.com` still needs its own registration.
 */

/**
 * Lowercase a hostname, drop a trailing root dot (`example.com.` is the same
 * name), and drop one leading `www.` label when a dotted name remains.
 */
export function canonicalHost(host: string): string {
  const lower = host.toLowerCase().replace(/\.$/, "");
  if (lower.startsWith("www.") && lower.indexOf(".", 4) !== -1) {
    return lower.slice(4);
  }
  return lower;
}

/** True when `host` is the registered domain or its `www.` alias. */
export function hostMatchesDomain(host: string, domain: string): boolean {
  if (!host || !domain) return false;
  return canonicalHost(host) === canonicalHost(domain);
}
