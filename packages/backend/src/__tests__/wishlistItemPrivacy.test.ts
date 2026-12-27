/**
 * Wishlists: an answer carries the shopper-facing item columns only, an item the shopper may not see cannot be added
 * (same 404 as a missing one), and a shared list shows its owner as first name and last initial without the account id.
 */
const mockPrisma: any = {
  wishlist: { findUnique: jest.fn(), findMany: jest.fn() },
  wishlistItem: { findUnique: jest.fn(), create: jest.fn() },
  user: { findUnique: jest.fn() },
  item: { findUnique: jest.fn() },
};
const mockMaySee = jest.fn();
jest.mock('../index', () => ({ prisma: mockPrisma }));
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../controllers/itemController', () => ({
  ITEM_VISIBILITY_SALE_SELECT: { status: true },
  viewerMaySeeItem: (...a: any[]) => mockMaySee(...a),
}));

import { addToWishlist, getMyWishlists, getPublicWishlist, WISHLIST_ITEM_SELECT } from '../controllers/wishlistController';

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const SELLER_ONLY = ['costBasis', 'auctionReservePrice', 'reverseFloorPrice', 'consignmentSplitPct', 'originalPrice', 'embedding', 'organizerId'];

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.wishlist.findUnique.mockResolvedValue({ id: 'w1', userId: 'u1', items: [] });
  mockPrisma.user.findUnique.mockResolvedValue({ explorerRank: 'INITIATE' });
  mockPrisma.item.findUnique.mockResolvedValue({ id: 'i1' });
  mockPrisma.wishlistItem.findUnique.mockResolvedValue(null);
  mockPrisma.wishlistItem.create.mockResolvedValue({ id: 'wi1', item: { id: 'i1', title: 'Lamp' } });
});

const add = async () => {
  const res = makeRes();
  await addToWishlist({ user: { id: 'u1' }, body: { wishlistId: 'w1', itemId: 'i1' } } as any, res);
  return res;
};

describe('wishlist items', () => {
  it('selects no seller-only column', () => {
    for (const column of SELLER_ONLY) expect(WISHLIST_ITEM_SELECT).not.toHaveProperty(column);
  });

  it('adds an item the shopper may see and answers with the explicit select', async () => {
    mockMaySee.mockResolvedValue(true);
    const res = await add();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.wishlistItem.create.mock.calls[0][0].include).toEqual({ item: { select: WISHLIST_ITEM_SELECT } });
  });

  it('refuses an item the shopper may not see, exactly like a missing one', async () => {
    mockMaySee.mockResolvedValue(false);
    const hidden = await add();
    mockPrisma.item.findUnique.mockResolvedValue(null);
    const missing = await add();
    expect(hidden.status).toHaveBeenCalledWith(404);
    expect(hidden.json.mock.calls[0][0]).toEqual(missing.json.mock.calls[0][0]);
    expect(mockPrisma.wishlistItem.create).not.toHaveBeenCalled();
  });

  it('lists the shopper own wishlists through the same select', async () => {
    mockPrisma.wishlist.findMany.mockResolvedValue([]);
    await getMyWishlists({ user: { id: 'u1' } } as any, makeRes());
    expect(mockPrisma.wishlist.findMany.mock.calls[0][0].include.items.include.item).toEqual({ select: WISHLIST_ITEM_SELECT });
  });
});

describe('shared wishlist', () => {
  const shared = { id: 'w1', userId: 'u1', name: 'Den', isPublic: true, items: [], user: { name: 'Jane Doe' } };

  it('shows the owner as first name and last initial, without the account id', async () => {
    mockPrisma.wishlist.findUnique.mockResolvedValue(shared);
    const res = makeRes();
    await getPublicWishlist({ params: { slug: 's' } } as any, res);
    const body = res.json.mock.calls[0][0];
    expect(body.user).toEqual({ name: 'Jane D.' });
    expect(body).not.toHaveProperty('userId');
    expect(body.name).toBe('Den');
    expect(mockPrisma.wishlist.findUnique.mock.calls[0][0].include.items.include.item).toEqual({ select: WISHLIST_ITEM_SELECT });
  });

  it('a private list is a 404', async () => {
    mockPrisma.wishlist.findUnique.mockResolvedValue({ ...shared, isPublic: false });
    const res = makeRes();
    await getPublicWishlist({ params: { slug: 's' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
