/**
 * The warm label browser starts with the server, never because a file was imported.
 *
 * CI run 52632701500: addressPin.test.ts imports routes/organizers, which imports labelComposerController, which used to
 * launch a real Chrome on import. Chrome's first messages came after that file was over, puppeteer then could not load
 * its `debug` module any more, and the rejections failed six tests of the next file (authEnumerationAndVerify).
 */
import fs from 'fs';
import path from 'path';

var mockLaunch: jest.Mock;
jest.mock('puppeteer', () => {
  mockLaunch = jest.fn();
  return { __esModule: true, default: { launch: (...a: unknown[]) => mockLaunch(...a) } };
});
jest.mock('../lib/prisma', () => ({ prisma: {} }));

const settle = () => new Promise((r) => setTimeout(r, 50));
const browser = () => ({ isConnected: () => true, on: jest.fn() });

type Controller = typeof import('../controllers/labelComposerController');
let controller: Controller;
beforeEach(async () => {
  jest.resetModules();
  await import('puppeteer'); // creates mockLaunch for this registry
  controller = await import('../controllers/labelComposerController');
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('importing the controller launches no browser', async () => {
  await settle();
  expect(mockLaunch).not.toHaveBeenCalled();
});

it('warming launches one browser and keeps it', async () => {
  mockLaunch.mockResolvedValue(browser());
  await Promise.all([controller.warmLabelBrowser(), controller.warmLabelBrowser()]);
  await controller.warmLabelBrowser();
  expect(mockLaunch).toHaveBeenCalledTimes(1);
});

it('a failed launch is reported, does not throw, and the next attempt launches again', async () => {
  mockLaunch.mockRejectedValueOnce(new Error('no chrome')).mockResolvedValue(browser());
  await expect(controller.warmLabelBrowser()).resolves.toBeUndefined();
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('warm-up failed'), 'no chrome');
  await controller.warmLabelBrowser();
  expect(mockLaunch).toHaveBeenCalledTimes(2);
});

it('the server warms it when it starts listening', () => {
  const index = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
  expect(index.slice(index.indexOf('httpServer.listen('))).toMatch(/warmLabelBrowser\(\)/);
});
