import test from 'node:test';
import assert from 'node:assert/strict';
import { signedBlob, publicAddress } from '../dist/azure-attachment.js';

function sample() {
  const url = new URL('https://sample123.blob.core.windows.net/files/test.jpg');
  url.search = new URLSearchParams({ sp: 'r', sr: 'b', sv: '2024-11-04',
    se: new Date(Date.now() + 60000).toISOString(), sig: 'a'.repeat(43) + '=' });
  return url;
}

test('only individual read-only Azure blob SAS links are accepted', () => {
  assert.equal(signedBlob(sample()), true);
  for (const [key, value] of Object.entries({ protocol: 'http:', username: 'x', password: 'x',
    port: '1234', hash: 'x', pathname: '/files', hostname: 'sample.blob.core.windows.net.example.org' })) {
    const url = sample();
    url[key] = value;
    assert.equal(signedBlob(url), false, key);
  }
  for (const key of ['sp', 'sr', 'sv', 'sig', 'se']) {
    const url = sample();
    url.searchParams.delete(key);
    assert.equal(signedBlob(url), false);
  }
  for (const [key, value] of Object.entries({ sp: 'rw', sr: 'c', sv: 'bad', sig: 'bad', se: '2000-01-01', comp: 'list', restype: 'container' })) {
    const url = sample();
    url.searchParams.set(key, value);
    assert.equal(signedBlob(url), false, key);
  }
  for (const key of ['sig', 'SP', 'se']) {
    const url = sample();
    url.searchParams.append(key, 'other');
    assert.equal(signedBlob(url), false);
  }
});

test('Azure downloads only connect to public IPv4 addresses', () => {
  for (const address of ['127.0.0.1', '10.7.8.9', '168.63.129.16', '169.254.169.254',
    '100.64.0.1', '192.168.0.1', '172.16.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', '224.0.0.1'])
    assert.equal(publicAddress(address), false, address);
  assert.equal(publicAddress('20.50.60.70'), true);
});
