import { GuideEntry } from '../index';

const entry: GuideEntry = {
  slug: 'line-queue',
  title: 'Line Queue',
  audience: 'both',
  format: 'written',
  priority: 2,
  relatedGuides: [],
  videoUrl: undefined,
  body: `# The line queue: manage walk-up traffic

The line queue is a digital waiting list.
Shoppers scan a QR code at your entrance to check in, get a number, and wait wherever they want.
When you're ready for the next person, you tap **Call Next** and they're told it's their turn.
No crowd at the door. No one cutting. No one standing in the cold wondering how long.

---

## When to use it

Most yard sales don't need a queue. If you're expecting fewer than 20 shoppers at a time, people naturally spread out.

The queue earns its keep at:

- Large estate sales where the first hour brings a crush at the door
- Auction preview events where only a few people can browse at once
- Consignment sales in a small space
- Any sale where you've had crowding problems before

If you've run a sale and had people pushing at the entrance, set up the queue next time.

---

## Set it up before sale day

### 1. Print the entrance QR code

Open the print kit for your sale (there is a link on \`/organizer/qr-codes\` and on the line queue page).
Print the **Check-In / Queue** code. Laminate it if you can.
Tape it to a sign or stake at your entrance.

The code opens the check-in page for your sale in the shopper's browser. They sign in to check in.

### 2. Post it somewhere visible

Eye level at the entrance. If shoppers can't see it from where they're standing in line, add a second copy.
A handwritten note next to it helps: "Scan to join the line."

---

## How to manage it on sale day

### Start the line first

Each sale day, open the line queue page and tap **Start Line**. Nobody can join until you do, even if you have printed the QR code.
You can start it up to 24 hours before the sale opens, and it closes when the sale closes for the day.

### Open /organizer/line-queue on your device

Keep this tab open on a tablet near the entrance or on a second phone.
You'll see:

- Each person's number and how long they've been waiting
- A **Call Next** button

### Tap Call Next when you're ready

Tap **Call Next**. The next person gets a text if they confirmed text updates, and a browser notification if they turned those on.
If no text was sent, the screen says so: call their number out loud.
Tap **Entered** when they walk in.

### How shoppers see their place

Signed-in shoppers see their number and how many are ahead on the sale page. It refreshes while they wait.
When you call them, it shows: "You're up. Head to the entrance now."

### If someone doesn't come

Give them 60 to 90 seconds. If they don't appear, tap **Skip**.
They move to the end of the line, not out of it, and are told they were moved back.
Tap **Remove** only if you're sure they left.

### Close the line

When you've stopped taking new walk-ins, tap **Close Line**.
Anyone already in line keeps their place and can still be called.
The sale page says the line is closed to new people. Tap **Start Line** to open it again.

---

## What shoppers see

1. They scan the QR at your entrance and sign in.
2. They check in. If the line is open, they get a number.
3. They can also tap **Join Line** on the sale page.
4. They wait wherever they want and watch their place on the sale page.
5. When you call them, they're told it's their turn.
6. They walk in.

Not everyone gets a text or notification, so call numbers out loud too.

---

## Running the queue alongside the POS

Both screens live in your organizer nav.
On a tablet: open the queue in one tab, POS in another.
On two phones: queue on one, POS on the other.
You don't need separate accounts or devices: it's the same login.

---

## Common questions

**Do shoppers need the FindA.Sale app?**
No. It works in a browser. They need to sign in.

**What if shoppers ignore the queue and crowd the door anyway?**
The queue doesn't physically stop anyone. It's a tool, not a barrier.
Post a sign: "Please scan the QR to enter, we're managing capacity." Most people comply when there's a clear system.

**Can I see how long each person has been waiting?**
Yes. The queue screen shows wait time next to each position. If someone's been waiting 45 minutes and you've moved fast, you'll notice.

**What if I have two staff members managing entry?**
They can both have the queue open. Only one person should tap Call Next at a time: otherwise you'll double-call. Assign one person to the queue screen.

**Can shoppers check their position without being there?**
Yes. The sale page shows it when they're signed in, from the car or down the block.

**Does the queue work at multi-day sales?**
You run it each day: tap **Start Line** each morning. Positions don't carry over.
If the day before still has people waiting, you're asked to confirm before the new line starts.
There is no setting to cap the size of the line. Tap **Close Line** when you have enough.
`,
};

export default entry;
