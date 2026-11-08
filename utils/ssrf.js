// @ts-check
import dns from "node:dns";
import net from "node:net";

// Loopback/private/link-local ranges (e.g. cloud metadata endpoints such as
// 169.254.169.254) that requests must never be allowed to reach, to mitigate
// server-side request forgery. `BlockList` natively matches IPv4-mapped IPv6
// addresses (e.g. `::ffff:127.0.0.1`) against the ipv4 rules too.
const disallowedAddresses = new net.BlockList();
for (const [address, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["0.0.0.0", 8],
  ["100.64.0.0", 10],
]) {
  disallowedAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::1", 128],
  ["::", 128],
  ["fc00::", 7],
  ["fe80::", 10],
]) {
  disallowedAddresses.addSubnet(address, prefix, "ipv6");
}

// Custom DNS lookup used for the actual TCP connection (via the handler below), rather
// than a one-off hostname check beforehand. Validating the exact address that Node is
// about to connect to - for the original request and every redirect it follows - closes
// the DNS-rebinding gap that a separate preflight resolution would leave open.
const safeLookup = (hostname, options, callback) => {
  // Node passes IPv6 literals through with brackets still attached (e.g. "[::1]").
  const strippedHostname = hostname.replace(/^\[|\]$/g, "");
  const wantsAll = typeof options === "object" && options !== null && options.all === true;

  dns.lookup(strippedHostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);

    for (const { address, family } of addresses) {
      if (disallowedAddresses.check(address, family === 6 ? "ipv6" : "ipv4")) {
        return callback(
          new Error(`Resolved address '${address}' for host '${hostname}' is not allowed.`),
        );
      }
    }

    if (wantsAll) return callback(null, addresses);

    const [{ address, family }] = addresses;
    callback(null, address, family);
  });
};

export const safeLookupHandler = {
  prepareRequest: (options) => {
    // When an HTTP(S)_PROXY applies, @actions/http-client already swapped in a `tunnel`
    // package agent (by this point) that connects to the proxy and asks *it* to resolve and
    // connect to the destination via CONNECT - neither `safeLookup` nor the literal-IP check
    // below ever runs for that connection, so the real destination can't be validated here.
    // `TunnelingAgent` instances carry `proxyOptions`; plain `http.Agent`/`https.Agent` don't.
    // This check naturally respects NO_PROXY, since http-client already decided the agent
    // based on it before calling this handler.
    if (options.agent && "proxyOptions" in options.agent) {
      throw new Error(`Requests to '${options.host}' via an HTTP(S) proxy are not allowed.`);
    }

    options.lookup = safeLookup;

    // Node connects directly to a literal IP address (e.g. "169.254.169.254") without
    // ever calling the custom `lookup` above, so that case needs its own direct check here.
    // Bracketed IPv6 literals (how `URL.hostname` renders them) don't hit this shortcut and
    // go through `safeLookup` as usual.
    const family = net.isIP(options.host);
    if (family && disallowedAddresses.check(options.host, family === 6 ? "ipv6" : "ipv4")) {
      throw new Error(`Address '${options.host}' is not allowed.`);
    }
  },
  canHandleAuthentication: () => false,
  handleAuthentication: () => {
    throw new Error("Authentication handling is not supported.");
  },
};
