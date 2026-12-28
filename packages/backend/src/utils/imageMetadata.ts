/**
 * Photos we publish carry no embedded metadata: no location, no camera or owner details, no embedded extras.
 *
 * JPEG, PNG and WebP are cleaned here by copying the container without its metadata blocks, so the picture data itself
 * is untouched (no re-encoding, no quality loss). Two facts survive in a JPEG because the app needs them: the
 * orientation flag, so the photo still shows the right way up, and the capture time, which the batch upload uses to
 * group photos taken seconds apart (services/cloudAIService.ts clusterPhotos). Colour profiles are kept.
 *
 * Anything we cannot clean here (HEIC, a damaged file, a PNG or WebP that relies on an orientation flag) is cleaned by
 * the image host while it stores the upload; see prepareImageForPublicUpload.
 */

type ExifFacts = { orientation?: number; dateTime?: string };

/** Orientation (1-8) and capture time from a TIFF block, the body of an Exif segment. Unreadable = nothing. */
export function readExifFacts(tiff: Buffer): ExifFacts {
  const facts: ExifFacts = {};
  try {
    const order = tiff.toString('latin1', 0, 2);
    if (order !== 'MM' && order !== 'II') return facts;
    const u16 = (o: number) => (order === 'MM' ? tiff.readUInt16BE(o) : tiff.readUInt16LE(o));
    const u32 = (o: number) => (order === 'MM' ? tiff.readUInt32BE(o) : tiff.readUInt32LE(o));
    const ascii = (entry: number) => {
      const text = tiff.toString('latin1', u32(entry + 8), u32(entry + 8) + 19);
      return /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? text : undefined;
    };
    const entries = (ifd: number) => Array.from({ length: u16(ifd) }, (_v, i) => ifd + 2 + i * 12);

    let exifIfd = 0;
    for (const entry of entries(u32(4))) {
      const tag = u16(entry);
      if (tag === 0x0112) {
        const orientation = u16(entry + 8);
        if (orientation >= 1 && orientation <= 8) facts.orientation = orientation;
      } else if (tag === 0x0132) {
        facts.dateTime = ascii(entry);
      } else if (tag === 0x8769) {
        exifIfd = u32(entry + 8);
      }
    }
    if (exifIfd) {
      for (const entry of entries(exifIfd)) {
        if (u16(entry) === 0x9003) facts.dateTime = ascii(entry) ?? facts.dateTime; // DateTimeOriginal
      }
    }
  } catch {
    // Truncated or malformed block: keep whatever was read before the bad offset.
  }
  return facts;
}

/** An Exif APP1 segment holding only the given facts, or null when there is nothing to carry over. */
function buildExifSegment({ orientation, dateTime }: ExifFacts): Buffer | null {
  const count = (orientation && orientation !== 1 ? 1 : 0) + (dateTime ? 1 : 0);
  if (count === 0) return null;
  const dataOffset = 8 + 2 + count * 12 + 4;
  const tiff = Buffer.alloc(dataOffset + (dateTime ? 20 : 0));
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(count, 8);
  let entry = 10;
  if (orientation && orientation !== 1) {
    tiff.writeUInt16BE(0x0112, entry);
    tiff.writeUInt16BE(3, entry + 2); // SHORT
    tiff.writeUInt32BE(1, entry + 4);
    tiff.writeUInt16BE(orientation, entry + 8);
    entry += 12;
  }
  if (dateTime) {
    tiff.writeUInt16BE(0x0132, entry);
    tiff.writeUInt16BE(2, entry + 2); // ASCII, 19 characters and the terminating zero
    tiff.writeUInt32BE(20, entry + 4);
    tiff.writeUInt32BE(dataOffset, entry + 8);
    tiff.write(dateTime, dataOffset, 'latin1');
  }
  const head = Buffer.alloc(10);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(2 + 6 + tiff.length, 2);
  head.write('Exif\0\0', 4, 'latin1');
  return Buffer.concat([head, tiff]);
}

/** Whether a TIFF block (the body of an Exif segment) has a GPS section with a latitude in it. */
function tiffHasLocation(tiff: Buffer): boolean {
  try {
    const order = tiff.toString('latin1', 0, 2);
    if (order !== 'MM' && order !== 'II') return false;
    const u16 = (o: number) => (order === 'MM' ? tiff.readUInt16BE(o) : tiff.readUInt16LE(o));
    const u32 = (o: number) => (order === 'MM' ? tiff.readUInt32BE(o) : tiff.readUInt32LE(o));
    const find = (ifd: number, tag: number) => Array.from({ length: u16(ifd) }, (_v, i) => ifd + 2 + i * 12).find((entry) => u16(entry) === tag);
    const gps = find(u32(4), 0x8825);
    return gps !== undefined && find(u32(gps + 8), 0x0002) !== undefined;
  } catch {
    return false;
  }
}

/** Whether an image file (any format, or the start of a JPEG) says where it was taken, in its Exif or XMP data. */
export function hasEmbeddedLocation(file: Buffer): boolean {
  // The TIFF block follows this many bytes after the marker: JPEG and HEIC, PNG, WebP (chunk length in between).
  for (const [marker, skip] of [['Exif\0\0', 6], ['eXIf', 4], ['EXIF', 8]] as const) {
    for (let at = file.indexOf(marker, 0, 'latin1'); at !== -1; at = file.indexOf(marker, at + 1, 'latin1')) {
      if (tiffHasLocation(file.subarray(at + skip))) return true;
    }
  }
  return file.includes('GPSLatitude', 0, 'latin1');
}

const startsWithText = (buffer: Buffer, offset: number, text: string) =>
  buffer.toString('latin1', offset, offset + text.length) === text;

function cleanJpeg(input: Buffer): Buffer | null {
  const kept: Buffer[] = [];
  let facts: ExifFacts | null = null;
  let sawPicture = false;
  let pos = 2;

  while (pos < input.length) {
    if (input[pos] !== 0xff) return null;
    while (input[pos + 1] === 0xff) pos += 1; // fill bytes
    if (pos + 1 >= input.length) return null;
    const marker = input[pos + 1];

    if (marker === 0xd9) {
      kept.push(input.subarray(pos, pos + 2)); // end of the picture: anything appended after it is dropped
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(input.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    if (pos + 4 > input.length) return null;
    const length = input.readUInt16BE(pos + 2);
    let end = pos + 2 + length;
    if (length < 2 || end > input.length) return null;

    if (marker === 0xda) {
      // Start of scan: the compressed data runs up to the next real marker.
      sawPicture = true;
      for (;;) {
        const next = input.indexOf(0xff, end);
        if (next === -1 || next + 1 >= input.length) {
          end = input.length;
          break;
        }
        const code = input[next + 1];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) end = next + 2;
        else if (code === 0xff) end = next + 1;
        else {
          end = next;
          break;
        }
      }
      kept.push(input.subarray(pos, end));
      pos = end;
      continue;
    }

    const body = pos + 4;
    const isMetadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    const isNeeded =
      (marker === 0xe0 && startsWithText(input, body, 'JFIF\0')) ||
      (marker === 0xe2 && startsWithText(input, body, 'ICC_PROFILE\0')) ||
      (marker === 0xee && startsWithText(input, body, 'Adobe'));
    if (!isMetadata || isNeeded) {
      kept.push(input.subarray(pos, end));
    } else if (marker === 0xe1 && !facts && startsWithText(input, body, 'Exif\0\0')) {
      facts = readExifFacts(input.subarray(body + 6, end));
    }
    pos = end;
  }

  if (!sawPicture) return null;
  const exif = facts ? buildExifSegment(facts) : null;
  return Buffer.concat([input.subarray(0, 2), ...(exif ? [exif] : []), ...kept]);
}

const PNG_METADATA_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'tIME']);

function cleanPng(input: Buffer): Buffer | null {
  const kept: Buffer[] = [input.subarray(0, 8)];
  let pos = 8;
  while (pos + 12 <= input.length) {
    const length = input.readUInt32BE(pos);
    const type = input.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + length;
    if (end > input.length) return null;
    if (type === 'eXIf') {
      if ((readExifFacts(input.subarray(pos + 8, end - 4)).orientation ?? 1) !== 1) return null;
    } else if (!PNG_METADATA_CHUNKS.has(type)) {
      kept.push(input.subarray(pos, end));
    }
    if (type === 'IEND') return Buffer.concat(kept);
    pos = end;
  }
  return null;
}

function cleanWebp(input: Buffer): Buffer | null {
  const riffEnd = 8 + input.readUInt32LE(4);
  if (riffEnd > input.length) return null;
  const kept: Buffer[] = [];
  let pos = 12;
  while (pos + 8 <= riffEnd) {
    const type = input.toString('latin1', pos, pos + 4);
    const length = input.readUInt32LE(pos + 4);
    const dataEnd = pos + 8 + length;
    if (dataEnd > riffEnd) return null;
    const end = Math.min(dataEnd + (length % 2), riffEnd);
    if (type === 'EXIF') {
      const block = input.subarray(pos + 8, dataEnd);
      const tiff = startsWithText(block, 0, 'Exif\0\0') ? block.subarray(6) : block;
      if ((readExifFacts(tiff).orientation ?? 1) !== 1) return null;
    } else if (type === 'VP8X') {
      const chunk = Buffer.from(input.subarray(pos, end));
      if (chunk.length > 8) chunk[8] &= ~0x0c; // the "has Exif" and "has XMP" flags
      kept.push(chunk);
    } else if (type !== 'XMP ') {
      kept.push(input.subarray(pos, end));
    }
    pos = end;
  }
  if (kept.length === 0) return null;
  const body = Buffer.concat(kept);
  const head = Buffer.from(input.subarray(0, 12));
  head.writeUInt32LE(4 + body.length, 4);
  return Buffer.concat([head, body]);
}

/** The same picture without its metadata, or null when this file cannot be cleaned here. */
export function cleanImageMetadata(input: Buffer): Buffer | null {
  try {
    if (input.length >= 4 && input[0] === 0xff && input[1] === 0xd8) return cleanJpeg(input);
    if (input.length >= 8 && input.readUInt32BE(0) === 0x89504e47) return cleanPng(input);
    if (input.length >= 12 && startsWithText(input, 0, 'RIFF') && startsWithText(input, 8, 'WEBP')) return cleanWebp(input);
  } catch {
    // Unexpected structure: let the image host clean it.
  }
  return null;
}

/** Cloudinary upload options that clean the stored file itself, not only the resized versions. */
type HostCleanup = { transformation?: Array<{ flags: string }>; format?: 'jpg' };

/**
 * What to send to the image host for a photo that will have a public URL. Files we can clean go up cleaned. For the
 * rest, the host is told to store a version without metadata: it applies the orientation to the pixels first, and HEIC
 * is stored as JPEG. GIFs are not camera files and go up unchanged.
 */
export function prepareImageForPublicUpload(input: Buffer): { buffer: Buffer; uploadOptions: HostCleanup } {
  if (startsWithText(input, 0, 'GIF8')) return { buffer: input, uploadOptions: {} };
  const cleaned = cleanImageMetadata(input);
  if (cleaned) return { buffer: cleaned, uploadOptions: {} };
  const isHeif = startsWithText(input, 4, 'ftyp');
  return {
    buffer: input,
    uploadOptions: { transformation: [{ flags: 'force_strip' }], ...(isHeif ? { format: 'jpg' as const } : {}) },
  };
}
