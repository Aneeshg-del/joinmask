import type { CollisionEvent, CollisionReport, CryptoInfo } from '../types';

export class CollisionExhaustionError extends Error {
  public readonly domain: string;
  public readonly attempts: number;

  constructor(domain: string, attempts: number) {
    super(
      `Collision resolution exhausted for domain "${domain}" after ${attempts} attempts. Refusing to merge distinct identifiers.`
    );
    this.name = 'CollisionExhaustionError';
    this.domain = domain;
    this.attempts = attempts;
  }
}

export interface DigestFunction {
  (message: Uint8Array): Promise<Uint8Array>;
}

export interface PseudonymizerOptions {
  digestHexLength: number;
  maxCollisionAttempts: number;
  nullTokens: string[];
  maxCollisionSamples: number;
  testKeyBytes?: Uint8Array;
  /** Optional custom digest hook used exclusively in collision regression tests. */
  customDigestForTest?: DigestFunction;
}

const DOMAIN_VERSION = new TextEncoder().encode('JOINMASK-V1');
const HEX_LUT: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/**
 * Encodes (domain, value, counter) unambiguously using length-prefixed UTF-8 framing:
 *   "JOINMASK-V1" || uint32be(domainLen) || domain || uint32be(valueLen) || value || uint32be(counter)
 *
 * This prevents both cross-domain collisions and delimiter ambiguity (e.g. "a:b"+"c" vs "a"+"b:c").
 */
export function encodeDomainSeparatedInput(
  encoder: TextEncoder,
  domainBytes: Uint8Array,
  value: string,
  attempt: number
): Uint8Array {
  const valueBytes = encoder.encode(value);
  const totalLen = DOMAIN_VERSION.byteLength + 4 + domainBytes.byteLength + 4 + valueBytes.byteLength + 4;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);

  let offset = 0;
  buf.set(DOMAIN_VERSION, offset);
  offset += DOMAIN_VERSION.byteLength;

  view.setUint32(offset, domainBytes.byteLength, false);
  offset += 4;
  buf.set(domainBytes, offset);
  offset += domainBytes.byteLength;

  view.setUint32(offset, valueBytes.byteLength, false);
  offset += 4;
  buf.set(valueBytes, offset);
  offset += valueBytes.byteLength;

  view.setUint32(offset, attempt >>> 0, false);
  return buf;
}

function bytesToHexPrefix(bytes: Uint8Array, hexLength: number): string {
  let hex = '';
  const neededBytes = Math.ceil(hexLength / 2);
  for (let i = 0; i < neededBytes && i < bytes.length; i++) {
    hex += HEX_LUT[bytes[i]!]!;
  }
  return hex.length > hexLength ? hex.slice(0, hexLength) : hex;
}

interface DomainState {
  domainBytes: Uint8Array;
  forward: Map<string, string>;
  reverse: Map<string, string>;
  collisions: number;
}

export class SessionPseudonymizer {
  private readonly encoder = new TextEncoder();
  private readonly domains = new Map<string, DomainState>();
  private readonly nullSet: Set<string>;
  private readonly digestHexLength: number;
  private readonly maxCollisionAttempts: number;
  private readonly maxCollisionSamples: number;
  private readonly digestFn: DigestFunction;
  private readonly keyMode: CryptoInfo['keyMode'];

  private hmacInvocations = 0;
  private cacheHits = 0;
  private totalCollisionsResolved = 0;
  private maxAttemptsSeen = 0;
  private readonly collisionSamples: CollisionEvent[] = [];

  private constructor(
    digestFn: DigestFunction,
    keyMode: CryptoInfo['keyMode'],
    options: PseudonymizerOptions
  ) {
    if (options.digestHexLength < 1 || options.digestHexLength > 64) {
      throw new RangeError(`digestHexLength must be between 1 and 64, got ${options.digestHexLength}`);
    }
    this.digestFn = digestFn;
    this.keyMode = keyMode;
    this.digestHexLength = options.digestHexLength;
    this.maxCollisionAttempts = options.maxCollisionAttempts;
    this.maxCollisionSamples = options.maxCollisionSamples;
    this.nullSet = new Set(options.nullTokens);
  }

  public static async create(options: PseudonymizerOptions): Promise<SessionPseudonymizer> {
    if (options.customDigestForTest) {
      return new SessionPseudonymizer(options.customDigestForTest, 'explicit_test_key', options);
    }

    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new Error('Web Crypto API (crypto.subtle) is unavailable in this environment.');
    }

    let key: CryptoKey;
    let keyMode: CryptoInfo['keyMode'];

    if (options.testKeyBytes) {
      keyMode = 'explicit_test_key';
      const keyCopy = new Uint8Array(options.testKeyBytes.byteLength);
      keyCopy.set(options.testKeyBytes);
      key = await subtle.importKey(
        'raw',
        keyCopy,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
    } else {
      keyMode = 'ephemeral_non_extractable_session_key';
      key = await subtle.generateKey(
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
    }

    const digestFn: DigestFunction = async (message: Uint8Array): Promise<Uint8Array> => {
      const msgCopy = message.byteOffset === 0 && message.byteLength === message.buffer.byteLength
        ? (message as Uint8Array<ArrayBuffer>)
        : new Uint8Array(message);
      const sig = await subtle.sign('HMAC', key, msgCopy);
      return new Uint8Array(sig);
    };

    return new SessionPseudonymizer(digestFn, keyMode, options);
  }

  public isNullOrEmpty(value: string): boolean {
    return this.nullSet.has(value);
  }

  private getDomain(domain: string): DomainState {
    let state = this.domains.get(domain);
    if (!state) {
      state = {
        domainBytes: this.encoder.encode(domain),
        forward: new Map<string, string>(),
        reverse: new Map<string, string>(),
        collisions: 0,
      };
      this.domains.set(domain, state);
    }
    return state;
  }

  /**
   * Computes a consistent pseudonym for (domain, sourceValue).
   * Preserves null/empty tokens verbatim so they never become fake matched IDs.
   * Explicitly checks bidirectional uniqueness to prevent collisions from merging distinct inputs.
   */
  public async pseudonymize(domain: string, sourceValue: string, prefix = ''): Promise<string> {
    if (this.nullSet.has(sourceValue)) {
      return sourceValue;
    }

    const state = this.getDomain(domain);
    const cached = state.forward.get(sourceValue);
    if (cached !== undefined) {
      this.cacheHits++;
      return cached;
    }

    const safePrefix = prefix || `${domain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'id'}_`;

    for (let attempt = 0; attempt < this.maxCollisionAttempts; attempt++) {
      const input = encodeDomainSeparatedInput(this.encoder, state.domainBytes, sourceValue, attempt);
      const digest = await this.digestFn(input);
      this.hmacInvocations++;

      const candidate = `${safePrefix}${bytesToHexPrefix(digest, this.digestHexLength)}`;
      const existingSource = state.reverse.get(candidate);

      if (existingSource === undefined) {
        state.forward.set(sourceValue, candidate);
        state.reverse.set(candidate, sourceValue);
        if (attempt > 0) {
          this.totalCollisionsResolved++;
          state.collisions++;
          if (attempt + 1 > this.maxAttemptsSeen) {
            this.maxAttemptsSeen = attempt + 1;
          }
          if (this.collisionSamples.length < this.maxCollisionSamples) {
            this.collisionSamples.push({
              domainLabel: domain,
              attempts: attempt + 1,
              resolution: 'rehashed_with_counter',
            });
          }
        }
        return candidate;
      }

      // If existingSource !== sourceValue, we hit an output collision and must rehash with attempt+1.
    }

    throw new CollisionExhaustionError(domain, this.maxCollisionAttempts);
  }

  /**
   * Pre-computes pseudonyms for a batch of distinct values in bounded parallel chunks
   * to saturate Web Crypto throughput while keeping collision resolution deterministic.
   * Note: Collision checking and map insertion happen strictly in original input order.
   */
  public async warmBatch(
    domain: string,
    values: Iterable<string>,
    prefix = '',
    concurrency = 64
  ): Promise<void> {
    const state = this.getDomain(domain);
    const pending: string[] = [];
    const seenInBatch = new Set<string>();

    for (const v of values) {
      if (this.nullSet.has(v)) continue;
      if (state.forward.has(v)) continue;
      if (seenInBatch.has(v)) continue;
      seenInBatch.add(v);
      pending.push(v);
    }

    const safePrefix = prefix || `${domain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'id'}_`;

    for (let i = 0; i < pending.length; i += concurrency) {
      const slice = pending.slice(i, i + concurrency);
      const digests = await Promise.all(
        slice.map((val) => {
          const input = encodeDomainSeparatedInput(this.encoder, state.domainBytes, val, 0);
          return this.digestFn(input);
        })
      );
      this.hmacInvocations += slice.length;

      // Insert strictly in deterministic order; fall back to collision loop if colliding.
      for (let j = 0; j < slice.length; j++) {
        const val = slice[j]!;
        if (state.forward.has(val)) continue;
        const candidate = `${safePrefix}${bytesToHexPrefix(digests[j]!, this.digestHexLength)}`;
        if (!state.reverse.has(candidate)) {
          state.forward.set(val, candidate);
          state.reverse.set(candidate, val);
        } else {
          // Rare collision path: resolve explicitly starting at attempt 1
          await this.resolveCollision(state, domain, val, safePrefix, 1);
        }
      }
    }
  }

  private async resolveCollision(
    state: DomainState,
    domain: string,
    sourceValue: string,
    safePrefix: string,
    startAttempt: number
  ): Promise<string> {
    for (let attempt = startAttempt; attempt < this.maxCollisionAttempts; attempt++) {
      const input = encodeDomainSeparatedInput(this.encoder, state.domainBytes, sourceValue, attempt);
      const digest = await this.digestFn(input);
      this.hmacInvocations++;
      const candidate = `${safePrefix}${bytesToHexPrefix(digest, this.digestHexLength)}`;
      if (!state.reverse.has(candidate)) {
        state.forward.set(sourceValue, candidate);
        state.reverse.set(candidate, sourceValue);
        this.totalCollisionsResolved++;
        state.collisions++;
        if (attempt + 1 > this.maxAttemptsSeen) {
          this.maxAttemptsSeen = attempt + 1;
        }
        if (this.collisionSamples.length < this.maxCollisionSamples) {
          this.collisionSamples.push({
            domainLabel: domain,
            attempts: attempt + 1,
            resolution: 'rehashed_with_counter',
          });
        }
        return candidate;
      }
    }
    throw new CollisionExhaustionError(domain, this.maxCollisionAttempts);
  }

  public getSourceValuesForDomain(domain: string): IterableIterator<string> {
    return this.getDomain(domain).forward.keys();
  }

  public getMaskedValuesForDomain(domain: string): Set<string> {
    return new Set(this.getDomain(domain).reverse.keys());
  }

  public getForwardMap(domain: string): ReadonlyMap<string, string> {
    return this.getDomain(domain).forward;
  }

  public getDomainNames(): string[] {
    return Array.from(this.domains.keys());
  }

  public getCollisionReport(domainLabelMap?: ReadonlyMap<string, string>): CollisionReport {
    const labelFor = (domain: string): string => domainLabelMap?.get(domain) ?? 'domain_unknown';
    const byDomainLabel: Record<string, number> = {};
    for (const [domain, state] of this.domains) {
      byDomainLabel[labelFor(domain)] = state.collisions;
    }
    return {
      totalCollisionsResolved: this.totalCollisionsResolved,
      totalUnresolvedCollisions: 0,
      maxAttemptsSeen: this.maxAttemptsSeen,
      byDomainLabel,
      samples: this.collisionSamples.map((ev) => ({
        domainLabel: labelFor(ev.domainLabel),
        attempts: ev.attempts,
        resolution: ev.resolution,
      })),
    };
  }

  public getCryptoInfo(): CryptoInfo {
    let unique = 0;
    for (const state of this.domains.values()) {
      unique += state.forward.size;
    }
    return {
      algorithm: 'HMAC-SHA256',
      keyMode: this.keyMode,
      digestHexLength: this.digestHexLength,
      effectiveBits: this.digestHexLength * 4,
      domainSeparation: 'length_prefixed_utf8_v1',
      uniqueIdentifiersProcessed: unique,
      hmacInvocations: this.hmacInvocations,
      cacheHits: this.cacheHits,
    };
  }

  public clearSessionMaps(): void {
    for (const state of this.domains.values()) {
      state.forward.clear();
      state.reverse.clear();
    }
    this.domains.clear();
  }
}
