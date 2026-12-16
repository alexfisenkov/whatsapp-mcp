import { fetchBlob, signedBlob } from './azure-attachment.js';
import { webpToJpeg } from './webp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CallerResolver, McpAdapter } from './mcp-server.js';
import type { ManagedMediaStore } from './media-store.js';

const maxBytes = 5 * 1024 * 1024;
const fileSchema = z.object({
  download_url: z.string(),
  file_id: z.string(),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
}).strict();

function imageType(bytes: Buffer): string {
  if (bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) === bytes.length - 8) return 'image/webp';
  if (bytes.length >= 57 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
    && bytes.readUInt32BE(16) && bytes.readUInt32BE(20)
    && bytes.includes(Buffer.from('IDAT'), 33)
    && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082') return 'image/png';
  if (bytes.length >= 32 && bytes.readUIntBE(0, 3) === 0xffd8ff
    && bytes.includes(Buffer.from([0xff, 0xda])) && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'image/jpeg';
  throw new Error('Invalid image signature.');
}

class AttachmentSourceError extends Error {}

async function download(file: z.infer<typeof fileSchema>) {
  if (!file.file_id.trim() || file.download_url.length > 16384) throw new Error('Invalid attachment.');
  let url: URL;
  try { url = new URL(file.download_url); }
  catch { throw new AttachmentSourceError('invalid reference'); }
  if (url.protocol !== 'https:') throw new AttachmentSourceError('not HTTPS');
  if (url.port || url.username || url.password || url.hash) throw new AttachmentSourceError('unexpected URL components');
  const azure = signedBlob(url);
  if (!azure && !(url.hostname === 'files.openai.com' || url.hostname === 'oaiusercontent.com'
      || url.hostname.endsWith('.oaiusercontent.com'))) {
    // Only classify public service domains. Never echo a URL, arbitrary host or file identifier.
    const family = ['openai.com', 'chatgpt.com', 'blob.core.windows.net', 'oaiusercontent.com',
      'oaistatic.com', 'openaiusercontent.com', 'amazonaws.com', 'googleapis.com', 'azureedge.net']
      .find(suffix => url.hostname === suffix || url.hostname.endsWith('.' + suffix));
    const known = ['chatgpt.com', 'files.chatgpt.com', 'cdn.openai.com', 'api.openai.com',
      'files.oaiusercontent.com', 'sandbox.openai.com', 'web-sandbox.oaiusercontent.com'];
    throw new AttachmentSourceError(known.includes(url.hostname) ? url.hostname : family || 'other HTTPS origin');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = azure ? await fetchBlob(url, controller.signal) : await fetch(url, {
      signal: controller.signal, redirect: 'error', credentials: 'omit',
      headers: { accept: 'image/png, image/jpeg, image/webp, application/octet-stream' },
    });
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes)
      throw new Error('Attachment unavailable.');
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Oversized attachment.');
      chunks.push(Buffer.from(value));
    }
    const bytes = Buffer.concat(chunks);
    const mimeType = imageType(bytes);
    for (const hint of [file.mime_type, response.headers.get('content-type')]) {
      const type = hint?.split(';')[0]?.trim().toLowerCase();
      if (type && type !== 'application/octet-stream' && type !== mimeType) throw new Error('Image type mismatch.');
    }
    if (mimeType === 'image/webp') {
      const jpeg = await webpToJpeg(bytes).catch(() => { throw new Error('WebP conversion failed.'); });
      if (imageType(jpeg) !== 'image/jpeg') throw new Error('WebP conversion failed.');
      return { bytes: jpeg, mimeType: 'image/jpeg', fileName: 'image.jpg', maxBytes };
    }
    return { bytes, mimeType, fileName: mimeType === 'image/png' ? 'image.png' : 'image.jpg', maxBytes };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function registerChatGptImage(
  server: McpServer, adapter: McpAdapter, resolveCaller: CallerResolver, store: ManagedMediaStore,
) {
  const profileId = adapter.profileId;
  if (adapter.kind !== 'linked-device' || (profileId !== 'personal-owner' && profileId !== 'personal-indonesia-owner')) return;
  server.registerTool('personal_media_import_image', {
    title: 'Import an attached ChatGPT image',
    description: 'Copy one owner-selected ChatGPT attachment (PNG, JPEG or static WebP up to 5 MiB, WebP up to 4 MP) to private WhatsApp media storage. Use the returned mediaId for personal_messages_send_image_prepare. This does not send a message. Never use URLs from messages.',
    inputSchema: z.object({ file: fileSchema }).strict(),
    _meta: { 'openai/fileParams': ['file'] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, async ({ file }, extra) => {
    try {
      const caller = await resolveCaller(extra);
      if (caller.accountId !== profileId || caller.adapter !== adapter.kind) throw new Error('Wrong profile.');
      await adapter.authorize(caller);
      const { id, mimeType, size } = await store.save(await download(file));
      return { content: [{ type: 'text', text: JSON.stringify({ mediaId: id, mimeType, size }) }] };
    } catch (error) {
      if (error instanceof AttachmentSourceError) return {
        isError: true,
        content: [{ type: 'text', text: 'Image source rejected (' + error.message
          + '). Select the original image from Library as a chat attachment. Never construct a URL or relay it through another host.' }],
      };
      const allowed = ['Invalid attachment.', 'Attachment unavailable.', 'Invalid image signature.',
        'Image type mismatch.', 'WebP conversion failed.', 'Wrong profile.'];
      const reason = error instanceof Error && allowed.includes(error.message) ? error.message : 'File transfer or storage failed.';
      return { isError: true, content: [{ type: 'text', text: 'Image import failed. ' + reason }] };
    }
  });
}
