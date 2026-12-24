/**
 * On-chain verification utilities for ZKProofport SDK
 *
 * Compatible with both ethers v5 and v6.
 */

import { ethers } from 'ethers';
import type { CircuitType, ParsedProof, VerifierContract } from './types';
import { VERIFIER_ABI, RPC_ENDPOINTS, OIDC_DOMAIN_ATTESTATION_PUBLIC_INPUT_LAYOUT } from './chain';
import { ALL_CIRCUIT_IDS, isCircuitId, resolveSignerVariant, type CircuitId, type SignerVariant } from './circuits';
import { getAcceptedVerifiers, sameAddress } from './pinnedVerifiers';
import { checkProofIssuer } from './issuerChecks';
import { oprfLayoutOf, readFieldPublicInput, type OprfCircuitId } from './oprfLayouts';
import type { ProofCheckOptions } from './issuerChecks';

// ethers v5/v6 compatibility shims
const _ethers = ethers as any;

/** @internal ethers v5/v6 compatibility shim */
function hexZeroPad(value: string, length: number): string {
  // v6: ethers.zeroPadValue, v5: ethers.utils.hexZeroPad
  if (typeof _ethers.zeroPadValue === 'function') return _ethers.zeroPadValue(value, length);
  if (_ethers.utils?.hexZeroPad) return _ethers.utils.hexZeroPad(value, length);
  // manual fallback
  const hex = value.startsWith('0x') ? value.slice(2) : value;
  return '0x' + hex.padStart(length * 2, '0');
}

/** @internal ethers v5/v6 compatibility shim */
function createJsonRpcProvider(url: string) {
  // v6: ethers.JsonRpcProvider, v5: ethers.providers.JsonRpcProvider
  if (typeof _ethers.JsonRpcProvider === 'function') return new _ethers.JsonRpcProvider(url);
  if (_ethers.providers?.JsonRpcProvider) return new _ethers.providers.JsonRpcProvider(url);
  throw new Error('No JsonRpcProvider found in ethers');
}

/**
 * Get verifier contract instance for interacting with on-chain verifier contracts.
 *
 * @param providerOrSigner - ethers.js Provider or Signer instance (v5 or v6 compatible)
 * @param verifier - Verifier contract configuration containing address and ABI
 * @returns ethers.Contract instance connected to the verifier
 *
 * @example
 * ```typescript
 * const provider = new ethers.JsonRpcProvider(rpcUrl);
 * const contract = getVerifierContract(provider, {
 *   address: '0x...',
 *   chainId: 11155111,
 *   abi: VERIFIER_ABI
 * });
 * ```
 */
export function getVerifierContract(
  providerOrSigner: any,
  verifier: VerifierContract
): ethers.Contract {
  return new ethers.Contract(
    verifier.address,
    verifier.abi,
    providerOrSigner
  );
}

/**
 * Get default JSON-RPC provider for a chain using pre-configured RPC endpoints.
 *
 * @param chainId - The chain ID (e.g., 11155111 for Sepolia, 84532 for Base Sepolia)
 * @returns ethers.JsonRpcProvider instance for the specified chain
 * @throws Error if no RPC endpoint is configured for the chain
 *
 * @example
 * ```typescript
 * const provider = getDefaultProvider(11155111); // Sepolia
 * ```
 */
export function getDefaultProvider(chainId: number) {
  const rpcUrl = RPC_ENDPOINTS[chainId];
  if (!rpcUrl) {
    throw new Error(
      `No RPC endpoint configured for chain ${chainId}. Known chains: ${Object.keys(RPC_ENDPOINTS).join(', ')}`,
    );
  }
  return createJsonRpcProvider(rpcUrl);
}

/**
 * Which verifier to call: one the dApp configured, or the pinned deployment of
 * this circuit on a chain the caller names. There is no third option.
 */
export type VerifierTarget = VerifierContract | { chainId: number };

/**
 * What a proof response claims about its verifier. Never used to choose the
 * contract: only compared with the one chosen, and a mismatch is refused.
 */
export interface ClaimedVerifier {
  verifierAddress?: string;
  chainId?: number;
}

/**
 * Options for {@link verifyProofOnChain}: the JWKS fetch timeout; for an
 * `oidc_domain_attestation` proof, the request it answers (`{ scope,
 * requestId }`), which a nonce-bound proof must be bound to -- and, for every
 * circuit with a signal_hash, which a proof without an action must carry the
 * signal_hash of (./signalHash); and the
 * `signerVariant` the proof's result says made it.
 */
export interface OnChainVerifyOptions extends ProofCheckOptions {
  /**
   * Which package of the circuit made the proof, as its result says (see
   * {@link SignerVariant}). Pass the result's field through unchanged; omitted
   * means `standard`, refused when the proof has another package's length
   * ({@link resolveSignerVariant}). It selects among pinned verifiers only.
   * A string, because it arrives from the proof's sender; a value the circuit
   * has no package for is refused by name.
   */
  signerVariant?: string;
}

/**
 * Which contract accepted a proof: one the dApp configured, the current pinned
 * deployment, or a superseded one still accepted during a transition. Lets a
 * dApp count how many proofs still come from apps on the old circuit build.
 */
export interface VerifiedBy {
  address: string;
  chainId: number;
  label: 'configured' | 'current' | 'legacy';
}

/** @internal A contract to call, with the label reported when it accepts. */
type Candidate = VerifierContract & { label: VerifiedBy['label'] };

/** @internal The contracts to call, in order, or why there are none. */
function resolveTarget(
  circuit: string,
  variant: SignerVariant,
  target: VerifierTarget | undefined,
): { candidates: Candidate[] } | { error: string } {
  if (!target) {
    return {
      error:
        'No verifier chosen. Configure one, or name a chain to verify against the pinned ' +
        'deployment for this circuit. A verifierAddress carried in a proof response is never used.',
    };
  }
  if ('address' in target && target.address !== undefined) {
    // A configured verifier is one contract per circuit, built from the
    // standard package's key. Another package's proof never verifies there,
    // so say that instead of letting the contract answer false.
    if (variant !== 'standard') {
      return {
        error:
          `This ${circuit} proof was made by the '${variant}' signer's package, whose verification key differs ` +
          `from the configured verifier's. Verify it against the pinned '${variant}' verifier by naming a chain.`,
      };
    }
    return { candidates: [{ ...target, label: 'configured' }] };
  }
  try {
    const accepted = getAcceptedVerifiers(circuit, variant, target.chainId);
    return {
      candidates: accepted.map(v => ({ address: v.address, chainId: v.chainId, abi: VERIFIER_ABI, label: v.label })),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Verify a zero-knowledge proof on-chain by calling the verifier smart contract.
 *
 * In order, and any failure ends with `{ valid: false, error }`:
 *  1. The circuit must be a known circuit id.
 *  2. The package that made the proof is `options.signerVariant`, or
 *     `standard` when omitted, cross-checked against the proof's length
 *     ({@link resolveSignerVariant}).
 *  3. The verifier is `target`: a contract the caller configured (standard
 *     package only), or `{ chainId }` for the pinned deployment of that
 *     package on that chain (see {@link PINNED_VERIFIERS} and
 *     {@link PINNED_VARIANT_VERIFIERS}). Nothing else -- in particular not the
 *     address a proof response carries. During a transition the pinned set
 *     also holds superseded deployments the circuits repository still vouches
 *     for ({@link ACCEPTED_LEGACY_VERIFIERS}, each until its `acceptedUntil`):
 *     the current one is tried first, then each of those, and the result's
 *     `verifiedBy` says which accepted. A proof carries no marker of the
 *     circuit build that made it, so trying the pinned set is the only way to
 *     tell; every candidate is still one this package chose.
 *  4. If `claimed` (what a response said its verifier was) names a different
 *     address or chain, the proof is refused rather than checked somewhere the
 *     sender did not expect.
 *  5. The circuit's issuer check runs ({@link checkProofIssuer}): when
 *     `options.request` is given, a wallet proof without an action must carry
 *     that request's signal_hash ({@link checkSignalHash}); for
 *     `oidc_domain_attestation`, the token's audience, nonce mode, nonce
 *     binding (against `options.request` when given) and `now` must pass
 *     {@link checkOidcPolicy}, and the RSA key must be one the provider
 *     publishes.
 *  6. The contract's `verify(proof, publicInputs)` decides.
 *
 * @param circuit - The canonical circuit identifier. REQUIRED.
 * @param parsedProof - Parsed proof object containing proofHex and publicInputsHex
 * @param providerOrSigner - Optional ethers Provider or Signer; defaults to the
 *   public RPC for the verifier's chain
 * @param target - The verifier: a configured contract, or `{ chainId }`
 * @param claimed - The verifier a proof response claims, compared and never used
 * @param options - JWKS fetch timeout, the request the proof answers, and
 *   the signer variant the proof's result names
 *
 * @example
 * ```typescript
 * const parsed = parseProofForOnChain(proof, publicInputs, publicInputs.length);
 * const result = await verifyProofOnChain('coinbase_attestation', parsed, provider, { chainId: 8453 });
 * ```
 */
export async function verifyProofOnChain(
  circuit: CircuitType,
  parsedProof: ParsedProof,
  providerOrSigner?: any,
  target?: VerifierTarget,
  claimed?: ClaimedVerifier,
  options: OnChainVerifyOptions = {},
): Promise<{ valid: boolean; error?: string; verifiedBy?: VerifiedBy }> {
  if (!isCircuitId(circuit)) {
    return { valid: false, error: `Unknown circuit '${circuit}'. Known: ${ALL_CIRCUIT_IDS.join(', ')}.` };
  }

  const signer = resolveSignerVariant(circuit, options.signerVariant, parsedProof.proofHex);
  if ('error' in signer) return { valid: false, error: signer.error };

  const resolved = resolveTarget(circuit, signer.variant, target);
  if ('error' in resolved) return { valid: false, error: resolved.error };
  const candidates = resolved.candidates;
  const chainId = candidates[0].chainId;

  if (claimed?.verifierAddress !== undefined && !candidates.some(c => sameAddress(claimed.verifierAddress as string, c.address))) {
    return {
      valid: false,
      error:
        `The response names verifier ${claimed.verifierAddress}, but ${circuit} verifies against ` +
        `${candidates.map(c => c.address).join(' or ')} on chain ${chainId}. Refusing rather than trusting the response.`,
    };
  }
  if (claimed?.chainId !== undefined && Number(claimed.chainId) !== chainId) {
    return {
      valid: false,
      error: `The response names chain ${claimed.chainId}, but ${circuit} verifies on chain ${chainId}.`,
    };
  }

  const issuer = await checkProofIssuer(circuit, parsedProof.publicInputsHex, options);
  if (!issuer.ok) return { valid: false, error: issuer.error };

  let provider = providerOrSigner;
  if (!provider) {
    try {
      provider = getDefaultProvider(chainId);
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // The current deployment first; a legacy one only when it refuses. A call
  // that fails (RPC error, revert) is remembered and the next candidate tried,
  // so a flaky RPC on one address cannot hide a contract that would accept.
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const contract = getVerifierContract(provider, candidate);
      const isValid = await contract.verify(parsedProof.proofHex, parsedProof.publicInputsHex);
      if (isValid === true) {
        return { valid: true, verifiedBy: { address: candidate.address, chainId: candidate.chainId, label: candidate.label } };
      }
    } catch (error) {
      failures.push(`${candidate.label} ${candidate.address}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Not accepted. Name any contract that could not be asked: then "no" may
  // only mean "not checked there".
  if (failures.length > 0) return { valid: false, error: failures.join('; ') };
  return { valid: false };
}

/** @internal Ensure a hex string has the 0x prefix */
function ensureHexPrefix(hex: string): string {
  return hex.startsWith('0x') ? hex : `0x${hex}`;
}

/**
 * Parse proof response into format suitable for on-chain verification.
 *
 * Converts proof and public inputs from relay response format to the format
 * expected by Solidity verifier contracts. Public inputs are zero-padded to
 * 32 bytes (bytes32) to match Solidity's bytes32[] type.
 *
 * @param proof - Proof bytes as hex string (with or without 0x prefix)
 * @param publicInputs - Array of public input values as hex strings
 * @param numPublicInputs - Number of public inputs (for validation)
 * @returns Parsed proof object ready for on-chain verification
 *
 * @example
 * ```typescript
 * const parsed = parseProofForOnChain(
 *   '0x1a2b3c...',
 *   ['0x01', '0x02', '0x03'],
 *   3
 * );
 *
 * // parsed.proofHex: '0x1a2b3c...'
 * // parsed.publicInputsHex: ['0x0000...01', '0x0000...02', '0x0000...03']
 * ```
 */
export function parseProofForOnChain(
  proof: string,
  publicInputs: string[],
  numPublicInputs: number
): ParsedProof {
  const proofHex = ensureHexPrefix(proof);

  const publicInputsHex = publicInputs.map((input) => {
    return hexZeroPad(ensureHexPrefix(input), 32);
  });

  return {
    proofHex,
    publicInputsHex,
    numPublicInputs,
  };
}

/** @internal Require a verifier or throw with a helpful message */
function requireVerifier(circuit: CircuitType, verifier?: VerifierContract): VerifierContract {
  if (!verifier) {
    throw new Error(`No verifier configured for circuit '${circuit}'. Configure via SDK verifiers option.`);
  }
  return verifier;
}

/**
 * Get verifier contract address for a circuit.
 *
 * @param circuit - The canonical circuit identifier. REQUIRED.
 * @param customVerifier - Optional custom verifier contract config
 * @returns Verifier contract address as hex string
 * @throws Error if no verifier is configured for the circuit
 *
 * @example
 * ```typescript
 * const address = getVerifierAddress('coinbase_attestation', verifierConfig);
 * console.log(address); // '0x1234...'
 * ```
 */
export function getVerifierAddress(
  circuit: CircuitType,
  customVerifier?: VerifierContract
): string {
  return requireVerifier(circuit, customVerifier).address;
}

/**
 * Get chain ID for a circuit's verifier contract.
 *
 * @param circuit - The canonical circuit identifier. REQUIRED.
 * @param customVerifier - Optional custom verifier contract config
 * @returns Chain ID number (e.g., 11155111 for Sepolia, 84532 for Base Sepolia)
 * @throws Error if no verifier is configured for the circuit
 *
 * @example
 * ```typescript
 * const chainId = getVerifierChainId('coinbase_attestation', verifierConfig);
 * console.log(chainId); // 11155111
 * ```
 */
export function getVerifierChainId(
  circuit: CircuitType,
  customVerifier?: VerifierContract
): number {
  return requireVerifier(circuit, customVerifier).chainId;
}


/**
 * Where `scope` and `nullifier` sit in each circuit's public inputs.
 *
 * Keyed by `CircuitId`, which is the point: adding a circuit to the SDK makes
 * this object a compile error until somebody opens that circuit's `fn main`
 * and writes its offsets down. Nothing here can be inferred from the proof --
 * the public inputs are a flat array with no framing.
 *
 * It replaced an `if / else if / else` chain whose final `else` handed every
 * unrecognised circuit -- and every call that named no circuit at all --
 * Coinbase's offsets, so GIWA's nullifier was read from its Merkle root.
 *
 * Two shapes: the wallet credential circuits publish scope and nullifier as
 * one Field each (the OPRF nullifier, ./oprfLayouts is the table); the OIDC
 * circuit as 32 bytes, one per field.
 */
type ScopeNullifierOffsets =
  | { kind: 'field'; scope: number; nullifier: number }
  | { kind: 'bytes'; scope: readonly [number, number]; nullifier: readonly [number, number] };

const fieldOffsets = (circuit: OprfCircuitId): ScopeNullifierOffsets => {
  const l = oprfLayoutOf(circuit);
  return { kind: 'field', scope: l.scope, nullifier: l.nullifier };
};

const PUBLIC_INPUT_OFFSETS: Readonly<Record<CircuitId, ScopeNullifierOffsets>> = Object.freeze({
  coinbase_attestation: fieldOffsets('coinbase_attestation'),
  coinbase_country_attestation: fieldOffsets('coinbase_country_attestation'),
  giwa_attestation: fieldOffsets('giwa_attestation'),
  dojang_playground: fieldOffsets('dojang_playground'),
  human_passport_score: fieldOffsets('human_passport_score'),
  binance_attestation: fieldOffsets('binance_attestation'),
  // pubkey_modulus_limbs and the bounded domain sit before scope.
  oidc_domain_attestation: { kind: 'bytes', scope: [83, 114], nullifier: [115, 146] },
});

/**
 * The offsets for a circuit, or an error naming what was asked for. Throwing
 * is the whole point: a guess produced a scope and a nullifier that belonged
 * to different bytes and looked exactly like real ones.
 */
function offsetsFor(circuit: string | undefined): ScopeNullifierOffsets {
  if (circuit === undefined) {
    throw new Error(
      `A circuit id is required to read public inputs: the layout differs per circuit and cannot be inferred from the proof. Pass one of: ${ALL_CIRCUIT_IDS.join(', ')}`,
    );
  }
  if (!isCircuitId(circuit)) {
    throw new Error(
      `Unknown circuit '${circuit}'. Expected one of: ${ALL_CIRCUIT_IDS.join(', ')}`,
    );
  }
  return PUBLIC_INPUT_OFFSETS[circuit];
}

function readScopeOrNullifier(publicInputsHex: string[], offsets: ScopeNullifierOffsets, which: 'scope' | 'nullifier'): string | null {
  if (offsets.kind === 'field') {
    const at = offsets[which];
    if (publicInputsHex.length <= at) return null;
    return readFieldPublicInput(publicInputsHex, at, which);
  }
  const [start, end] = offsets[which];
  if (publicInputsHex.length <= end) return null;
  return reconstructBytes32FromFields(publicInputsHex.slice(start, end + 1));
}

/**
 * Extract the scope from public inputs.
 *
 * For a wallet credential circuit this is the scope FIELD,
 * keccak256(utf8(scope string)) mod p, as 0x + 64 hex; compare it with
 * `reduceOprfName(scope string)`, never with a raw keccak256. For
 * `oidc_domain_attestation` it is keccak256(scope string), 32 bytes.
 *
 * @param publicInputsHex - Array of public input hex strings
 * @param circuit - Circuit id. REQUIRED; an unknown one throws.
 * @returns The scope as 0x + 64 hex, or null if the inputs are too short
 * @throws Error for a missing or unknown circuit, or a value that is not a field element
 */
export function extractScopeFromPublicInputs(
  publicInputsHex: string[],
  circuit: string,
): string | null {
  return readScopeOrNullifier(publicInputsHex, offsetsFor(circuit), 'scope');
}

/**
 * Extracts the nullifier from public inputs.
 *
 * The same person with the same scope (and, for a wallet credential, the same
 * OPRF domain and key) always produces the same nullifier, so a dApp can
 * refuse a second use without learning who it is. A wallet credential's
 * nullifier is TACEO's OPRF output, a field element; OIDC's is 32 bytes.
 *
 * @param publicInputsHex - Array of hex-encoded field elements
 * @param circuit - Circuit id. REQUIRED: the layout differs per circuit and
 *   cannot be inferred from the proof.
 * @returns Nullifier as 0x + 64 hex, or null if publicInputs too short
 */
export function extractNullifierFromPublicInputs(
  publicInputsHex: string[],
  circuit: string,
): string | null {
  return readScopeOrNullifier(publicInputsHex, offsetsFor(circuit), 'nullifier');
}

/**
 * A wallet credential proof's OPRF domain field, keccak256(utf8(domain)) mod p,
 * or null if the inputs are too short. Throws for a circuit without an OPRF
 * nullifier (OIDC's "domain" is the email domain: {@link extractDomainFromPublicInputs}).
 */
export function extractOprfDomainFromPublicInputs(publicInputsHex: string[], circuit: string): string | null {
  const l = oprfLayoutOf(circuit);
  if (publicInputsHex.length <= l.domain) return null;
  return readFieldPublicInput(publicInputsHex, l.domain, 'domain');
}

/**
 * A wallet credential proof's OPRF key hash, or null if the inputs are too
 * short. Verify paths compare it with getPinnedOprfKeyHash; reading it does not.
 */
export function extractOprfKeyHashFromPublicInputs(publicInputsHex: string[], circuit: string): string | null {
  const l = oprfLayoutOf(circuit);
  if (publicInputsHex.length <= l.keyHash) return null;
  return readFieldPublicInput(publicInputsHex, l.keyHash, 'oprf_key_hash');
}

/**
 * Extract domain string from OIDC Domain Attestation public inputs.
 *
 * The domain is stored as a Noir BoundedVec<u8, 64>, which serializes as
 * [storage[0..64], len]. Each storage element is a u8 value in a field element.
 *
 * @param publicInputsHex - Array of public input hex strings
 * @param circuit - Circuit identifier (must be 'oidc_domain_attestation')
 * @returns Domain as ASCII string, or null if circuit doesn't match or inputs are insufficient
 *
 * @example
 * ```typescript
 * const domain = extractDomainFromPublicInputs(publicInputs, 'oidc_domain_attestation');
 * console.log(domain); // 'example.com'
 * ```
 */
export function extractDomainFromPublicInputs(
  publicInputsHex: string[],
  circuit?: string,
): string | null {
  if (circuit !== 'oidc_domain_attestation') return null;

  const layout = OIDC_DOMAIN_ATTESTATION_PUBLIC_INPUT_LAYOUT;
  if (publicInputsHex.length <= layout.DOMAIN_LEN) return null;

  const len = Number(BigInt(publicInputsHex[layout.DOMAIN_LEN]) & 0xFFn);
  if (len === 0 || len > 64) return null;

  const storageFields = publicInputsHex.slice(
    layout.DOMAIN_STORAGE_START,
    layout.DOMAIN_STORAGE_START + len,
  );

  const chars = storageFields.map(f => {
    const byte = Number(BigInt(f) & 0xFFn);
    return String.fromCharCode(byte);
  });

  return chars.join('');
}

/** @internal Reconstruct a bytes32 value from 32 individual field elements */
function reconstructBytes32FromFields(fields: string[]): string {
  if (fields.length !== 32) {
    throw new Error(`Expected 32 fields, got ${fields.length}`);
  }
  const bytes = fields.map(f => {
    const byte = BigInt(f) & 0xFFn;
    return byte.toString(16).padStart(2, '0');
  }).join('');
  return '0x' + bytes;
}
