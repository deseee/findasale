import { composeEbayDescription, handednessFromTitle, isCalculatedShippingPolicy, putInventoryWithBoxFallback } from '../utils/ebayReviseFixes';

const reply = (status: number, text = '') => ({ ok: status < 300, status, clone: () => ({ text: async () => text }) });
const BOX = { packageWeightAndSize: { packageType: 'MAILING_BOX', dimensions: { length: 44 }, weight: { value: 23 } } };

describe('handednessFromTitle', () => {
  it.each([
    ['King Cobra Comp 5 Wood Fairway Club LH S-Flex', 'Left-Handed'],
    ['Right Handed Putter', 'Right-Handed'],
    ['Golf club set LH and RH', null],
    ['Vintage Lamp', null],
  ])('%s', (title, expected) => {
    expect(handednessFromTitle(title)).toBe(expected);
  });
});

const no = () => reply(400, '{"errorId":25101}');
const flat = async () => false;
const calculated = async () => true;
const boxes = (send: jest.Mock) => send.mock.calls.map((c) => c[0].packageWeightAndSize);

describe('putInventoryWithBoxFallback', () => {
  it('flat or free shipping: falls back to weight only', async () => {
    const send = jest.fn().mockResolvedValueOnce(no()).mockResolvedValueOnce(no()).mockResolvedValueOnce(reply(204));
    const out = await putInventoryWithBoxFallback(BOX, send, flat);
    expect(out).toMatchObject({ boxRefused: false, res: { status: 204 } });
    expect(boxes(send)[2]).toEqual({ weight: { value: 23 } });
  });
  it('calculated shipping: tries other box types and never drops the size', async () => {
    const send = jest.fn().mockResolvedValue(no());
    const out = await putInventoryWithBoxFallback(BOX, send, calculated);
    expect(out.boxRefused).toBe(true);
    expect(send.mock.calls.length).toBeGreaterThan(3);
    for (const box of boxes(send)) expect(box.dimensions).toEqual({ length: 44 });
  });
  it('calculated shipping: stops at the first box type eBay accepts', async () => {
    const send = jest.fn().mockResolvedValueOnce(no()).mockResolvedValueOnce(no()).mockResolvedValueOnce(reply(204));
    const out = await putInventoryWithBoxFallback(BOX, send, calculated);
    expect(out.boxRefused).toBe(false);
    expect(boxes(send)[2]).toMatchObject({ dimensions: { length: 44 }, packageType: 'PARCEL_OR_PADDED_ENVELOPE' });
  });
  it('sends once when eBay accepts, or fails for another reason', async () => {
    for (const r of [reply(204), reply(400, '{"errorId":25002}')]) {
      const send = jest.fn().mockResolvedValue(r);
      await putInventoryWithBoxFallback(BOX, send, calculated);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});

describe('isCalculatedShippingPolicy', () => {
  const policy = (...types: string[]) => async () => ({ ok: true, json: async () => ({ shippingOptions: types.map((costType) => ({ costType })) }) });
  it('is false only when every option is flat rate', async () => {
    expect(await isCalculatedShippingPolicy(policy('FLAT_RATE'))).toBe(false);
    expect(await isCalculatedShippingPolicy(policy('FLAT_RATE', 'CALCULATED'))).toBe(true);
    expect(await isCalculatedShippingPolicy(async () => ({ ok: false, json: async () => ({}) }))).toBe(true);
  });
});

describe('composeEbayDescription', () => {
  const template = '<div>{{DESCRIPTION}}</div><p>Shipping: several carriers</p><p>Warranty: 30 days</p>';
  it('keeps the shipping and warranty lines around the new text', () => {
    expect(composeEbayDescription(template, 'Left-handed club.')).toBe(
      '<div>Left-handed club.</div><p>Shipping: several carriers</p><p>Warranty: 30 days</p>'
    );
  });
  it('keeps a template with no placeholder', () => {
    expect(composeEbayDescription('<p>Warranty</p>', 'Text')).toBe('Text\n\n<p>Warranty</p>');
  });
});
