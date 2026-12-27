/**
 * An upload that can't be read answers 400 (413 when a file is too large) and never reaches the global error handler.
 * Uses the real multer on a request-shaped stream; no server and no network.
 */
import { Readable } from 'stream';
import multer from 'multer';
import { UPLOAD_FIELD_LIMITS, UploadTypeError, uploadErrorHandler, uploadErrorResponse } from '../middleware/uploadErrors';

const BOUNDARY = 'xBOUNDARYx';
const part = (name: string, content: string, filename?: string, type = 'image/png') =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"\r\nContent-Type: ${type}` : ''}\r\n\r\n${content}\r\n`;
const END = `--${BOUNDARY}--\r\n`;

function post(body: string, headers: Record<string, string> = {}): any {
  const req: any = Readable.from([Buffer.from(body)]);
  req.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'content-length': String(body.length), 'transfer-encoding': 'chunked', ...headers };
  req.method = 'POST';
  return req;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20, ...UPLOAD_FIELD_LIMITS },
  fileFilter: (_req, file, cb) => (file.mimetype === 'image/png' ? cb(null, true) : cb(new UploadTypeError('Only PNG here.'))),
});

/** Runs the upload, then the error handler the way index.ts mounts it. */
function run(req: any): Promise<{ status?: number; message?: string; passedOn?: unknown; file?: any }> {
  return new Promise((resolve) => {
    const res: any = { headersSent: false };
    res.status = (status: number) => ({ json: (body: { message: string }) => resolve({ status, message: body.message }) });
    upload.single('photo')(req, res, (err?: unknown) => {
      if (!err) resolve({ file: req.file });
      else uploadErrorHandler(err, req, res, (passedOn?: unknown) => resolve({ passedOn }));
    });
  });
}

describe('file uploads', () => {
  it('accepts a normal upload', async () => {
    const out = await run(post(part('title', 'Lamp') + part('photo', 'tiny', 'a.png') + END));
    expect(out.file.buffer.toString()).toBe('tiny');
  });

  it.each([
    ['a body cut short', post(part('photo', 'tiny', 'a.png').slice(0, -10))],
    ['no boundary', post('x', { 'content-type': 'multipart/form-data' })],
    ['an unexpected field', post(part('other', 'tiny', 'a.png') + END)],
    ['a file of another kind', post(part('photo', 'tiny', 'a.txt', 'text/plain') + END)],
    ['a field name nested too deep', post(part('a[b][c][d][e]', '1') + END)],
    ['a huge array index in a field name', post(part('a[999999]', '1') + END)],
  ])('answers 400 for %s', async (_label, req) => {
    const out = await run(req);
    expect(out.status).toBe(400);
    expect(out.message).toBeTruthy();
  });

  it('answers 413 for a file that is too large', async () => {
    expect((await run(post(part('photo', 'x'.repeat(50), 'a.png') + END))).status).toBe(413);
  });

  it('leaves every other error to the global handler', () => {
    const next = jest.fn();
    const err = new Error('database is down');
    uploadErrorHandler(err, post(END), {} as any, next);
    expect(next).toHaveBeenCalledWith(err);
    // The same words from something that isn't an upload are not an upload error.
    expect(uploadErrorResponse(new Error('Unexpected end of form'), { headers: { 'content-type': 'application/json' } } as any)).toBeNull();
  });
});
