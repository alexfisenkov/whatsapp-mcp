import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerChatGptImage } from '../dist/chatgpt-image.js';

test('ChatGPT image uses the fileParams contract and isolates profile, host, bytes and errors', async t => {
  const caller = { adapter: 'linked-device', accountId: 'personal-indonesia-owner', callerId: 'owner' };
  const server = new McpServer({ name: 'test', version: '1' });
  const saved = [];
  let authorized = false;
  registerChatGptImage(server, { kind: caller.adapter, profileId: caller.accountId, authorize() { if (!authorized) throw Error('Denied'); } },
    () => caller, { save(data) { saved.push(data); return { id: 'example', mimeType: data.mimeType, size: data.bytes.length }; } });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  const [tool] = (await client.listTools()).tools;
  assert.deepEqual(tool._meta['openai/fileParams'], ['file']);
  const schema = tool.inputSchema.properties.file;
  assert.deepEqual(schema.required, ['download_url', 'file_id']);
  assert.deepEqual(Object.keys(schema.properties), ['download_url', 'file_id', 'mime_type', 'file_name']);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  let respond = () => new Response(png, { headers: { 'content-type': 'image/png' } });
  const network = t.mock.method(globalThis, 'fetch', () => respond());
  const file = { file_id: 'id', download_url: 'https://files.oaiusercontent.com/example?sig=private' };
  const call = (changes = {}) => client.callTool({ name: tool.name, arguments: { file: { ...file, ...changes } } });
  async function rejected(changes) {
    const result = await call(changes);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /sig=private/);
    assert.equal(saved.length, 0);
  }
  await rejected();
  authorized = true;
  caller.accountId = 'personal-owner';
  await rejected();
  caller.accountId = 'other';
  await rejected();
  caller.accountId = 'personal-indonesia-owner';
  for (const host of ['http://files.openai.com', 'https://127.0.0.1', 'https://x.oaiusercontent.com.bad.test',
    'https://user@files.openai.com', 'https://files.openai.com:444']) await rejected({ download_url: host });
  assert.equal(network.mock.callCount(), 0);
  await rejected({ mime_type: 'image/jpeg' });
  assert.equal(network.mock.calls[0].arguments[1].redirect, 'error');
  respond = () => new Response('not an image');
  await rejected();
  respond = () => new Response(Buffer.alloc(5242881));
  await rejected();
  respond = () => new Response(null, { status: 302 });
  await rejected();
  respond = () => { throw Error(file.download_url); };
  await rejected();
  respond = () => new Response(png);
  const result = await call();
  assert.deepEqual(JSON.parse(result.content[0].text), { mediaId: 'example', mimeType: 'image/png', size: png.length });
  assert.deepEqual(saved[0].bytes, png);
  const webp = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoEAAQAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=', 'base64');
  respond = () => new Response(webp, { headers: { 'content-type': 'image/webp' } });
  const imported = await call({ mime_type: 'image/webp' });
  const python = process.platform === 'linux' ? '/usr/bin/python3' : 'python3';
  if (spawnSync(python, ['-I', '-c', "from PIL import features; assert features.check('webp')"]).status === 0) {
    assert.equal(saved[1]?.mimeType, 'image/jpeg');
    assert.equal(saved[1].bytes.readUIntBE(0, 3), 0xffd8ff);
    assert.equal(saved[1].bytes.readUInt16BE(saved[1].bytes.length - 2), 0xffd9);
  } else {
    assert.equal(imported.isError, true);
  }
  webp.fill(0, 12);
  assert.equal((await call()).isError, true);
});

test('source failures classify the provider without disclosing arbitrary hosts or signed links', async t => {
  let handler;
  registerChatGptImage({ registerTool(_name, _options, call) { handler = call; } },
    { kind: 'linked-device', profileId: 'personal-indonesia-owner', authorize() {} }, () => ({ adapter: 'linked-device', accountId: 'personal-indonesia-owner' }), {});
  const net = t.mock.method(globalThis, 'fetch', () => { throw Error(); });
  for (const [url, kind] of [['https://private.example.org', 'other HTTPS origin'],
    ['sandbox:/begin', 'not HTTPS'], ['https://files.openai.com:8443', 'unexpected URL components'],
    ['https://private.blob.core.windows.net', 'blob.core.windows.net'], ['bad', 'invalid reference']]) {
    const reply = await handler({ file: { file_id: 'secret', download_url: url + '/secret?sig=secret' } }, {});
    assert.equal(reply.isError, true);
    assert.ok(reply.content[0].text.includes('(' + kind + ')'));
    assert.doesNotMatch(reply.content[0].text, /secret|private|sig=/);
  }
  assert.equal(net.mock.callCount(), 0);
});
