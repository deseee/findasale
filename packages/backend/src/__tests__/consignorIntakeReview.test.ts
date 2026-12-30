/**
 * controllers/consignorIntakeController.ts: approve and decline claim a PENDING request inside the transaction, so a request
 * is reviewed once; and the public form's length limits.
 */
export {};

var mockTx: any = {
  consignorIntakeRequest: { updateMany: jest.fn(), update: jest.fn(), create: jest.fn() },
  consignorIntakeAppointment: { update: jest.fn(), create: jest.fn() },
};
var mockPrisma: any = {
  consignorIntakeRequest: { findFirst: jest.fn() },
  consignor: { findUnique: jest.fn() },
  workspaceSettings: { findUnique: jest.fn() },
  organizerWorkspace: { findUnique: jest.fn() },
  $transaction: jest.fn(),
};
var mockCreateCore: any = jest.fn();
var mockInvite: any = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../controllers/consignorController', () => {
  class ConsignorValidationError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.status = status;
    }
  }
  return {
    ConsignorValidationError,
    createConsignorCore: (...a: any[]) => mockCreateCore(...a),
    getOrganizerWorkspace: async () => ({ organizer: { id: 'org1', subscriptionTier: 'TEAMS' }, workspace: { id: 'ws1' } }),
    toOrganizerConsignorView: (row: any) => row,
  };
});
jest.mock('../services/consignorInviteService', () => ({ sendWelcomeInviteNonBlocking: (...a: any[]) => mockInvite(...a) }));
jest.mock('../services/consignorEmailService', () => ({ sendConsignorIntakeRequestNotice: jest.fn() }));

import express from 'express';
import type { AddressInfo } from 'net';
import { consignorIntakeSubmitLimiter } from '../middleware/rateLimiter';
import { approveIntakeRequest, declineIntakeRequest, submitIntakeRequest } from '../controllers/consignorIntakeController';

function makeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b: any) => {
    res.body = b;
    return res;
  };
  return res;
}
const call = async (handler: any, body: any = {}, params: any = { id: 'r1' }) => {
  const res = makeRes();
  await handler({ user: { id: 'u1' }, params, query: {}, body }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.consignorIntakeRequest.findFirst.mockResolvedValue({ id: 'r1', status: 'PENDING', name: 'Alex', email: 'alex@example.com', phone: null, appointment: { id: 'a1' } });
  mockPrisma.consignor.findUnique.mockResolvedValue({ id: 'c1' });
  mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockTx));
  mockTx.consignorIntakeRequest.updateMany.mockResolvedValue({ count: 1 });
  mockTx.consignorIntakeRequest.create.mockResolvedValue({ id: 'r1' });
  mockTx.consignorIntakeAppointment.update.mockResolvedValue({ id: 'a1' });
  mockCreateCore.mockResolvedValue({ id: 'c1' });
  mockInvite.mockResolvedValue({ sent: true });
});

describe('approve and decline', () => {
  it('approve claims the PENDING request before the consignor is created, then links it', async () => {
    const res = await call(approveIntakeRequest, { commissionRate: 50 });
    expect(res.statusCode).toBe(200);
    expect(mockTx.consignorIntakeRequest.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'r1', status: 'PENDING' }, data: { status: 'APPROVED', reviewedByUserId: 'u1' } });
    expect(mockTx.consignorIntakeRequest.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mockCreateCore.mock.invocationCallOrder[0]);
    expect(mockTx.consignorIntakeRequest.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { resultingConsignorId: 'c1' } });
  });

  it('approve is a 409 when the request was reviewed in the meantime: no consignor, no invite', async () => {
    mockTx.consignorIntakeRequest.updateMany.mockResolvedValue({ count: 0 });
    const res = await call(approveIntakeRequest, { commissionRate: 50 });
    expect(res.statusCode).toBe(409);
    expect(mockCreateCore).not.toHaveBeenCalled();
    expect(mockTx.consignorIntakeAppointment.update).not.toHaveBeenCalled();
    expect(mockInvite).not.toHaveBeenCalled();
  });

  it('decline claims the PENDING request, and is a 409 that leaves the appointment alone when nothing changed', async () => {
    expect((await call(declineIntakeRequest, { reason: ' full ' })).statusCode).toBe(200);
    expect(mockTx.consignorIntakeRequest.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'r1', status: 'PENDING' }, data: { status: 'DECLINED', declineReason: 'full' } });
    expect(mockTx.consignorIntakeAppointment.update).toHaveBeenCalledTimes(1);

    mockTx.consignorIntakeRequest.updateMany.mockResolvedValue({ count: 0 });
    expect((await call(declineIntakeRequest)).statusCode).toBe(409);
    expect(mockTx.consignorIntakeAppointment.update).toHaveBeenCalledTimes(1);
  });
});

describe('public form limits', () => {
  const submit = (over: any) => call(submitIntakeRequest, { name: 'Alex', email: 'alex@example.com', ...over }, { token: 't' });
  beforeEach(() => {
    mockPrisma.workspaceSettings.findUnique.mockResolvedValue({ workspaceId: 'ws1', intakeLinkEnabled: true });
    mockPrisma.organizerWorkspace.findUnique.mockResolvedValue(null);
  });

  it.each([
    ['name', 120],
    ['email', 254],
    ['phone', 40],
    ['message', 2000],
  ])('%s: %i characters is accepted, one more is a 400', async (field, max) => {
    expect((await submit({ [field]: 'x'.repeat(max) })).statusCode).toBe(201);
    const res = await submit({ [field]: 'x'.repeat(max + 1) });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe(`${field} must be ${max} characters or fewer`);
    expect(mockTx.consignorIntakeRequest.create).toHaveBeenCalledTimes(1);
  });
});

it('says in `error`, which the form reads, that too many requests were sent', async () => {
  const server = express().post('/', consignorIntakeSubmitLimiter, (_req, res) => { res.json({}); }).listen(0);
  const post = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: 'POST' });
  for (let i = 0; i < 5; i++) expect((await post()).status).toBe(200);
  const refused = await post();
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: expect.stringContaining('wait an hour') });
  server.close();
});
