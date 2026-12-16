import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../dist/mcp-server.js';
import { MutationCoordinator } from '../dist/mutations.js';

for (const profileId of ['personal-indonesia-owner', 'personal-owner', undefined]) {
  test(`owner send instructions are scoped to Indonesia messages: ${profileId}`, async (t) => {
    const caller = { callerId: 'owner', accountId: 'test', adapter: 'linked-device' };
    const records = [];
    const mutationCoordinator = new MutationCoordinator({
      store: { async insertPrepared(record) { records.push(record); } },
      releaseRevision: 'test',
    });
    let writes = 0;
    const adapter = {
      profileId,
      kind: caller.adapter,
      definitions: ['personal.messages.send_text', 'personal.messages.send_image',
        'personal.messages.edit', 'personal.status.send_image'].map(id => ({
        id, title: id, description: id, kind: 'guarded-mutation',
        inputSchema: z.object({ chatId: z.string() }),
      })),
      async authorize() {},
      async execute() { writes++; },
    };
    const server = createMcpServer(adapter, () => caller, { mutationCoordinator, mediaStore: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'owner-send', version: '1' });
    t.after(async () => { await client.close(); await server.close(); });
    await server.connect(st);
    await client.connect(ct);
    const { tools } = await client.listTools();
    assert.equal(tools.some(tool => tool.name === 'personal_media_import_image'), Boolean(profileId));
    for (const tool of tools.filter(tool => tool.name.endsWith('_prepare'))) {
      const scoped = profileId === 'personal-indonesia-owner' && tool.name.startsWith('personal_messages_send_');
      const reply = await client.callTool({ name: tool.name, arguments: { chatId: 'test' } });
      const prepared = JSON.parse(reply.content[0].text);
      assert.equal(prepared.executed, false);
      assert.equal(tool.description.includes('without asking again'), scoped);
      assert.equal(prepared.note.includes('without asking again'), scoped);
    }
    assert.equal(records.length, 4);
    assert.equal(writes, 0);
  });
}
