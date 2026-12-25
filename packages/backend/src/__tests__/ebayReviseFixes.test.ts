import { handednessFromTitle, putInventoryWithBoxFallback } from '../utils/ebayReviseFixes';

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

describe('putInventoryWithBoxFallback', () => {
  it('drops the box type, then the dimensions, only while eBay answers 25101', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce(reply(400, '{"errorId":25101}'))
      .mockResolvedValueOnce(reply(400, '{"errorId":25101}'))
      .mockResolvedValueOnce(reply(204));
    const res = await putInventoryWithBoxFallback(BOX, send);
    expect(res.status).toBe(204);
    expect(send.mock.calls[1][0].packageWeightAndSize).toEqual({ dimensions: { length: 44 }, weight: { value: 23 } });
    expect(send.mock.calls[2][0].packageWeightAndSize).toEqual({ weight: { value: 23 } });
  });
  it('sends once when eBay accepts, or fails for another reason', async () => {
    for (const r of [reply(204), reply(400, '{"errorId":25002}')]) {
      const send = jest.fn().mockResolvedValue(r);
      await putInventoryWithBoxFallback(BOX, send);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});
