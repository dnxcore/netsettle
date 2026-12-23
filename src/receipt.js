// The receipt format, byte for byte what contracts/netsettle/src/receipt.rs verifies.
//
// A record is 112 bytes, big endian: payer id u16 | payee id u16 | seq u32 | total u64 |
// call digest [32] | Ed25519 signature [64]. `seq` and `total` are cumulative for the pair, so the
// newest record replaces all earlier ones.
import { Address, Keypair, StrKey, hash } from '@stellar/stellar-sdk';

export const RECORD_BYTES = 112;
const BODY_BYTES = 48;

const text = (s) => Buffer.from(s, 'utf8');
const uint = (bytes, value) => {
  const out = Buffer.alloc(bytes);
  if (bytes === 2) out.writeUInt16BE(value);
  else if (bytes === 4) out.writeUInt32BE(value);
  else out.writeBigUInt64BE(BigInt(value));
  return out;
};
const lengthPrefixed = (data) => [uint(4, data.length), data];

/** Binds signatures to one network, one contract and one token. */
export function context(networkPassphrase, contractId, tokenId) {
  return Buffer.from(hash(Buffer.concat([
    text('NETSETTLE:v2:context\0'),
    hash(text(networkPassphrase)),
    new Address(contractId).toScVal().toXDR(),
    new Address(tokenId).toScVal().toXDR(),
  ])));
}

/** What a receipt says about the call it pays for: the exact request and response bytes. */
export function callDigest(request, response) {
  return Buffer.from(hash(Buffer.concat([
    text('NETSETTLE:v2:call\0'),
    ...lengthPrefixed(text(request)),
    ...lengthPrefixed(text(response)),
  ])));
}

function body({ payer, payee, seq, total, digest }) {
  if (digest.length !== 32) throw new Error('the call digest must be 32 bytes');
  return Buffer.concat([uint(2, payer), uint(2, payee), uint(4, seq), uint(8, total), digest]);
}

const signedMessage = (ctx, bytes) => Buffer.concat([text('NETSETTLE:v2:receipt\0'), ctx, bytes]);

/** Returns the 112-byte record, signed with the payer's receipt key. */
export function signReceipt(ctx, keypair, terms) {
  const bytes = body(terms);
  return Buffer.concat([bytes, keypair.sign(signedMessage(ctx, bytes))]);
}

export function decodeReceipt(record) {
  if (record.length !== RECORD_BYTES) throw new Error(`a receipt is ${RECORD_BYTES} bytes`);
  return {
    payer: record.readUInt16BE(0),
    payee: record.readUInt16BE(2),
    seq: record.readUInt32BE(4),
    total: record.readBigUInt64BE(8),
    digest: record.subarray(16, BODY_BYTES),
    record,
  };
}

/** A verify-only Keypair for the 32-byte receipt key a member registered on the contract. */
export const receiptKey = (raw) => Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(raw)));

/** `publicKey` is the 32-byte receipt key the payer registered on the contract. */
export function verifyReceipt(ctx, publicKey, record) {
  return receiptKey(publicKey).verify(
    signedMessage(ctx, record.subarray(0, BODY_BYTES)), record.subarray(BODY_BYTES));
}

/** The order `settle` requires: by payer, payee, then sequence number. */
export function byPairThenSeq(a, b) {
  return a.payer - b.payer || a.payee - b.payee || a.seq - b.seq;
}
