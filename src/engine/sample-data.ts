/**
 * Compact, 100% synthetic in-memory 3-table relational sample dataset for immediate exploration.
 * Includes realistic edge cases: leading zeroes, duplicate PK, empty PK, pre-existing orphans,
 * Unicode, quoted commas, multiline fields, formula-injection strings, negative decimal amounts,
 * overlapping raw IDs across unrelated domains, and a short-numeric free-text match.
 */
export interface SyntheticSampleFile {
  tableName: string;
  fileName: string;
  csvText: string;
}

function csvCell(val: string): string {
  if (val.includes(',') || val.includes('"') || val.includes('\n') || val.includes('\r')) {
    return `"${val.replaceAll('"', '""')}"`;
  }
  return val;
}

function row(fields: string[]): string {
  return fields.map(csvCell).join(',');
}

export function buildSyntheticSampleDataset(): SyntheticSampleFile[] {
  const countries = ['IN', 'US', 'DE', 'JP', 'SG', 'GB'];
  const tiers = ['free', 'pro', 'team', 'enterprise'];
  const names = ['Jörg Müller', 'Amélie O\'Connor', '山田 太郎', 'علي حسين', 'Priya Patel', 'Alex Example'];
  const currencies = ['USD', 'EUR', 'INR', 'GBP'];
  const statuses = ['paid', 'shipped', 'delivered', 'refunded'];

  const custLines = ['customer_id,full_name,email,phone,country,tier,notes'];
  const custIds: string[] = [];
  for (let i = 1; i <= 40; i++) {
    let id = String(i).padStart(5, '0');
    if (i === 18) id = '00005'; // 1 pre-existing duplicate PK group
    if (i === 33) id = ''; // 1 empty PK
    custIds.push(id);

    let notes = 'Synthetic standard profile';
    if (i === 3) notes = 'Quoted "VIP", comma,\nand multiline note 日本語';
    if (i === 7) notes = '=SUM(A1:A2)';
    if (i === 12) notes = '+CMD|\' /C calc\'!A0';
    if (i === 25) notes = 'Reference note mentions 00005 in text';

    custLines.push(
      row([
        id,
        names[i % names.length]!,
        `synthetic.${i}@example.invalid`,
        `+00-555-${String(i).padStart(4, '0')}`,
        countries[i % countries.length]!,
        tiers[i % tiers.length]!,
        notes,
      ])
    );
  }

  const validCustIds = custIds.filter((x) => x !== '');
  const ordLines = ['order_id,customer_id,amount,currency,status,created_at,shipping_note'];
  const ordIds: string[] = [];
  for (let i = 1; i <= 80; i++) {
    const oid = String(i).padStart(5, '0'); // overlaps raw customer_id strings intentionally
    ordIds.push(oid);
    let cid = validCustIds[(i * 7) % validCustIds.length]!;
    if (i === 20 || i === 61) cid = `99${String(i).padStart(5, '0')}`; // 2 pre-existing orphan FKs
    if (i === 40) cid = '';
    const amount = i % 11 === 0 ? `-${(i * 1.25).toFixed(2)}` : `${(18.5 + i * 3.1).toFixed(2)}`;
    const note = i % 19 === 0 ? 'Apt 4B, "North Wing"\nRing synthetic buzzer' : 'Standard delivery';
    ordLines.push(
      row([
        oid,
        cid,
        amount,
        currencies[i % currencies.length]!,
        statuses[i % statuses.length]!,
        `2026-12-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00Z`,
        note,
      ])
    );
  }

  const tktLines = ['ticket_id,customer_id,order_id,subject,body,priority,external_ref'];
  const priorities = ['low', 'medium', 'high', 'urgent'];
  for (let i = 1; i <= 50; i++) {
    const tid = String(i).padStart(5, '0');
    const cid = i === 45 ? '8800099' : validCustIds[(i * 5) % validCustIds.length]!;
    const oid = i % 10 === 0 ? '' : ordIds[(i * 3) % ordIds.length]!;
    const subj = i % 17 === 0 ? 'Inquiry with "quotes", delayed' : `Synthetic ticket #${String(i).padStart(5, '0')}`;
    const body = i === 9 ? '=HYPERLINK("http://example.invalid","doc")' : 'General synthetic support inquiry.';
    tktLines.push(row([tid, cid, oid, subj, body, priorities[i % priorities.length]!, tid]));
  }

  return [
    { tableName: 'customers', fileName: 'customers.csv', csvText: custLines.join('\n') + '\n' },
    { tableName: 'orders', fileName: 'orders.csv', csvText: ordLines.join('\n') + '\n' },
    { tableName: 'support_tickets', fileName: 'support_tickets.csv', csvText: tktLines.join('\n') + '\n' },
  ];
}
