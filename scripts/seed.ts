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

interface SeedContact {
  phone: string;
  name: string;
  dobDdmm: string;
  language: string;
  isVendor?: boolean;
  notes?: string;
  orders: Array<{
    orderId: string;
    status: string;
    amountPaise: number;
    awb?: string;
    vendorCount?: number;
    itemSummary: string;
    placedDaysAgo: number;
    dispatchedDaysAgo?: number;
    deliveredDaysAgo?: number;
  }>;
}

/** Documentation-range numbers (+91 99999 0xxxx) — not allocated to real
 *  subscribers, so a mis-dial during a demo cannot reach anyone. */
const contacts: SeedContact[] = [
  { phone: "919999900101", name: "Aarti Sharma", dobDdmm: "1203", language: "hi",
    orders: [{ orderId: "CB880141", status: "payment_pending", amountPaise: 450000, itemSummary: "1947 one rupee note", placedDaysAgo: 2 }] },
  { phone: "919999900102", name: "Rohit Verma", dobDdmm: "0507", language: "hi",
    orders: [{ orderId: "CB880142", status: "shipped", amountPaise: 128000, awb: "SR41820394", itemSummary: "Republic India coin set", placedDaysAgo: 6, dispatchedDaysAgo: 3 }] },
  { phone: "919999900103", name: "Neha Gupta", dobDdmm: "2311", language: "en",
    orders: [{ orderId: "CB880143", status: "delivered", amountPaise: 215000, awb: "SR41820401", itemSummary: "British India quarter anna", placedDaysAgo: 18, dispatchedDaysAgo: 15, deliveredDaysAgo: 9 }] },
  { phone: "919999900104", name: "Imran Qureshi", dobDdmm: "1408", language: "hi", notes: "Called about a missing coin",
    orders: [{ orderId: "CB880144", status: "delivered", amountPaise: 760000, awb: "SR41820415", vendorCount: 3, itemSummary: "Mixed lot, 3 sellers", placedDaysAgo: 14, dispatchedDaysAgo: 11, deliveredDaysAgo: 4 }] },
  { phone: "919999900105", name: "Priya Nair", dobDdmm: "0202", language: "en",
    orders: [{ orderId: "CB880145", status: "processing", amountPaise: 99000, itemSummary: "Commemorative 5 rupee coin", placedDaysAgo: 1 }] },
  { phone: "919999900106", name: "Sandeep Yadav", dobDdmm: "3001", language: "hi",
    orders: [{ orderId: "CB880146", status: "payment_pending", amountPaise: 310000, itemSummary: "Hyderabad state rupee", placedDaysAgo: 4 }] },
  { phone: "919999900107", name: "Kavita Joshi", dobDdmm: "1906", language: "hi",
    orders: [{ orderId: "CB880147", status: "shipped", amountPaise: 530000, awb: "SR41820428", vendorCount: 2, itemSummary: "Two-seller banknote lot", placedDaysAgo: 8, dispatchedDaysAgo: 2 }] },
  { phone: "919999900108", name: "Arjun Menon", dobDdmm: "0709", language: "en",
    orders: [{ orderId: "CB880148", status: "delivered", amountPaise: 185000, awb: "SR41820433", itemSummary: "Gupta period replica", placedDaysAgo: 25, dispatchedDaysAgo: 22, deliveredDaysAgo: 17 }] },
  { phone: "919999900109", name: "Ritu Bansal", dobDdmm: "2504", language: "hi",
    orders: [{ orderId: "CB880149", status: "rto", amountPaise: 640000, awb: "SR41820440", itemSummary: "Princely state coin", placedDaysAgo: 30, dispatchedDaysAgo: 26 }] },
  { phone: "919999900110", name: "Vikram Singh", dobDdmm: "1110", language: "hi",
    orders: [{ orderId: "CB880150", status: "processing", amountPaise: 72000, itemSummary: "Coin capsule accessories", placedDaysAgo: 2 }] },
  { phone: "919999900111", name: "Shalini Rao", dobDdmm: "0812", language: "en",
    orders: [{ orderId: "CB880151", status: "payment_pending", amountPaise: 890000, itemSummary: "Rare 1000 rupee note", placedDaysAgo: 5 }] },
  { phone: "919999900112", name: "Manish Tiwari", dobDdmm: "1705", language: "hi",
    orders: [{ orderId: "CB880152", status: "shipped", amountPaise: 156000, awb: "SR41820455", itemSummary: "Mughal era coin", placedDaysAgo: 7, dispatchedDaysAgo: 1 }] },
  { phone: "919999900113", name: "Farhan Ali", dobDdmm: "2807", language: "hi",
    orders: [{ orderId: "CB880153", status: "delivered", amountPaise: 425000, awb: "SR41820461", itemSummary: "Note bundle, 100 pieces", placedDaysAgo: 20, dispatchedDaysAgo: 17, deliveredDaysAgo: 12 }] },
  { phone: "919999900114", name: "Deepa Krishnan", dobDdmm: "0403", language: "en",
    orders: [{ orderId: "CB880154", status: "processing", amountPaise: 268000, vendorCount: 2, itemSummary: "Two-seller coin lot", placedDaysAgo: 1 }] },
  { phone: "919999900115", name: "Harpreet Kaur", dobDdmm: "2109", language: "hi",
    orders: [{ orderId: "CB880155", status: "payment_pending", amountPaise: 512000, itemSummary: "Victoria Empress rupee", placedDaysAgo: 9 }] },
  { phone: "919999900116", name: "Suresh Patel", dobDdmm: "1301", language: "hi",
    orders: [{ orderId: "CB880156", status: "shipped", amountPaise: 94000, awb: "SR41820478", itemSummary: "Coin album", placedDaysAgo: 5, dispatchedDaysAgo: 2 }] },
  { phone: "919999900117", name: "Ananya Das", dobDdmm: "0611", language: "en",
    orders: [{ orderId: "CB880157", status: "delivered", amountPaise: 338000, awb: "SR41820482", itemSummary: "Danish India coin", placedDaysAgo: 22, dispatchedDaysAgo: 19, deliveredDaysAgo: 14 }] },
  { phone: "919999900118", name: "Gaurav Malhotra", dobDdmm: "2902", language: "hi",
    orders: [{ orderId: "CB880158", status: "processing", amountPaise: 720000, itemSummary: "Silver rupee collection", placedDaysAgo: 3 }] },
  { phone: "919999900119", name: "Meera Iyer", dobDdmm: "1604", language: "en",
    orders: [{ orderId: "CB880159", status: "shipped", amountPaise: 203000, awb: "SR41820495", vendorCount: 4, itemSummary: "Four-seller mixed lot", placedDaysAgo: 10, dispatchedDaysAgo: 4 }] },
  { phone: "919999900120", name: "Tarun Chauhan", dobDdmm: "0310", language: "hi",
    orders: [{ orderId: "CB880160", status: "payment_pending", amountPaise: 147000, itemSummary: "Error coin, off-centre strike", placedDaysAgo: 6 }] },
  { phone: "919999900121", name: "Pooja Agarwal", dobDdmm: "2206", language: "hi",
    orders: [{ orderId: "CB880161", status: "delivered", amountPaise: 596000, awb: "SR41820502", itemSummary: "Pre-independence note set", placedDaysAgo: 28, dispatchedDaysAgo: 25, deliveredDaysAgo: 20 }] },
  { phone: "919999900122", name: "Nikhil Reddy", dobDdmm: "0905", language: "en", isVendor: true, notes: "Vendor — asks about monthly payout",
    orders: [] },
  { phone: "919999900123", name: "Swati Mishra", dobDdmm: "1812", language: "hi", isVendor: true, notes: "Vendor",
    orders: [] },
  { phone: "919999900124", name: "Ajay Thakur", dobDdmm: "2708", language: "hi",
    orders: [{ orderId: "CB880162", status: "cancelled", amountPaise: 185000, itemSummary: "Cancelled with 10% deduction", placedDaysAgo: 12 }] },
  { phone: "919999900125", name: "Lata Pillai", dobDdmm: "0107", language: "en",
    orders: [
      { orderId: "CB880163", status: "delivered", amountPaise: 128000, awb: "SR41820515", itemSummary: "Coin holder pack", placedDaysAgo: 40, dispatchedDaysAgo: 37, deliveredDaysAgo: 32 },
      { orderId: "CB880164", status: "shipped", amountPaise: 445000, awb: "SR41820528", itemSummary: "Republic proof set", placedDaysAgo: 6, dispatchedDaysAgo: 2 },
    ] },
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

  // Clear in dependency order — recipients, events and orders reference
  // the rest.
  await prisma.campaignRecipient.deleteMany();
  await prisma.callEvent.deleteMany();
  await prisma.transcript.deleteMany();
  await prisma.call.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.order.deleteMany();
  await prisma.contact.deleteMany();
  await prisma.knowledgeBase.deleteMany();

  let orderCount = 0;
  for (const c of contacts) {
    const contact = await prisma.contact.create({
      data: {
        phone: c.phone,
        name: c.name,
        dobDdmm: c.dobDdmm,
        language: c.language,
        isVendor: c.isVendor ?? false,
        notes: c.notes,
      },
    });
    for (const o of c.orders) {
      await prisma.order.create({
        data: {
          orderId: o.orderId,
          contactId: contact.id,
          status: o.status,
          amountPaise: o.amountPaise,
          awb: o.awb ?? null,
          vendorCount: o.vendorCount ?? 1,
          itemSummary: o.itemSummary,
          placedAt: inDays(-o.placedDaysAgo),
          dispatchedAt: o.dispatchedDaysAgo != null ? inDays(-o.dispatchedDaysAgo) : null,
          deliveredAt: o.deliveredDaysAgo != null ? inDays(-o.deliveredDaysAgo) : null,
        },
      });
      orderCount++;
    }
  }
  console.log(`  ${contacts.length} contacts, ${orderCount} orders`);

  // The one real number used for live testing stays out of the repo.
  const testPhone = (process.env.TEST_CONTACT_PHONE || "").replace(/\D/g, "");
  if (testPhone) {
    const t = await prisma.contact.create({
      data: {
        phone: testPhone,
        name: process.env.TEST_CONTACT_NAME || "Test Caller",
        dobDdmm: process.env.TEST_CONTACT_DOB || "0101",
        language: "hi",
        notes: "Live test contact — populated from .env, never committed",
      },
    });
    await prisma.order.create({
      data: {
        orderId: "CB880999",
        contactId: t.id,
        status: "payment_pending",
        amountPaise: 450000,
        itemSummary: "1947 one rupee note",
        placedAt: inDays(-2),
      },
    });
    console.log(`  + 1 live test contact (…${testPhone.slice(-4)}) with order CB880999`);
  } else {
    console.log("  (no TEST_CONTACT_PHONE set — skipping live test contact)");
  }

  for (const kb of knowledgeBase) {
    await prisma.knowledgeBase.create({ data: kb });
  }
  console.log(`  ${knowledgeBase.length} knowledge base entries`);

  const [c, o] = await Promise.all([prisma.contact.count(), prisma.order.count()]);
  console.log(`Done. ${c} contacts, ${o} orders.`);
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());
