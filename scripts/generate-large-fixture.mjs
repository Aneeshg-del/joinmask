/**
 * Generates a bounded larger synthetic CSV fixture (150,000 total data rows)
 * in fixtures-large/ without overwriting the 50,000-row fixtures/ baseline.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dirname, '..', 'fixtures-large');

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

const rng = mulberry32(20261227);
const CUSTOMERS = 30_000;
const ORDERS = 75_000;
const TICKETS = 45_000;

mkdirSync(OUT_DIR, { recursive: true });

// customers.csv — 30,000 rows (structured IDs CUST-000001..CUST-030000)
const custLines = ['customer_id,full_name,email,phone,country,tier,notes'];
const customerIds = new Array(CUSTOMERS);
for (let i = 1; i <= CUSTOMERS; i++) {
  const id = `CUST-${String(i).padStart(6, '0')}`;
  customerIds[i - 1] = id;
  let notes = 'Standard synthetic profile';
  if (i % 1000 === 0) {
    // Deliberate zero-delimiter concatenated leak
    notes = `ref:${id}x`;
  } else if (i % 751 === 0) {
    notes = '=SUM(A1:A2)';
  }
  custLines.push(
    [id, `Synth User ${i}`, `u${i}@example.invalid`, `+00-${i}`, 'US', 'pro', notes]
      .map(csvCell)
      .join(',')
  );
}
const custCsv = custLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'customers.csv'), custCsv, 'utf8');

// orders.csv — 75,000 rows
const ordLines = ['order_id,customer_id,amount,currency,status,created_at,shipping_note'];
const orderIds = new Array(ORDERS);
for (let i = 1; i <= ORDERS; i++) {
  const orderId = String(i).padStart(6, '0');
  orderIds[i - 1] = orderId;
  const custId = i % 5000 === 0 ? `ORPH-${i}` : customerIds[Math.floor(rng() * CUSTOMERS)];
  const amt = (rng() * 1000 - 20).toFixed(2);
  ordLines.push(
    [orderId, custId, amt, 'USD', 'paid', '2026-12-01T00:00:00Z', 'Standard delivery']
      .map(csvCell)
      .join(',')
  );
}
const ordCsv = ordLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'orders.csv'), ordCsv, 'utf8');

// support_tickets.csv — 45,000 rows
const tktLines = ['ticket_id,customer_id,order_id,subject,body,priority,external_ref'];
for (let i = 1; i <= TICKETS; i++) {
  const ticketId = `TKT-${String(i).padStart(6, '0')}`;
  const custId = customerIds[Math.floor(rng() * CUSTOMERS)];
  const orderId = i % 15 === 0 ? '' : orderIds[Math.floor(rng() * ORDERS)];
  const subject = `Synthetic inquiry #${String(i).padStart(6, '0')}`;
  const body = i % 3000 === 0 ? `Concatenated ref ABC${custId}XYZ` : 'Routine synthetic message.';
  tktLines.push(
    [ticketId, custId, orderId, subject, body, 'medium', String(i).padStart(6, '0')]
      .map(csvCell)
      .join(',')
  );
}
const tktCsv = tktLines.join('\n') + '\n';
writeFileSync(join(OUT_DIR, 'support_tickets.csv'), tktCsv, 'utf8');

const manifest = {
  seed: 20261227,
  syntheticOnly: true,
  totalDataRows: CUSTOMERS + ORDERS + TICKETS,
  tables: {
    customers: { rows: CUSTOMERS, bytes: Buffer.byteLength(custCsv, 'utf8') },
    orders: { rows: ORDERS, bytes: Buffer.byteLength(ordCsv, 'utf8') },
    support_tickets: { rows: TICKETS, bytes: Buffer.byteLength(tktCsv, 'utf8') },
  },
};
writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('Generated 150,000-row synthetic fixture:', JSON.stringify(manifest, null, 2));
