/** Every source is read with certificate checks on: no backend file switches them off, and a bad certificate stops the run with a clear line. */
import fs from 'fs';
import path from 'path';

const mockGet = jest.fn();
const mockSave = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockGet(...a) } }));
jest.mock('../rateLimiter', () => ({ defaultRateLimiter: { waitBeforeRequest: async () => undefined } }));
jest.mock('../index', () => ({ getOrCreateScrapedOrganizer: (...a: any[]) => mockSave(...a) }));
jest.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { runMissouriLicensingScraper } from '../sources/missouriLicensingScraper';

const SRC = path.join(__dirname, '..', '..', '..');
const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sourceFiles(path.join(dir, e.name));
    return e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [];
  });

it('no backend file switches certificate checks off', () => {
  const off = /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/;
  expect(sourceFiles(SRC).filter((f) => off.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f))).toEqual([]);
});

it('the Missouri reader uses the default checks and stops, naming the reason, when the certificate cannot be verified', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockGet.mockRejectedValue(Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }));
  await expect(runMissouriLicensingScraper()).rejects.toThrow('unable to verify');
  expect(mockGet.mock.calls[0][1].httpsAgent).toBeUndefined();
  expect(String(error.mock.calls[0][0])).toContain('could not be verified (UNABLE_TO_VERIFY_LEAF_SIGNATURE)');
  expect(mockSave).not.toHaveBeenCalled();
});
