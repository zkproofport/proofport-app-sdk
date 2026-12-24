#!/usr/bin/env node
/**
 * Writes scripts/signer-lists/binance-operators.json: the operator accounts
 * whose `attest(address)` transactions the Binance KYC circuit accepts. That
 * file is the ONE copy of the list. scripts/generate-signer-roots.mjs turns it
 * into core's BINANCE_SIGNER_SET, and every prover (the mobile app) builds its
 * tree from that export, so the order cannot differ between them.
 *
 *   node scripts/read-binance-operators.mjs --rpc <url> [--blocks <n,n,...>]
 *
 * The token contract keeps the operators as a role and cannot enumerate it, so
 * the list is read from the RoleGranted logs of the blocks that granted it, in
 * grant order (block, then log index). The default is the one grant block found
 * on 2026-12-24: the role's only admin, a Safe, sent three transactions in all,
 * and only block 20889895 changed the role after launch. When that Safe's nonce
 * is no longer 3 this script stops: look at what it sent, and pass --blocks with
 * every grant block, 20889895 included.
 *
 * A retired operator stays on the list: a mint is judged by who signed it then.
 * Whether the token is still held is the device statement's job. More than 256
 * (the circuit's tree) is an error. The RPC must serve logs at old blocks.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { ethers } from 'ethers';

const TOKEN = '0x2B09d47D550061f995A3b5C6F0Fd58005215D7c8';
const ADMIN_SAFE = '0x3b3cde73d5fdea0702b842111504a78c45adecab';
const ADMIN_SAFE_NONCE = 3n;
const GRANT_BLOCK = 20889895;
const OPERATOR_ROLE = ethers.id('OPERATOR_ROLE');
const GRANTED = ethers.id('RoleGranted(bytes32,address,address)');
const MAX = 256;

const args = process.argv.slice(2);
const flag = name => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[i + 1];
};
const url = flag('--rpc');
if (!url) throw new Error('Pass --rpc <url>.');
const given = flag('--blocks');
const blocks = given === undefined ? [GRANT_BLOCK] : given.split(',').map(Number);
if (!blocks.every(b => Number.isSafeInteger(b) && b > 0) || !blocks.includes(GRANT_BLOCK)) {
  throw new Error(`--blocks must be block numbers and include ${GRANT_BLOCK}.`);
}

async function rpc(method, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.result === undefined || j.result === null) throw new Error(`${method} failed: ${JSON.stringify(j.error)}`);
  return j.result;
}
const read = (to, signature, words = []) =>
  rpc('eth_call', [{ to, data: ethers.concat([ethers.id(signature).slice(0, 10), ...words]) }, 'latest']);

if (BigInt(await rpc('eth_chainId', [])) !== 56n) throw new Error('The RPC is not BNB Smart Chain.');
const nonce = BigInt(await read(ADMIN_SAFE, 'nonce()'));
if (nonce !== ADMIN_SAFE_NONCE && given === undefined) {
  throw new Error(`The role admin's nonce is ${nonce}, not ${ADMIN_SAFE_NONCE}: check what it sent and pass --blocks.`);
}

const operators = [];
for (const block of [...new Set(blocks)].sort((a, b) => a - b)) {
  const at = ethers.toQuantity(block);
  const logs = await rpc('eth_getLogs', [{ address: TOKEN, topics: [GRANTED, OPERATOR_ROLE], fromBlock: at, toBlock: at }]);
  if (logs.length === 0) throw new Error(`Block ${block} grants no operator.`);
  for (const log of logs.sort((a, b) => Number(a.logIndex) - Number(b.logIndex))) {
    const account = ethers.getAddress(ethers.dataSlice(log.topics[2], 12));
    if (!operators.includes(account)) operators.push(account);
  }
}
if (operators.length > MAX) throw new Error(`${operators.length} operators; the circuit's tree holds ${MAX}.`);

let current = 0;
for (const a of operators) if (BigInt(await read(TOKEN, 'isOperator(address)', [ethers.zeroPadValue(a, 32)])) === 1n) current += 1;

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const out = join(root, 'scripts/signer-lists/binance-operators.json');
mkdirSync(dirname(out), { recursive: true });
const basis = 'every account granted OPERATOR_ROLE, in grant order';
writeFileSync(out, JSON.stringify({ chainId: 56, token: TOKEN, basis, grantBlocks: [...new Set(blocks)], operators }, null, 2) + '\n');
console.log(`Wrote ${out}: ${operators.length} operators, ${current} hold the role now.`);
