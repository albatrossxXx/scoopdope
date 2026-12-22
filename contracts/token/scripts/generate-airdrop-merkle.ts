#!/usr/bin/env ts-node
/**
 * generate-airdrop-merkle.ts
 *
 * Reads a CSV of airdrop recipients (address,amount) and builds a Merkle tree
 * whose leaves match the on-chain leaf hashing used by the token contract:
 *
 *     leaf = sha256( recipient_address_bytes || amount_be_i128_bytes )
 *
 * Outputs a JSON document containing the Merkle root and a per-recipient proof.
 *
 * Usage:
 *   ts-node scripts/generate-airdrop-merkle.ts <input.csv> [output.json]
 *
 * CSV format (header optional):
 *   address,amount
 *   GABC...XYZ,1000000
 *   GDEF...UVW,2500000
 *
 * Notes:
 *   - `address` is the StrKey-encoded account address (G...).
 *   - `amount` is a signed 128-bit integer expressed in the token's smallest unit.
 *   - The leaf preimage is the raw 32-byte StrKey payload of the address
 *     followed by the 16-byte big-endian two's-complement encoding of the
 *     amount, matching `BytesN<32>` + `i128` serialisation in the contract.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';

// ---------------------------------------------------------------------------
// StrKey decoding (minimal, dependency-free implementation for G... addresses)
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error(`Invalid base32 character: ${char}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }

  return Buffer.from(out);
}

function crc16Xmodem(data: Buffer): number {
  let crc = 0x0000;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

/**
 * Decodes a Stellar StrKey account address (G...) into its raw 32-byte payload.
 */
function decodeAccountAddress(address: string): Buffer {
  const trimmed = address.trim();
  if (!trimmed.startsWith('G')) {
    throw new Error(`Expected an account address starting with "G", got: ${address}`);
  }

  const decoded = base32Decode(trimmed);
  if (decoded.length !== 35) {
    throw new Error(`Invalid StrKey length for address: ${address}`);
  }

  const versionByte = decoded[0];
  if (versionByte !== 6 << 3) {
    throw new Error(`Unexpected StrKey version byte for account address: ${address}`);
  }

  const payload = decoded.subarray(1, 33);
  const checksum = decoded.readUInt16LE(33);
  const expected = crc16Xmodem(decoded.subarray(0, 33));

  if (checksum !== expected) {
    throw new Error(`Invalid StrKey checksum for address: ${address}`);
  }

  return Buffer.from(payload);
}

// ---------------------------------------------------------------------------
// Leaf hashing (must match the contract)
// ---------------------------------------------------------------------------

/**
 * Encodes an i128 as 16 big-endian bytes using two's complement.
 */
function encodeI128(amount: bigint): Buffer {
  const MIN = -(1n << 127n);
  const MAX = (1n << 127n) - 1n;
  if (amount < MIN || amount > MAX) {
    throw new Error(`Amount out of i128 range: ${amount.toString()}`);
  }

  let value = amount;
  if (value < 0n) {
    value = (1n << 128n) + value;
  }

  const buf = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) {
    buf[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return buf;
}

/**
 * Computes the leaf hash: sha256(address_payload || amount_i128_be).
 */
function hashLeaf(address: string, amount: bigint): Buffer {
  const addressBytes = decodeAccountAddress(address);
  const amountBytes = encodeI128(amount);
  return createHash('sha256').update(addressBytes).update(amountBytes).digest();
}

/**
 * Computes the internal node hash: sha256(left || right).
 */
function hashPair(left: Buffer, right: Buffer): Buffer {
  return createHash('sha256').update(left).update(right).digest();
}

// ---------------------------------------------------------------------------
// Merkle tree
// ---------------------------------------------------------------------------

interface MerkleEntry {
  address: string;
  amount: string;
  leaf: Buffer;
  proof: Buffer[];
}

class MerkleTree {
  private readonly leaves: Buffer[];
  private readonly layers: Buffer[][];

  constructor(leaves: Buffer[]) {
    if (leaves.length === 0) {
      throw new Error('Cannot build a Merkle tree with no leaves');
    }

    this.leaves = leaves;
    this.layers = [leaves.slice()];

    let current = leaves.slice();
    while (current.length > 1) {
      const next: Buffer[] = [];
      for (let i = 0; i < current.length; i += 2) {
        const left = current[i];
        const right = i + 1 < current.length ? current[i + 1] : current[i];
        next.push(hashPair(left, right));
      }
      this.layers.push(next);
      current = next;
    }
  }

  getRoot(): Buffer {
    const top = this.layers[this.layers.length - 1];
    return top[0];
  }

  getProof(leafIndex: number): Buffer[] {
    if (leafIndex < 0 || leafIndex >= this.leaves.length) {
      throw new Error(`Leaf index out of range: ${leafIndex}`);
    }

    const proof: Buffer[] = [];
    let index = leafIndex;

    for (let layerIdx = 0; layerIdx < this.layers.length - 1; layerIdx++) {
      const layer = this.layers[layerIdx];
      const isRightNode = index % 2 === 1;
      const siblingIndex = isRightNode ? index - 1 : index + 1;

      if (siblingIndex < layer.length) {
        proof.push(layer[siblingIndex]);
      } else {
        // Odd layer: sibling is the node itself.
        proof.push(layer[index]);
      }

      index = Math.floor(index / 2);
    }

    return proof;
  }
}

// ---------------------------------------------------------------------------
// CSV parsing
// ---------------------------------------------------------------------------

interface Recipient {
  address: string;
  amount: bigint;
}

function parseCsv(content: string): Recipient[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new Error('CSV file is empty');
  }

  const recipients: Recipient[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = line.split(',').map((p) => p.trim());

    if (parts.length < 2) {
      throw new Error(`Malformed CSV row ${i + 1}: "${line}"`);
    }

    const [address, amountStr] = parts;

    // Skip an optional header row.
    if (i === 0 && /^address$/i.test(address) && /^amount$/i.test(amountStr)) {
      continue;
    }

    if (seen.has(address)) {
      throw new Error(`Duplicate recipient address in CSV: ${address}`);
    }
    seen.add(address);

    let amount: bigint;
    try {
      amount = BigInt(amountStr);
    } catch {
      throw new Error(`Invalid amount on row ${i + 1}: "${amountStr}"`);
    }

    if (amount <= 0n) {
      throw new Error(`Amount must be positive on row ${i + 1}: ${amountStr}`);
    }

    // Validate the address eagerly so errors surface before tree construction.
    decodeAccountAddress(address);

    recipients.push({ address, amount });
  }

  if (recipients.length === 0) {
    throw new Error('CSV contains no recipients');
  }

  return recipients;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const args = process.argv.slice(2);
  if (args.length < 1) {
    console.error('Usage: ts-node generate-airdrop-merkle.ts <input.csv> [output.json]');
    process.exit(1);
  }

  const inputPath = path.resolve(args[0]);
  const outputPath = args[1]
    ? path.resolve(args[1])
    : path.resolve(path.dirname(inputPath), 'airdrop-merkle.json');

  const csv = fs.readFileSync(inputPath, 'utf8');
  const recipients = parseCsv(csv);

  const leaves = recipients.map((r) => hashLeaf(r.address, r.amount));
  const tree = new MerkleTree(leaves);
  const root = tree.getRoot();

  const entries: MerkleEntry[] = recipients.map((r, idx) => ({
    address: r.address,
    amount: r.amount.toString(),
    leaf: leaves[idx],
    proof: tree.getProof(idx),
  }));

  const output = {
    root: root.toString('hex'),
    leafCount: recipients.length,
    claims: entries.map((entry) => ({
      address: entry.address,
      amount: entry.amount,
      leaf: entry.leaf.toString('hex'),
      proof: entry.proof.map((p) => p.toString('hex')),
    })),
  };

  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2) + '\n', 'utf8');

  console.log(`Merkle root: ${output.root}`);
  console.log(`Recipients:  ${output.leafCount}`);
  console.log(`Output:      ${outputPath}`);
}

main();