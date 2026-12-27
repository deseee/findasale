/** The shared proxy secret goes to our own /api/proxy/ebth route and to no other address. */
jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/pricingEngine/circuit-breaker', () => ({
  recordAdapterFailure: jest.fn(), resetFailureCounter: jest.fn(), checkQuota: jest.fn(), recordApiUsage: jest.fn(),
}));

import { ebthProxyHeaders } from '../services/pricingEngine/adapters/ebth';

describe('ebthProxyHeaders', () => {
  it('sends the secret to our own proxy route', () => {
    expect(ebthProxyHeaders('https://app.example.com/api/proxy/ebth', 'test-value')['x-proxy-secret']).toBe('test-value');
    expect(ebthProxyHeaders('https://app.example.com/api/proxy/ebth/', 'test-value')['x-proxy-secret']).toBe('test-value');
  });

  it('sends it nowhere else', () => {
    for (const url of ['https://worker.example.com', 'http://app.example.com/api/proxy/ebth', 'https://app.example.com/other', 'not a url']) {
      expect(ebthProxyHeaders(url, 'test-value')).not.toHaveProperty('x-proxy-secret');
    }
    expect(ebthProxyHeaders('https://app.example.com/api/proxy/ebth', '')).not.toHaveProperty('x-proxy-secret');
  });
});
