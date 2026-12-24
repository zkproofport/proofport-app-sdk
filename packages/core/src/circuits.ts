/**
 * Canonical ZKProofport circuit identifiers.
 *
 * This module is the single source of truth for circuit IDs. Every other layer
 * — the mobile app, the demo, the relay, server-side provers — reads its list
 * from here instead of keeping a private copy that silently drifts.
 *
 * It has **no imports and no dependencies**, so it can be pulled in on its own:
 *
 * ```typescript
 * import { CIRCUIT_IDS, isCircuitId } from '@zkproofport-app/sdk/circuits';
 * ```
 *
 * The same names are also re-exported from the package root
 * (`@zkproofport-app/sdk`) for callers that already import the SDK.
 *
 * ## Identifiers are canonical and case-sensitive
 *
 * Each ID is the circuit's `name` in its `Nargo.toml`, verbatim. The format is
 * lowercase with underscores. Hyphenated spellings (`coinbase-kyc`,
 * `oidc-domain`) are directory or UI route names in other repositories — they
 * are **not** circuit IDs, and passing one produces a nullifier mismatch or a
 * failed on-chain lookup rather than a clear error.
 */

/**
 * Whether a circuit is officially supported today or still on the roadmap.
 *
 * - `supported` — generally available. Safe to build a product on.
 * - `planned` — the identifier is reserved and the circuit exists, but it is
 *   not officially supported yet. Availability, inputs and public-input layout
 *   may change without a major version bump.
 */
export type CircuitSupportStatus = 'supported' | 'experimental' | 'planned';

/**
 * Canonical circuit identifiers, keyed by a stable constant name.
 *
 * Prefer these constants over string literals so a rename is a compile error
 * rather than a runtime surprise.
 *
 * @example
 * ```typescript
 * import { CIRCUIT_IDS } from '@zkproofport-app/sdk/circuits';
 *
 * const relay = await sdk.createRelayRequest(CIRCUIT_IDS.COINBASE_ATTESTATION, {
 *   scope: 'myapp.com',
 * });
 * ```
 */
export const CIRCUIT_IDS = Object.freeze({
  /** Coinbase KYC attestation. Officially supported. */
  COINBASE_ATTESTATION: 'coinbase_attestation',
  /** Coinbase country attestation (inclusion / exclusion). Officially supported. */
  COINBASE_COUNTRY_ATTESTATION: 'coinbase_country_attestation',
  /** OIDC email-domain attestation. Officially supported. */
  OIDC_DOMAIN_ATTESTATION: 'oidc_domain_attestation',
  /** GIWA attestation. Planned — not officially supported yet. */
  GIWA_ATTESTATION: 'giwa_attestation',
  /** Dojang Playground on GIWA Sepolia. Experimental — testnet only. */
  DOJANG_PLAYGROUND: 'dojang_playground',
  /** Human Passport score (scoreV2 on Base) at or above a threshold. Officially supported. */
  HUMAN_PASSPORT_SCORE: 'human_passport_score',
  /** Binance KYC, from the Binance Account Bound Token (BABT) on BNB Smart Chain. Experimental. */
  BINANCE_ATTESTATION: 'binance_attestation',
} as const);

/**
 * Union of every canonical circuit identifier.
 *
 * `CircuitType` (exported from the package root) is an alias of this type — the
 * two names refer to the same union, and this module is where it is defined.
 */
export type CircuitId = (typeof CIRCUIT_IDS)[keyof typeof CIRCUIT_IDS];

/**
 * Support status for every circuit.
 *
 * The record is exhaustive over {@link CircuitId}: adding an identifier without
 * giving it a status is a compile error, so this list cannot drift from
 * {@link CIRCUIT_IDS}.
 *
 * @example
 * ```typescript
 * import { CIRCUIT_SUPPORT_STATUS } from '@zkproofport-app/sdk/circuits';
 *
 * CIRCUIT_SUPPORT_STATUS.coinbase_attestation; // 'supported'
 * CIRCUIT_SUPPORT_STATUS.giwa_attestation;     // 'experimental'
 * ```
 */
export const CIRCUIT_SUPPORT_STATUS: Readonly<Record<CircuitId, CircuitSupportStatus>> =
  Object.freeze({
    coinbase_attestation: 'supported',
    coinbase_country_attestation: 'supported',
    oidc_domain_attestation: 'supported',
    // Experimental, not planned: the circuit is built, its verifier is
    // deployed on GIWA Sepolia and the demo requests it. What keeps it out of
    // 'supported' is that it is testnet-only, so the app offers it behind
    // Developer Mode and reads its files from main rather than a release tag.
    giwa_attestation: 'experimental',
    // Same footing as GIWA: built, verifier deployed on GIWA Sepolia, a real
    // proof verifies there. Testnet only.
    dojang_playground: 'experimental',
    // Mainnet data (Base) and mainnet verifiers; the issuer is Human
    // Passport's production key.
    human_passport_score: 'supported',
    // Mainnet data (BNB Smart Chain), testnet verifier, iPhone package only.
    binance_attestation: 'experimental',
  } as const);

/**
 * Which circuit PACKAGE produced a proof, for a circuit id served by more than
 * one.
 *
 * A circuit id names a statement (its public inputs, their order and meaning,
 * its nullifier). A package is one Noir program that proves it, with its own
 * verification key and verifier contract. Most circuit ids have one package,
 * `standard`. `oidc_domain_attestation` and `coinbase_attestation` also have an
 * `android` package: the same public inputs, but the statement is signed by a
 * key Android key attestation vouches for instead of an iPhone App Attest key
 * or the proving server's key. That signer alone is about 1.17M gates, so it is
 * a separate 2^21 circuit rather than a branch that would push every iPhone and
 * server proof from 2^20 to 2^21. `android_factory` is the same for devices
 * provisioned at the factory (launched with Android 12 or earlier): their key
 * attestation chains to Google's RSA root, and a Play Integrity verdict is
 * verified in the circuit. It is 2^21 as well, so a proof's length cannot tell
 * `android` from `android_factory`: only the result's field can.
 *
 * The variant only selects among keys and verifiers this package pins; it never
 * names one. A wrong claim selects a verifier the proof does not verify against.
 */
export type SignerVariant = 'standard' | 'android' | 'android_factory';

/** Every signer variant, `standard` first. */
export const SIGNER_VARIANTS: readonly SignerVariant[] = Object.freeze(['standard', 'android', 'android_factory'] as const);

/** One circuit package inside the `zkproofport/circuits` repository. */
export interface CircuitPackage {
  /** Package directory, relative to the circuits repository root. */
  readonly packageDir: string;
  /** Verification key file, relative to the circuits repository root. */
  readonly vkPath: string;
  /** `Deploy<Name>.s.sol` that deploys its verifier: `<Name>`. */
  readonly deployScriptName: string;
  /**
   * log2 of the circuit size, only where a circuit id has more than one
   * package: the EVM proof's byte length follows from it (see
   * {@link evmProofByteLength}), and that length is how a proof whose result
   * does not say which package made it is told apart. Read from the first word
   * of each package's `target/vk/vk` and the `LOG_N` of its Solidity verifier.
   */
  readonly logCircuitSize?: number;
}

/**
 * The packages behind each circuit id, by signer variant. Exhaustive over
 * {@link CircuitId}: every circuit id has a `standard` package.
 *
 * `coinbase_attestation` is Coinbase KYC v2 in all three packages
 * (`coinbase-attestation-v2`, `-android`, `-android-factory`): 133 public
 * inputs, read by the layout in ./chain. The v1 package (`coinbase-attestation`,
 * 68 public inputs) is not served here: its proofs are refused by count, and
 * its verifiers are not pinned (scripts/pinned-verifier-scripts.mjs says why).
 *
 * `coinbase_country_attestation` is Coinbase Country v2 in the same three
 * shapes (`coinbase-country-attestation-v2`, `-android`, `-android-factory`):
 * 155 public inputs. Its v1 package (`coinbase-country-attestation`, 90) is
 * refused by count and not pinned, as for KYC.
 */
const CIRCUIT_PACKAGE_ROWS = {
  coinbase_attestation: {
    standard: { packageDir: 'coinbase-attestation-v2', vkPath: 'coinbase-attestation-v2/target/vk/vk', deployScriptName: 'CoinbaseAttestationV2', logCircuitSize: 20 },
    android: { packageDir: 'coinbase-attestation-v2-android', vkPath: 'coinbase-attestation-v2-android/target/vk/vk', deployScriptName: 'CoinbaseAttestationV2Android', logCircuitSize: 21 },
    android_factory: { packageDir: 'coinbase-attestation-v2-android-factory', vkPath: 'coinbase-attestation-v2-android-factory/target/vk/vk', deployScriptName: 'CoinbaseAttestationV2AndroidFactory', logCircuitSize: 21 },
  },
  coinbase_country_attestation: {
    standard: { packageDir: 'coinbase-country-attestation-v2', vkPath: 'coinbase-country-attestation-v2/target/vk/vk', deployScriptName: 'CoinbaseCountryAttestationV2', logCircuitSize: 20 },
    android: { packageDir: 'coinbase-country-attestation-v2-android', vkPath: 'coinbase-country-attestation-v2-android/target/vk/vk', deployScriptName: 'CoinbaseCountryAttestationV2Android', logCircuitSize: 21 },
    android_factory: { packageDir: 'coinbase-country-attestation-v2-android-factory', vkPath: 'coinbase-country-attestation-v2-android-factory/target/vk/vk', deployScriptName: 'CoinbaseCountryAttestationV2AndroidFactory', logCircuitSize: 21 },
  },
  oidc_domain_attestation: {
    standard: { packageDir: 'oidc-domain-attestation', vkPath: 'oidc-domain-attestation/target/vk/vk', deployScriptName: 'OidcDomainAttestation', logCircuitSize: 20 },
    android: { packageDir: 'oidc-domain-attestation-android', vkPath: 'oidc-domain-attestation-android/target/vk/vk', deployScriptName: 'OidcDomainAttestationAndroid', logCircuitSize: 21 },
    android_factory: { packageDir: 'oidc-domain-attestation-android-factory', vkPath: 'oidc-domain-attestation-android-factory/target/vk/vk', deployScriptName: 'OidcDomainAttestationAndroidFactory', logCircuitSize: 21 },
  },
  // GIWA KYC and the Dojang Playground with the device status statement
  // (2026-11-27): the same three signer packages as Coinbase KYC v2.
  giwa_attestation: {
    standard: { packageDir: 'giwa-attestation-v2', vkPath: 'giwa-attestation-v2/target/vk/vk', deployScriptName: 'GiwaAttestationV2', logCircuitSize: 20 },
    android: { packageDir: 'giwa-attestation-v2-android', vkPath: 'giwa-attestation-v2-android/target/vk/vk', deployScriptName: 'GiwaAttestationV2Android', logCircuitSize: 21 },
    android_factory: { packageDir: 'giwa-attestation-v2-android-factory', vkPath: 'giwa-attestation-v2-android-factory/target/vk/vk', deployScriptName: 'GiwaAttestationV2AndroidFactory', logCircuitSize: 21 },
  },
  dojang_playground: {
    standard: { packageDir: 'dojang-playground-v2', vkPath: 'dojang-playground-v2/target/vk/vk', deployScriptName: 'DojangPlaygroundV2', logCircuitSize: 20 },
    android: { packageDir: 'dojang-playground-v2-android', vkPath: 'dojang-playground-v2-android/target/vk/vk', deployScriptName: 'DojangPlaygroundV2Android', logCircuitSize: 21 },
    android_factory: { packageDir: 'dojang-playground-v2-android-factory', vkPath: 'dojang-playground-v2-android-factory/target/vk/vk', deployScriptName: 'DojangPlaygroundV2AndroidFactory', logCircuitSize: 21 },
  },
  // One package for every signer: the wallet signs, no device attestation.
  human_passport_score: {
    standard: { packageDir: 'human-passport-score', vkPath: 'human-passport-score/target/vk/vk', deployScriptName: 'HumanPassportScore' },
  },
  binance_attestation: {
    standard: { packageDir: 'binance-attestation', vkPath: 'binance-attestation/target/vk/vk', deployScriptName: 'BinanceAttestation', logCircuitSize: 20 },
    android: { packageDir: 'binance-attestation-android', vkPath: 'binance-attestation-android/target/vk/vk', deployScriptName: 'BinanceAttestationAndroid', logCircuitSize: 21 },
    android_factory: { packageDir: 'binance-attestation-android-factory', vkPath: 'binance-attestation-android-factory/target/vk/vk', deployScriptName: 'BinanceAttestationAndroidFactory', logCircuitSize: 21 },
  },
} satisfies Record<CircuitId, { readonly standard: CircuitPackage } & Partial<Record<SignerVariant, CircuitPackage>>>;

// Frozen after the check, not inside it: `satisfies` on Object.freeze's result
// is a generic call's type, which skips excess-property checking, so a key that
// names no circuit id or no variant (`andriod`) would compile.
for (const row of Object.values(CIRCUIT_PACKAGE_ROWS)) {
  for (const pkg of Object.values(row)) Object.freeze(pkg);
  Object.freeze(row);
}
/** The packages behind each circuit id, by signer variant; see the table above. */
export const CIRCUIT_PACKAGES = Object.freeze(CIRCUIT_PACKAGE_ROWS);

/**
 * Where each circuit's verification key FILE lives inside the
 * `zkproofport/circuits` repository, relative to its root.
 *
 * Off-chain verification needs the verification key and nothing else — no
 * circuit bytecode, no witness. The key is public by nature: it is what anyone
 * checking a proof must already have, and the Solidity verifiers deployed
 * on-chain embed the same key.
 *
 * NOTE THE TRAILING `/vk` TWICE. In that repository `target/vk` is a DIRECTORY
 * holding `vk`, `vk_hash` and `SHA256SUMS`; the key itself is `target/vk/vk`.
 * These paths were first copied here from the mobile app, which keeps the
 * directory and the filename as two fields and joins them — so taking only the
 * directory produced a URL that answers 404, and the first browser to try
 * off-chain verification said "Could not fetch the verification key (HTTP 404)".
 *
 * The `standard` package's key ({@link CIRCUIT_PACKAGES}); a proof from another
 * package needs {@link getCircuitPackage}.
 *
 * Exhaustive over {@link CircuitId} because {@link CIRCUIT_PACKAGES} is: a new
 * circuit whose package is not listed there fails to compile rather than
 * failing at verification time, where the only symptom would be a proof that
 * cannot be checked.
 */
export const CIRCUIT_VK_PATHS: Readonly<Record<CircuitId, string>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(CIRCUIT_PACKAGES) as CircuitId[]).map(id => [id, CIRCUIT_PACKAGES[id].standard.vkPath]),
  ) as Record<CircuitId, string>,
);

/**
 * Every canonical circuit identifier, in declaration order.
 *
 * Includes circuits that are still `planned`. Use {@link SUPPORTED_CIRCUIT_IDS}
 * when you only want the ones that are officially supported today.
 */
export const ALL_CIRCUIT_IDS: readonly CircuitId[] = Object.freeze(
  Object.values(CIRCUIT_IDS) as CircuitId[]
);

/**
 * Circuits that are officially supported today: the two Coinbase circuits and
 * OIDC domain attestation.
 *
 * Derived from {@link CIRCUIT_SUPPORT_STATUS}, so it cannot fall out of sync.
 */
export const SUPPORTED_CIRCUIT_IDS: readonly CircuitId[] = Object.freeze(
  ALL_CIRCUIT_IDS.filter((id) => CIRCUIT_SUPPORT_STATUS[id] === 'supported')
);

/**
 * Circuits you can prove today, on a testnet, with everything subject to change.
 *
 * `giwa_attestation` is in this state. Calling it `planned` would be wrong —
 * the circuit compiles, the verifier is deployed and a proof verifies against
 * it — and calling it `supported` would be worse, because the only deployment
 * is a testnet (GIWA Sepolia). Neither existing word was true, so the honest
 * move was a third word rather than picking the closer lie.
 */
export const EXPERIMENTAL_CIRCUIT_IDS: readonly CircuitId[] = Object.freeze(
  ALL_CIRCUIT_IDS.filter(id => CIRCUIT_SUPPORT_STATUS[id] === 'experimental'),
);

/**
 * Circuits whose identifiers are reserved but which are not officially
 * supported yet.
 *
 * Derived from {@link CIRCUIT_SUPPORT_STATUS}, so it cannot fall out of sync.
 */
export const PLANNED_CIRCUIT_IDS: readonly CircuitId[] = Object.freeze(
  ALL_CIRCUIT_IDS.filter((id) => CIRCUIT_SUPPORT_STATUS[id] === 'planned')
);

/**
 * Narrows an unknown value to a canonical circuit identifier.
 *
 * Returns `false` for hyphenated route names such as `'coinbase-kyc'`, which
 * are not circuit IDs.
 *
 * @example
 * ```typescript
 * isCircuitId('coinbase_attestation'); // true
 * isCircuitId('coinbase-kyc');         // false
 * ```
 */
export function isCircuitId(value: unknown): value is CircuitId {
  return typeof value === 'string' && (ALL_CIRCUIT_IDS as readonly string[]).includes(value);
}

/** Narrows an unknown value to a {@link SignerVariant}. */
export function isSignerVariant(value: unknown): value is SignerVariant {
  return typeof value === 'string' && (SIGNER_VARIANTS as readonly string[]).includes(value);
}

/**
 * The signer variants a circuit id has packages for, `standard` first.
 *
 * @throws Error naming the circuit when it is not a circuit id.
 */
export function signerVariantsOf(circuit: string): readonly SignerVariant[] {
  if (!isCircuitId(circuit)) {
    throw new Error(`Unknown circuit '${circuit}'. Known: ${ALL_CIRCUIT_IDS.join(', ')}.`);
  }
  const row: Partial<Record<SignerVariant, CircuitPackage>> = CIRCUIT_PACKAGES[circuit];
  return SIGNER_VARIANTS.filter(v => Object.prototype.hasOwnProperty.call(row, v));
}

/**
 * The package that proves `circuit` with `variant`'s signer.
 *
 * @throws Error naming the circuit when it is not a circuit id, and naming the
 *   circuit and its variants when it has no package for `variant`.
 */
export function getCircuitPackage(circuit: string, variant: string): CircuitPackage {
  const known = signerVariantsOf(circuit);
  if (!(known as readonly string[]).includes(variant)) {
    throw new Error(
      `Circuit '${circuit}' has no '${variant}' signer variant. Known for ${circuit}: ${known.join(', ')}.`,
    );
  }
  return (CIRCUIT_PACKAGES[circuit as CircuitId] as Partial<Record<SignerVariant, CircuitPackage>>)[variant as SignerVariant]!;
}

/**
 * Byte length of an EVM UltraHonk proof (keccak transcript, ZK) of a circuit of
 * size 2^logCircuitSize, as the relay carries it: without public inputs, with
 * the 8 pairing-point fields.
 *
 * `calculateProofSize` of the HonkVerifier bb 4.2.0-aztecnr-rc.2 writes
 * (`circuits/toolchain.env`): 82 fields that do not depend on the size, and 12
 * per log2 step (9 sumcheck univariate coefficients, 1 Gemini evaluation, 1
 * Gemini fold commitment of 2 fields). Measured: 9920 bytes at 2^19
 * (coinbase-attestation/target/proof/proof) and 10304 at 2^20
 * (coinbase-attestation-v2/target/proof/proof).
 */
export function evmProofByteLength(logCircuitSize: number): number {
  if (!Number.isInteger(logCircuitSize) || logCircuitSize < 1 || logCircuitSize > 28) {
    throw new Error(`logCircuitSize must be an integer from 1 to 28; got ${logCircuitSize}.`);
  }
  return 32 * (82 + 12 * logCircuitSize);
}

/**
 * Which package's verifier judges a proof: the variant its result claims, or
 * `standard` when the result claims none, cross-checked against the proof's
 * byte length where the circuit has more than one package.
 *
 * A result without the field is what every app before the Android signer sent,
 * so it means `standard`. It is refused when the proof has another variant's
 * length: a newer app's proof whose field was dropped on the way (a relay or a
 * dApp that copies only the fields it knows) would otherwise reach the
 * standard verifier and fail with nothing saying why. A claimed variant whose
 * proof has another variant's length is refused for the same reason. Packages
 * of equal size (`android`, `android_factory`) cannot be told apart by length;
 * between them only the claim decides, and the verifier then rejects a wrong
 * one.
 *
 * Nothing the sender controls makes it throw: a variant arrives from the
 * proof's sender, so a bad one is an `{ error }`. It throws only if this
 * table is inconsistent (a multi-package circuit without `logCircuitSize`),
 * which a test rules out.
 */
export function resolveSignerVariant(
  circuit: string,
  claimed: unknown,
  proofHex: string,
): { variant: SignerVariant } | { error: string } {
  if (!isCircuitId(circuit)) {
    return { error: `Unknown circuit '${circuit}'. Known: ${ALL_CIRCUIT_IDS.join(', ')}.` };
  }
  const known = signerVariantsOf(circuit);
  let variant: SignerVariant;
  if (claimed === undefined || claimed === null) {
    variant = 'standard';
  } else if (typeof claimed === 'string' && (known as readonly string[]).includes(claimed)) {
    variant = claimed as SignerVariant;
  } else {
    return {
      error: `Circuit '${circuit}' has no ${JSON.stringify(claimed)} signer variant. Known for ${circuit}: ${known.join(', ')}.`,
    };
  }
  if (known.length === 1) return { variant };

  const hex = typeof proofHex === 'string' && /^0x/i.test(proofHex) ? proofHex.slice(2) : proofHex;
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    return { error: `The ${circuit} proof is not hex bytes, so its length cannot say which package made it.` };
  }
  const bytes = hex.length / 2;
  const lengthOf = (v: SignerVariant): number => {
    const pkg = getCircuitPackage(circuit, v);
    if (pkg.logCircuitSize === undefined) {
      throw new Error(`Circuit '${circuit}' has several packages but its '${v}' package names no logCircuitSize.`);
    }
    return evmProofByteLength(pkg.logCircuitSize);
  };
  const own = lengthOf(variant);
  if (bytes === own) return { variant };
  const matching = known.filter(other => other !== variant && lengthOf(other) === bytes);
  if (matching.length > 0) {
    const said = claimed === undefined || claimed === null ? 'does not say which signer made it' : `says signerVariant '${variant}'`;
    return {
      error:
        `This ${circuit} proof is ${bytes} bytes, the length of a ${matching.map(v => `'${v}'`).join(' or ')} proof, but its result ${said}. ` +
        `Refusing rather than checking it against the '${variant}' verifier. Pass the result's signerVariant through unchanged.`,
    };
  }
  return { variant };
}

/**
 * Narrows an unknown value to a circuit identifier that is officially supported
 * today. Planned circuits return `false`.
 *
 * @example
 * ```typescript
 * isSupportedCircuitId('oidc_domain_attestation'); // true
 * isSupportedCircuitId('giwa_attestation');        // false — experimental
 * ```
 */
export function isSupportedCircuitId(value: unknown): value is CircuitId {
  return isCircuitId(value) && CIRCUIT_SUPPORT_STATUS[value] === 'supported';
}

/**
 * Returns the support status of a circuit.
 *
 * @param circuit - A canonical circuit identifier.
 * @throws Error when the value is not a canonical circuit identifier.
 *
 * @example
 * ```typescript
 * getCircuitSupportStatus('giwa_attestation'); // 'experimental'
 * ```
 */
export function getCircuitSupportStatus(circuit: CircuitId): CircuitSupportStatus {
  if (!isCircuitId(circuit)) {
    throw new Error(
      `Unknown circuit '${String(circuit)}'. Expected one of: ${ALL_CIRCUIT_IDS.join(', ')}`
    );
  }
  return CIRCUIT_SUPPORT_STATUS[circuit];
}

/**
 * Whether a circuit's relay request must carry a wallet signature.
 *
 * The SDK checks this to fail fast — "Signer not set" locally beats a 401 from
 * the relay two round trips later, with nothing saying which circuit needed
 * what. The relay declares its OWN copy on purpose and does not import this
 * one: it is a security boundary, and an auth policy that a published package
 * can change is not a policy. A test in the relay asserts the two agree.
 *
 * `satisfies` and not an annotation, so a circuit added above is a compile
 * error here until somebody decides which it is.
 */
/**
 * Whether a circuit's proof can bind an EIP-712 action, and whether it must.
 *
 * ONE TABLE, because the answer was becoming a chain of `circuit === '...'`
 * tests. It was asked in the deep-link validator and again in
 * `createRelayRequest`, both spelling out one circuit id, and a second
 * action-capable circuit would have made each of them a two-branch chain that
 * ends on whatever the last test happens to be.
 *
 *   'required'  the circuit proves nothing without an action -- the wallet
 *               signs the typed data and there is no other message.
 *   'optional'  the circuit signs the action when one is supplied and
 *               personal_signs its signal hash when one is not. The circuit
 *               itself branches; see giwa-attestation/src/main.nr.
 *   'none'      the circuit has no action inputs. An action sent anyway is a
 *               caller misunderstanding, and is refused rather than dropped:
 *               silently ignoring it would let a dapp believe a proof
 *               authorized something it never mentioned.
 */
export type CircuitActionBinding = 'none' | 'required' | 'optional';

export const CIRCUIT_ACTION_BINDING = {
  // Coinbase KYC v2 branches like GIWA: with an action the wallet signs the
  // typed data, without one it personal_signs signal_hash
  // (coinbase-attestation-v2/src/main.nr, coinbase_libs::signed_message).
  coinbase_attestation: 'optional',
  // Coinbase Country v2 takes the same branch
  // (coinbase-country-attestation-v2/src/main.nr).
  coinbase_country_attestation: 'optional',
  // The signature lives inside the identity token; no wallet, no action.
  oidc_domain_attestation: 'none',
  // Branches in-circuit: with an action the wallet signs the typed data,
  // without one it personal_signs the request's signal hash.
  giwa_attestation: 'optional',
  // Same branch as GIWA; see dojang-playground/src/main.nr.
  dojang_playground: 'optional',
  // Same branch as GIWA (human-passport-score/src/main.nr, shared signed_digest).
  human_passport_score: 'optional',
  // Same branch as GIWA (binance-libs/src/babt.nr, shared signed_digest).
  binance_attestation: 'optional',
} satisfies Record<CircuitId, CircuitActionBinding>;

/*
 * The union is declared above rather than derived from the table's values.
 *
 * Deriving it narrowed the type to whatever the table happens to hold today --
 * 'none' | 'optional' -- and TypeScript then called every `=== 'required'`
 * check impossible. The publish typecheck caught it; `rollup` and `vitest` did
 * not. 'required' is a state a circuit can legitimately be in (an EIP-712 path
 * and nothing else), so the union says so and the table is checked against it.
 */

/**
 * How this circuit treats an action, or an error naming the id that is not one.
 *
 * No default: a circuit nobody has classified must not inherit 'none', which
 * would silently drop an action a dapp meant to bind.
 */
export function circuitActionBinding(circuit: string): CircuitActionBinding {
  const binding = (CIRCUIT_ACTION_BINDING as Record<string, CircuitActionBinding | undefined>)[circuit];
  if (!binding) {
    throw new Error(
      `Unknown circuit '${circuit}'. Expected: ${ALL_CIRCUIT_IDS.join(', ')}`,
    );
  }
  return binding;
}

export const CIRCUIT_NEEDS_WALLET_SIGNATURE = {
  coinbase_attestation: true,
  coinbase_country_attestation: true,
  // The signature is inside the OIDC identity token, checked by the prover.
  oidc_domain_attestation: false,
  // A GIWA-attested wallet signing an EIP-712 action (or its signal hash).
  // This read `false` while the circuit had always verified a wallet signature
  // -- it sat under the Web2 comment above and was never revisited. A request
  // for it would have reached the relay with no signer.
  giwa_attestation: true,
  // The wallet signs the request, and the same key must have signed its
  // Playground faucet transaction.
  dojang_playground: true,
  // The wallet the score attestation names signs the request.
  human_passport_score: true,
  // The wallet the BABT was minted to signs the request.
  binance_attestation: true,
} satisfies Record<CircuitId, boolean>;

// ============ Human Passport (human_passport_score) ============

/**
 * What a `human_passport_score` proof is anchored to, as data. No imports, so
 * the app (through `@zkproofport-app/core/circuits`) and both provers read the
 * same values the verifier checks.
 *
 * The circuit (circuits `human-passport-score/src/main.nr`) proves that a
 * Human Passport scoreV2 attestation request, signed (EIP-712) by an issuer
 * key under `signer_list_merkle_root`, names the signing wallet, scores it at
 * least `min_score` by scorer `scorer_id`, and has not expired at `now`. The
 * root, the scorer and the clock are public inputs the prover chooses, so a
 * verifier compares each with the values below (./humanPassportPolicy).
 *
 * Sources: passportxyz/passport `deployments/onchainInfo.json` and
 * eas-proxy `contracts/GitcoinVerifier.sol`; `issuer()` read on every listed
 * verifier; every scoreV2 attestation on the listed chains names scorer 335
 * and 4 decimals.
 */

/** Human Passport's production issuer key, `issuer()` on every GitcoinVerifier below. */
export const HUMAN_PASSPORT_ISSUER = '0x804233b96cbd6d81efeb6517347177ef7bD488ED';

/** Scores are integers in units of 10^-4 (score 20.0 = 200000). */
export const HUMAN_PASSPORT_SCORE_DECIMALS = 4;

/** One chain a person can record their Human Passport score on. */
export interface HumanPassportChain {
  readonly chainId: number;
  readonly name: string;
  /** The chain's scoreV2 EAS schema uid. */
  readonly schema: string;
  /** The scorer (community) every scoreV2 attestation on this chain names. */
  readonly scorerId: number;
}

/**
 * The chains a Human Passport score is accepted from, keyed by chain id:
 * exactly the six Human Passport's own "Go Onchain" screen offers (Base,
 * Linea, Arbitrum One, OP Mainnet, zkSync Era, Scroll). A person chooses the
 * chain when they record their score. Source: passportxyz/passport
 * deployments/onchainInfo.json (7603b7bb3f); checked 2026-10-31 against every
 * unexpired scoreV2 attestation on each chain (circuits
 * human-passport-score/README.md). Linea's screen says "Attestation on Verax":
 * the same transaction writes the score to Linea's EAS and to Verax, so the
 * EAS schema below finds every one.
 */
export const HUMAN_PASSPORT_CHAINS: Readonly<Record<number, HumanPassportChain>> = Object.freeze({
  8453: Object.freeze({ chainId: 8453, name: 'Base', schema: '0x1f3dce6501d8aad23563c0cf4f0c32264aed9311cb050056ebf72774f89ba912', scorerId: 335 }),
  10: Object.freeze({ chainId: 10, name: 'OP Mainnet', schema: '0xda0257756063c891659fed52fd36ef7557f7b45d66f59645fd3c3b263b747254', scorerId: 335 }),
  42161: Object.freeze({ chainId: 42161, name: 'Arbitrum One', schema: '0x1f3dce6501d8aad23563c0cf4f0c32264aed9311cb050056ebf72774f89ba912', scorerId: 335 }),
  59144: Object.freeze({ chainId: 59144, name: 'Linea', schema: '0xa15ea01b11913fd412243156b40a8d5102ee9784172f82f9481e4c953fdd516d', scorerId: 335 }),
  534352: Object.freeze({ chainId: 534352, name: 'Scroll', schema: '0x1f3dce6501d8aad23563c0cf4f0c32264aed9311cb050056ebf72774f89ba912', scorerId: 335 }),
  324: Object.freeze({ chainId: 324, name: 'zkSync Era', schema: '0xb68405dffc0b727188de5a3af2ecbbc544ab01aef5353409c5006ffff342d143', scorerId: 335 }),
});

/** The chain ids of {@link HUMAN_PASSPORT_CHAINS}, in issuer-list order of first appearance. */
export const HUMAN_PASSPORT_CHAIN_IDS: readonly number[] = Object.freeze([8453, 10, 42161, 59144, 534352, 324]);

/** The chain row for `chainId`, or an error naming the chains that exist. Never a default. */
export function humanPassportChain(chainId: unknown): HumanPassportChain {
  const row = typeof chainId === 'number' && Object.prototype.hasOwnProperty.call(HUMAN_PASSPORT_CHAINS, chainId)
    ? HUMAN_PASSPORT_CHAINS[chainId]
    : undefined;
  if (!row) {
    throw new Error(`Unknown Human Passport chain ${JSON.stringify(chainId)}. Known: ${HUMAN_PASSPORT_CHAIN_IDS.join(', ')}.`);
  }
  return row;
}

/** Every scorer id a Human Passport proof may name (the chains' scorers: 335). */
export const HUMAN_PASSPORT_SCORER_IDS: readonly number[] = Object.freeze(
  [...new Set(HUMAN_PASSPORT_CHAIN_IDS.map(id => HUMAN_PASSPORT_CHAINS[id].scorerId))],
);

/**
 * The issuer list, one leaf per GitcoinVerifier the issuer signs for, in tree
 * order. Leaf = keccak256(issuer ++ EIP-712 domain separator of that verifier
 * ++ the chain's scoreV2 schema), domainSeparator = keccak256(abi.encode(
 * EIP712Domain typehash, keccak("GitcoinVerifier"), keccak("1"), chainId,
 * verifier)). One per chain. Base's other verifier (0x16db..., the one
 * Passport's docs named) is not a leaf: its last issuance was 2025-08, and no
 * unexpired Base score recovers under its domain (284 of 284 under 0x45fA...,
 * checked 2026-11-02).
 */
export const HUMAN_PASSPORT_ISSUER_LEAVES = Object.freeze([
  Object.freeze({ chainId: 8453, verifier: '0x45fA2E93d79Fc44d44b697A94330031b8ccbF68e', domainSeparator: '0xaf982f5666127029186640687fa6edb600cc0f2f8a710e2f49a89532ac4f5420', leaf: '0xe445d3227cc3b0d2fe4a1dd27f8e5524cea8a40456b4ae3787a17a612a297b4e' }),
  Object.freeze({ chainId: 10, verifier: '0x5e3fDCbCEB58104E8547D5810EB2ED0Fb42eADf4', domainSeparator: '0x863724969c2ccc2342fbc371b60f432db1e571764e5d3a705bbe935389dfe5b1', leaf: '0xdea69d04691f7e7e624e90cc4b1db0505eae0cdc46173b6dcabc52f2cd6dd495' }),
  Object.freeze({ chainId: 42161, verifier: '0x62E6BE350d7b7116936EeD5DeB7951ed3AAfC3c4', domainSeparator: '0x0921c348426e8a12663acd02d64ebba490a978c38bc8fbcb2c21580bd25461d2', leaf: '0x214c61c6e68396c31955b13250ef01befeba2a3f5ffaaa06956568d64b04d4a4' }),
  Object.freeze({ chainId: 59144, verifier: '0xEd551a95f76E96D60e6fE2bD2D845C3b4A6F8cA8', domainSeparator: '0x667816df88a5d1bf84b58712eb0355da1ac58a4d425e98cbf937d6f70d6bfce0', leaf: '0x75e8e37cbdbaec0d00c3f376cc84a2a90961396ab36319e81cea8c692ce17cd2' }),
  Object.freeze({ chainId: 534352, verifier: '0x0EDEBAEaE920a6BFCFe7115566ceF5120ED2ff4C', domainSeparator: '0x7edbb2dc27a4915121854da8cc8446ffdc969c2a1293530f41552515bc674aae', leaf: '0x89d6de4dd6e311ea29044d51a2a3d168177511af4819b9cd94c24b86a3ca89c3' }),
  Object.freeze({ chainId: 324, verifier: '0xcC3eab33A77135A09770AcAF7D911E5FEf6622F2', domainSeparator: '0xcbfafaca3f1207518f48d011e37d1eea1afe0d4fe5e8a213e7c3e33de50313cb', leaf: '0x5282138f8475a8930df310058e96277eba6d438088c07b91f9b4af48c9d8dcc0' }),
] as const);

/**
 * Root of {@link HUMAN_PASSPORT_ISSUER_LEAVES}: leaves padded with bytes32(0)
 * to a power of two, parent = keccak256(left ++ right). Six leaves padded to
 * eight, depth 3.
 */
export const HUMAN_PASSPORT_ISSUER_ROOT = '0xebafaf92d62644b16a0d4cdffb25c0fa8b911d760fc4efb5ae3965487b0072f5';

/** The largest scoreV2 `data` the circuit hashes (MAX_DATA_BYTES in main.nr). */
export const HUMAN_PASSPORT_MAX_DATA_BYTES = 10240;

/** The largest threshold the circuit's u32 `min_score` holds, in score units. */
const MAX_MIN_SCORE_UNITS = 0xffffffff;

/**
 * A score threshold as a person writes it (20, 20.5, 0.0001) in the circuit's
 * units (score x 10^4). Throws for anything that is not a finite number above
 * zero with at most four decimals that fits a u32: a threshold of zero proves
 * only that some score exists, and a rounded one would prove a different
 * threshold than the one asked for.
 */
export function humanPassportScoreUnits(minScore: unknown): number {
  if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore <= 0) {
    throw new Error(`minScore must be a number above 0; got ${JSON.stringify(minScore)}.`);
  }
  const units = Math.round(minScore * 10 ** HUMAN_PASSPORT_SCORE_DECIMALS);
  if (Math.abs(units - minScore * 10 ** HUMAN_PASSPORT_SCORE_DECIMALS) > 1e-6) {
    throw new Error(`minScore ${minScore} has more than ${HUMAN_PASSPORT_SCORE_DECIMALS} decimals.`);
  }
  if (units < 1 || units > MAX_MIN_SCORE_UNITS) {
    throw new Error(`minScore ${minScore} is out of range (0.0001 to ${MAX_MIN_SCORE_UNITS / 10 ** HUMAN_PASSPORT_SCORE_DECIMALS}).`);
  }
  return units;
}
