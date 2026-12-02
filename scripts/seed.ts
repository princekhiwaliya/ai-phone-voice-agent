/**
 * Seed the mock dataset: 25 customers + a knowledge base.
 *
 * Everything here is invented. No real customer data is in this repo,
 * and no real phone number is either — the one number used for live
 * testing is read from TEST_CONTACT_PHONE in .env (which is gitignored),
 * so a public repo never carries somebody's personal number.
 *
 * Money is stored in paise as integers. Floats and currency do not mix,
 * and "₹4,500.01" showing up as 4500.009999 in a reminder call is the
 * kind of bug that is embarrassing to explain.
 *
 * Run: npm run db:seed
 */

import "dotenv/config";
import { prisma } from "../src/db";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const inDays = (d: number) => new Date(now + d * DAY);

interface SeedCustomer {
  phone: string;
  name: string;
  refNumber: string;
  dobDdmm: string;
  language: string;
  duesPaise: number;
  dueDate: Date | null;
  batch: string | null;
  notes?: string;
}

/** Documentation-range numbers (+91 99999 0xxxx) — not allocated to real
 *  subscribers, so a mis-dial during a demo cannot reach anyone. */
const customers: SeedCustomer[] = [
  { phone: "919999900101", name: "Aarti Sharma",     refNumber: "CB100101", dobDdmm: "1203", language: "hi", duesPaise: 450000, dueDate: inDays(4),   batch: "Silver Seller", notes: "Pending payment on 1947 one-rupee note order" },
  { phone: "919999900102", name: "Rohit Verma",      refNumber: "CB100102", dobDdmm: "0507", language: "hi", duesPaise: 128000, dueDate: inDays(2),   batch: "Bronze Seller" },
  { phone: "919999900103", name: "Neha Gupta",       refNumber: "CB100103", dobDdmm: "2311", language: "en", duesPaise: 0,      dueDate: null,        batch: "Gold Seller",   notes: "Fully paid" },
  { phone: "919999900104", name: "Imran Qureshi",    refNumber: "CB100104", dobDdmm: "1408", language: "hi", duesPaise: 760000, dueDate: inDays(-3),  batch: "Silver Seller", notes: "Overdue, late fee applies" },
  { phone: "919999900105", name: "Priya Nair",       refNumber: "CB100105", dobDdmm: "0202", language: "en", duesPaise: 215000, dueDate: inDays(7),   batch: "Bronze Seller" },
  { phone: "919999900106", name: "Sandeep Yadav",    refNumber: "CB100106", dobDdmm: "3001", language: "hi", duesPaise: 99000,  dueDate: inDays(1),   batch: "Bronze Seller" },
  { phone: "919999900107", name: "Kavita Joshi",     refNumber: "CB100107", dobDdmm: "1906", language: "hi", duesPaise: 530000, dueDate: inDays(5),   batch: "Gold Seller" },
  { phone: "919999900108", name: "Arjun Menon",      refNumber: "CB100108", dobDdmm: "0709", language: "en", duesPaise: 0,      dueDate: null,        batch: "Silver Seller", notes: "Fully paid" },
  { phone: "919999900109", name: "Ritu Bansal",      refNumber: "CB100109", dobDdmm: "2504", language: "hi", duesPaise: 310000, dueDate: inDays(3),   batch: "Bronze Seller" },
  { phone: "919999900110", name: "Vikram Singh",     refNumber: "CB100110", dobDdmm: "1110", language: "hi", duesPaise: 185000, dueDate: inDays(-1),  batch: "Silver Seller", notes: "Overdue by one day" },
  { phone: "919999900111", name: "Shalini Rao",      refNumber: "CB100111", dobDdmm: "0812", language: "en", duesPaise: 640000, dueDate: inDays(9),   batch: "Gold Seller" },
  { phone: "919999900112", name: "Manish Tiwari",    refNumber: "CB100112", dobDdmm: "1705", language: "hi", duesPaise: 72000,  dueDate: inDays(6),   batch: "Bronze Seller" },
  { phone: "919999900113", name: "Farhan Ali",       refNumber: "CB100113", dobDdmm: "2807", language: "hi", duesPaise: 425000, dueDate: inDays(2),   batch: "Silver Seller" },
  { phone: "919999900114", name: "Deepa Krishnan",   refNumber: "CB100114", dobDdmm: "0403", language: "en", duesPaise: 0,      dueDate: null,        batch: "Bronze Seller", notes: "Fully paid" },
  { phone: "919999900115", name: "Harpreet Kaur",    refNumber: "CB100115", dobDdmm: "2109", language: "hi", duesPaise: 890000, dueDate: inDays(-7),  batch: "Gold Seller",   notes: "Long overdue, escalate" },
  { phone: "919999900116", name: "Suresh Patel",     refNumber: "CB100116", dobDdmm: "1301", language: "hi", duesPaise: 156000, dueDate: inDays(8),   batch: "Bronze Seller" },
  { phone: "919999900117", name: "Ananya Das",       refNumber: "CB100117", dobDdmm: "0611", language: "en", duesPaise: 268000, dueDate: inDays(4),   batch: "Silver Seller" },
  { phone: "919999900118", name: "Gaurav Malhotra",  refNumber: "CB100118", dobDdmm: "2902", language: "hi", duesPaise: 512000, dueDate: inDays(10),  batch: "Gold Seller" },
  { phone: "919999900119", name: "Meera Iyer",       refNumber: "CB100119", dobDdmm: "1604", language: "en", duesPaise: 94000,  dueDate: inDays(1),   batch: "Bronze Seller" },
  { phone: "919999900120", name: "Tarun Chauhan",    refNumber: "CB100120", dobDdmm: "0310", language: "hi", duesPaise: 338000, dueDate: inDays(-5),  batch: "Silver Seller", notes: "Overdue" },
  { phone: "919999900121", name: "Pooja Agarwal",    refNumber: "CB100121", dobDdmm: "2206", language: "hi", duesPaise: 0,      dueDate: null,        batch: "Gold Seller",   notes: "Fully paid" },
  { phone: "919999900122", name: "Nikhil Reddy",     refNumber: "CB100122", dobDdmm: "0905", language: "en", duesPaise: 720000, dueDate: inDays(12),  batch: "Gold Seller" },
  { phone: "919999900123", name: "Swati Mishra",     refNumber: "CB100123", dobDdmm: "1812", language: "hi", duesPaise: 203000, dueDate: inDays(3),   batch: "Bronze Seller" },
  { phone: "919999900124", name: "Ajay Thakur",      refNumber: "CB100124", dobDdmm: "2708", language: "hi", duesPaise: 147000, dueDate: inDays(5),   batch: "Silver Seller" },
  { phone: "919999900125", name: "Lata Pillai",      refNumber: "CB100125", dobDdmm: "0107", language: "en", duesPaise: 596000, dueDate: inDays(6),   batch: "Gold Seller" },
];

/**
 * Coinbazzar knowledge base — taken from the business's own support doc.
 *
 * That doc was written for a CHAT bot, so a few things had to be adapted
 * for a phone call, where the agent cannot show or receive anything:
 *   - "share photos/videos" becomes "we'll send a WhatsApp link, reply
 *     there with the photos", since a caller cannot attach a photo
 *   - links are never read out digit by digit; the agent offers to send
 *     them instead
 *   - "every link must be clickable" simply does not apply on a call
 *
 * Nothing here is invented. Where the source doc is silent (for example
 * on seller commission rates), there is no entry, so the agent declines
 * rather than guessing.
 */
const knowledgeBase = [
  {
    title: "Greeting",
    category: "FAQ",
    sortOrder: 1,
    content:
      'When the caller greets you with "hello", "hi" or "namaste", reply exactly: "Welcome to Coinbazzar". Then ask how you can help.',
  },
  {
    title: "What Coinbazzar is",
    category: "FAQ",
    sortOrder: 5,
    content:
      "Coinbazzar.com is a multi-vendor online marketplace for rare coins, banknotes, bundles, numismatic collectibles and accessories. " +
      "We sell our own stock and partner seller stock through the platform.",
  },
  {
    title: "We do not buy coins from individuals",
    category: "Policy",
    sortOrder: 6,
    content:
      "Coinbazzar does NOT buy old coins or notes from individuals. If a caller wants to SELL, tell them we do not buy, and that they can register as a vendor on Collection Yatra. " +
      "Do not read the web address out loud on a call — offer to send the Collection Yatra registration link on WhatsApp instead.",
  },
  {
    title: "No price valuations",
    category: "Policy",
    sortOrder: 7,
    content:
      "We do NOT provide price valuations or estimates for old coins and notes, and never predict future value. " +
      'Say: "Sorry sir, hum purane coins aur notes ki valuation nahi karte." Then suggest listing the item on Collection Yatra to get offers from buyers.',
  },
  {
    title: "Payment — prepaid only, no COD",
    category: "Policy",
    sortOrder: 10,
    content:
      "Only prepaid orders are accepted. Cash on Delivery is NOT available. " +
      'If a caller asks for COD, say: "Sorry sir, hum Cash on Delivery nahi dete, sirf prepaid orders lete hain. Agar payment mein koi dikkat hai to bataiye." ' +
      "Payment options are UPI, bank transfer and online payment. Never ask for card numbers, CVV, UPI PIN or OTP on a call — payment is always completed by the customer themselves.",
  },
  {
    title: "Order cancellation",
    category: "Policy",
    sortOrder: 15,
    content:
      "Once an order is placed it cannot be cancelled. " +
      "If the customer still wants to go ahead after you have explained that, cancellation is allowed with a 10 percent deduction from the order total. " +
      "The same 10 percent deduction applies to accidental or mistaken orders. Do not promise a full refund. " +
      'Phrase this as the customer\'s choice, never as them being difficult — say "agar aap phir bhi cancel karna chahte hain", not "agar aap zidd karein".',
  },
  {
    title: "Returns and refunds",
    category: "Policy",
    sortOrder: 20,
    content:
      "Returns are accepted ONLY if the item is not as described, or not genuine. " +
      "Returns are NOT accepted for change of mind, mistaken orders, or any other reason. " +
      "Shipping charges are never refunded, for return-to-origin or for customer returns. " +
      "A refund or reshipment happens only after the item comes back and is checked.",
  },
  {
    title: "Damaged, wrong or missing items",
    category: "Policy",
    sortOrder: 25,
    content:
      "We need clear photos or video of the product and the packaging — for a missing item, video of the parcel being opened. " +
      "On a call the caller cannot send these, so tell them we will send a WhatsApp message and ask them to reply there with the photos. " +
      "We check with the seller and respond within 24 hours. Do not promise a refund on the call; say it will be resolved after checking with the seller.",
  },
  {
    title: "Delivery time and tracking",
    category: "FAQ",
    sortOrder: 30,
    content:
      "Orders are delivered within 3 to 7 days after dispatch. Tracking is shared once the parcel ships, over WhatsApp, email or chat. " +
      "If a parcel is delayed or not yet picked up, tell the customer the expected pickup date and ask them to check tracking later. " +
      "Offer to send the tracking link on WhatsApp rather than reading it out.",
  },
  {
    title: "Orders split across vendors",
    category: "FAQ",
    sortOrder: 35,
    content:
      "Coinbazzar is multi-vendor, so one order can be split between several sellers. Those items ship separately and each parcel has its own tracking ID. " +
      "If a customer says only part of their order arrived, explain this is normal and that the remaining parcels have their own tracking.",
  },
  {
    title: "Serial numbers on 'same or similar' listings",
    category: "Policy",
    sortOrder: 40,
    content:
      'If a product page says "same and similar piece available", the serial number may not match the photograph. ' +
      "We send a similar rare piece, but exact serial numbers can vary. Explain this politely if a caller complains about a serial number.",
  },
  {
    title: "Vendor payouts",
    category: "Policy",
    sortOrder: 45,
    content:
      "Vendor payouts are monthly, processed between the 1st and the 5th of each month. " +
      "If a vendor calls before the 5th about a delay, apologise, say data for the month is still being prepared, and that the payout will be processed before the 5th. " +
      "Keep replies to vendors short — they already know the process.",
  },
  {
    title: "Order ID is needed",
    category: "FAQ",
    sortOrder: 50,
    content:
      "For any order question, an Order ID or AWB tracking number is needed. If the caller has not given one, ask for it before checking anything. " +
      "Read any number back as separate digits in English so it is clear over the phone.",
  },
  {
    title: "Out of scope",
    category: "Policy",
    sortOrder: 55,
    content:
      "This assistant cannot give coin valuations, investment advice or price predictions, cannot buy items from callers, cannot change or cancel an order by itself, " +
      "cannot issue a refund, and cannot confirm live order status without a human checking. For any of these, offer a human callback. " +
      "Never link to any website other than Coinbazzar, and Collection Yatra for people who want to sell.",
  },
];

async function main(): Promise<void> {
  console.log("Seeding mock dataset...");

  // Clear in dependency order — recipients and events reference the rest.
  await prisma.campaignRecipient.deleteMany();
  await prisma.callEvent.deleteMany();
  await prisma.transcript.deleteMany();
  await prisma.call.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.contact.deleteMany();
  await prisma.knowledgeBase.deleteMany();

  for (const c of customers) {
    await prisma.contact.create({ data: c });
  }
  console.log(`  ${customers.length} mock customers`);

  // The one real number used for live testing stays out of the repo.
  const testPhone = (process.env.TEST_CONTACT_PHONE || "").replace(/\D/g, "");
  if (testPhone) {
    await prisma.contact.create({
      data: {
        phone: testPhone,
        name: process.env.TEST_CONTACT_NAME || "Test Caller",
        refNumber: "CB100999",
        dobDdmm: process.env.TEST_CONTACT_DOB || "0101",
        language: "hi",
        duesPaise: 450000,
        dueDate: inDays(3),
        batch: "Silver Seller",
        notes: "Live test contact — populated from .env, never committed",
      },
    });
    console.log(`  + 1 live test contact (…${testPhone.slice(-4)})`);
  } else {
    console.log("  (no TEST_CONTACT_PHONE set — skipping live test contact)");
  }

  for (const kb of knowledgeBase) {
    await prisma.knowledgeBase.create({ data: kb });
  }
  console.log(`  ${knowledgeBase.length} knowledge base entries`);

  const total = await prisma.contact.count();
  console.log(`Done. ${total} contacts total.`);
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());
