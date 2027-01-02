import { BlogPost } from '../index';

export const postAM: BlogPost = {
  slug: 'handwritten-price-tags-cause-checkout-disputes',
  title: 'The Price Tag That Said Two Different Numbers',
  metaDescription:
    "A misread price dot sparked a checkout dispute on Reddit. Here's why handwritten pricing invites disputes, and what actually fixes it.",
  publishDate: '2027-01-14',
  category: 'tips',
  readingTimeMinutes: 6,
  excerpt:
    "A handwritten price dot led to a checkout dispute over a misread digit. Here's how printed, digital pricing closes that gap, as long as stickers are reprinted after a markdown.",
  body: `## A sewing machine, a price dot, and two different numbers

An estate sale organizer posted something small on Reddit recently that a lot of people running sales will recognize instantly. They'd priced an old sewing machine at $40 the night before a sale, writing the number by hand directly on the price dot. At checkout, a buyer picked it up and read the price as $5. The organizer was certain: they'd priced it themselves, the night before, for $40. Both of them looked at the same handwritten digit. One saw a 4. The other saw a 5.

Nobody did anything wrong here. That's the detail worth sitting with. This wasn't a shopper trying to get one over on the organizer, and it wasn't an organizer trying to overcharge. It was two people looking at the same piece of handwriting and genuinely seeing two different numbers. The organizer's own conclusion, in their words: "this is why I prefer printing out price tags."

## Handwriting doesn't scale the way a sale does

A single price dot is easy to write clearly. A few hundred of them, written at the end of a long setup day, under a bare bulb in someone's basement, are a different problem entirely. A 4 starts to look like a 9. A 1 starts to look like a 7. A 5 starts to look like an 8, or, in this case, a 4 starts to look like a 5. None of that is a handwriting failure on the organizer's part. It's what happens to handwriting under volume, speed, and bad lighting, every single time, for every organizer who has ever priced a sale by hand.

The cost isn't really the misread item itself. It's what happens next: a stopped checkout line, an awkward back-and-forth with a buyer who has no reason to assume they're wrong, and an organizer who has to decide, in front of a line of other shoppers, whether to eat the difference or hold their ground on a number nobody can actually verify anymore. Multiply that by every ambiguous price dot across a multi-day sale, and it adds up to real time and real friction that has nothing to do with the actual value of anything being sold.

## What a digital price actually fixes

This is a narrower, more specific problem than theft or dishonesty, and it calls for a narrower fix. A price typed once, when an item is cataloged, is the same price every time it's displayed afterward: same digits, same font, no version of it that depends on whose handwriting is doing the work or how tired they were when they wrote it. When FindA.Sale generates a price tag for an item, it's printing the exact number stored in that item's record, not re-transcribing a number from memory or a notepad.

That matters because the price a buyer sees online, the price printed on the tag, and the price that shows up at checkout all start from the same record. Nobody rewrites the number by hand anywhere along the way. The one thing that can fall behind is a sticker already on an item when its price changes, so reprint it. For automatic markdowns there's help below. A buyer and an organizer can still disagree about whether something's worth the price. They're much less likely to disagree about what the price actually says.

## It's bigger than one dispute

None of this is about catching anyone out. It's about removing a kind of friction that shows up constantly at sales that rely on handwritten pricing, regardless of how careful or experienced the organizer is. A misread price slows down a checkout line, puts an organizer in the position of arguing with a customer over something nobody can prove either way, and leaves the buyer walking away from that interaction a little less sure they'll come back. None of that is particular to estate sales. It shows up the same way at a yard sale table, an auction preview, or a flea market booth: anywhere a price gets written by hand once and then has to survive being read correctly, by a stranger, hours or days later.

## Printed tags help. A shared record helps more

A label printer alone solves the legibility problem: a printed 4 won't turn into a 5. But a printed tag that isn't tied to anything still leaves a gap: nothing stops a tag from getting swapped, dropped, or reprinted wrong, and nothing connects what's printed on it to what the system thinks that item is actually worth. A digital catalog closes most of that gap, because the sale page and the checkout screen read the same record the tag was printed from, instead of three separate copies of a number that each had their own chance to go wrong. The sticker is still a printout, so after a scheduled markdown it needs replacing. FindA.Sale's Markdown Re-tag List shows which items need a new tag.

Whether you're running an estate sale, a yard sale, an auction, or a flea market, the fix isn't neater handwriting. It's not needing handwriting to carry the price at all.

finda.sale is free to try.`,
};
