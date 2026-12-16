import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Readable } from 'node:stream';

const blocked = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
] as const) blocked.addSubnet(network, bits);

export function publicAddress(address: string): boolean {
  return isIPv4(address) && !blocked.check(address);
}

// Azure validates the signature. Locally require a single, unexpired, read-only blob grant.
export function signedBlob(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname)
    || !/^\/[a-z0-9-]{3,63}\/.+/.test(url.pathname)) return false;
  const q = url.searchParams;
  const keys = Array.from(q.keys(), key => key.toLowerCase());
  if (new Set(keys).size !== keys.length || keys.some(k => ['comp', 'restype', 'snapshot', 'versionid'].includes(k))) return false;
  return q.get('sp') === 'r' && q.get('sr') === 'b'
    && /^\d{4}-\d{2}-\d{2}$/.test(q.get('sv') ?? '')
    && /^[a-zA-Z0-9+/]{43}=$/.test(q.get('sig') ?? '')
    && Date.parse(q.get('se') ?? '') > Date.now();
}

export async function fetchBlob(url: URL, signal: AbortSignal): Promise<Response> {
  if (!signedBlob(url)) throw new Error('Invalid blob grant.');
  const { address } = await lookup(url.hostname, { family: 4 });
  if (!publicAddress(address)) throw new Error('Restricted address.');
  // Pin the checked IPv4 address while keeping the original host for TLS and HTTP.
  return new Promise<Response>((resolve, reject) => {
    const req = get(url, {
      signal, family: 4, agent: false, lookup: (_host, _options, done) => done(null, address, 4),
    }, res => {
      if (res.statusCode !== 200 || res.headers['content-encoding']) {
        res.destroy();
        reject(new Error('Attachment unavailable.'));
        return;
      }
      const headers = new Headers();
      for (const key of ['content-length', 'content-type']) {
        const value = res.headers[key];
        if (typeof value === 'string') headers.set(key, value);
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { headers }));
    });
    req.once('error', reject);
  });
}
