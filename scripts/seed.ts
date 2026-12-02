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
      "Coinbazzar is an online marketplace for collectible coins, old currency notes and philately items. Buyers and sellers deal through the platform; Coinbazzar handles payment and delivery.",
  },
  {
    title: "Payment methods",
    category: "Pricing",
    sortOrder: 10,
    content:
      "Accepted: UPI, net banking, debit and credit cards, and wallet balance. Cash on delivery is NOT available. " +
      "Never ask a caller for card numbers, CVV, UPI PIN or OTP on a call — payment is always completed by the customer on the website or app.",
  },
  {
    title: "Payment due dates and late fee",
    category: "Policy",
    sortOrder: 15,
    content:
      "Payment is due within 7 days of order confirmation. After the due date a late fee of 2 percent of the order value is charged per week, capped at 10 percent. Orders unpaid after 21 days are cancelled and the item returns to the seller.",
  },
  {
    title: "Delivery time",
    category: "FAQ",
    sortOrder: 20,
    content:
      "Dispatch happens within 2 working days of payment. Delivery takes 4 to 7 working days within India. Remote pin codes can take up to 10 working days. Tracking details are sent by SMS and email.",
  },
  {
    title: "Return and refund policy",
    category: "Policy",
    sortOrder: 25,
    content:
      "Returns are accepted within 7 days of delivery only if the item does not match its listing description. Refunds reach the original payment method in 5 to 7 working days. Items damaged after delivery are not eligible.",
  },
  {
    title: "Seller listing fee",
    category: "Pricing",
    sortOrder: 30,
    content:
      "Listing an item is free. Coinbazzar charges a commission on a completed sale: 10 percent for Bronze sellers, 7 percent for Silver, and 5 percent for Gold. Seller tier is based on completed sales in the last 12 months.",
  },
  {
    title: "How to become a seller",
    category: "FAQ",
    sortOrder: 35,
    content:
      "Register on the website, complete KYC with PAN and a bank account, then list items with clear photographs. Approval usually takes 2 working days.",
  },
  {
    title: "Item authenticity",
    category: "Policy",
    sortOrder: 40,
    content:
      "Sellers are responsible for the authenticity of what they list. Coinbazzar does not certify or grade coins. A buyer who believes an item is misrepresented should raise a dispute within 7 days of delivery.",
  },
  {
    title: "Support hours",
    category: "FAQ",
    sortOrder: 45,
    content:
      "Customer support is available Monday to Saturday, 10 AM to 7 PM IST. Calls outside these hours are handled by this automated assistant, and a human callback is scheduled for the next working day.",
  },
  {
    title: "Out of scope",
    category: "Policy",
    sortOrder: 50,
    content:
      "This assistant does not give coin valuations, investment advice, or price predictions, and cannot change an order, issue a refund, or waive a late fee. For any of these, schedule a human callback.",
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
