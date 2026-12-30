import { detectImageType, verifyImage, MAX_IMAGE_SIDE } from '../../../../modules/storage/image-verifier.js';

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 6;
  return b;
}
function gif(width: number, height: number): Buffer {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'ascii');
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}
function jpeg(width: number, height: number): Buffer {
  const app = Buffer.from([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof, Buffer.from([0xff, 0xd9])]);
}
function webp(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0);
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8);
  b.write('VP8X', 12);
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

describe('image-verifier (ALY-40 AC-04, AC-10)', () => {
  it.each([
    ['image/png', 'png', png(10, 20)],
    ['image/jpeg', 'jpg', jpeg(10, 20)],
    ['image/gif', 'gif', gif(10, 20)],
    ['image/webp', 'webp', webp(10, 20)],
  ])('detects %s and reads its dimensions', (mime, ext, bytes) => {
    expect(detectImageType(bytes)).toEqual({ mime, ext });
    expect(verifyImage(bytes)).toEqual({ mime, ext, width: 10, height: 20 });
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['html', Buffer.from('<html><script>alert(1)</script></html>')],
    ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['garbage', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    ['riff but not webp', Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt ')],
  ])('rejects %s as an invalid file type', (_n, bytes) => {
    expect(detectImageType(bytes)).toBeNull();
    expect(verifyImage(bytes)).toEqual({ rejected: 'invalid_file_type' });
  });

  it('rejects truncated bytes that keep a valid signature', () => {
    for (const bytes of [png(10, 20).subarray(0, 12), gif(10, 20).subarray(0, 7), jpeg(10, 20).subarray(0, 4)].map((b) => Buffer.from(b))) {
      expect(verifyImage(bytes)).toEqual({ rejected: expect.any(String) });
    }
  });

  it('rejects a polyglot whose type is not an image signature (html first)', () => {
    expect(verifyImage(Buffer.concat([Buffer.from('<html>'), png(10, 20)]))).toEqual({ rejected: 'invalid_file_type' });
  });

  it('a png header followed by html keeps the png type (only the header is trusted for dims)', () => {
    const bytes = Buffer.concat([png(10, 20), Buffer.from('<html></html>')]);
    expect(verifyImage(bytes)).toMatchObject({ mime: 'image/png', width: 10, height: 20 });
  });

  it.each([
    [0, 0],
    [MAX_IMAGE_SIDE + 1, 10],
    [16384, 16384],
    [100000, 100000],
  ])('rejects dimensions %ix%i', (w, h) => {
    expect(verifyImage(png(w, h))).toEqual({ rejected: 'invalid_dimensions' });
  });
});
