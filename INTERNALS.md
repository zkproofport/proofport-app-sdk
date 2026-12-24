# ZKProofport SDK Internal Reference

> Internal documentation for SDK developers and maintainers. For user-facing documentation, see [README.md](./README.md).

This document covers low-level implementation details, contract ABIs, proof formats, and internal utility functions that are removed from the public README.

## Table of Contents

1. [Deep Link Protocol](#deep-link-protocol)
2. [Public Input Layouts](#public-input-layouts)
3. [Low-Level Utility Functions](#low-level-utility-functions)
4. [Contract ABIs](#contract-abis)
5. [Internal Types](#internal-types)
6. [Constants](#constants)
7. [ethers v5/v6 Compatibility](#ethers-v5v6-compatibility)

---

## Deep Link Protocol

The ZKProofport mobile app communicates with web applications via custom URL schemes and query parameters.

### Request Format

```
zkproofport://proof-request?data=<base64url_encoded_json>
```

The `data` parameter contains a base64url-encoded JSON payload with all `ProofRequest` fields:

```typescript
{
  "requestId": "req-1234567890abcdef-abc123def456",
  "circuit": "coinbase_attestation",
  "inputs": {
    "scope": "myapp.com",
    "userAddress": "0x1234567890123456789012345678901234567890",    // optional
    "rawTransaction": "0xdeadbeef..."                              // optional
  },
  "callbackUrl": "https://myapp.com/callback",
  "message": "Verify your identity",                                // optional
  "dappName": "My DApp",                                            // optional
  "dappIcon": "https://myapp.com/icon.png",                        // optional
  "createdAt": 1707234567000,
  "expiresAt": 1707235167000                                        // optional
}
```

**Encoding Details:**
- Uses RFC 4648 base64url encoding (§5): replaces `+` with `-`, `/` with `_`, removes padding
- Supports UTF-8 characters in string fields
- JSON is minified (no whitespace)
- Works in both browser and Node.js environments

### Callback Response Format

```
https://myapp.com/callback?requestId=req-...&status=completed&proof=0x...&publicInputs=0x...,0x...&nullifier=0x...
```

**Query Parameters (success case, status=completed):**

| Parameter | Type | Description |
|-----------|------|-------------|
| `requestId` | string | Matches original request ID for correlation |
| `status` | string | `completed` for successful proofs |
| `proof` | string | Proof bytes as hex string with `0x` prefix |
| `publicInputs` | string | Comma-separated hex strings, each with `0x` prefix |
| `numPublicInputs` | number | Count of public inputs (must match circuit specification) |
| `nullifier` | string | Unique identifier for duplicate detection |
| `timestamp` | number | Unix timestamp (ms) when proof was generated |
| `circuit` | string | Circuit type used (for reference) |
| `verifierAddress` | string | Verifier the app says it used (optional). A claim only: the SDK never verifies against it, and refuses the proof when it differs from the pinned or dApp-configured verifier |
| `chainId` | number | Chain the app says that verifier is on (optional). Same rule: compared, never used |

**Query Parameters (error case, status=error):**

| Parameter | Type | Description |
|-----------|------|-------------|
| `requestId` | string | Matches original request ID |
| `status` | string | `error` for failed proofs |
| `error` | string | Error message explaining the failure |

**Query Parameters (user cancellation, status=cancelled):**

| Parameter | Type | Description |
|-----------|------|-------------|
| `requestId` | string | Matches original request ID |
| `status` | string | `cancelled` when user dismisses request |

---

## Public Input Layouts

The mobile app returns proof results with public inputs as a flattened array. Each circuit has a specific byte layout that must be respected for verification.

Every public input is one field element, and a `[u8; 32]` in the circuit is
32 of them, one byte each. Counts below are field elements, read off each
circuit's `fn main` (they match `publicInputsCount` in `src/constants.ts`).
Scope and nullifier offsets are core's `PUBLIC_INPUT_OFFSETS`
(`packages/core/src/verifier.ts`).

| Circuit | Count | Layout |
|---|---|---|
| `coinbase_attestation` | 128 | signal_hash 0-31, signer_list_merkle_root 32-63, scope 64-95, nullifier 96-127 |
| `coinbase_country_attestation` | 150 | signal_hash 0-31, signer_list_merkle_root 32-63, country_list 64-83, country_list_length 84, is_included 85, scope 86-117, nullifier 118-149 |
| `oidc_domain_attestation` | 148 | pubkey_modulus_limbs 0-17 (RSA-2048 modulus as 18 x 120-bit limbs, least significant first), domain storage 18-81, domain length 82, scope 83-114, nullifier 115-146, provider 147 (0 Google, 1 Microsoft) |
| `giwa_attestation` | 192 | signal_hash 0-31, domain_separator 32-63, action_hash 64-95, signer_list_merkle_root 96-127, scope 128-159, nullifier 160-191 |
| `dojang_playground` | 160 | signal_hash 0-31, domain_separator 32-63, action_hash 64-95, scope 96-127, nullifier 128-159 |
| `binance_attestation` | 133 | `giwa_attestation` v2's order: signal_hash 0-31, domain_separator 32-63, action_hash 64-95, signer_list_merkle_root 96-127, oprf_key_hash 128, domain 129, scope 130, nullifier 131, attested_at 132 |

This section said Coinbase KYC had 2 public inputs and Country 14, with the
Country nullifier at 192-223, until 2026-10-23; none of that was ever the
circuit.

### Public inputs the verifier must check against the outside world

Some circuits take their trust anchor as a public input the prover chooses, so
a proof can verify and still prove nothing. Core's `CIRCUIT_ISSUER_CHECKS`
(`packages/core/src/issuerChecks.ts`) names the check per circuit, and every
verify function runs it -- `verifyProofOnChain`, `verifyProofOffChain`, and the
SDK's `verifyOnChain`, `verifyResponseOnChain`, `verifyResponseOffChain`:

- `oidc_domain_attestation`: `pubkey_modulus_limbs` must equal the modulus of an
  RSA key the provider publishes (`checkOidcProviderKey`,
  `packages/core/src/oidcProviderKeys.ts`). Google:
  `https://www.googleapis.com/oauth2/v3/certs`. Microsoft:
  `https://login.microsoftonline.com/organizations/discovery/v2.0/keys` -- the
  authority the app and the AI MCP sign in with -- and only keys whose `issuer`
  is the multi-tenant template `https://login.microsoftonline.com/{tenantid}/v2.0`
  (a tenant-scoped key can only be checked against the token's `iss`, which the
  circuit does not expose; see
  https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens,
  "Validate the signing key issuer"). Keys must be `kty` RSA, `e` AQAB, `alg`
  RS256 and `use` sig when present, 2048 bits. The key set is cached for its
  `Cache-Control: max-age` (at most 24 h); a fetch that fails, times out or
  redirects fails verification. A key seen in a fetched set stays acceptable
  for 1 h after it was last listed, in memory. Limits: a key withdrawn before
  the verifying process first saw it cannot be checked, and the circuit binds
  no `iss`, `tid`, `aud`, `nonce` or `exp` (circuits-dev.md, "OIDC review,
  2026-10-23").
- `coinbase_attestation`, `coinbase_country_attestation`, `giwa_attestation`:
  `signer_list_merkle_root` (fields 32-63, 32-63, 96-127) must equal the root
  of the published signer set (`signerRootCheck`,
  `packages/core/src/signerRoots.ts`), and the input count must be exactly
  128 / 150 / 192. The roots are in `signerRoots.generated.ts`, written by
  `scripts/generate-signer-roots.mjs` from the provers' own lists at
  `origin/main` -- proofport-app `AUTHORIZED_SIGNERS` and
  `GIWA_AUTHORIZED_SIGNERS`, proofport-ai's copies, and OpenStoa's
  `COINBASE_SIGNERS` -- which must agree in order. Tree: leaf
  keccak256(address bytes), node keccak256(left || right), an odd layer
  duplicates its last node (proofport-ai `src/input/merkleTree.ts`, checked
  in-circuit by `coinbase-libs/src/merkle.nr`). On 2026-10-23 the generated
  Coinbase root `0xb60da981...e2bf` and GIWA root `0xad0e6d81...0b92` equalled
  the roots inside the real Coinbase, Country and GIWA proofs built in
  circuits/*/target/proof. Regenerate (`--check` fails on drift) when a
  signer list changes.
- `dojang_playground`: no issuer anchor among its public inputs. The faucet
  address and chain id are circuit constants, pinned by the verification key,
  and the issuance is self-signed by design.
- `giwa_attestation` and `dojang_playground` v2 (2026-11-27): the circuit
  checks a device-signed 233-byte statement that the GIWA Sepolia EAS record
  was neither revoked nor expired at `attested_at`, published last (GIWA 132
  of 133, Dojang 100 of 101). `checkGiwaAttestationProof` /
  `checkDojangPlaygroundProof` (`coinbasePolicy.ts`, Coinbase KYC v2's rule)
  hold it to the verifier clock: at most 900 s behind, 300 s ahead, below
  2^64. The earlier 132 / 100 shapes are refused by name ("made before the
  device status statement"); Dojang's check has no signer root.
- `binance_attestation` (2026-12-24): `signer_list_merkle_root` must be
  `BINANCE_SIGNER_SET`'s, and `attested_at` is held to the same window
  (`checkBinanceAttestationProof`). The set is the token's ten operator
  accounts in grant order, read from the grant block by
  `scripts/read-binance-operators.mjs`; `scripts/signer-lists/binance-operators.json`
  is the one copy, and the app builds its tree from core's export. Three
  signer packages since core 0.4.0-beta.15 (2026-12-25): standard, android and
  android_factory, each with its own BSC testnet verifier.
  Its OPRF key row is `coinbase-kyc`'s staging key, a temporary loan
  (`oprfKeyHashes.ts`): the OPRF query carries no circuit id, so until Binance
  KYC has its own key, one wallet gets the SAME nullifier from a Coinbase KYC
  and a Binance KYC proof under one domain and scope, and every Binance
  nullifier changes when the key does.

**Country Codes:**

Country lists are packed as `uint160` (20 bytes), with each country code occupying 1 byte:

```typescript
// Example: ['US', 'KR', 'JP']
// Packed: 0x{US_BYTE}{KR_BYTE}{JP_BYTE}...
// where {COUNTRY_BYTE} = (char1 << 8) | char2
```

---

## Low-Level Utility Functions

### Deep Link Utilities

#### `generateRequestId()`

Generates a request ID combining a timestamp and a random string.

**Returns:** `string` in format `"req-{timestamp36}-{random32hex}"`

**Implementation Details:**
- Timestamp is base36-encoded (8-10 characters)
- Random suffix is 16 bytes from `crypto.getRandomValues`, as 32 hex characters
- The ID is part of the proof's signal_hash, so it must not be guessable; a runtime without Web Crypto throws

```typescript
import { generateRequestId } from '@zkproofport-app/sdk';

const id = generateRequestId();
// "req-lh8k3f2g-9f0c2a7e4b1d8c6f3a5e7b9d1c2f4a6e"
```

#### `encodeData(data: object): string`

Encodes an object to base64url format for use in deep link URLs.

**Parameters:**
- `data` - Any serializable object

**Returns:** Base64url-encoded string (URL-safe)

**Example:**

```typescript
import { encodeData } from '@zkproofport-app/sdk';

const encoded = encodeData({ circuit: 'coinbase_attestation', requestId: 'req-123' });
// "eyJjaXJjdWl0IjoiY29pbmJhc2VfYXR0ZXN0YXRpb24iLCJyZXF1ZXN0SWQiOiJyZXEtMTIzIn0"
```

#### `decodeData<T>(encoded: string): T`

Decodes a base64url string back to a typed object.

**Type Parameters:**
- `T` - Expected type of decoded object

**Parameters:**
- `encoded` - Base64url-encoded string from `encodeData()`

**Returns:** Decoded object of type T

**Throws:** `SyntaxError` if decoded JSON is invalid

```typescript
import { decodeData } from '@zkproofport-app/sdk';

const request = decodeData<ProofRequest>(encodedString);
```

#### `buildProofRequestUrl(request: ProofRequest, scheme?: string): string`

Constructs a deep link URL from a proof request.

**Parameters:**
- `request` - ProofRequest to encode
- `scheme` - Custom URL scheme (default: `'zkproofport'`)

**Returns:** Complete deep link URL string

```typescript
import { buildProofRequestUrl } from '@zkproofport-app/sdk';

const url = buildProofRequestUrl(request);
// "zkproofport://proof-request?data=eyJ..."
```

#### `buildCallbackUrl(callbackUrl: string, response: ProofResponse): string`

Constructs a callback URL with proof response data as query parameters.

**Parameters:**
- `callbackUrl` - Base callback URL from the request
- `response` - ProofResponse object with status and proof data

**Returns:** Complete callback URL with response parameters

```typescript
import { buildCallbackUrl } from '@zkproofport-app/sdk';

const url = buildCallbackUrl('https://myapp.com/callback', response);
// "https://myapp.com/callback?requestId=req-123&status=completed&proof=0x..."
```

#### `parseProofRequestUrl(url: string): ProofRequest | null`

Parses a deep link URL back into a ProofRequest object.

**Parameters:**
- `url` - Deep link URL string

**Returns:** Decoded ProofRequest, or null if parsing fails

```typescript
import { parseProofRequestUrl } from '@zkproofport-app/sdk';

const url = "zkproofport://proof-request?data=eyJ...";
const request = parseProofRequestUrl(url);
```

#### `parseProofResponseUrl(url: string): ProofResponse | null`

Parses a callback URL into a ProofResponse object.

**Parameters:**
- `url` - Callback URL with response query parameters

**Returns:** Decoded ProofResponse, or null if parsing fails

```typescript
import { parseProofResponseUrl } from '@zkproofport-app/sdk';

const callbackUrl = "https://myapp.com/callback?requestId=req-123&status=completed&proof=0x...";
const response = parseProofResponseUrl(callbackUrl);
```

#### `parseDeepLink(url: string): DeepLinkComponents | null`

Parses a custom scheme URL into component parts.

**Parameters:**
- `url` - Custom scheme URL

**Returns:** Object with `scheme`, `host`, `path`, `params`, or null

```typescript
import { parseDeepLink } from '@zkproofport-app/sdk';

const url = "zkproofport://proof-request?data=abc123";
const components = parseDeepLink(url);
// {
//   scheme: "zkproofport",
//   host: "proof-request",
//   path: "",
//   params: { data: "abc123" }
// }
```

#### `isProofportDeepLink(url: string, scheme?: string): boolean`

Checks if a URL is a valid ZKProofport deep link.

**Parameters:**
- `url` - URL to check
- `scheme` - Expected scheme (default: `'zkproofport'`)

**Returns:** `true` if URL starts with the specified scheme (case-insensitive)

```typescript
import { isProofportDeepLink } from '@zkproofport-app/sdk';

isProofportDeepLink("zkproofport://proof-request?data=...");  // true
isProofportDeepLink("ZKPROOFPORT://proof-request");           // true
isProofportDeepLink("https://example.com");                   // false
```

#### `validateProofRequest(request: ProofRequest): { valid: boolean; error?: string }`

Validates a proof request for completeness and correctness.

**Parameters:**
- `request` - ProofRequest to validate

**Returns:** Object with `valid` boolean and optional `error` message

**Validation Checks:**
- Required fields: `requestId`, `circuit`, `callbackUrl`
- Circuit type is supported
- `userAddress` format (if provided): must be 42-character hex address
- `countryList` (if provided): non-empty string array
- `isIncluded` (if provided): boolean
- Expiration: `expiresAt` must not be in the past

```typescript
import { validateProofRequest } from '@zkproofport-app/sdk';

const result = validateProofRequest(request);
if (!result.valid) {
  console.error(result.error);
}
```

### QR Code Utilities

#### `generateQRCodeDataUrl(requestOrUrl: ProofRequest | string, options?: QRCodeOptions, scheme?: string): Promise<string>`

Generates a PNG QR code as a base64 data URL.

**Parameters:**
- `requestOrUrl` - ProofRequest object or pre-built deep link URL string
- `options` - QR code appearance options
- `scheme` - Custom URL scheme (default: `'zkproofport'`)

**Returns:** Promise resolving to `data:image/png;base64,...` string

**Throws:** Error if URL exceeds `MAX_QR_DATA_SIZE` (2953 bytes)

```typescript
import { generateQRCodeDataUrl } from '@zkproofport-app/sdk';

const dataUrl = await generateQRCodeDataUrl(request, { width: 400 });
// Use in HTML: <img src={dataUrl} alt="Scan to prove" />
```

#### `generateQRCodeSVG(requestOrUrl: ProofRequest | string, options?: QRCodeOptions, scheme?: string): Promise<string>`

Generates an SVG QR code as a string.

**Parameters:**
- `requestOrUrl` - ProofRequest object or deep link URL
- `options` - QR code appearance options
- `scheme` - Custom URL scheme (default: `'zkproofport'`)

**Returns:** Promise resolving to SVG markup string

```typescript
import { generateQRCodeSVG } from '@zkproofport-app/sdk';

const svg = await generateQRCodeSVG(request);
// Can be embedded directly in HTML or saved to file
```

#### `generateQRCodeToCanvas(canvas: HTMLCanvasElement, requestOrUrl: ProofRequest | string, options?: QRCodeOptions, scheme?: string): Promise<void>`

Renders a QR code directly onto an HTML canvas element.

**Parameters:**
- `canvas` - HTMLCanvasElement to render to
- `requestOrUrl` - ProofRequest object or deep link URL
- `options` - QR code appearance options
- `scheme` - Custom URL scheme (default: `'zkproofport'`)

**Returns:** Promise that resolves when rendering is complete

```typescript
import { generateQRCodeToCanvas } from '@zkproofport-app/sdk';

const canvas = document.getElementById('qr-canvas') as HTMLCanvasElement;
await generateQRCodeToCanvas(canvas, request);
```

#### `estimateQRDataSize(requestOrUrl: ProofRequest | string, scheme?: string): { size: number; withinLimit: boolean }`

Estimates the size of encoded request data to check QR code compatibility.

**Parameters:**
- `requestOrUrl` - ProofRequest object or deep link URL
- `scheme` - Custom URL scheme (default: `'zkproofport'`)

**Returns:** Object with `size` (bytes) and `withinLimit` (boolean)

```typescript
import { estimateQRDataSize } from '@zkproofport-app/sdk';

const { size, withinLimit } = estimateQRDataSize(request);
if (!withinLimit) {
  console.warn(`Request too large for QR: ${size} bytes (max: 2953)`);
}
```

### Verification Utilities

#### `parseProofForOnChain(proof: string, publicInputs: string[], numPublicInputs: number): ParsedProof`

Formats proof data for on-chain verification by ensuring correct hex encoding and padding.

**Parameters:**
- `proof` - Proof hex string (with or without `0x` prefix)
- `publicInputs` - Array of public input hex strings
- `numPublicInputs` - Expected number of public inputs

**Returns:** `ParsedProof` object with formatted hex strings

**Details:**
- Zero-pads public inputs to bytes32 (32 bytes / 64 hex characters)
- Ensures all values have `0x` prefix
- Does not check the count: `numPublicInputs` is recorded as given

```typescript
import { parseProofForOnChain } from '@zkproofport-app/sdk';

const parsed = parseProofForOnChain(response.proof, response.publicInputs, response.publicInputs.length);
// { proofHex: "0x...", publicInputsHex: ["0x...", ...], numPublicInputs: 128 }
```

#### `verifyProofOnChain(circuit, parsedProof, provider?, target?, claimed?, options?): Promise<{ valid: boolean; error?: string }>`

Low-level on-chain verification. Lives in `@zkproofport-app/core`.

**Parameters:**
- `circuit` - Circuit id; an unknown one is `{ valid: false, error: "Unknown circuit '...'. Known: ..." }`
- `parsedProof` - Parsed proof from `parseProofForOnChain()`
- `provider` - ethers Provider (v5 or v6); if omitted, the public RPC for the verifier's chain
- `target` - Which verifier: a `VerifierContract` the dApp configured, or `{ chainId }` for the pinned deployment of this circuit on that chain
- `claimed` - `{ verifierAddress?, chainId? }` from a proof response. Compared with the chosen verifier and refused on any difference; never used to choose it
- `options.timeoutMs` - JWKS fetch timeout for the OIDC key check (default 5000)

**Steps:** known circuit -> resolve `target` (no target is an error; there is no
fallback to the response) -> refuse a differing `claimed` -> issuer check
(`checkProofIssuer`) -> `verify(proof, publicInputs)` on the contract.

Until 2026-10-23 a call with no `customVerifier` verified against the
`responseVerifier` address, so a response chose its own verifier.

```typescript
import { verifyProofOnChain, parseProofForOnChain } from '@zkproofport-app/core';

const parsed = parseProofForOnChain(proof, publicInputs, publicInputs.length);
const result = await verifyProofOnChain('coinbase_attestation', parsed, provider, { chainId: 8453 });
```

#### Signer variants: one circuit id, more than one package

`oidc_domain_attestation` and `coinbase_attestation` are also proved by an
Android-signer package (`oidc-domain-attestation-android`,
`coinbase-attestation-v2-android`): same public inputs, a 2^21 circuit instead
of 2^20, its own verification key and verifier. A third package per circuit,
`android_factory` (`oidc-domain-attestation-android-factory`,
`coinbase-attestation-v2-android-factory`), serves factory-provisioned devices
(Google RSA root plus a Play Integrity verdict verified in-circuit); it is also
2^21, so length cannot tell it from `android` and only the result's field
decides between them. `SignerVariant` is
`'standard' | 'android' | 'android_factory'`; `CIRCUIT_PACKAGES[circuit][variant]` gives
`{ packageDir, vkPath, deployScriptName, logCircuitSize? }`, and
`getCircuitPackage(circuit, variant)` throws naming the circuit and its
variants for anything else. `CIRCUIT_VK_PATHS` is the standard package's key.

A proof result carries `signerVariant` (`ProofResponse`, `RelayProofResult`,
the callback URL's `signerVariant`). Every verify path passes it to
`resolveSignerVariant(circuit, claimed, proofHex)` before anything else runs:
absent means `standard` (every app before the Android signer), refused when the
proof has the android package's byte length; a claimed variant whose proof has
another package's length is refused too. Lengths come from
`evmProofByteLength(logCircuitSize)` = 32 * (82 + 12 * log), which matches
bb 4.2.0-aztecnr-rc.2's `calculateProofSize` and the measured 9920 (2^19) and
10304 (2^20) byte proofs; 2^21 is 10688 (bb 6.0.0 writes the same sizes). The variant only selects among pinned
verifiers (`getPinnedVariantVerifier(circuit, variant, chainId)`,
`PINNED_VARIANT_VERIFIERS`); a configured verifier is the standard package's
and refuses an android proof by name.

#### `ACCEPTED_LEGACY_VERIFIERS` / `getAcceptedVerifiers(circuit, variant, chainId)`

A circuit rebuild redeploys its verifier, and `run-latest.json` then names only
the new contract. Apps already installed keep the old circuit files, so their
proofs verify only on the old contract until they update. For that window the
circuits repository lists the superseded contracts it still vouches for in
`deployments/accepted-legacy-verifiers.json`:

```json
{ "version": 1,
  "entries": [ { "script": "OidcDomainAttestation", "chainId": 8453,
                 "address": "0x...", "vkRef": "<40-hex circuits commit holding its vk>",
                 "acceptedUntil": "2027-01-31", "reason": "..." } ] }
```

The generator refuses an entry unless:
- its script is pinned;
- the chain has a current verifier, and the entry's address is not that one;
- some `broadcast/Deploy<script>.s.sol/<chain>/run-*.json` deployed a HonkVerifier
  at that address;
- `<vkRef>:<vkPath>` exists;
- the date parses and a reason is given.

It writes them to `ACCEPTED_LEGACY_VERIFIERS`.

`getAcceptedVerifiers` returns the current deployment first, then each legacy
one whose `acceptedUntil` (UTC, inclusive) has not passed. `verifyProofOnChain`
tries them in that order and reports `verifiedBy: { address, chainId, label }`,
where the label is `configured`, `current` or `legacy`.
- A proof carries no marker of the circuit build that made it, so trying the
  pinned set is the only way to tell. Every candidate is still one this package
  names.
- A response's `verifierAddress` may equal any of them; any other address is
  refused, as before.
- A revert on one candidate does not hide another that accepts. A refusal while
  some candidate could not be asked carries an `error` naming it.

`verifyProofOffChain` does the same with keys. It tries the current key (read at
`VERIFICATION_KEYS_REF`, checked against its sha256; see below) first, then each
legacy `vkRef`, and reports `verifiedBy.label` `current`, `legacy` (with
`vkRef`) or `provided`. A legacy key whose `bbVersion` (BB_VERSION in the
circuits `toolchain.env` at its `vkRef`, recorded by the generator) is not the
bundled bb.js is not tried: bb.js 6.0.0 answers false for a bb 4.2 proof even
against its own bb 4.2 key (measured 2026-11-17, held by
`legacyKeysOffChain.test.ts`), so the refusal says "verify this proof
on-chain" instead of calling it invalid. A transition across a toolchain
upgrade is therefore on-chain only; the SDK carries one bb.js.

Retiring a legacy verifier is a data change: delete its entry, or let its date
pass, and regenerate.

#### `VERIFICATION_KEYS` / `AWAITING_REDEPLOY` (since 2026-11-17)

The same generator writes, from the same circuits source:
- `VERIFICATION_KEYS[circuit][variant]` = `{ sha256, path }` for every package;
- `VERIFICATION_KEYS_REF`, the circuits commit they are fetched at;
- `VERIFICATION_KEY_BB_VERSION`, BB_VERSION from the circuits `toolchain.env`.

`verifyProofOffChain` fetches the current key at that commit and refuses one
whose sha256 differs. It also refuses, before any fetch or Barretenberg load,
when `VERIFICATION_KEY_BB_VERSION` is not the bundled bb.js (`BB_JS_VERSION` in
`src/offChainVerifier.ts`, which a test holds equal to package.json's
`@aztec-foundation/bb.js`). Until 2026-11-17 the key was read at `main`, so
every SDK already installed verified against whatever main held: the day main
moved to keys from another bb, every installed SDK would have refused every
proof, and an SDK released before the circuits merged would have refused every
proof until they did.

Each pinned row now carries `vkSha256`, the sha256 of the key at the commit its
broadcast records (`run.commit`). A deployed verifier whose key there differs
from the current key was built from a superseded key: it cannot verify a
current proof, and pinning it would accept proofs of the superseded circuit.
The generator leaves it out of `PINNED_VERIFIERS` / `PINNED_VARIANT_VERIFIERS`
and lists it in `AWAITING_REDEPLOY` (`circuit`, `variant`, `chainId`,
`previousAddress`, `previousVkSha256`, `record`). `getPinnedVerifier` /
`getPinnedVariantVerifier` then throw "... awaits a redeploy: the contract
deployed there (0x...) was built from a verification key that is no longer
this circuit's, so it is not used". The redeploy fills the slot: once the new
broadcast records a commit holding the current key, the row is pinned again.

When the key is not committed at `run.commit` at all -- the verifier was
deployed from a local build and the keys were committed afterwards, as the six
GIWA KYC / Dojang Playground v2 verifiers were on 2026-11-27 (broadcasts name
circuits `a585b57`, keys arrived with the CI artifacts commit) -- the generator
reads the broadcast's HonkVerifier creation code instead: bb writes every
32-byte word of the key into the Solidity verifier as a constant, so each
non-zero word of the CURRENT key must appear as a PUSH immediate (leading zero
bytes dropped, as solc does). Measured on those six: 59 of 59 words found in
each; another package's key against the same code, 6 of 59. Such rows carry
`keyFrom: 'initcode'` (all others `'commit'`). Any missing word, or no creation
code in the broadcast, stops the generator. A key that IS committed at
`run.commit` always decides; the creation code never overrules it.

`--worktree` reads the circuits working tree over HEAD, for keys rebuilt but
not yet committed. When any key or `toolchain.env` differs from HEAD,
`VERIFICATION_KEYS_REF` is `null` (the keys exist at no fetchable commit) and
`verifyProofOffChain` refuses without a caller-supplied `verificationKey`.

**State on branch `toolchain-upgrade` (2026-11-17, uncommitted):** generated
with `--worktree` from circuits `toolchain-upgrade` (HEAD 9651df8 plus the
uncommitted nargo 1.0.0 / bb 6.0.0 rebuild). `VERIFICATION_KEY_BB_VERSION` is
`6.0.0`, `VERIFICATION_KEYS_REF` is `null`, and all 41 previously pinned
verifiers are in `AWAITING_REDEPLOY`, so nothing verifies on-chain and the
current key cannot be fetched. After the circuits commit and the verifier
redeploy: `git -C ../circuits fetch origin`, then
`node scripts/generate-pinned-verifiers.mjs --ref <circuits commit>` (or the
default `origin/main` once merged), and rewrite the tests that hold deployed
addresses (they now assert each previous address is in `AWAITING_REDEPLOY`).

Tests of the on-chain wiring do not depend on what is deployed: they mock
`packages/core/src/pinnedVerifiers.generated` through
`src/__tests__/helpers/redeployedVerifiers.ts`, which turns each waiting row
into a pinned row at a synthetic `0x5ee7...` address and is a pass-through
once nothing waits. For that, `vitest.config.ts` resolves
`@zkproofport-app/core` to its source, not the workspace link's `dist` (which
also ends the "stale dist reports a pinned chain as missing" trap).

The two real-proof fixtures (`coinbaseKycV2SyntheticAnchors.json`,
`coinbaseCountryV2SyntheticAnchors.json`) are written by
`node scripts/export-proof-fixtures.mjs` from the circuits acceptance outputs
(`<package>-synthetic-anchors/target/{vk,proof,proof_<case>}`); it refuses to
write a proof the bundled bb.js does not accept and `--check` reports drift.
`coinbaseKycV2SyntheticAnchorsBb42.json` keeps the last bb 4.2 build as the
evidence for the cross-version rule above.

#### `PINNED_VERIFIERS` / `getPinnedVerifier(circuit, chainId)`

The verifier contract per circuit and chain, generated by
`scripts/generate-pinned-verifiers.mjs` from the circuits repository's
`broadcast/**/run-latest.json`, cross-checked with `deployments/<chainId>/*.json`
(`packages/core/src/pinnedVerifiers.generated.ts`, source commit recorded in
`PINNED_VERIFIERS_SOURCE_COMMIT`). Regenerate after every verifier deployment:

```bash
git -C ../circuits fetch origin
node scripts/generate-pinned-verifiers.mjs          # write
node scripts/generate-pinned-verifiers.mjs --check  # exit 1 on drift
```

`getPinnedVerifier` throws naming the circuit, or the chain and the chains that
have one. The generator maps `Deploy<Name>*.s.sol` to (circuit, variant) through
`scripts/pinned-verifier-scripts.mjs`; `Deploy*Android` scripts fill
`PINNED_VARIANT_VERIFIERS` and an android package with nothing deployed is an
empty row. `CoinbaseAttestationV2Android` and
`CoinbaseAttestationV2AndroidFactory` are not pinned here, with
`CoinbaseAttestationV2`: this core reads coinbase_attestation as v1. The three
`Deploy*` scripts for circuits outside ZKProofport that the circuits repository
still records are skipped by name in `NOT_PINNED_HERE` and have no circuit id
in core. The SDK picks the chain per environment from `VERIFICATION_CHAINS`
(`src/constants.ts`, mirroring the app's `CIRCUIT_NETWORKS`): production uses
Base 8453 for Coinbase/Country/OIDC, GIWA Sepolia 91342 for GIWA/Dojang, BSC testnet 97 for Binance KYC;
staging/local use 84532 and 91342. An SDK
built with `new ProofportSDK(config)` must name one -- `environment: 'local'`
next to a custom `relayUrl`, as the demo pages do for a LAN relay -- or
configure verifiers; with neither, verification fails ("No verifier chosen").
An unknown environment throws naming it.

As generated from circuits `0a2d988` (2026-10-23): Base Sepolia, Ethereum
Sepolia and GIWA Sepolia hold the beta.19 verifiers deployed 2026-10-22. The
Base 8453 and Ethereum 1 entries were deployed 2026-03-05 to 2026-04-17 and are
still the beta.8 verifiers (circuits-dev.md), so a proof from the beta.19
toolchain will not verify there until they are redeployed. No mainnet verifier
exists for GIWA or Dojang.

#### `getVerifierContract(providerOrSigner: Provider | Signer, verifier: VerifierContract): ethers.Contract`

Creates an ethers Contract instance for a verifier smart contract.

**Parameters:**
- `providerOrSigner` - ethers Provider or Signer (v5 or v6)
- `verifier` - Verifier configuration with address and ABI

**Returns:** ethers.Contract instance

```typescript
import { getVerifierContract, VERIFIER_ABI } from '@zkproofport-app/sdk';

const contract = getVerifierContract(provider, {
  address: '0x...',
  chainId: 84532,
  abi: VERIFIER_ABI
});

const isValid = await contract.verify(proofBytes, publicInputs);
```

#### `getDefaultProvider(chainId: number): JsonRpcProvider`

Creates a JsonRpcProvider for a chain using pre-configured RPC endpoints.

**Parameters:**
- `chainId` - Chain ID (e.g., 84532 for Base Sepolia, 8453 for Base Mainnet)

**Returns:** ethers.JsonRpcProvider instance

**Throws:** Error if no RPC endpoint is configured for the chain

```typescript
import { getDefaultProvider } from '@zkproofport-app/sdk';

const provider = getDefaultProvider(84532); // Base Sepolia
```

#### `getVerifierAddress(circuit: CircuitType, customVerifier?: VerifierContract): string`

Core helper: the configured verifier's address. Throws when none is configured.
The SDK method `sdk.getVerifierAddress(circuit)` returns the configured
verifier, else the pinned one on the environment's chain, else throws.

#### `getVerifierChainId(circuit: CircuitType, customVerifier?: VerifierContract): number`

Same, for the chain id.

#### `extractNullifierFromPublicInputs(publicInputsHex: string[], circuit?: CircuitType): string | null`

Extracts the nullifier (bytes32) from a public inputs array.

**Parameters:**
- `publicInputsHex` - Array of public input hex strings
- `circuit` - Circuit id. **Required.** The layout differs per circuit and cannot be
  inferred from the proof, so omitting it throws rather than guessing. It used to
  default to Coinbase's offsets, which returned the right-shaped bytes from the
  wrong place.

**Returns:** Nullifier as hex string with `0x` prefix, or null if the public
inputs are too short. Throws on a missing or unknown circuit id.

**Circuit-Specific Field Offsets** (one field element per byte):

| Circuit | Nullifier |
|---|---|
| `coinbase_attestation` | 96–127 |
| `giwa_attestation` | 160–191 |
| `coinbase_country_attestation` | 118–149 |
| `oidc_domain_attestation` | 115–146 |

GIWA's are 64 fields further along because `domain_separator` and
`action_hash` sit between `signal_hash` and the Merkle root. Read under
Coinbase's offsets, its nullifier slot holds the **Merkle root** — the same
value for every user.

GIWA shared Coinbase's layout until 2026-09-22, when it gained the
EIP-712 pair. Anything caching the old offsets reads a per-user value where a
shared one is, and counts every user as one person.

```typescript
import { extractNullifierFromPublicInputs } from '@zkproofport-app/sdk';

const nullifier = extractNullifierFromPublicInputs(response.publicInputs, 'coinbase_attestation');
```

#### `extractScopeFromPublicInputs(publicInputsHex: string[], circuit?: CircuitType): string | null`

Extracts the scope (bytes32) from a public inputs array.

**Parameters:**
- `publicInputsHex` - Array of public input hex strings
- `circuit` - Circuit id. **Required**, for the same reason as above.

**Returns:** Scope as hex string with `0x` prefix, or null if the public inputs
are too short. Throws on a missing or unknown circuit id.

**Circuit-Specific Field Offsets:**

| Circuit | Scope |
|---|---|
| `coinbase_attestation` | 64–95 |
| `giwa_attestation` | 128–159 |
| `coinbase_country_attestation` | 86–117 |
| `oidc_domain_attestation` | 83–114 |

#### `isNullifierRegistered(nullifier: string, registryAddress: string, provider: Provider): Promise<boolean>`

Checks if a nullifier has been registered on-chain.

**Parameters:**
- `nullifier` - Nullifier bytes32 value
- `registryAddress` - ZKProofportNullifierRegistry contract address
- `provider` - ethers Provider

**Returns:** Promise<boolean> - true if registered (already used)

```typescript
import { isNullifierRegistered } from '@zkproofport-app/sdk';

const isUsed = await isNullifierRegistered(nullifier, registryAddress, provider);
if (isUsed) {
  console.log('This proof has already been submitted');
}
```

#### `getNullifierInfo(nullifier: string, registryAddress: string, provider: Provider): Promise<NullifierRecord | null>`

Retrieves detailed registration information for a nullifier.

**Parameters:**
- `nullifier` - Nullifier bytes32 value
- `registryAddress` - ZKProofportNullifierRegistry contract address
- `provider` - ethers Provider

**Returns:** Promise<NullifierRecord | null> with registration details

**NullifierRecord fields:**
- `registeredAt` - Unix timestamp (seconds)
- `scope` - Scope bytes32 (application identifier)
- `circuitId` - Circuit ID bytes32

```typescript
import { getNullifierInfo } from '@zkproofport-app/sdk';

const info = await getNullifierInfo(nullifier, registryAddress, provider);
if (info) {
  console.log('Registered at:', new Date(info.registeredAt * 1000));
  console.log('Scope:', info.scope);
  console.log('Circuit:', info.circuitId);
}
```

---

## Contract ABIs

### Verifier ABI

Standard ABI for all Barretenberg-generated verifier contracts (ethers v6 human-readable format):

```typescript
const VERIFIER_ABI = [
  'function verify(bytes calldata _proof, bytes32[] calldata _publicInputs) external view returns (bool)',
];
```

**Function Signature:**

```solidity
function verify(bytes calldata _proof, bytes32[] calldata _publicInputs) external view returns (bool)
```

**Parameters:**
- `_proof` - Proof bytes from the mobile app
- `_publicInputs` - Array of bytes32 public inputs

**Returns:** `true` if proof is valid, `false` otherwise

**Example (ethers):**

```typescript
import { ethers } from 'ethers';
import { VERIFIER_ABI } from '@zkproofport-app/sdk';

const verifier = new ethers.Contract(verifierAddress, VERIFIER_ABI, provider);
const isValid = await verifier.verify(proofBytes, publicInputs);
```

### ZKProofportNullifierRegistry ABI (V2)

Current nullifier registry interface with relayer-only registration (ethers v6 format):

```typescript
const ZKPROOFPORT_NULLIFIER_REGISTRY_ABI = [
  'function isNullifierRegistered(bytes32 _nullifier) external view returns (bool)',
  'function getNullifierInfo(bytes32 _nullifier) external view returns (uint64 registeredAt, bytes32 scope, bytes32 circuitId)',
  'function verifyOnly(bytes32 _circuitId, bytes calldata _proof, bytes32[] calldata _publicInputs) external view returns (bool)',
  'event NullifierRegistered(bytes32 indexed nullifier, bytes32 indexed scope, bytes32 indexed circuitId)',
];
```

**Functions:**

#### `isNullifierRegistered(bytes32 _nullifier): bool`

Checks if a nullifier has been registered.

**Returns:** `true` if already used, `false` if new

#### `getNullifierInfo(bytes32 _nullifier): (uint64, bytes32, bytes32)`

Retrieves registration details for a nullifier.

**Returns:** Tuple of `(registeredAt, scope, circuitId)`
- `registeredAt` - Unix timestamp in seconds
- `scope` - Application identifier
- `circuitId` - Circuit identifier

#### `verifyOnly(bytes32 _circuitId, bytes _proof, bytes32[] _publicInputs): bool`

Verifies a proof without registering the nullifier (public call).

**Parameters:**
- `_circuitId` - bytes32 circuit ID
- `_proof` - Proof bytes
- `_publicInputs` - Public inputs array

**Returns:** `true` if proof is valid

**Event:**

```solidity
event NullifierRegistered(bytes32 indexed nullifier, bytes32 indexed scope, bytes32 indexed circuitId)
```

Emitted when a nullifier is registered (by relayer only).

### Legacy NullifierRegistry ABI (V1 - Deprecated)

Do not use for new integrations. Kept for reference only:

```typescript
const NULLIFIER_REGISTRY_ABI = [
  'function registerCircuit(bytes32 _circuitId, address _verifier, uint256 _scopeIndex, uint256 _nullifierIndex) external',
  'function updateCircuit(bytes32 _circuitId, address _newVerifier, uint256 _scopeIndex, uint256 _nullifierIndex) external',
  'function verifyAndRegister(bytes32 _circuitId, bytes calldata _proof, bytes32[] calldata _publicInputs) external returns (bool)',
  'function isNullifierUsed(bytes32 _nullifier) external view returns (bool)',
  'function getScope(bytes32 _nullifier) external view returns (bytes32)',
  'function getCircuit(bytes32 _nullifier) external view returns (bytes32)',
  'function verifyOnly(bytes32 _circuitId, bytes calldata _proof, bytes32[] calldata _publicInputs) external view returns (bool)',
  'event CircuitRegistered(bytes32 indexed circuitId, address verifier)',
  'event CircuitUpdated(bytes32 indexed circuitId, address newVerifier)',
  'event NullifierRegistered(bytes32 indexed nullifier, bytes32 indexed scope, bytes32 indexed circuitId)',
];
```

---

## Internal Types

### ParsedProof

Internal proof format for on-chain verification:

```typescript
interface ParsedProof {
  /** Proof bytes as hex string with 0x prefix */
  proofHex: string;
  /** Public inputs as array of hex strings with 0x prefix */
  publicInputsHex: string[];
  /** Number of public inputs (must match circuit specification) */
  numPublicInputs: number;
}
```

### DeepLinkComponents

Deep link URL broken into constituent parts:

```typescript
interface DeepLinkComponents {
  /** URL scheme (e.g., 'zkproofport') */
  scheme: string;
  /** URL host (e.g., 'proof-request') */
  host: string;
  /** URL path (usually empty for proof-request) */
  path: string;
  /** Query parameters as key-value pairs */
  params: Record<string, string>;
}
```

### NullifierVerifyStatus

Status returned by nullifier registry during proof verification:

```typescript
type NullifierVerifyStatus =
  | 'verified_and_registered'      // New proof, successfully verified and registered
  | 'already_registered'            // Proof verified but nullifier already used (duplicate)
  | 'expired_and_reregistered'      // Previous registration expired, new one registered
  | 'verification_failed'           // Proof verification failed (invalid proof)
  | 'circuit_not_found';            // Circuit not registered in the registry
```

### NullifierRecord

On-chain nullifier registration record:

```typescript
interface NullifierRecord {
  /** Unix timestamp (seconds) when nullifier was registered */
  registeredAt: number;
  /** Scope bytes32 (application identifier) */
  scope: string;
  /** Circuit ID bytes32 (circuit identifier) */
  circuitId: string;
}
```

### NullifierRegistryConfig

Nullifier registry contract configuration:

```typescript
interface NullifierRegistryConfig {
  /** Registry contract address (checksummed) */
  address: string;
  /** Chain ID where registry is deployed */
  chainId: number;
  /** Contract ABI (ethers v6 format) */
  abi: string[];
}
```

---

## Constants

### Default Values

```typescript
/** Default deep link URL scheme */
const DEFAULT_SCHEME = 'zkproofport';

/** Default proof request expiration time in milliseconds */
const DEFAULT_REQUEST_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes (600,000 ms)

/** Maximum data size for QR codes (Version 40, L error correction) */
const MAX_QR_DATA_SIZE = 2953; // bytes
```

### Deep Link Hosts

```typescript
const DEEP_LINK_HOSTS = {
  PROOF_REQUEST: 'proof-request',    // For requests sent to mobile app
  PROOF_RESPONSE: 'proof-response',   // For responses from mobile app (internal use)
} as const;
```

### RPC Endpoints

Pre-configured public RPC endpoints by chain ID:

```typescript
const RPC_ENDPOINTS: Record<number, string> = {
  84532: 'https://sepolia.base.org',  // Base Sepolia (testnet)
  8453: 'https://mainnet.base.org',   // Base Mainnet (production)
  91342: 'https://sepolia-rpc.giwa.io', // GIWA Sepolia (testnet)
  97: 'https://bsc-testnet-dataseed.bnbchain.org', // BNB Smart Chain testnet
};
```

### Circuit Metadata

Metadata for all supported circuits:

```typescript
const CIRCUIT_METADATA: Record<CircuitType, {
  name: string;
  description: string;
  publicInputsCount: number;
  publicInputNames: string[];
}> = {
  coinbase_attestation: {
    name: 'Coinbase KYC',
    description: 'Prove Coinbase identity verification',
    publicInputsCount: 128,
    publicInputNames: ['signal_hash', 'signer_list_merkle_root'],
  },
  coinbase_country_attestation: {
    name: 'Coinbase Country',
    description: 'Prove Coinbase country verification',
    publicInputsCount: 150,
    publicInputNames: [
      'signal_hash',
      'signer_list_merkle_root',
      'country_list',
      'country_list_length',
      'is_included',
      // ... additional padding
    ],
  },
};
```

### Public Input Byte Layouts

Offsets for extracting values from public inputs arrays:

**Coinbase Attestation:**

```typescript
const COINBASE_ATTESTATION_PUBLIC_INPUT_LAYOUT = {
  SIGNAL_HASH_START: 0,
  SIGNAL_HASH_END: 31,
  MERKLE_ROOT_START: 32,
  MERKLE_ROOT_END: 63,
  SCOPE_START: 64,
  SCOPE_END: 95,
  NULLIFIER_START: 96,
  NULLIFIER_END: 127,
} as const;
```

**Coinbase Country Attestation:**

```typescript
const COINBASE_COUNTRY_PUBLIC_INPUT_LAYOUT = {
  SIGNAL_HASH_START: 0,
  SIGNAL_HASH_END: 31,
  MERKLE_ROOT_START: 32,
  MERKLE_ROOT_END: 63,
  COUNTRY_LIST_START: 64,
  COUNTRY_LIST_END: 83,
  COUNTRY_LIST_LENGTH: 84,
  IS_INCLUDED: 85,
  SCOPE_START: 86,
  SCOPE_END: 117,
  NULLIFIER_START: 118,
  NULLIFIER_END: 149,
} as const;
```

---

## ethers v5/v6 Compatibility

The SDK supports both ethers v5 and v6 through compatibility shims.

### Version Detection

The SDK detects the ethers version at runtime and uses the appropriate API:

```typescript
// ethers v6 API
const hexZeroPad = ethers.zeroPadValue(value, 32);
const provider = new ethers.JsonRpcProvider(rpcUrl);

// ethers v5 API (fallback)
const hexZeroPad = ethers.utils.hexZeroPad(value, 32);
const provider = new ethers.providers.JsonRpcProvider(rpcUrl);
```

### Provider/Signer Compatibility

Both v5 and v6 provider/signer instances work with SDK verification methods:

**ethers v6:**

```typescript
import { ethers } from 'ethers';
import { verifyResponseOnChain } from '@zkproofport-app/sdk';

const provider = new ethers.JsonRpcProvider('https://sepolia.base.org');
const result = await verifyResponseOnChain(response, provider);
```

**ethers v5:**

```typescript
import { ethers } from 'ethers';
import { verifyResponseOnChain } from '@zkproofport-app/sdk';

const provider = new ethers.providers.JsonRpcProvider('https://sepolia.base.org');
const result = await verifyResponseOnChain(response, provider);
```

### Utility Functions

Key utility function signatures that differ between versions:

| Function | ethers v6 | ethers v5 |
|----------|-----------|-----------|
| Zero-pad hex | `ethers.zeroPadValue(value, 32)` | `ethers.utils.hexZeroPad(value, 32)` |
| JSON-RPC Provider | `new ethers.JsonRpcProvider(url)` | `new ethers.providers.JsonRpcProvider(url)` |
| Create Contract | `new ethers.Contract(addr, abi, provider)` | `new ethers.Contract(addr, abi, provider)` |

The SDK handles version detection automatically, so you don't need to worry about these differences.

---

## Advanced: Pre-filling Wallet Address and Attestation Data

The SDK supports optional pre-filling of wallet address and raw attestation data for advanced integrations:

```typescript
const request = sdk.createCoinbaseKycRequest({
  scope: 'myapp.com',
  userAddress: '0x1234567890123456789012345678901234567890',
  rawTransaction: '0xdeadbeef...',
});
```

**When provided:**
- `userAddress` - The mobile app skips the wallet connection step
- `rawTransaction` - The mobile app skips the attestation data fetch from Etherscan

**When not provided:**
- The mobile app prompts the user to connect their wallet
- The mobile app fetches attestation data from Etherscan automatically

This is useful for applications that already have access to the user's wallet address or have pre-cached attestation data.

---

## See Also

- [README.md](./README.md) - User-facing documentation
- [src/types.ts](./src/types.ts) - Full TypeScript type definitions
- [src/constants.ts](./src/constants.ts) - All SDK constants
- [src/deeplink.ts](./src/deeplink.ts) - Deep link utilities
- [src/qrcode.ts](./src/qrcode.ts) - QR code generation
- [src/verifier.ts](./src/verifier.ts) - On-chain verification
