/**
 * Binance KYC (`binance_attestation`): a device-signed statement that the
 * wallet held exactly one BABT at `attested_at`, the last of 133 public inputs
 * (circuits binance-libs/src/statement.nr), and a mint signed by one of the
 * listed operators.
 *
 * Matrix:
 *   count        133; 0, 132, 134, 192 and a non-array refused
 *   root         the operators' root accepted; Coinbase's and GIWA's refused
 *   attested_at  900 s behind / 300 s ahead accepted, one second more refused;
 *                0, 2^64 - 1, 2^64, HTML, an empty string refused
 *   OPRF key     the staging row only: another circuit's key hash refused, the
 *                borrowed row changes no other circuit's
 *   verifier     the pinned chain 97 contract of the proof's signer variant only: a contract the response
 *                names, another chain and another key are refused
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ethers } from 'ethers';
import {
  BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT,
  BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as L,
  BINANCE_SIGNER_SET,
  CIRCUIT_ISSUER_CHECKS,
  COINBASE_SIGNER_SET,
  GIWA_SIGNER_SET,
  OPRF_KEY_HASHES,
  TACEO_STAGING_OPRF_KEYS,
  checkBinanceAttestationProof,
  checkProofIssuer,
  oprfNullifier,
  oprfQuery,
  verifyProofOnChain,
} from '../verifier';
import { ProofportSDK } from '../ProofportSDK';
import { verifyProofOffChain } from '../offChainVerifier';
import { attestationInputs } from './helpers/signerFixtures';

const Contract = ethers.Contract as unknown as ReturnType<typeof vi.fn>;
const NOW = 1_800_000_000;
const ENV = { oprfEnvironment: 'staging' };
const PROOF = '0x' + 'ab'.repeat(10304);
const field = (v: bigint | number) => '0x' + BigInt(v).toString(16).padStart(64, '0');
const at = (value: string) => {
  const inputs = attestationInputs('binance_attestation');
  inputs[L.ATTESTED_AT] = value;
  return inputs;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
  Contract.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('has 133 fields, attested_at last, and this check in the issuer table', () => {
  expect(BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT).toBe(133);
  expect(L).toMatchObject({ OPRF_KEY_HASH: 128, OPRF_DOMAIN: 129, SCOPE: 130, NULLIFIER: 131, ATTESTED_AT: 132 });
  expect(CIRCUIT_ISSUER_CHECKS.binance_attestation).toBe(checkBinanceAttestationProof);
});

describe('count', () => {
  it.each([[0], [132], [134], [192]])('refuses %i inputs', async n => {
    expect(await checkBinanceAttestationProof(Array.from({ length: n }, () => field(0)))).toEqual({ ok: false, error: `Expected 133 public inputs; got ${n}.` });
  });
  it('refuses a non-array', async () => {
    expect((await checkBinanceAttestationProof(null as unknown as string[])).ok).toBe(false);
  });
});

describe('operator list', () => {
  it('holds between 1 and 256 distinct addresses, in grant order (the order decides the root)', () => {
    const s = BINANCE_SIGNER_SET.signers.map(a => BigInt(a));
    expect(s.length).toBeGreaterThan(0);
    expect(s.length).toBeLessThanOrEqual(256);
    expect(new Set(s).size).toBe(s.length);
    // The first and the last account the grant transaction (block 20889895) names.
    expect([s[0], s[s.length - 1]]).toEqual([BigInt('0x9de7b11c9bec174488ad6790327c69fc16a34de9'), BigInt('0xb5f7d3c5b915648b49eae343de293b51a31a2be5')]);
    expect(BINANCE_SIGNER_SET.root).toBe('0xb946b9871beba76f671c96ac51af6b36a884695bb4a4d43b4951601ce773d9ba');
  });
  it.each([['Coinbase', COINBASE_SIGNER_SET.root], ['GIWA', GIWA_SIGNER_SET.root]])("refuses %s's root", async (_n, root) => {
    expect(await checkBinanceAttestationProof(attestationInputs('binance_attestation', root))).toEqual({
      ok: false, error: expect.stringMatching(/is not the root of Binance's published signers/),
    });
  });
});

describe('attested_at', () => {
  it.each([[-900, true], [-901, false], [0, true], [300, true], [301, false]])('%i s from the clock: ok = %s', async (d, ok) => {
    expect((await checkBinanceAttestationProof(at(field(NOW + d)))).ok).toBe(ok);
  });
  it.each([['zero', field(0)], ['u64 max', field((1n << 64n) - 1n)], ['2^64', field(1n << 64n)], ['HTML', '<script>'], ['empty', '']])('refuses %s', async (_n, v) => {
    expect((await checkBinanceAttestationProof(at(v))).ok).toBe(false);
  });
});

describe('the borrowed OPRF key', () => {
  it('is Coinbase KYC staging\'s row, and no other circuit shares a key', () => {
    expect(TACEO_STAGING_OPRF_KEYS.binance_attestation).toBe(TACEO_STAGING_OPRF_KEYS.coinbase_attestation);
    const { binance_attestation: _borrowed, ...others } = OPRF_KEY_HASHES.staging!;
    expect(new Set(Object.values(others)).size).toBe(Object.keys(others).length);
  });
  it('accepts a proof under it and refuses every other circuit\'s key', async () => {
    const good = at(field(NOW));
    expect(await checkProofIssuer('binance_attestation', good, ENV)).toEqual({ ok: true });
    for (const id of ['coinbase_country_attestation', 'giwa_attestation', 'human_passport_score', 'dojang_playground'] as const) {
      const other = [...good];
      other[L.OPRF_KEY_HASH] = OPRF_KEY_HASHES.staging![id];
      expect((await checkProofIssuer('binance_attestation', other, ENV)).ok, id).toBe(false);
    }
  });
  it('gives one wallet the same nullifier in both circuits: the query and output name no circuit', () => {
    // oprfQuery and oprfNullifier take (address, domain, scope) and the answer
    // under the key; there is no circuit argument to tell two proofs apart.
    const q = oprfQuery({ address: '0x' + '11'.repeat(20), domain: field(1), scope: field(2) });
    const answer = TACEO_STAGING_OPRF_KEYS.coinbase_attestation.publicKey; // any curve point stands in
    const nullifierFor = (id: 'coinbase_attestation' | 'binance_attestation') =>
      [TACEO_STAGING_OPRF_KEYS[id].keyHash, oprfNullifier(q, answer)];
    expect(nullifierFor('binance_attestation')).toEqual(nullifierFor('coinbase_attestation'));
  });
});

describe('the pinned verifier', () => {
  const PINNED = '0x07fbd7ec04a30e52bcf63d7beb89af7248e21446'; // circuits deployments/97/BinanceAttestation.json
  const parsed = () => ({ proofHex: PROOF, publicInputsHex: at(field(NOW)), numPublicInputs: 133 });

  it('a fresh proof reaches the BNB Smart Chain testnet contract', async () => {
    const r = await verifyProofOnChain('binance_attestation', parsed(), {}, { chainId: 97 }, undefined, ENV);
    expect(r).toMatchObject({ valid: true });
    expect(Contract).toHaveBeenCalledTimes(1);
    expect(String(Contract.mock.calls[0][0]).toLowerCase()).toBe(PINNED);
  });
  it.each([
    ['android', '0xe67d6164cb401f0755c288d79ee8408955557542'], // circuits deployments/97/BinanceAttestationAndroid.json
    ['android_factory', '0x4502104005440668bb05221dd0cd7cf05f1ec0c2'], // .../BinanceAttestationAndroidFactory.json
  ] as const)("%s: an Android proof reaches its own package's contract, never the iPhone's", async (signerVariant, pinned) => {
    const android = { ...parsed(), proofHex: '0x' + 'ab'.repeat(10688) };
    const r = await verifyProofOnChain('binance_attestation', android, {}, { chainId: 97 }, undefined, { ...ENV, signerVariant });
    expect(r).toMatchObject({ valid: true });
    expect(Contract).toHaveBeenCalledTimes(1);
    expect(String(Contract.mock.calls[0][0]).toLowerCase()).toBe(pinned);
    Contract.mockClear();
    const other = await verifyProofOnChain('binance_attestation', android, {}, { chainId: 56 }, undefined, { ...ENV, signerVariant });
    expect(other).toMatchObject({ valid: false, error: expect.stringMatching(/binance_attestation/) });
    expect(Contract).not.toHaveBeenCalled();
  });
  it('a contract the response names is never called', async () => {
    const other = '0x' + '22'.repeat(20);
    await verifyProofOnChain('binance_attestation', parsed(), {}, { chainId: 97, verifierAddress: other }, undefined, ENV);
    for (const call of Contract.mock.calls) expect(String(call[0]).toLowerCase()).toBe(PINNED);
  });
  it('any other chain is refused by name and no contract is called', async () => {
    for (const chainId of [56, 84532, 91342]) {
      const r = await verifyProofOnChain('binance_attestation', parsed(), {}, { chainId }, undefined, ENV);
      expect(r, String(chainId)).toMatchObject({ valid: false, error: expect.stringMatching(/binance_attestation/) });
    }
    expect(Contract).not.toHaveBeenCalled();
  });
  it('off-chain refuses a key that is not the recorded one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(1888))));
    const r = await verifyProofOffChain('binance_attestation', PROOF, at(field(NOW)), ENV);
    expect(r.valid).toBe(false);
  });
  it('the SDK lists the circuit', () => {
    expect(ProofportSDK.create('staging').getSupportedCircuits()).toContain('binance_attestation');
  });
});
