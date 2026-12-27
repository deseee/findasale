/**
 * Photos with a public URL carry no embedded metadata. The picture data is copied unchanged; only the orientation and
 * the capture time of a JPEG survive. Files that cannot be cleaned here are cleaned by the image host while it stores
 * them. The fixtures are built byte by byte, so no image library is needed.
 */
import { cleanImageMetadata, prepareImageForPublicUpload, readExifFacts } from '../utils/imageMetadata';

const u16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255]);
const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const text = (s: string) => Buffer.from(s, 'latin1');
const entry = (tag: number, type: number, count: number, value: Buffer) => Buffer.concat([u16(tag), u16(type), u32(count), value]);

const DATE = '2026:05:04 10:20:30';
/** Exif block: orientation, camera model, a GPS directory and DateTimeOriginal. */
function exifBlock(orientation: number): Buffer {
  const ifd0 = 8, exifIfd = ifd0 + 2 + 4 * 12 + 4, gpsIfd = exifIfd + 2 + 12 + 4, data = gpsIfd + 2 + 12 + 4;
  return Buffer.concat([
    text('MM'), u16(42), u32(ifd0),
    u16(4),
    entry(0x0110, 2, 10, u32(data + 20)), // camera model
    entry(0x0112, 3, 1, Buffer.concat([u16(orientation), u16(0)])),
    entry(0x8769, 4, 1, u32(exifIfd)),
    entry(0x8825, 4, 1, u32(gpsIfd)),
    u32(0),
    u16(1), entry(0x9003, 2, 20, u32(data)), u32(0),
    u16(1), entry(0x001d, 2, 11, u32(data + 30)), u32(0),
    text(DATE + '\0'), text('CAMMODEL1\0'), text('GPSLOCDAT\0'),
  ]);
}
const segment = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16(body.length + 2), body]);
const SCAN = Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])]);
const TABLE = segment(0xdb, Buffer.alloc(65, 7));
const jpeg = (orientation: number) => Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  segment(0xe0, text('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')),
  segment(0xe1, Buffer.concat([text('Exif\0\0'), exifBlock(orientation)])),
  segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>GPSLOCDAT</x:xmpmeta>')),
  segment(0xe2, text('ICC_PROFILE\0\x01\x01profile')),
  segment(0xe2, text('MPF\0second picture index')),
  segment(0xed, text('Photoshop 3.0\0OWNERNAME')),
  segment(0xfe, text('a comment')),
  TABLE, SCAN, Buffer.from([0xff, 0xd9]),
  text('appended clip GPSLOCDAT'),
]);

describe('JPEG', () => {
  const cleaned = cleanImageMetadata(jpeg(6)) as Buffer;

  it('drops location, camera, owner, comment and anything appended after the picture', () => {
    const out = cleaned.toString('latin1');
    for (const gone of ['GPSLOCDAT', 'CAMMODEL1', 'OWNERNAME', 'xmpmeta', 'a comment', 'MPF', 'appended clip']) expect(out).not.toContain(gone);
  });

  it('keeps the picture data byte for byte, and the colour profile', () => {
    expect(cleaned.includes(Buffer.concat([TABLE, SCAN, Buffer.from([0xff, 0xd9])]))).toBe(true);
    expect(cleaned.toString('latin1')).toContain('ICC_PROFILE');
    expect(cleaned.toString('latin1')).toContain('JFIF');
  });

  it('keeps the orientation, so the photo still shows the right way up, and the capture time', () => {
    const tiff = cleaned.subarray(cleaned.indexOf('Exif\0\0', 0, 'latin1') + 6);
    expect(readExifFacts(tiff)).toEqual({ orientation: 6, dateTime: DATE });
  });

  it('is stable: cleaning twice changes nothing more', () => {
    expect((cleanImageMetadata(cleaned) as Buffer).equals(cleaned)).toBe(true);
  });
});

describe('PNG and WebP', () => {
  const chunk = (type: string, data: Buffer) => Buffer.concat([u32(data.length), text(type), data, u32(0)]);
  const png = (orientation: number) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)), chunk('tEXt', text('Author\0OWNERNAME')), chunk('eXIf', exifBlock(orientation)),
    chunk('IDAT', text('pixels')), chunk('IEND', Buffer.alloc(0)),
  ]);
  const riff = (type: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length, 0);
    return Buffer.concat([text(type), size, data, Buffer.alloc(data.length % 2)]);
  };
  const webp = (orientation: number) => {
    const body = Buffer.concat([
      text('WEBP'), riff('VP8X', Buffer.from([0x2c, 0, 0, 0, 1, 0, 0, 1, 0, 0])), riff('VP8 ', text('pixels!')),
      riff('EXIF', exifBlock(orientation)), riff('XMP ', text('GPSLOCDAT')),
    ]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length, 0);
    return Buffer.concat([text('RIFF'), size, body]);
  };

  it('PNG: metadata chunks go, the picture stays', () => {
    const out = cleanImageMetadata(png(1)) as Buffer;
    expect(out.equals(Buffer.concat([png(1).subarray(0, 8), chunk('IHDR', Buffer.alloc(13)), chunk('IDAT', text('pixels')), chunk('IEND', Buffer.alloc(0))]))).toBe(true);
  });

  it('WebP: metadata chunks and their flags go, the picture and the file size field stay right', () => {
    const out = cleanImageMetadata(webp(1)) as Buffer;
    expect(out.toString('latin1')).not.toContain('GPSLOCDAT');
    expect(out.toString('latin1')).not.toContain('EXIF');
    expect(out.toString('latin1')).toContain('pixels!');
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(out[20]).toBe(0x20); // only the colour-profile flag is left
  });

  it('a PNG or WebP that relies on an orientation flag is left to the image host, which turns the pixels', () => {
    for (const file of [png(6), webp(6)]) {
      expect(cleanImageMetadata(file)).toBeNull();
      expect(prepareImageForPublicUpload(file).uploadOptions).toEqual({ transformation: [{ flags: 'force_strip' }] });
    }
  });
});

describe('prepareImageForPublicUpload', () => {
  it('a clean file goes up without extra options', () => {
    const { buffer, uploadOptions } = prepareImageForPublicUpload(jpeg(1));
    expect(uploadOptions).toEqual({});
    expect(buffer.toString('latin1')).not.toContain('GPSLOCDAT');
  });

  it('HEIC and damaged files are cleaned by the image host; HEIC is stored as JPEG', () => {
    const heic = Buffer.concat([u32(24), text('ftypheic'), Buffer.alloc(12)]);
    expect(prepareImageForPublicUpload(heic).uploadOptions).toEqual({ transformation: [{ flags: 'force_strip' }], format: 'jpg' });
    const damaged = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x40, 0x00, 1, 2]);
    expect(prepareImageForPublicUpload(damaged)).toEqual({ buffer: damaged, uploadOptions: { transformation: [{ flags: 'force_strip' }] } });
  });

  it('a GIF goes up unchanged', () => {
    const gif = text('GIF89a...');
    expect(prepareImageForPublicUpload(gif)).toEqual({ buffer: gif, uploadOptions: {} });
  });
});

it('the upload controller and the photo mirror send the prepared file', () => {
  const read = (p: string) => require('fs').readFileSync(require('path').join(__dirname, p), 'utf8');
  for (const p of ['../controllers/uploadController.ts', '../services/scraper/saleDetailEnrichment.ts']) {
    expect(read(p)).toContain('stream.end(publicImage.buffer)');
    expect(read(p)).toContain('...publicImage.uploadOptions');
  }
});
