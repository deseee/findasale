import React, { useEffect, useMemo, useRef, useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import Fuse from 'fuse.js';
import ChatAnswer from '../components/ChatAnswer';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';
import { auctionWorkedExample, describeInclusiveRates, MINIMUM_TRANSACTION_FEE_LABEL } from '../lib/platformFees';
import styles from '../styles/support.module.css';

// Fee figures come from lib/platformFees so this page cannot drift from the real rates.
const FEE_SIMPLE = describeInclusiveRates('SIMPLE');
const FEE_PRO = describeInclusiveRates('PRO');
const AUCTION_EX = auctionWorkedExample(200, 'SIMPLE');

// FAQ data, searchable via fuse.js
const FAQ_DATA = [
  // Getting Started FAQs
  {
    id: 'getting-started-1',
    category: 'Getting Started',
    question: 'How do I set up payments before my first sale?',
    answer:
      'Before you can receive payments, you\'ll need to connect a Square account. From your Dashboard, click Setup Payments and follow the short onboarding flow. Square will verify your identity and bank account. This usually takes a few minutes. Once connected, Square settles your share of each sale to your bank account automatically. Check your Square Dashboard for your exact payout schedule. You only need to do this once.',
  },
  {
    id: 'getting-started-2',
    category: 'Getting Started',
    question: 'What is the platform fee and how is it calculated?',
    answer:
      `FindA.Sale charges one inclusive platform fee on each completed purchase, and card processing is included. SIMPLE pays ${FEE_SIMPLE}. PRO and TEAMS pay ${FEE_PRO}. There is a ${MINIMUM_TRANSACTION_FEE_LABEL} minimum per transaction. If an item sells for $100 online on SIMPLE, we keep $9.50 and you receive $90.50, with no separate processing charge. There are no listing fees, no monthly fees on SIMPLE, and no per-photo charges. Auctions add one more fee, paid by the winning bidder rather than by you: a flat 5% buyer premium on top of the winning bid, set by FindA.Sale. It is not something you configure and it does not change your platform fee. On a $${AUCTION_EX.bid} winning bid at the SIMPLE online rate, the buyer pays $${AUCTION_EX.buyerTotal.toFixed(2)}, your fee is $${AUCTION_EX.fee.toFixed(2)}, and you receive $${AUCTION_EX.net.toFixed(2)}. If you would rather your winner paid exactly their bid, turn on "Cover the buyer's premium" on the sale and the 5% comes out of your payout instead.`,
  },
  {
    id: 'getting-started-3',
    category: 'Getting Started',
    question: 'Can I run a sale without setting up payments first?',
    answer:
      'You can create, preview and publish a sale without connecting Square. To preview a draft, open Edit Sale and click Preview. Shoppers can\'t pay online until your Square account is verified. We recommend completing Square onboarding before you publish, so the first shopper who wants something can pay for it.',
  },

  // Sales Management FAQs
  {
    id: 'sales-1',
    category: 'Sales Management',
    question: 'What\'s the difference between a Draft, a Published sale, and a closed sale?',
    answer:
      'These are three distinct states that control who can see your sale. Draft. Your sale exists in your dashboard but is completely invisible to shoppers and search. Nothing is public. Use this while you\'re still building your inventory. Published. Your sale is live. It appears in search results, on the map, and can be found by shoppers. Items can be purchased. The street address shows to signed-in shoppers from the day before the sale starts. Before that, shoppers see the city and ZIP code. Closed. You closed the sale with Close Early in Edit Sale. It comes off the map and the home page. Its page still opens for anyone with the direct link and shows that the sale has ended. You can reopen it.',
  },
  {
    id: 'sales-2',
    category: 'Sales Management',
    question: 'How do I publish or close a sale?',
    answer:
      'From your Dashboard, open your sale and click Edit Sale. The button at the top says Publish for a draft, Close Early for a published sale, and Reopen for a closed one. Published sales show a "LIVE" badge. A published sale can\'t go back to Draft and can\'t be hidden from search alone. Closing it takes it off the map and the home page.',
  },
  {
    id: 'sales-3',
    category: 'Sales Management',
    question: 'Can I schedule a sale to go live automatically?',
    answer:
      'Not yet. Your sale goes live the moment you publish it, however far off the start date is. Save it as a draft and publish it on the day you want shoppers to find it. About a week before the start suits most sales. Shoppers can see it, favorite it, and hold items before the doors open.',
  },
  {
    id: 'sales-4',
    category: 'Sales Management',
    question: 'How do I cancel a sale?',
    answer:
      'Go to your sale\'s settings and click Cancel Sale. Shoppers who have RSVP\'d or placed holds will be notified automatically. Any pending purchases that haven\'t been confirmed will be refunded. The sale page will be removed from search results within 10 minutes. Completed purchases are not affected.',
  },
  {
    id: 'sales-5',
    category: 'Sales Management',
    question: 'Can I edit a sale after it\'s published?',
    answer:
      'Yes. You can edit the sale title, description, dates, address, and photos at any time before the sale ends. Item prices, descriptions, and photos can be edited at any time. After the sale end date, the page becomes read-only but stays visible for 30 days so shoppers can reference what sold.',
  },

  {
    id: 'sales-6',
    category: 'Sales Management',
    question: 'How do return requests work?',
    answer:
      'A shopper can choose Request Return on their receipt until 48 hours after your sale ends. If they paid after the sale ended, like an auction winner, they have 48 hours from the payment. From a storefront that is always open they have 30 days from the payment. They can ask up to 3 times for the same purchase. You get an email and a notification, and the request shows under Return requests on your Orders page. Approve or decline it there, once. The shopper is told your answer. Approving does not send any money back: make the refund yourself with the Refund button on your Payouts page, within 30 days of approving.',
  },

  // Item Management FAQs
  {
    id: 'item-mgmt-1',
    category: 'Item Management',
    question: 'What do the item status options mean. Available, Sold, and Unavailable?',
    answer:
      'These three statuses control whether an item can be purchased, but they are separate from whether the item is visible to shoppers. Available. The item is for sale. Shoppers can view it, favorite it, hold it (if holds are enabled), and purchase it online. Sold. The item has been sold. This could mean it was purchased through FindA.Sale, or you\'ve manually marked it sold (for in-person sales). Sold items remain visible on your sale page as a record of what sold. Shoppers can see them but cannot purchase. Unavailable. The item is temporarily not purchasable online. Shoppers can still see the listing but cannot buy it or place a hold. Use this when an item is being held for an offline buyer, is under dispute, or you\'re pulling it briefly for any reason without wanting to delete or mark it sold.',
  },
  {
    id: 'item-mgmt-2',
    category: 'Item Management',
    question: 'What\'s the difference between marking an item Unavailable and Unpublishing it?',
    answer:
      'Great question. These look similar but do different things. Unpublishing (setting an item back to Draft) hides the item completely. Shoppers cannot see it at all. The item disappears from your public sale listing. Marking Unavailable keeps the item visible to shoppers They can see the photo, title, and description but removes the ability to purchase or hold it. Think of "unavailable" as a soft pause and "unpublish" as a full removal from view. For a quick offline hold, use Unavailable. For a photo that needs to be retaken or a listing you\'re not ready to show, use Unpublish.',
  },
  {
    id: 'item-mgmt-3',
    category: 'Item Management',
    question: 'What is Pending Review and when does it appear?',
    answer:
      'Items captured via Rapid Capture (the rapid-fire photo mode) enter a Pending Review state automatically. This means the system has analyzed the photo and generated a suggested title, description, category, and tags. But you haven\'t confirmed them yet. The item is in your inventory but is not visible to shoppers. Once you review and approve the Auto Tag suggestions on the Review page, the item moves to Published.',
  },
  {
    id: 'item-mgmt-4',
    category: 'Item Management',
    question: 'How do I add items to my sale?',
    answer:
      'You have three ways to add items: 1. Manual add. Click Add Item in your sale and fill in the details yourself. 2. Camera / Rapid Capture. Photograph items one by one (regular mode) or in rapid-fire mode. Auto Tags suggests titles, descriptions, categories, and tags from each photo. You review in batches on the Review page. 3. Bulk import. Upload a CSV with item data for larger inventory sets (PRO/TEAMS).',
  },
  {
    id: 'item-mgmt-5',
    category: 'Item Management',
    question: 'How does Auto Tags work?',
    answer:
      'When you take a photo or upload an image, FindA.Sale\'s system analyzes the visual content and generates a suggested title, description, category, and tags. You\'ll see these suggestions on the review screen. You can accept them as-is, edit any field, or dismiss and start fresh. You stay in control. Auto Tags gives you a first draft, not a final listing. This feature saves significant time on large inventories where writing every description manually isn\'t practical.',
  },
  {
    id: 'item-mgmt-6',
    category: 'Item Management',
    question: 'How many photos can I add per item?',
    answer:
      'Up to 5 photos per item. The first photo is the primary thumbnail that appears in search results. Additional photos give shoppers more detail. Recommended for high-value, collectible, or condition-sensitive items.',
  },
  {
    id: 'item-mgmt-7',
    category: 'Item Management',
    question: 'How do I bulk edit or delete items?',
    answer:
      'From your sale\'s item list, check the boxes next to multiple items to select them. The bulk action bar appears at the top. Use it to change status, delete, move items between sales, or export selected items. Bulk operations are available on PRO and TEAMS plans.',
  },

  // Community Appraisals FAQs
  {
    id: 'appraisals-1',
    category: 'Community Appraisals',
    question: 'How do I request an appraisal for an item?',
    answer:
      'Mark an item for appraisal from your sale dashboard. Flip the toggle or click the Appraisal icon on the item card. Your item will be visible to the community. Members with Scout rank or higher can submit appraisals. You\'ll receive notifications as appraisals come in. Once you have one or more submissions, review them and select the one you find most useful. You stay in control. Pick the appraisal that best matches what you believe the item is worth.',
  },
  {
    id: 'appraisals-2',
    category: 'Community Appraisals',
    question: 'What qualifies someone to submit an appraisal?',
    answer:
      'You don\'t need formal credentials. Appraisers are community members with collecting experience, professional backgrounds (sale organizers, antiques dealers, eBay powersellers), or strong research skills. What matters is specificity. Cite your sources, describe what you\'re seeing, and explain your reasoning. A collector with deep knowledge of one category is more valuable than a generalist.',
  },
  {
    id: 'appraisals-3',
    category: 'Community Appraisals',
    question: 'Why was my appraisal submission declined or downvoted?',
    answer:
      'Appraisals are evaluated for quality and credibility. Common reasons submissions are declined: vague opinions with no specificity, no source cited, chatbot-generated or copy-pasted text, prices with no reasoning, or falling below the character minimum. The community votes down weak submissions so the strongest appraisals float to the top. If your appraisal was declined, review the feedback and try again with more specificity and sources.',
  },
  {
    id: 'appraisals-4',
    category: 'Community Appraisals',
    question: 'I think an appraisal is wrong. What do I do?',
    answer:
      'You have three options: (1) Downvote the appraisal so it ranks lower, (2) Leave a comment with your concern or alternative perspective, or (3) Request a second opinion. The organizer who requested the appraisal ultimately chooses which submission they find most useful. You\'re not locked into any one appraisal. Multiple perspectives help everyone make better decisions.',
  },
  {
    id: 'appraisals-5',
    category: 'Community Appraisals',
    question: 'Do I earn XP for submitting appraisals?',
    answer:
      'Yes. Every appraisal submission earns base XP. If the organizer selects your appraisal as the most useful, you earn a significant bonus on top of the base reward. Over time, strong appraisers climb the Guild ranks and unlock perks like bulk editing, team management, and other exclusive features.',
  },

  // Photos & Rapid Capture FAQs
  {
    id: 'photos-1',
    category: 'Photos & Rapid Capture',
    question: 'What is Rapid Capture mode?',
    answer:
      'Rapid Capture is a high-speed photo workflow designed for large inventories. Open your camera in Rapid Capture mode and photograph items one after another without stopping to fill in details. Our system analyzes each photo in the background. When you\'re done shooting, go to the Review page and confirm, edit, or dismiss the Auto Tag suggestions in bulk. This is the fastest way to get 50+ items online quickly.',
  },
  {
    id: 'photos-2',
    category: 'Photos & Rapid Capture',
    question: 'How do I use the inline camera on the edit page?',
    answer:
      'On any item\'s edit page, the photo section has three buttons: 📁 (upload from files), 📷 (regular camera), and ⚡ (rapid capture). Tap either camera button to open the camera inline. Photos you take are added directly to that item without leaving the page. No need to go to a separate add-items flow for existing items.',
  },
  {
    id: 'photos-3',
    category: 'Photos & Rapid Capture',
    question: 'What makes a good item photo?',
    answer:
      'Good lighting and a plain background help Auto Tags give better suggestions and help shoppers make decisions. For sellable items: shoot in natural daylight if possible, place the item against a neutral surface (floor, table, wall), and photograph from a slight angle to show dimension. For condition-sensitive items, include close-ups of any wear or damage. Shoppers appreciate honesty and it reduces disputes.',
  },

  // Holds & Reservations FAQs
  {
    id: 'holds-1',
    category: 'Holds & Reservations',
    question: 'How do I enable holds for my sale?',
    answer:
      'In your sale settings, toggle on Allow Holds. When enabled, shoppers can request to hold items from their Wishlist or item detail page. You\'ll receive a notification to accept or decline each request. Holds you accept are marked on the item listing so other shoppers can see it\'s spoken for.',
  },
  {
    id: 'holds-2',
    category: 'Holds & Reservations',
    question: 'How long do holds last?',
    answer:
      'Hold duration is based on the shopper\'s Explorer rank. Ranging from 30 minutes for new shoppers up to 90 minutes for Grandmasters. If a shopper doesn\'t complete their purchase within the hold window, the item becomes available again automatically.',
  },
  {
    id: 'holds-3',
    category: 'Holds & Reservations',
    question: 'Can I cancel a hold I already accepted?',
    answer:
      'Yes. From your Dashboard, go to the sale\'s Holds section. Find the hold and click Cancel Hold. The shopper is notified that the hold has been released. The item status returns to Available automatically.',
  },

  // Print Kit & QR Codes FAQs
  {
    id: 'print-kit-1',
    category: 'Print Kit & QR Codes',
    question: 'What is the Print Kit?',
    answer:
      'The Print Kit generates printable materials for your sale: Avery-style label stickers for each item (with QR codes that link directly to the item listing), a price sheet / cheat sheet for quick reference, and promotional signage. Access it from your sale\'s dashboard under Print Kit.',
  },
  {
    id: 'print-kit-2',
    category: 'Print Kit & QR Codes',
    question: 'How do I use QR stickers at my sale?',
    answer:
      'Print the item sticker sheet, cut the labels, and stick them on each item. When a shopper scans a sticker with their phone camera, they\'re taken directly to that item\'s listing where they can view details, check pricing, and purchase online. QR stickers make it easy for shoppers to self-serve on pricing and avoid crowding you with questions.',
  },

  // Analytics & Command Center FAQs
  {
    id: 'analytics-1',
    category: 'Analytics & Command Center',
    question: 'How do I see how many people are viewing my sale?',
    answer:
      'The Hype Meter shows real-time viewer count on your live sale page. You can see it from the sale detail page. PRO and TEAMS subscribers have full analytics in the Command Center Dashboard: visit counts, item view rankings, hold rates, purchase conversion, and revenue over time.',
  },
  {
    id: 'analytics-2',
    category: 'Analytics & Command Center',
    question: 'What is the Command Center?',
    answer:
      'The Command Center is a real-time operations dashboard available to TEAMS subscribers. It gives you a live view across all your active sales. Track items, holds, messages, purchases, and performance metrics in one place. Useful for organizers running multiple concurrent sales, whether estate, auction, or consignment, or teams managing large inventories together.',
  },
  {
    id: 'analytics-3',
    category: 'Analytics & Command Center',
    question: 'Can I export my sales data?',
    answer:
      'Yes. From your sale dashboard, click Export to download a CSV of your full inventory including titles, descriptions, prices, categories, tags, and sold status. Useful for accounting, record-keeping, or importing into other systems. Exports are included with PRO and TEAMS.',
  },

  // Teams & Permissions FAQs
  {
    id: 'teams-1',
    category: 'Teams & Permissions',
    question: 'How do I add team members to my sale?',
    answer:
      'On a TEAMS plan, go to Team Members and invite by email. You can assign roles: Admin (manage team & settings), Manager (assign tasks, approve work), Member (view inventory, process sales), or Viewer (read-only for accountants, executors, or family). Team members log in with their own accounts. No shared passwords needed.',
  },
  {
    id: 'teams-2',
    category: 'Teams & Permissions',
    question: 'Can team members work on multiple sales at once?',
    answer:
      'Yes. Team members you\'ve added can access all sales in your workspace. The Command Center lets you and your team see everything happening across all active sales simultaneously.',
  },

  // Integrations & Webhooks FAQs
  {
    id: 'pos-hardware-1',
    category: 'In-Person Payments',
    question: 'Can I use a physical card reader at my sale?',
    answer:
      'Card-reader hardware support is being updated, so we can\'t recommend ordering a reader right now. Please hold off on any purchase until this is confirmed working again. In the meantime, your POS page supports cash, QR/link payments, Venmo, and Zelle for in-person sales, no hardware required.',
  },
  {
    id: 'pos-hardware-2',
    category: 'In-Person Payments',
    question: 'Which card readers are compatible with FindA.Sale?',
    answer:
      'Card-reader hardware support is currently being updated, so we can\'t confirm compatible readers right now. In the meantime, your POS page supports cash, QR/link payments, Venmo, and Zelle for in-person sales.',
  },
  {
    id: 'integrations-1',
    category: 'Integrations & Webhooks',
    question: 'How do I connect FindA.Sale to Zapier?',
    answer:
      'Go to Settings → Webhooks and add your Zapier webhook URL. Select which events should fire the Zap (purchase completed, sale published, auction won, hold accepted, etc.). Use Zapier to log sales to Google Sheets, send notification emails, post to Facebook, update a CRM, or any other automation you need. Full event list is on your Webhooks settings page.',
  },
  {
    id: 'integrations-2',
    category: 'Integrations & Webhooks',
    question: 'Does FindA.Sale have an API?',
    answer:
      'A public API is available to GRANDMASTER rank users and TEAMS plan subscribers. It allows read access to your sale and inventory data for custom integrations. Contact support for API documentation and credentials.',
  },
];

interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  organizer?: {
    subscriptionTier: string;
  };
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

const Support: React.FC = () => {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [showChat, setShowChat] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState('');
  // null until the server says it. Questions asked before this page was opened count too.
  const [remainingRequests, setRemainingRequests] = useState<number | null>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const newestMessage = useRef<HTMLDivElement>(null);

  // Show the newest question or answer from its first line. Only the list moves, never the page.
  useEffect(() => {
    const list = messageList.current;
    const newest = newestMessage.current;
    if (!list || !newest) return;
    list.scrollTo({
      top: list.scrollTop + newest.getBoundingClientRect().top - list.getBoundingClientRect().top - 12,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }, [chatMessages, showChat, chatError]); // a message below the list makes it shorter

  // Fetch user on mount
  React.useEffect(() => {
    const fetchUser = async () => {
      try {
        const res = await api.get('/users/me');
        setUser(res.data);
      } catch (error) {
        console.error('Failed to fetch user:', error);
      } finally {
        setLoading(false);
      }
    };

    fetchUser();
  }, []);

  // Fuse.js search setup
  const fuse = useMemo(() => {
    return new Fuse(FAQ_DATA, {
      keys: ['question', 'answer', 'category'],
      threshold: 0.3,
      includeScore: true,
    });
  }, []);

  // Filter FAQ based on search and category
  const filteredFAQ = useMemo(() => {
    let results = FAQ_DATA;

    if (selectedCategory) {
      results = results.filter((item) => item.category === selectedCategory);
    }

    if (searchQuery.trim()) {
      const searchResults = fuse.search(searchQuery);
      results = searchResults.map((result) => result.item);
    }

    return results;
  }, [searchQuery, selectedCategory, fuse]);

  const categories = [
    'Getting Started',
    'Sales Management',
    'Item Management',
    'Community Appraisals',
    'Photos & Rapid Capture',
    'Holds & Reservations',
    'Print Kit & QR Codes',
    'Analytics & Command Center',
    'Teams & Permissions',
    'In-Person Payments',
    'Integrations & Webhooks',
  ];

  // Check if user has PRO/TEAMS tier (or is admin)
  const hasProOrTeams =
    user?.role === 'ADMIN' ||
    user?.organizer?.subscriptionTier === 'PRO' ||
    user?.organizer?.subscriptionTier === 'TEAMS';

  // Handle chat message submit
  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!chatInput.trim()) return;

    const userMessage: ChatMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: chatInput,
      timestamp: new Date().toISOString(),
    };

    setChatMessages((prev) => [...prev, userMessage]);
    setChatInput('');
    setChatLoading(true);
    setChatError('');

    try {
      const { data } = await api.post('/support/chat', { message: chatInput }, { rateLimitToast: false });

      const assistantMessage: ChatMessage = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: data.response,
        timestamp: data.timestamp,
      };

      setChatMessages((prev) => [...prev, assistantMessage]);
      if (typeof data.remainingRequests === 'number') setRemainingRequests(data.remainingRequests);
    } catch (error: any) {
      console.error('Chat error:', error);
      if (typeof error?.response?.data?.remaining === 'number') setRemainingRequests(error.response.data.remaining);
      setChatError(serverMessage(error, 'Failed to send message. Please try again.'));
    } finally {
      setChatLoading(false);
    }
  };

  if (loading) {
    return <div className={styles.container}>Loading...</div>;
  }

  return (
    <>
      <Head>
        <title>Support. FindA.Sale</title>
        <meta name="description" content="FindA.Sale Support. FAQs and Chat" />
      </Head>

      <div className={styles.container}>
        <div className={styles.header}>
          <h1>Support & Help</h1>
          <p>Browse our FAQ or chat with our support team</p>
        </div>

        <div className={styles.content}>
          {/* FAQ Section */}
          <div className={styles.faqSection}>
            <div className={styles.searchBox}>
              <input
                type="text"
                placeholder="Search FAQ..."
                value={searchQuery}
                aria-label="Search FAQ..." onChange={(e) => setSearchQuery(e.target.value)}
                className={styles.searchInput}
              />
            </div>

            <div className={styles.categoryFilter}>
              <button
                className={`${styles.categoryButton} ${selectedCategory === null ? styles.active : ''}`}
                onClick={() => setSelectedCategory(null)}
              >
                All
              </button>
              {categories.map((cat) => (
                <button
                  key={cat}
                  className={`${styles.categoryButton} ${selectedCategory === cat ? styles.active : ''}`}
                  onClick={() => setSelectedCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>

            <div className={styles.faqList}>
              {filteredFAQ.length === 0 ? (
                <p className={styles.noResults}>No FAQ items found. Try a different search.</p>
              ) : (
                filteredFAQ.map((item) => (
                  <div key={item.id} className={styles.faqItem}>
                    <h3>{item.question}</h3>
                    <p>{item.answer}</p>
                    <span className={styles.categoryBadge}>{item.category}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Chat Section */}
          <div className={styles.chatSection}>
            {hasProOrTeams ? (
              <>
                {!showChat ? (
                  <button className={styles.chatToggle} onClick={() => setShowChat(true)}>
                    💬 Chat with Support
                  </button>
                ) : (
                  <div className={styles.chatWidget}>
                    <div className={styles.chatHeader}>
                      <h3>Support Chat</h3>
                      <button aria-label="Close chat" onClick={() => setShowChat(false)} className={styles.closeChat}>
                        ✕
                      </button>
                    </div>

                    <div ref={messageList} className={styles.chatMessages} role="log" aria-live="polite" aria-label="Chat messages" tabIndex={0}>
                      {chatMessages.length === 0 ? (
                        <p className={styles.chatWelcome}>
                          Welcome! How can we help you today?
                        </p>
                      ) : (
                        chatMessages.map((msg, i) => (
                          <div
                            key={msg.id}
                            ref={i === chatMessages.length - 1 ? newestMessage : undefined}
                            className={`${styles.chatMessage} ${styles[msg.role]}`}
                          >
                            {msg.role === 'assistant' ? <ChatAnswer text={msg.content} /> : <p>{msg.content}</p>}
                          </div>
                        ))
                      )}
                      {chatLoading && <div className={styles.chatSpinner}>Thinking...</div>}
                    </div>

                    {chatError && <div role="alert" className={styles.chatError}>{chatError}</div>}

                    <div className={styles.chatFooter}>
                      <p className={styles.requestsLeft}>
                        {remainingRequests === null
                          ? 'Up to 10 questions an hour and 20 a day'
                          : `${remainingRequests} ${remainingRequests === 1 ? 'question' : 'questions'} left today`}
                      </p>
                      <form onSubmit={handleChatSubmit} className={styles.chatForm}>
                        <input
                          type="text"
                          value={chatInput}
                          onChange={(e) => setChatInput(e.target.value)}
                          placeholder="Type your question..."
                          disabled={chatLoading}
                          className={styles.chatInput}
                         aria-label="Type your question..." />
                        <button
                          type="submit"
                          disabled={chatLoading || !chatInput.trim()}
                          className={styles.chatSubmit}
                        >
                          Send
                        </button>
                      </form>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className={styles.upgradePrompt}>
                <h3>Chat Support</h3>
                <p>Chat with our support team to get answers fast.</p>
                <p className={styles.upgradeNotice}>Available for PRO and TEAMS subscribers</p>
                <button
                  className={styles.upgradeButton}
                  onClick={() => router.push('/pricing')}
                >
                  Upgrade Now
                </button>
              </div>
            )}

          </div>
        </div>
      </div>
    </>
  );
};

export default Support;
