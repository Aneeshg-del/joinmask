import { describe, expect, it } from 'vitest';
import {
  CollisionExhaustionError,
  encodeDomainSeparatedInput,
  SessionPseudonymizer,
} from '../src/crypto/pseudonymizer';

describe('Domain-separated HMAC-SHA256 pseudonymizer & collision handling', () => {
  it('produces deterministic pseudonyms within a session key and distinct ones across session keys', async () => {
    const testKeyA = new Uint8Array(32).fill(0x11);
    const testKeyB = new Uint8Array(32).fill(0x22);

    const p1 = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: ['', 'NULL'],
      maxCollisionSamples: 10,
      testKeyBytes: testKeyA,
    });
    const p2 = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: ['', 'NULL'],
      maxCollisionSamples: 10,
      testKeyBytes: testKeyA,
    });
    const p3 = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: ['', 'NULL'],
      maxCollisionSamples: 10,
      testKeyBytes: testKeyB,
    });

    const a1 = await p1.pseudonymize('customer_id', '00123', 'cust_');
    const a2 = await p1.pseudonymize('customer_id', '00123', 'cust_');
    const sameKeyOtherInstance = await p2.pseudonymize('customer_id', '00123', 'cust_');
    const differentKey = await p3.pseudonymize('customer_id', '00123', 'cust_');

    expect(a1).toBe(a2);
    expect(a1).toBe(sameKeyOtherInstance);
    expect(a1).not.toBe(differentKey);
    expect(p1.getCryptoInfo().cacheHits).toBe(1);
    expect(p1.getCryptoInfo().hmacInvocations).toBe(1);
  });

  it('prevents leading-zero values from collapsing into unpadded values', async () => {
    const p = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: [''],
      maxCollisionSamples: 10,
    });

    const m1 = await p.pseudonymize('customer_id', '00123', 'cust_');
    const m2 = await p.pseudonymize('customer_id', '0123', 'cust_');
    const m3 = await p.pseudonymize('customer_id', '123', 'cust_');

    expect(new Set([m1, m2, m3]).size).toBe(3);
  });

  it('preserves null and empty tokens verbatim without pseudonymizing them', async () => {
    const p = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: ['', 'NULL', 'N/A'],
      maxCollisionSamples: 10,
    });

    expect(await p.pseudonymize('order_id', '', 'ord_')).toBe('');
    expect(await p.pseudonymize('order_id', 'NULL', 'ord_')).toBe('NULL');
    expect(await p.pseudonymize('order_id', 'N/A', 'ord_')).toBe('N/A');
    expect(p.getCryptoInfo().hmacInvocations).toBe(0);
  });

  it('isolates identical values across unrelated identifier domains and avoids delimiter ambiguity', async () => {
    const enc = new TextEncoder();
    const f1 = encodeDomainSeparatedInput(enc, enc.encode('a:b'), 'c', 0);
    const f2 = encodeDomainSeparatedInput(enc, enc.encode('a'), 'b:c', 0);
    const sameBytes = f1.length === f2.length && f1.every((byte, idx) => byte === f2[idx]);
    expect(sameBytes).toBe(false);

    const p = await SessionPseudonymizer.create({
      digestHexLength: 16,
      maxCollisionAttempts: 64,
      nullTokens: [''],
      maxCollisionSamples: 10,
    });

    // Same raw value "00100" in 3 unrelated domains, even with identical empty prefix override
    const d1 = await p.pseudonymize('customer_id', '00100', 'id_');
    const d2 = await p.pseudonymize('order_id', '00100', 'id_');
    const d3 = await p.pseudonymize('ticket_id', '00100', 'id_');

    expect(new Set([d1, d2, d3]).size).toBe(3);
  });

  it('explicitly detects and resolves forced output identifier collisions without merging distinct IDs', async () => {
    // Custom digest returns 0xAA on attempt 0 for every value (100% collision),
    // and unique bytes derived from the full message on attempt >= 1.
    const forcedCollisionDigest = async (message: Uint8Array): Promise<Uint8Array> => {
      const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
      const attempt = view.getUint32(message.byteLength - 4, false);
      if (attempt === 0) {
        return new Uint8Array([0xaa, 0xbb]);
      }
      // Deterministic unique byte hash from message content
      let h = 2166136261;
      for (const b of message) {
        h ^= b;
        h = Math.imul(h, 16777619);
      }
      return new Uint8Array([(h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff]);
    };

    const p = await SessionPseudonymizer.create({
      digestHexLength: 4,
      maxCollisionAttempts: 32,
      nullTokens: [''],
      maxCollisionSamples: 10,
      customDigestForTest: forcedCollisionDigest,
    });

    const m1 = await p.pseudonymize('customer_id', '00001', 'cust_');
    const m2 = await p.pseudonymize('customer_id', '00002', 'cust_');
    const m3 = await p.pseudonymize('customer_id', '00003', 'cust_');
    const m1Again = await p.pseudonymize('customer_id', '00001', 'cust_');

    expect(m1).toBe('cust_aabb');
    expect(m1Again).toBe(m1);
    expect(new Set([m1, m2, m3]).size).toBe(3);

    const coll = p.getCollisionReport();
    expect(coll.totalCollisionsResolved).toBe(2);
    expect(coll.totalUnresolvedCollisions).toBe(0);
    expect(coll.byDomainLabel.domain_unknown).toBe(2);
  });

  it('throws CollisionExhaustionError when collision space is exhausted instead of merging', async () => {
    const constantDigest = async (): Promise<Uint8Array> => new Uint8Array([0x00]);
    const p = await SessionPseudonymizer.create({
      digestHexLength: 2,
      maxCollisionAttempts: 5,
      nullTokens: [''],
      maxCollisionSamples: 5,
      customDigestForTest: constantDigest,
    });

    await p.pseudonymize('customer_id', '00001', 'cust_');
    await expect(p.pseudonymize('customer_id', '00002', 'cust_')).rejects.toThrow(
      CollisionExhaustionError
    );
  });
});
