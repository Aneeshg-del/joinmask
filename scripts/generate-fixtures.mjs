import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dirname, '..', 'fixtures');

// Deterministic PRNG (Mulberry32) so benchmarks and tests are reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function csvCell(val) {
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function csvRow(fields) {
  return fields.map(csvCell).join(',');
}

const rng = mulberry32(20261226);

const CUSTOMER_ROWS = 10_000;
const ORDER_ROWS = 25_000;
const TICKET_ROWS = 15_000;

const COUNTRIES = ['IN', 'US', 'DE', 'JP', 'GB', 'BR', 'FR', 'SG', 'CA', 'NL'];
const TIERS = ['free', 'pro', 'team', 'enterprise'];
const CURRENCIES = ['USD', 'EUR', 'INR', 'GBP', 'JPY'];
const STATUSES = ['paid', 'shipped', 'delivered', 'refunded', 'pending'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];

const FIRST_NAMES = [
  'SynthUser',
  'Jörg',
  'Amélie',
  '太郎',
  'علي',
  'София',
  'Priya',
  'Mateo',
  'Hannah',
  'Min-jun',
];
const LAST_NAMES = [
  'Example',
  'Müller',
  'O\'Connor',
  '山田',
  'حسين',
  'Иванова',
  'Patel',
  'Silva',
  'TestCase',
  'Kim',
];

const FORMULA_SAMPLES = [
  '=SUM(A1:A2)',
  "+CMD|' /C calc'!A0",
  '@HYPERLINK("http://example.invalid","click")',
  '-1+1',
  '\t=1+1',
];

mkdirSync(OUT_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// 1. customers.csv — 10,000 rows
// ---------------------------------------------------------------------------
// Include leading-zero IDs ("00001".."10000"), controlled duplicate PKs,
// overlapping numeric values with orders/tickets/external_ref, Unicode, quotes,
// multiline fields, formula-injection payloads, and intentional residual ID leaks.
const customerIds = [];
const customerLines = ['customer_id,full_name,email,phone,country,tier,notes'];

const duplicateCustomerIndices = new Map([
  [250, '00005'],
  [1250, '00042'],
  [3500, '00100'],
  [6000, '00555'],
  [9000, '00999'],
]);

let nullCustomerPkCount = 0;
let residualCustomerNotesCount = 0;
let formulaCustomerCount = 0;

for (let i = 1; i <= CUSTOMER_ROWS; i++) {
  let id;
  if (duplicateCustomerIndices.has(i)) {
    id = duplicateCustomerIndices.get(i);
  } else if (i === 7777 || i === 8888) {
    id = '';
    nullCustomerPkCount++;
  } else {
    id = String(i).padStart(5, '0');
  }
  customerIds.push(id);

  const fn = FIRST_NAMES[i % FIRST_NAMES.length];
  const ln = LAST_NAMES[Math.floor(i / 3) % LAST_NAMES.length];
  const fullName = `${fn} ${ln}`;
  const email = `synthetic.${i}@example.invalid`;
  const phone = `+00-555-${String(i).padStart(6, '0')}`;
  const country = COUNTRIES[Math.floor(rng() * COUNTRIES.length)];
  const tier = TIERS[Math.floor(rng() * TIERS.length)];

  let notes = 'Standard synthetic profile';
  if (i % 97 === 0) {
    notes = `Contains comma, "quoted text", and newline\nLine 2 for unicode check: café 日本語 🚀`;
  } else if (i % 251 === 0) {
    notes = FORMULA_SAMPLES[i % FORMULA_SAMPLES.length];
    formulaCustomerCount++;
  } else if (i % 500 === 0 && id !== '') {
    // Deliberate residual identifier leak in free-text column for verifier validation
    notes = `Legacy ref note mentions customer ${id} directly`;
    residualCustomerNotesCount++;
  } else if (i === 100) {
    notes = 'Cross-domain collision probe: raw ID 00100 appears in customers, orders, tickets, and external_ref';
  }

  customerLines.push(csvRow([id, fullName, email, phone, country, tier, notes]));
}

const customersCsv = customerLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'customers.csv'), customersCsv, 'utf8');

// ---------------------------------------------------------------------------
// 2. orders.csv — 25,000 rows
// ---------------------------------------------------------------------------
const validCustomerIds = customerIds.filter((x) => x !== '');
const orderIds = [];
const orderLines = ['order_id,customer_id,amount,currency,status,created_at,shipping_note'];

let orphanOrdersCount = 0;
let nullOrderCustomerFkCount = 0;
let formulaOrderCount = 0;

for (let i = 1; i <= ORDER_ROWS; i++) {
  // Intentionally overlap raw strings ("00001".."10000") with customer_id to test domain separation!
  const orderId = String(i).padStart(5, '0');
  orderIds.push(orderId);

  let custId;
  if (i % 1667 === 0) {
    // 14 pre-existing orphan foreign keys
    custId = `99${String(i).padStart(5, '0')}`;
    orphanOrdersCount++;
  } else if (i % 1250 === 0) {
    // 20 null/empty FKs
    custId = i % 2500 === 0 ? '' : 'NULL';
    nullOrderCustomerFkCount++;
  } else if (rng() < 0.3) {
    // Heavy-hitter repeated identifiers (first 200 customers)
    custId = validCustomerIds[Math.floor(rng() * 200)];
  } else {
    custId = validCustomerIds[Math.floor(rng() * validCustomerIds.length)];
  }

  const rawAmt = ((rng() * 2500) - 50).toFixed(2); // includes negative numeric literals e.g. -12.34
  const currency = CURRENCIES[Math.floor(rng() * CURRENCIES.length)];
  const status = STATUSES[Math.floor(rng() * STATUSES.length)];
  const day = String(1 + (i % 28)).padStart(2, '0');
  const month = String(1 + (i % 12)).padStart(2, '0');
  const createdAt = `2026-${month}-${day}T12:${String(i % 60).padStart(2, '0')}:00Z`;

  let shippingNote = 'Leave at door';
  if (i % 113 === 0) {
    shippingNote = `Apt 4B, "North Wing"\nCall synthetic desk — 中文`;
  } else if (i % 617 === 0) {
    shippingNote = FORMULA_SAMPLES[i % FORMULA_SAMPLES.length];
    formulaOrderCount++;
  }

  orderLines.push(csvRow([orderId, custId, rawAmt, currency, status, createdAt, shippingNote]));
}

const ordersCsv = orderLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'orders.csv'), ordersCsv, 'utf8');

// ---------------------------------------------------------------------------
// 3. support_tickets.csv — 15,000 rows
// ---------------------------------------------------------------------------
const ticketLines = ['ticket_id,customer_id,order_id,subject,body,priority,external_ref'];

let orphanTicketCustomerCount = 0;
let orphanTicketOrderCount = 0;
let nullTicketOrderFkCount = 0;
let residualTicketBodyCount = 0;
let formulaTicketCount = 0;

for (let i = 1; i <= TICKET_ROWS; i++) {
  const ticketId = String(i).padStart(5, '0');

  let custId;
  if (i % 2500 === 0) {
    custId = `88${String(i).padStart(5, '0')}`;
    orphanTicketCustomerCount++;
  } else {
    custId = validCustomerIds[Math.floor(rng() * validCustomerIds.length)];
  }

  let orderId;
  if (i % 10 === 0) {
    // 1,500 general inquiries not tied to an order (empty / NULL / N/A)
    const variants = ['', 'NULL', 'N/A'];
    orderId = variants[(i / 10) % variants.length];
    nullTicketOrderFkCount++;
  } else if (i % 1503 === 0) {
    orderId = `77${String(i).padStart(5, '0')}`;
    orphanTicketOrderCount++;
  } else {
    orderId = orderIds[Math.floor(rng() * orderIds.length)];
  }

  const priority = PRIORITIES[Math.floor(rng() * PRIORITIES.length)];
  // Deliberate identical raw values across unrelated domains (external_ref === "00001".."15000")
  const externalRef = String(i).padStart(5, '0');

  let subject = `Synthetic inquiry #${i}`;
  let body = 'General synthetic support ticket text.';
  if (i % 101 === 0) {
    subject = 'Issue with "delivery", delayed';
    body = `Line 1: hello 🌍\nLine 2: details with comma, and quote ""test""`;
  } else if (i % 751 === 0) {
    body = `=HYPERLINK("http://example.invalid","ticket-${i}")`;
    formulaTicketCount++;
  } else if (i % 1501 === 0 && orderId && !['', 'NULL', 'N/A'].includes(orderId)) {
    // Deliberate residual ID leak in ticket body
    body = `Customer escalated order ${orderId} via email`;
    residualTicketBodyCount++;
  }

  ticketLines.push(csvRow([ticketId, custId, orderId, subject, body, priority, externalRef]));
}

const ticketsCsv = ticketLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'support_tickets.csv'), ticketsCsv, 'utf8');

const manifest = {
  seed: 20261226,
  syntheticOnly: true,
  totalDataRows: CUSTOMER_ROWS + ORDER_ROWS + TICKET_ROWS,
  tables: {
    customers: {
      rows: CUSTOMER_ROWS,
      bytes: Buffer.byteLength(customersCsv, 'utf8'),
      duplicatePkGroupsInjected: duplicateCustomerIndices.size,
      nullPkRowsInjected: nullCustomerPkCount,
      formulaCellsInjected: formulaCustomerCount,
      deliberateResidualIdLeaksInNotes: residualCustomerNotesCount,
    },
    orders: {
      rows: ORDER_ROWS,
      bytes: Buffer.byteLength(ordersCsv, 'utf8'),
      orphanCustomerFksInjected: orphanOrdersCount,
      nullOrEmptyCustomerFksInjected: nullOrderCustomerFkCount,
      formulaCellsInjected: formulaOrderCount,
    },
    support_tickets: {
      rows: TICKET_ROWS,
      bytes: Buffer.byteLength(ticketsCsv, 'utf8'),
      orphanCustomerFksInjected: orphanTicketCustomerCount,
      orphanOrderFksInjected: orphanTicketOrderCount,
      nullOrEmptyOrderFksInjected: nullTicketOrderFkCount,
      formulaCellsInjected: formulaTicketCount,
      deliberateResidualIdLeaksInBody: residualTicketBodyCount,
    },
  },
};

writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('Generated 50,000-row synthetic fixture:', JSON.stringify(manifest, null, 2));
