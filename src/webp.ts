import { execFile } from 'node:child_process';

// The service host supplies Python 3 with Pillow/libwebp. Pass only bytes, never a URL or path.
const convert = `
import io, sys, resource
resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
if sys.platform == 'linux':
    resource.setrlimit(resource.RLIMIT_AS, (144 << 20, 144 << 20))
from PIL import Image
Image.MAX_IMAGE_PIXELS = 4000000
with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=['WEBP']) as im:
    if im.width * im.height > 4000000 or im.n_frames != 1:
        raise ValueError()
    rgb = Image.new('RGB', im.size, 'white')
    rgb.paste(im, mask=im.getchannel('A') if 'A' in im.getbands() else None)
    for quality in (94, 84, 72):
        output = io.BytesIO()
        rgb.save(output, 'JPEG', quality=quality)
        if output.tell() <= 5 * 1024 * 1024:
            sys.stdout.buffer.write(output.getvalue())
            break
`;

let pending = 0;
let tail = Promise.resolve();
export async function webpToJpeg(bytes: Buffer): Promise<Buffer> {
  if (pending >= 3) throw new Error('Converter busy.');
  pending++;
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const child = execFile('python3', ['-I', '-c', convert], {
        env: { PATH: process.platform === 'linux' ? '/usr/bin:/bin' : process.env.PATH },
        encoding: 'buffer', timeout: 8000, maxBuffer: 5 * 1024 * 1024, killSignal: 'SIGKILL',
      }, (error, output) => error ? reject(new Error('Conversion failed.')) : resolve(output));
      child.stdin!.on('error', () => { /* exit callback reports failure */ });
      child.stdin!.end(bytes);
    });
  } finally {
    pending--;
    release();
  }
}
