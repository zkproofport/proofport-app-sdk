/**
 * The OPRF key hash a verifier accepts, per environment and proof type. ONE
 * table, and the only place a key hash is written (the lookup is ./oprfKeys;
 * the data sits apart so a test can replace it without replacing the lookup).
 *
 * Why it is pinned: a circuit accepts an OPRF answer from ANY key that is
 * consistent with itself (circuits/oprf-nullifier-libs/README.md, "What a
 * verifier checks"). A proof under another key hash proves nothing about the
 * nullifier -- whoever holds that key can compute every address's nullifier
 * under it. So every verify path compares the proof's `oprf_key_hash` with
 * the row below, and a lookup that finds no row is an error naming what was
 * asked, never another environment's or another circuit's key.
 *
 * Rows (as of 2026-12-12):
 * - staging and local, four proof types: TACEO's STAGING network
 *   (eu.node{0,1,2}.test.starter.oprf.taceo.network, module `zkproofport`,
 *   threshold 2, no API key; each request names its proof type and carries
 *   our request proof). That network holds ONE KEY PER PROOF TYPE, and a
 *   request's `proofType` picks it (OPRF_PROOF_TYPES below). Public keys, as
 *   the staging nodes returned them with live answers on 2026-12-12
 *   (TACEO_STAGING_OPRF_KEYS); each hash below is Poseidon2_t3(DS_key, x, y)[1]
 *   of its key, and a test recomputes every one from its x, y.
 * - staging and local, dojang_playground: a development-only circuit with no
 *   staging key, so it stays on TACEO's PUBLIC TEST NETWORK (`basic` module;
 *   node{0,1,2}.eu.test.oprf.taceo.network, threshold 2, public test API key)
 *   and has no proof type. Public key, as the nodes return it with every
 *   answer:
 *     x 0x162fc76f99b6baa49ae260bbfac6c3a5657738bdd46f387dfa820beee7ab789e
 *     y 0x0f3d63eee4a861343e2397cfe40f21dbd95a4c780bc538c82ececa1e1549558e
 *   recorded 2026-11-17 (circuits-dev.md, "Re-checked 2026-11-17") and again
 *   2026-11-18 by proofport-oprf's taceo_testnet client for a random address
 *   (src/__tests__/fixtures/oprf-vectors.json `network`, whose DLog proof and
 *   nullifier core's own client verifies). That network has one key for every
 *   module and request.
 * - production: no row. TACEO's production network has issued no key for
 *   this integration yet. Until it does, every wallet credential proof
 *   verified for production is refused, by name.
 *
 * Changing a row changes every nullifier under it: the same wallet gets a new
 * nullifier, so a dApp's "already used" list stops matching. Never "rotate"
 * a row; TACEO reshares without changing the key.
 */
import type { OprfCircuitId } from './oprfLayouts';

/** Where a proof is verified for. Same names as the SDK's environments. */
export type OprfEnvironment = 'production' | 'staging' | 'local';

export const OPRF_ENVIRONMENTS: readonly OprfEnvironment[] = Object.freeze(['production', 'staging', 'local'] as const);

/** Poseidon2_t3(DS_key, D.x, D.y)[1] of TACEO's public test network key (above). */
export const TACEO_TESTNET_OPRF_KEY_HASH = '0x039ecd4ea1875bb5c7f7a1bfae692cab271e3f3f25df4e5ab691fcb17586e6d1';

/** That key itself, for a client that wants to compare the point before hashing it. */
export const TACEO_TESTNET_OPRF_PUBLIC_KEY = Object.freeze({
  x: '0x162fc76f99b6baa49ae260bbfac6c3a5657738bdd46f387dfa820beee7ab789e',
  y: '0x0f3d63eee4a861343e2397cfe40f21dbd95a4c780bc538c82ececa1e1549558e',
});

/** The proof type names TACEO's staging network knows (a request's `proofType`). */
export type OprfProofType = 'coinbase-kyc' | 'coinbase-country' | 'upbit-kyc' | 'human-passport';

/** The circuits whose staging key lives on TACEO's staging network. */
export type OprfStagingCircuitId = Exclude<OprfCircuitId, 'dojang_playground'>;

const COINBASE_KYC_STAGING_KEY = Object.freeze({
  proofType: 'coinbase-kyc' as const,
  keyHash: '0x2017e23a0f09fa9fcf236e18814ae9d2456a566a93eb9b711a31a30880984662',
  publicKey: Object.freeze({
    x: '0x23f93d0a9b6bf6edf0b03cfcdd98771438925e58704ffd081dcf862cfca87e16',
    y: '0x2b68df322517d46b0a3a1a48954434cc4f13438ec7b2907f0e99d15265543ac8',
  }),
});

/**
 * TACEO's staging network keys, one per proof type, keyed by the circuit that
 * uses it: the proof type a request names, the public key the nodes answered
 * with on 2026-12-12, and its key hash Poseidon2_t3(DS_key, x, y)[1].
 */
export const TACEO_STAGING_OPRF_KEYS: Readonly<
  Record<OprfStagingCircuitId, Readonly<{ proofType: OprfProofType; keyHash: string; publicKey: Readonly<{ x: string; y: string }> }>>
> = Object.freeze({
  coinbase_attestation: COINBASE_KYC_STAGING_KEY,
  coinbase_country_attestation: Object.freeze({
    proofType: 'coinbase-country',
    keyHash: '0x2ef26b3f9aafed09448475952b6e08b04d9e38ef6379fd51b9504ef936818edc',
    publicKey: Object.freeze({
      x: '0x0b549ae4f63c61189b28aa9ecbeebeb91cc650e1ec5b27368fd6d4143b3dba90',
      y: '0x178da57c6ffd3daaad71751aef079052eb262bc86dc20b1832363d0f073a3cd8',
    }),
  }),
  giwa_attestation: Object.freeze({
    proofType: 'upbit-kyc',
    keyHash: '0x1b3db1bf23c48b9d61663f78f3d92e9ff942954143b0c445e6bf2be86ffb1c48',
    publicKey: Object.freeze({
      x: '0x23f8c644c8e2e1cf62e752d5d79b3c91f9a3f6755bad79d2ff1e73b852313a58',
      y: '0x2cbeffd045b7f96715a996df0b329592806f2f7935bc97345acdc55a431d4f93',
    }),
  }),
  human_passport_score: Object.freeze({
    proofType: 'human-passport',
    keyHash: '0x014c1e610816cf3f6ef63e32baa4f2354f904bb44c1b146ec809207d668e5a7c',
    publicKey: Object.freeze({
      x: '0x2ea3fd49731cb0d301e3dd19aadc2b44e8835ae3808c6489c4e8c3b933913698',
      y: '0x14e3bb87bef28e04c4a0f59bf9cd678197d0978a5f9326ba571284cfd6d262de',
    }),
  }),
  // TEMPORARY (user decision 2026-12-24): the staging network has no key for
  // Binance KYC yet, so it borrows Coinbase KYC's. The nullifier is a function
  // of (key, wallet, domain, scope) and nothing else, so while this row stands
  // one wallet's Coinbase KYC and Binance KYC proofs for the same domain and
  // scope carry the SAME nullifier. Replace the row, and only this row, when
  // the proof type gets its own key; every Binance nullifier changes then.
  binance_attestation: COINBASE_KYC_STAGING_KEY,
} as const);

const staging = (): Readonly<Record<OprfCircuitId, string>> =>
  Object.freeze({
    coinbase_attestation: TACEO_STAGING_OPRF_KEYS.coinbase_attestation.keyHash,
    coinbase_country_attestation: TACEO_STAGING_OPRF_KEYS.coinbase_country_attestation.keyHash,
    giwa_attestation: TACEO_STAGING_OPRF_KEYS.giwa_attestation.keyHash,
    dojang_playground: TACEO_TESTNET_OPRF_KEY_HASH,
    human_passport_score: TACEO_STAGING_OPRF_KEYS.human_passport_score.keyHash,
    binance_attestation: TACEO_STAGING_OPRF_KEYS.binance_attestation.keyHash,
  } satisfies Record<OprfCircuitId, string>);

/**
 * environment -> circuit -> the key hash its proofs must carry. `null`: no
 * key exists for that environment, so nothing verifies there.
 */
export const OPRF_KEY_HASHES: Readonly<Record<OprfEnvironment, Readonly<Record<OprfCircuitId, string>> | null>> = Object.freeze({
  production: null,
  staging: staging(),
  local: staging(),
});

const stagingProofTypes = (): Readonly<Record<OprfCircuitId, OprfProofType | null>> =>
  Object.freeze({
    coinbase_attestation: TACEO_STAGING_OPRF_KEYS.coinbase_attestation.proofType,
    coinbase_country_attestation: TACEO_STAGING_OPRF_KEYS.coinbase_country_attestation.proofType,
    giwa_attestation: TACEO_STAGING_OPRF_KEYS.giwa_attestation.proofType,
    dojang_playground: null,
    human_passport_score: TACEO_STAGING_OPRF_KEYS.human_passport_score.proofType,
    binance_attestation: TACEO_STAGING_OPRF_KEYS.binance_attestation.proofType,
  } satisfies Record<OprfCircuitId, OprfProofType | null>);

/**
 * environment -> circuit -> the `proofType` an OPRF request names, which
 * selects the circuit's key on the network. `null` for a circuit: it is
 * evaluated on TACEO's public test network, which takes no proof type. `null`
 * for an environment: no network serves it (same as OPRF_KEY_HASHES).
 */
export const OPRF_PROOF_TYPES: Readonly<Record<OprfEnvironment, Readonly<Record<OprfCircuitId, OprfProofType | null>> | null>> = Object.freeze({
  production: null,
  staging: stagingProofTypes(),
  local: stagingProofTypes(),
});
