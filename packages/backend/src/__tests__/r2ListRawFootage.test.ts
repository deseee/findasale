/**
 * The raw-footage bucket also holds 100,000+ JSON blobs under two other prefixes. Listing the footage must not page through them:
 * the PC uploader hangs up after 20 seconds, and until 2026-12-27 every one of its pings ended that way.
 */
process.env.R2_ENDPOINT = 'https://r2.test';
process.env.R2_BUCKET = 'bucket';
process.env.R2_ACCESS_KEY_ID = 'id';
process.env.R2_SECRET_ACCESS_KEY = 'key';

const PAGE = 1000;
let keys: string[] = [];
let honourStartAfter = true;
let calls = 0;

jest.mock('@aws-sdk/client-s3', () => {
  class Command { constructor(public input: any) {} }
  return {
    S3Client: class {
      async send(cmd: any) {
        calls++;
        const { ContinuationToken, StartAfter } = cmd.input;
        let from = 0;
        if (ContinuationToken) from = Number(ContinuationToken);
        else if (StartAfter && honourStartAfter) { from = keys.findIndex((k) => k > StartAfter); if (from < 0) from = keys.length; }
        const page = keys.slice(from, from + PAGE);
        const more = from + PAGE < keys.length;
        return { Contents: page.map((Key) => ({ Key })), IsTruncated: more, NextContinuationToken: more ? String(from + PAGE) : undefined };
      }
    },
    ListObjectsV2Command: Command, GetObjectCommand: Command, DeleteObjectCommand: Command,
  };
});
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async (_c: any, cmd: any) => `https://r2.test/${cmd.input.Key}` }));

import { listRawFootage } from '../services/video/r2Client';

const blobs = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}c${String(i).padStart(6, '0')}/data.json`);
const footage = ['A001.mp4', 'aaa/clip.mp4', 'pots/clip.mov', 'shipping/A002.mp4', 'zebra.jpg'];

beforeEach(() => { calls = 0; honourStartAfter = true; keys = [...footage, ...blobs('organizer-blobs/', 30000), ...blobs('sale-blobs/', 90000)].sort(); });

test('finds every clip before, between and after the blobs without paging through them', async () => {
  const found = await listRawFootage();
  expect(found.map((o) => o.key).sort()).toEqual([...footage].sort());
  expect(calls).toBeLessThanOrEqual(4);
});

test('still finishes, with every clip, if the store ignores StartAfter', async () => {
  honourStartAfter = false;
  keys = [...footage, ...blobs('organizer-blobs/', 3000), ...blobs('sale-blobs/', 3000)].sort();
  const found = await listRawFootage();
  expect([...new Set(found.map((o) => o.key))].sort()).toEqual([...footage].sort());
  expect(calls).toBeLessThan(30);
});

test('more than one page of real clips is listed whole, once each', async () => {
  keys = [...Array.from({ length: 2500 }, (_, i) => `clip${String(i).padStart(5, '0')}.mp4`), ...blobs('sale-blobs/', 5000), 'zz.mp4'].sort();
  const found = await listRawFootage();
  expect(found).toHaveLength(2501);
  expect(new Set(found.map((o) => o.key)).size).toBe(2501);
});
