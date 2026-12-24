/**
 * Proofport SDK - Main class
 */

import { requestScopeError, withOprfDomain } from './requestScope';
import type {
  ProofRequest,
  ProofResponse,
  CircuitType,
  CircuitInputs,
  CoinbaseKycInputs,
  CoinbaseCountryInputs,
  HumanPassportScoreInputs,
  ProofportConfig,
  QRCodeOptions,
  ParsedProof,
  VerifierContract,
  ChallengeResponse,
  WalletSigner,
  RelayProofRequest,
  RelayProofResult,
} from './types';
import {
  generateRequestId,
  buildProofRequestUrl,
  buildCallbackUrl,
  parseProofRequestUrl,
  parseProofResponseUrl,
  validateProofRequest,
  validateReturnScheme,
  detectReturnScheme,
  isProofportDeepLink,
} from './deeplink';
import {
  generateQRCodeDataUrl,
  generateQRCodeSVG,
  generateQRCodeToCanvas,
  estimateQRDataSize,
} from './qrcode';
import {
  verifyProofOnChain,
  parseProofForOnChain,
  getDefaultProvider,
  extractScopeFromPublicInputs,
  extractNullifierFromPublicInputs,
  extractDomainFromPublicInputs,
} from './verifier';
import {
  verifyProofOffChain,
  type OffChainVerifyOptions,
} from './offChainVerifier';
import {
  DEFAULT_SCHEME,
  DEFAULT_REQUEST_EXPIRY_MS,
  CIRCUIT_METADATA,
  RELAY_URLS,
  VERIFICATION_CHAINS,
} from './constants';
import { ALL_CIRCUIT_IDS, CIRCUIT_NEEDS_WALLET_SIGNATURE, circuitActionBinding, humanPassportScoreUnits, isCircuitId, type CircuitId } from './circuits';
import { countryListError, getPinnedVerifier, SIGNAL_HASH_CIRCUIT_IDS, type CountryCondition, type VerifierTarget, type ProofRequestContext } from './verifier';
import { validateTypedAction } from './typedAction';
import { DEFAULT_RELAY_WAIT_MS, isTerminalRelayStatus } from './relayStatus';
import type { SDKEnvironment } from './types';


/**
 * Main SDK class for interacting with the ZKProofport mobile app.
 *
 * Provides methods for creating proof requests, generating QR codes and deep links,
 * verifying proofs on-chain, and handling proof responses from the mobile app.
 *
 * @example
 * ```typescript
 * import { ProofportSDK } from '@zkproofport-app/sdk';
 * import { BrowserProvider } from 'ethers';
 *
 * // Initialize SDK (uses production relay by default)
 * const sdk = ProofportSDK.create();
 *
 * // Set wallet signer for challenge-signature auth
 * const provider = new BrowserProvider(window.ethereum);
 * const signer = await provider.getSigner();
 * sdk.setSigner(signer);
 *
 * // Create proof request via relay
 * const relay = await sdk.createRelayRequest('coinbase_attestation', {
 *   scope: 'myapp.com'
 * });
 *
 * // Generate QR code for desktop users
 * const qrDataUrl = await sdk.generateQRCode(relay.deepLink);
 *
 * // Wait for proof via WebSocket (primary) or polling (fallback)
 * const result = await sdk.waitForProof(relay.requestId);
 * if (result.status === 'completed') {
 *   console.log('Proof received:', result.proof);
 * }
 * ```
 */
export class ProofportSDK {
  private config: Required<Omit<ProofportConfig, 'relayUrl' | 'environment'>>;
  private pendingRequests: Map<string, ProofRequest> = new Map();
  /**
   * requestId -> scope of the relay requests this instance created, so that
   * verifyResponse* can check an OIDC proof's request-bound nonce without the
   * dApp passing the request back in. Oldest entries go first past
   * {@link ProofportSDK.MAX_REMEMBERED_RELAY_REQUESTS}.
   */
  private relayRequests: Map<string, ProofRequestContext> = new Map();
  /** Bound on {@link relayRequests}; a dApp that verifies later can pass the request explicitly. */
  static readonly MAX_REMEMBERED_RELAY_REQUESTS = 1000;
  /**
   * requestId -> the country list and direction of the Coinbase Country relay
   * requests this instance created, so verifyResponse* can hold the proof to
   * them. Bounded like {@link relayRequests}.
   */
  private countryRequests: Map<string, CountryCondition> = new Map();
  /**
   * requestId -> the score threshold of the Human Passport relay requests this
   * instance created, so verifyResponse* can hold the proof's min_score to it.
   * Bounded like {@link relayRequests}.
   */
  private passportRequests: Map<string, number> = new Map();
  private signer: WalletSigner | null = null;
  private relayUrl: string;
  private socket: any = null;
  /**
   * Set by {@link ProofportSDK.create} from its environment preset. It decides
   * which chain a proof is verified on when the dApp configured no verifier
   * for the circuit; a custom-config SDK has none and must configure one.
   */
  private environment: SDKEnvironment | null = null;

  /**
   * Creates a new ProofportSDK instance.
   *
   * For most use cases, prefer the static factory with environment presets:
   * ```typescript
   * const sdk = ProofportSDK.create('production');
   * ```
   *
   * @param config - SDK configuration options
   * @param config.scheme - Custom deep link scheme (default: 'zkproofport')
   * @param config.relayUrl - Relay server URL (required for relay features)
   * @param config.verifiers - Custom verifier contract addresses per circuit
   *
   * @example
   * ```typescript
   * const sdk = new ProofportSDK({
   *   relayUrl: 'https://relay.zkproofport.app',
   *   verifiers: {
   *     coinbase_attestation: {
   *       verifierAddress: '0x...',
   *       chainId: 1
   *     }
   *   }
   * });
   * ```
   */
  constructor(config: ProofportConfig = {}) {
    this.config = {
      scheme: config.scheme || DEFAULT_SCHEME,
      verifiers: config.verifiers || {},
    };
    this.relayUrl = config.relayUrl || '';
    if (config.environment !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(VERIFICATION_CHAINS, config.environment)) {
        throw new Error(
          `Unknown environment '${config.environment}'. Known: ${Object.keys(VERIFICATION_CHAINS).join(', ')}.`,
        );
      }
      this.environment = config.environment;
    }
  }

  // ============ Request Creation ============

  /**
   * @internal
   * Creates a proof request for a circuit whose dapp-side input is a scope
   * (Coinbase KYC, OIDC domain, GIWA, Dojang), keeping that circuit's id.
   *
   * @param circuit - The circuit requested; it is the request's circuit
   * @param inputs - Circuit inputs; `scope` is required (and `domain` for OIDC)
   * @param inputs.scope - Application-specific scope (e.g., domain name)
   * @param options - Request configuration options

   * @param options.message - Custom message to display to user
   * @param options.dappName - Application name shown in ZKProofport app
   * @param options.dappIcon - Application icon URL shown in ZKProofport app
   * @param options.expiresInMs - Request expiration time in milliseconds (default: 10 minutes)
   *
   * @returns ProofRequest object with unique requestId and all request details
   *
   * @throws Error if scope is not provided
   *
   * @example
   * ```typescript
   * const request = sdk.createScopedRequest('coinbase_attestation', {
   *   scope: 'myapp.com'
   * }, {
   *   dappName: 'My DApp',
   *   message: 'Verify your KYC status to access this feature'
   * });
   *
   * const deepLink = sdk.getDeepLinkUrl(request);
   * ```
   */
  private createScopedRequest(
    circuit: CircuitType,
    inputs: CircuitInputs,
    options: {
      message?: string;
      dappName?: string;
      dappIcon?: string;
      expiresInMs?: number;
    } = {}
  ): ProofRequest {
    const scope = (inputs as { scope?: unknown }).scope;
    if (typeof scope !== 'string' || scope.trim() === '') {
      throw new Error(`scope is required for ${circuit} circuit`);
    }
    if (circuit === 'oidc_domain_attestation') {
      const domain = (inputs as { domain?: unknown }).domain;
      if (typeof domain !== 'string' || domain.trim() === '') {
        throw new Error('domain is required for oidc_domain_attestation circuit');
      }
    }
    const action = (inputs as { action?: unknown }).action;
    const binding = circuitActionBinding(circuit);
    if (binding === 'none' && action !== undefined) {
      throw new Error(`${circuit} has no action inputs, so an action sent with it would not be proved.`);
    }
    if (binding === 'required' || (binding === 'optional' && action !== undefined)) {
      const actionError = validateTypedAction(action);
      if (actionError) throw new Error(`${actionError} (circuit: ${circuit})`);
    }

    const request: ProofRequest = {
      requestId: generateRequestId(),
      // The circuit asked for, always. This used to be the literal
      // 'coinbase_attestation', and every circuit that was not country
      // was routed here -- a GIWA, Dojang or OIDC request silently became a
      // Coinbase KYC request.
      circuit,
      inputs,
      message: options.message,
      dappName: options.dappName,
      dappIcon: options.dappIcon,
      createdAt: Date.now(),
      expiresAt: Date.now() + (options.expiresInMs || DEFAULT_REQUEST_EXPIRY_MS),
    };

    this.pendingRequests.set(request.requestId, request);
    return request;
  }

  /**
   * @internal
   * Creates a Coinbase Country attestation proof request.
   *
   * Generates a proof request for verifying country eligibility through Coinbase
   * attestation without revealing the actual country data. The proof confirms the
   * user's country status while maintaining privacy through zero-knowledge proofs.
   *
   * @param inputs - Circuit inputs for Coinbase Country attestation
   * @param inputs.scope - Application-specific scope (e.g., domain name)
   * @param options - Request configuration options

   * @param options.message - Custom message to display to user
   * @param options.dappName - Application name shown in ZKProofport app
   * @param options.dappIcon - Application icon URL shown in ZKProofport app
   * @param options.expiresInMs - Request expiration time in milliseconds (default: 10 minutes)
   *
   * @returns ProofRequest object with unique requestId and all request details
   *
   * @throws Error if scope is not provided
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseCountryRequest({
   *   scope: 'myapp.com'
   * }, {
   *   dappName: 'My DApp',
   *   message: 'Verify your country eligibility'
   * });
   * ```
   */
  private createCoinbaseCountryRequest(
    inputs: CoinbaseCountryInputs,
    options: {
      message?: string;
      dappName?: string;
      dappIcon?: string;
      expiresInMs?: number;
    } = {}
  ): ProofRequest {
    if (!inputs.scope) {
      throw new Error('scope is required for coinbase_country_attestation circuit');
    }
    if (!inputs.countryList || !Array.isArray(inputs.countryList) || inputs.countryList.length === 0) {
      throw new Error('countryList is required for coinbase_country_attestation circuit');
    }
    if (typeof inputs.isIncluded !== 'boolean') {
      throw new Error('isIncluded is required for coinbase_country_attestation circuit');
    }
    const listError = countryListError(inputs.countryList);
    if (listError) throw new Error(`${listError} (circuit: coinbase_country_attestation)`);
    // Coinbase Country v2 binds an action or none, like Coinbase KYC v2.
    if (inputs.action !== undefined) {
      const actionError = validateTypedAction(inputs.action);
      if (actionError) throw new Error(`${actionError} (circuit: coinbase_country_attestation)`);
    }

    const request: ProofRequest = {
      requestId: generateRequestId(),
      circuit: 'coinbase_country_attestation',
      inputs,
      message: options.message,
      dappName: options.dappName,
      dappIcon: options.dappIcon,
      createdAt: Date.now(),
      expiresAt: Date.now() + (options.expiresInMs || DEFAULT_REQUEST_EXPIRY_MS),
    };

    this.pendingRequests.set(request.requestId, request);
    return request;
  }

  /**
   * @internal
   * Creates a generic proof request for any supported circuit type.
   *
   * Routes to the appropriate circuit-specific request creation method based on
   * the circuit type. Use this for dynamic circuit selection or when the circuit
   * type is determined at runtime.
   *
   * @param circuit - Circuit type identifier ('coinbase_attestation' | 'coinbase_country_attestation')
   * @param inputs - Circuit-specific inputs
   * @param options - Request configuration options

   * @param options.message - Custom message to display to user
   * @param options.dappName - Application name shown in ZKProofport app
   * @param options.dappIcon - Application icon URL shown in ZKProofport app
   * @param options.expiresInMs - Request expiration time in milliseconds (default: 15 minutes)
   *
   * @returns ProofRequest object with unique requestId and all request details
   *
   * @throws Error if required inputs are missing for the specified circuit
   *
   * @example
   * ```typescript
   * const circuitType = userSelection; // Dynamic selection
   * const request = sdk.createProofRequest(
   *   circuitType,
   *   { scope: 'myapp.com' },
   *   { dappName: 'My DApp' }
   * );
   * ```
   */
  private createProofRequest(
    circuit: CircuitType,
    inputs: CircuitInputs,
    options: {
      message?: string;
      dappName?: string;
      dappIcon?: string;
      expiresInMs?: number;
    } = {}
  ): ProofRequest {
    if (!isCircuitId(circuit)) {
      throw new Error(`Unknown circuit '${circuit}'. Known: ${ALL_CIRCUIT_IDS.join(', ')}.`);
    }
    const scopeError = requestScopeError(circuit, inputs);
    if (scopeError) throw new Error(scopeError);
    // The OPRF domain: the dApp's, or in a browser the page's hostname (./requestScope).
    inputs = withOprfDomain(circuit, inputs);
    const builder = ProofportSDK.REQUEST_BUILDERS[circuit];
    switch (builder) {
      case 'country':
        return this.createCoinbaseCountryRequest(inputs as CoinbaseCountryInputs, options);
      case 'passport': {
        const minScore = (inputs as Partial<HumanPassportScoreInputs>).minScore;
        try {
          humanPassportScoreUnits(minScore);
        } catch (error) {
          throw new Error(`${error instanceof Error ? error.message : String(error)} (circuit: ${circuit})`);
        }
        return this.createScopedRequest(circuit, inputs, options);
      }
      case 'scoped':
        return this.createScopedRequest(circuit, inputs, options);
    }
  }

  /**
   * How each circuit's request is built and checked. Keyed by circuit id and
   * exhaustive over it, so a new circuit is a compile error here instead of
   * falling through to another circuit's builder.
   */
  private static readonly REQUEST_BUILDERS = {
    coinbase_attestation: 'scoped',
    coinbase_country_attestation: 'country',
    oidc_domain_attestation: 'scoped',
    giwa_attestation: 'scoped',
    dojang_playground: 'scoped',
    // Scoped, plus the score threshold the proof must carry.
    human_passport_score: 'passport',
    binance_attestation: 'scoped',
  } as const satisfies Record<CircuitId, 'scoped' | 'country' | 'passport'>;

  // ============ Deep Link Generation ============

  /**
   * @internal
   * Generates a deep link URL for a proof request.
   *
   * Creates a zkproofport:// URL that opens the ZKProofport mobile app with the
   * specified proof request. The URL contains all request details encoded as query
   * parameters.
   *
   * @param request - ProofRequest object to encode as deep link
   *
   * @returns Deep link URL string (e.g., 'zkproofport://proof?requestId=...')
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const url = sdk.getDeepLinkUrl(request);
   * // url: 'zkproofport://proof?requestId=abc123&circuit=coinbase_attestation&...'
   * ```
   */
  private getDeepLinkUrl(request: ProofRequest): string {
    return buildProofRequestUrl(request, this.config.scheme);
  }

  /**
   * @internal
   * Opens the ZKProofport mobile app with a proof request.
   *
   * Redirects the browser to the deep link URL, which opens the ZKProofport app
   * if installed. Only works in mobile browser environments. For desktop, use
   * requestProof() to display a QR code instead.
   *
   * @param request - ProofRequest object to send to the app
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * if (ProofportSDK.isMobile()) {
   *   sdk.openProofRequest(request); // Opens app directly
   * }
   * ```
   */
  private openProofRequest(request: ProofRequest): void {
    const url = this.getDeepLinkUrl(request);
    window.location.href = url;
  }

  /**
   * @internal
   * Requests a proof with automatic platform detection.
   *
   * Detects whether the user is on mobile or desktop and automatically chooses
   * the appropriate flow:
   * - Mobile: Opens the deep link directly to launch the ZKProofport app
   * - Desktop: Generates a QR code data URL for the user to scan
   *
   * @param request - ProofRequest object to send
   * @param qrOptions - QR code generation options (size, colors, logo) for desktop
   *
   * @returns Object containing deep link URL, optional QR code data URL, and platform detection result
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const result = await sdk.requestProof(request);
   *
   * if (result.mobile) {
   *   console.log('Opening app directly');
   * } else {
   *   // Display QR code for desktop users
   *   document.getElementById('qr').src = result.qrDataUrl;
   * }
   * ```
   */
  private async requestProof(
    request: ProofRequest,
    qrOptions?: QRCodeOptions
  ): Promise<{ deepLink: string; qrDataUrl?: string; mobile: boolean }> {
    const deepLink = this.getDeepLinkUrl(request);
    const mobile = ProofportSDK.isMobile();

    if (mobile) {
      window.location.href = deepLink;
      return { deepLink, mobile: true };
    }

    const qrDataUrl = await this.generateQRCode(request, qrOptions);
    return { deepLink, qrDataUrl, mobile: false };
  }

  // ============ QR Code Generation ============

  /**
   * Generates a QR code as a data URL for a proof request.
   *
   * Creates a PNG image data URL that can be directly set as an img src attribute.
   * Suitable for embedding QR codes in web pages for desktop users to scan with
   * their mobile device.
   *
   * @param requestOrUrl - ProofRequest object or deep link URL string
   * @param options - QR code customization options
   * @param options.size - QR code size in pixels (default: 256)
   * @param options.margin - Quiet zone margin in modules (default: 4)
   * @param options.darkColor - Color for dark modules (default: '#000000')
   * @param options.lightColor - Color for light modules (default: '#ffffff')
   * @param options.logoUrl - Optional center logo image URL
   * @param options.logoSize - Logo size as fraction of QR code (default: 0.2)
   *
   * @returns Promise resolving to PNG data URL (e.g., 'data:image/png;base64,...')
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const qrUrl = await sdk.generateQRCode(request, {
   *   size: 400,
   *   darkColor: '#1a1a1a',
   *   logoUrl: 'https://myapp.com/logo.png'
   * });
   * document.getElementById('qr-image').src = qrUrl;
   * ```
   */
  async generateQRCode(
    requestOrUrl: ProofRequest | string,
    options?: QRCodeOptions
  ): Promise<string> {
    return generateQRCodeDataUrl(requestOrUrl, options, this.config.scheme);
  }

  /**
   * Generates a QR code as an SVG string for a proof request.
   *
   * Creates a scalable vector graphics representation of the QR code, ideal for
   * high-resolution displays or when vector format is preferred over raster images.
   *
   * @param requestOrUrl - ProofRequest object or deep link URL string
   * @param options - QR code customization options
   * @param options.size - QR code size in pixels (default: 256)
   * @param options.margin - Quiet zone margin in modules (default: 4)
   * @param options.darkColor - Color for dark modules (default: '#000000')
   * @param options.lightColor - Color for light modules (default: '#ffffff')
   *
   * @returns Promise resolving to SVG string
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const svgString = await sdk.generateQRCodeSVG(request);
   * document.getElementById('qr-container').innerHTML = svgString;
   * ```
   */
  async generateQRCodeSVG(
    requestOrUrl: ProofRequest | string,
    options?: QRCodeOptions
  ): Promise<string> {
    return generateQRCodeSVG(requestOrUrl, options, this.config.scheme);
  }

  /**
   * Renders a QR code directly to an HTML canvas element.
   *
   * Draws the QR code onto the provided canvas element, useful for custom
   * rendering workflows or when you need direct canvas manipulation.
   *
   * @param canvas - HTML canvas element to render to
   * @param requestOrUrl - ProofRequest object or deep link URL string
   * @param options - QR code customization options
   * @param options.size - QR code size in pixels (default: 256)
   * @param options.margin - Quiet zone margin in modules (default: 4)
   * @param options.darkColor - Color for dark modules (default: '#000000')
   * @param options.lightColor - Color for light modules (default: '#ffffff')
   *
   * @returns Promise that resolves when rendering is complete
   *
   * @example
   * ```typescript
   * const canvas = document.getElementById('qr-canvas') as HTMLCanvasElement;
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * await sdk.renderQRCodeToCanvas(canvas, request, { size: 400 });
   * ```
   */
  async renderQRCodeToCanvas(
    canvas: HTMLCanvasElement,
    requestOrUrl: ProofRequest | string,
    options?: QRCodeOptions
  ): Promise<void> {
    return generateQRCodeToCanvas(canvas, requestOrUrl, options, this.config.scheme);
  }

  /**
   * Checks if a proof request fits within QR code size limits.
   *
   * Estimates the encoded data size and validates it against QR code capacity limits.
   * Useful for validating requests before generating QR codes, especially when
   * including large custom messages or metadata.
   *
   * @param requestOrUrl - ProofRequest object or deep link URL string
   *
   * @returns Object with size in bytes and whether it fits within limits
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const check = sdk.checkQRCodeSize(request);
   * if (!check.withinLimit) {
   *   console.warn(`Request too large: ${check.size} bytes`);
   * }
   * ```
   */
  checkQRCodeSize(requestOrUrl: ProofRequest | string): { size: number; withinLimit: boolean } {
    return estimateQRDataSize(requestOrUrl, this.config.scheme);
  }

  // ============ Response Handling ============

  /**
   * @internal
   * Parses a proof response from a callback URL.
   *
   * Extracts and decodes proof response data from the callback URL query parameters
   * after the user completes proof generation in the ZKProofport app. The app
   * redirects to your callback URL with the proof data encoded as query parameters.
   *
   * @param url - Callback URL containing proof response data
   *
   * @returns ProofResponse object with status, proof data, and public inputs, or null if invalid
   *
   * @example
   * ```typescript
   * // In your callback endpoint handler
   * app.get('/callback', (req, res) => {
   *   const callbackUrl = req.url;
   *   const response = sdk.parseResponse(callbackUrl);
   *
   *   if (response?.status === 'completed') {
   *     console.log('Proof received:', response.proof);
   *     console.log('Public inputs:', response.publicInputs);
   *   } else if (response?.status === 'rejected') {
   *     console.log('User rejected the request');
   *   }
   * });
   * ```
   */
  private parseResponse(url: string): ProofResponse | null {
    return parseProofResponseUrl(url);
  }

  /**
   * @internal
   * Checks if a URL is a ZKProofport proof response callback.
   *
   * Validates whether the given URL contains the required query parameters for a
   * proof response. Useful for filtering and routing callback requests.
   *
   * @param url - URL to check
   *
   * @returns True if the URL appears to be a ZKProofport response callback
   *
   * @example
   * ```typescript
   * app.get('/callback', (req, res) => {
   *   const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
   *   if (sdk.isProofportResponse(fullUrl)) {
   *     const response = sdk.parseResponse(fullUrl);
   *     // Handle proof response
   *   }
   * });
   * ```
   */
  private isProofportResponse(url: string): boolean {
    try {
      const urlObj = new URL(url);
      return urlObj.searchParams.has('requestId') && urlObj.searchParams.has('status');
    } catch {
      return false;
    }
  }

  /**
   * @internal
   * Retrieves a pending proof request by its ID.
   *
   * Looks up a previously created proof request from the SDK's internal cache.
   * Useful for validating callback responses and maintaining request state.
   *
   * @param requestId - Unique request identifier
   *
   * @returns ProofRequest object if found, undefined otherwise
   *
   * @example
   * ```typescript
   * app.get('/callback', (req, res) => {
   *   const response = sdk.parseResponse(req.url);
   *   const originalRequest = sdk.getPendingRequest(response.requestId);
   *
   *   if (originalRequest) {
   *     console.log('Original request:', originalRequest);
   *     sdk.clearPendingRequest(response.requestId);
   *   }
   * });
   * ```
   */
  private getPendingRequest(requestId: string): ProofRequest | undefined {
    return this.pendingRequests.get(requestId);
  }

  /**
   * @internal
   * Clears a pending proof request from the internal cache.
   *
   * Removes a proof request from the SDK's pending requests map. Should be called
   * after successfully processing a proof response to prevent memory leaks.
   *
   * @param requestId - Unique request identifier to remove
   *
   * @example
   * ```typescript
   * app.get('/callback', (req, res) => {
   *   const response = sdk.parseResponse(req.url);
   *   if (response?.status === 'completed') {
   *     // Process proof...
   *     sdk.clearPendingRequest(response.requestId);
   *   }
   * });
   * ```
   */
  private clearPendingRequest(requestId: string): void {
    this.pendingRequests.delete(requestId);
  }

  // ============ Verification ============

  /**
   * Verifies a zero-knowledge proof on-chain using the deployed verifier contract.
   *
   * Calls the Solidity verifier contract to cryptographically verify the proof's
   * validity. This ensures the proof was generated correctly and the public inputs
   * match the claimed values.
   *
   * @param circuit - Circuit type identifier
   * @param proof - Hex-encoded proof string from the ZKProofport app
   * @param publicInputs - Array of hex-encoded public input strings
   * @param providerOrSigner - ethers v6 Provider or Signer (defaults to base mainnet public RPC)
   *
   * @returns Promise resolving to verification result with valid boolean and optional error message
   *
   * @example
   * ```typescript
   * import { ethers } from 'ethers';
   *
   * const response = sdk.parseResponse(callbackUrl);
   * if (response?.status === 'completed') {
   *   const provider = new ethers.JsonRpcProvider('https://mainnet.base.org');
   *   const result = await sdk.verifyOnChain(
   *     response.circuit,
   *     response.proof,
   *     response.publicInputs,
   *     provider
   *   );
   *
   *   if (result.valid) {
   *     console.log('Proof verified on-chain!');
   *   } else {
   *     console.error('Verification failed:', result.error);
   *   }
   * }
   * ```
   */
  async verifyOnChain(
    circuit: CircuitType,
    proof: string,
    publicInputs: string[],
    providerOrSigner?: any,
    options: { request?: ProofRequestContext; signerVariant?: string; countryCondition?: CountryCondition; minScore?: number } = {}
  ): Promise<{ valid: boolean; error?: string }> {
    const parsedProof = parseProofForOnChain(
      proof,
      publicInputs,
      publicInputs.length
    );

    return verifyProofOnChain(circuit, parsedProof, providerOrSigner, this.verifierTarget(circuit), undefined, {
      request: options.request,
      signerVariant: options.signerVariant,
      countryCondition: options.countryCondition,
      minScore: options.minScore,
      oprfEnvironment: this.oprfEnvironment(),
    });
  }

  /**
   * The request a response answers: the one the caller passed, else the
   * relay request this instance created under the response's requestId, else
   * (not for OIDC, whose nonce only the relay path binds) the deep-link
   * request still pending under it. `{ error }` when there is none, or when
   * the two disagree -- an OIDC proof's request-bound nonce and every other
   * wallet proof's signal_hash are only meaningful against the request they
   * were made for, so a response this SDK cannot place is refused rather than
   * checked without it.
   */
  private requestFor(
    response: ProofResponse,
    explicit: ProofRequestContext | undefined,
  ): { request: ProofRequestContext } | { error: string } {
    if (explicit !== undefined) {
      if (explicit === null || typeof explicit !== 'object' || explicit.requestId !== response.requestId) {
        return {
          error: `The request passed in (${JSON.stringify(explicit?.requestId)}) is not the one this response answers (${JSON.stringify(response.requestId)}).`,
        };
      }
      return { request: explicit };
    }
    const remembered = this.relayRequests.get(response.requestId);
    if (remembered) return { request: remembered };
    if (response.circuit !== 'oidc_domain_attestation') {
      const pending = this.pendingRequests.get(response.requestId);
      const inputs = pending?.inputs as { scope?: unknown; oprfDomain?: unknown } | undefined;
      const scope = inputs?.scope;
      if (pending && pending.circuit === response.circuit && typeof scope === 'string') {
        const oprfDomain = typeof inputs?.oprfDomain === 'string' ? inputs.oprfDomain : undefined;
        return { request: oprfDomain === undefined ? { scope, requestId: pending.requestId } : { scope, requestId: pending.requestId, oprfDomain } };
      }
      return {
        error:
          `No request ${JSON.stringify(response.requestId)} was created by this SDK instance, so the proof's ` +
          'signal_hash cannot be checked against it. Pass { request: { scope, requestId, oprfDomain } } -- the scope, ' +
          'requestId and OPRF domain of the request you created.',
      };
    }
    return {
      error:
        `No request ${JSON.stringify(response.requestId)} was created by this SDK instance, so the OIDC proof's ` +
        'nonce cannot be checked against it. Pass { request: { scope, requestId } } -- the scope and relay ' +
        'requestId of the request you created.',
    };
  }

  /** @internal Remember a relay request's scope (and OPRF domain) for verifyResponse*. */
  private rememberRelayRequest(requestId: unknown, scope: unknown, oprfDomain?: unknown): void {
    if (typeof requestId !== 'string' || typeof scope !== 'string') return;
    this.relayRequests.delete(requestId);
    this.relayRequests.set(
      requestId,
      typeof oprfDomain === 'string' ? { scope, requestId, oprfDomain } : { scope, requestId },
    );
    while (this.relayRequests.size > ProofportSDK.MAX_REMEMBERED_RELAY_REQUESTS) {
      const oldest = this.relayRequests.keys().next().value as string;
      this.relayRequests.delete(oldest);
    }
  }

  /**
   * The country list and direction a `coinbase_country_attestation` response
   * must have been proved against: the one the caller passed, else the relay
   * request this instance created under the response's requestId, else the
   * deep-link request still pending under it. `{ error }` when there is none:
   * the proof's list is the prover's choice, so a response this SDK cannot
   * place is refused rather than accepted for whatever list it carries.
   */
  private countryConditionFor(
    response: ProofResponse,
    explicit: CountryCondition | undefined,
  ): { condition: CountryCondition } | { error: string } {
    if (explicit !== undefined) return { condition: explicit };
    const remembered = this.countryRequests.get(response.requestId);
    if (remembered) return { condition: remembered };
    const pending = this.pendingRequests.get(response.requestId);
    const inputs = pending?.circuit === 'coinbase_country_attestation' ? (pending.inputs as CoinbaseCountryInputs) : undefined;
    if (inputs && Array.isArray(inputs.countryList) && typeof inputs.isIncluded === 'boolean') {
      return { condition: { countryList: [...inputs.countryList], isIncluded: inputs.isIncluded } };
    }
    return {
      error:
        `No Coinbase Country request ${JSON.stringify(response.requestId)} was created by this SDK instance, so the ` +
        "proof's country list cannot be checked against what was asked. Pass { countryCondition: { countryList, " +
        'isIncluded } } -- the list and direction of the request you created.',
    };
  }

  /**
   * The score threshold a `human_passport_score` response must carry: the one
   * the caller passed, else the relay request this instance created under the
   * response's requestId, else the deep-link request still pending under it.
   * `{ error }` when there is none: the proof's threshold is the prover's
   * choice, so a response this SDK cannot place is refused rather than
   * accepted for whatever threshold it carries.
   */
  private passportMinScoreFor(
    response: ProofResponse,
    explicit: number | undefined,
  ): { minScore: number } | { error: string } {
    if (explicit !== undefined) return { minScore: explicit };
    const remembered = this.passportRequests.get(response.requestId);
    if (remembered !== undefined) return { minScore: remembered };
    const pending = this.pendingRequests.get(response.requestId);
    const inputs = pending?.circuit === 'human_passport_score' ? (pending.inputs as HumanPassportScoreInputs) : undefined;
    if (inputs && typeof inputs.minScore === 'number') return { minScore: inputs.minScore };
    return {
      error:
        `No Human Passport request ${JSON.stringify(response.requestId)} was created by this SDK instance, so the ` +
        "proof's score threshold cannot be checked against what was asked. Pass { minScore } -- the threshold of " +
        'the request you created.',
    };
  }

  /** @internal Remember a Human Passport relay request's threshold for verifyResponse*. */
  private rememberPassportRequest(requestId: unknown, inputs: unknown): void {
    const minScore = (inputs as Partial<HumanPassportScoreInputs> | null | undefined)?.minScore;
    if (typeof requestId !== 'string' || typeof minScore !== 'number') return;
    this.passportRequests.delete(requestId);
    this.passportRequests.set(requestId, minScore);
    while (this.passportRequests.size > ProofportSDK.MAX_REMEMBERED_RELAY_REQUESTS) {
      const oldest = this.passportRequests.keys().next().value as string;
      this.passportRequests.delete(oldest);
    }
  }

  /** @internal Remember a Coinbase Country relay request's list and direction for verifyResponse*. */
  private rememberCountryRequest(requestId: unknown, inputs: unknown): void {
    const i = inputs as Partial<CoinbaseCountryInputs> | null | undefined;
    if (typeof requestId !== 'string' || !i || !Array.isArray(i.countryList) || typeof i.isIncluded !== 'boolean') return;
    this.countryRequests.delete(requestId);
    this.countryRequests.set(requestId, { countryList: [...i.countryList], isIncluded: i.isIncluded });
    while (this.countryRequests.size > ProofportSDK.MAX_REMEMBERED_RELAY_REQUESTS) {
      const oldest = this.countryRequests.keys().next().value as string;
      this.countryRequests.delete(oldest);
    }
  }

  /**
   * The verifier for a circuit: the one the dApp configured, otherwise the
   * pinned deployment on the chain this SDK's environment verifies that
   * circuit on. `undefined` when neither exists, which core reports as an
   * error. Never anything a proof response said.
   */
  /**
   * The environment whose OPRF key a wallet credential proof must come from:
   * this SDK's own (ProofportSDK.create(env) or config.environment), never a
   * value from the response. `undefined` when none was given, which core
   * refuses by name for every circuit with an OPRF nullifier.
   */
  private oprfEnvironment(): string | undefined {
    return this.environment ?? undefined;
  }

  private verifierTarget(circuit: CircuitType): VerifierTarget | undefined {
    const configured = this.config.verifiers[circuit];
    if (configured) return configured;
    if (this.environment === null) return undefined;
    const chains: Record<string, number> = VERIFICATION_CHAINS[this.environment];
    if (!Object.prototype.hasOwnProperty.call(chains, circuit)) return undefined;
    return { chainId: chains[circuit] };
  }

  /**
   * Verifies a proof response on-chain using the deployed verifier contract.
   *
   * Convenience method that extracts proof data from a ProofResponse object and
   * verifies it on-chain. Automatically handles incomplete or rejected responses.
   *
   * @param response - ProofResponse object from parseResponse()
   * @param providerOrSigner - ethers v6 Provider or Signer (defaults to base mainnet public RPC)
   * @param options.request - The `{ scope, requestId }` the response answers.
   *   An OIDC proof's nonce and every wallet proof's signal_hash
   *   (`computeSignalHash`) are checked against it. Not needed for a request
   *   this SDK instance created (relay, or deep link for non-OIDC circuits); a
   *   response this instance cannot place is refused without it.
   * @param options.countryCondition - For `coinbase_country_attestation`: the
   *   `{ countryList, isIncluded }` the request asked for. Not needed for a
   *   request this SDK instance created (relay or deep link); a Country response
   *   this instance cannot place is refused without it.
   *
   * @returns Promise resolving to verification result with valid boolean and optional error message
   *
   * @example
   * ```typescript
   * import { ethers } from 'ethers';
   *
   * app.get('/callback', async (req, res) => {
   *   const response = sdk.parseResponse(req.url);
   *
   *   if (response?.status === 'completed') {
   *     const provider = new ethers.JsonRpcProvider('https://mainnet.base.org');
   *     const result = await sdk.verifyResponseOnChain(response, provider);
   *
   *     if (result.valid) {
   *       // Grant access to user
   *       res.json({ success: true, verified: true });
   *     } else {
   *       res.status(400).json({ error: result.error });
   *     }
   *   } else {
   *     res.status(400).json({ error: 'Proof generation failed or rejected' });
   *   }
   * });
   * ```
   */
  async verifyResponseOnChain(
    response: ProofResponse,
    providerOrSigner?: any,
    options: { request?: ProofRequestContext; countryCondition?: CountryCondition; minScore?: number } = {}
  ): Promise<{ valid: boolean; error?: string }> {
    if (response.status !== 'completed' || !response.proof || !response.publicInputs) {
      return { valid: false, error: 'Invalid or incomplete response' };
    }

    let request: ProofRequestContext | undefined;
    if (response.circuit === 'oidc_domain_attestation' || SIGNAL_HASH_CIRCUIT_IDS.includes(response.circuit)) {
      const found = this.requestFor(response, options.request);
      if ('error' in found) return { valid: false, error: found.error };
      request = found.request;
    }
    let countryCondition: CountryCondition | undefined;
    if (response.circuit === 'coinbase_country_attestation') {
      const found = this.countryConditionFor(response, options.countryCondition);
      if ('error' in found) return { valid: false, error: found.error };
      countryCondition = found.condition;
    }
    let minScore: number | undefined;
    if (response.circuit === 'human_passport_score') {
      const found = this.passportMinScoreFor(response, options.minScore);
      if ('error' in found) return { valid: false, error: found.error };
      minScore = found.minScore;
    }

    const parsedProof = parseProofForOnChain(
      response.proof,
      response.publicInputs,
      response.publicInputs.length
    );

    // The response's verifierAddress and chainId are a claim to check, never
    // the contract to call: whoever wrote the response would otherwise pick
    // the judge. A claim that differs from the pinned or configured verifier
    // is refused.
    return verifyProofOnChain(response.circuit, parsedProof, providerOrSigner, this.verifierTarget(response.circuit), {
      verifierAddress: response.verifierAddress,
      chainId: response.chainId,
    }, { request, signerVariant: response.signerVariant, countryCondition, minScore, oprfEnvironment: this.oprfEnvironment() });
  }

  /**
   * Verifies a proof response off-chain, against the circuit's verification key.
   *
   * No chain, no RPC, no gas, and no verifier contract — so this works for a
   * circuit whose verifier has not been deployed anywhere, and it does not
   * depend on a network being reachable. What it does not give you is the
   * chain's own opinion: use {@link verifyResponseOnChain} when the answer has
   * to be one a contract will agree with.
   *
   * Needs no setup: the verifier ships with this SDK. It is loaded on first
   * use, so a caller who only verifies on-chain never pays for it.
   *
   * @param response - Proof response from the relay
   * @param options - Optional verification key (skips the fetch) and timeout
   * @returns `{ valid }`, or `{ valid: false, error }` if the check could not run
   *
   * @example
   * ```typescript
   * const result = await sdk.verifyResponseOffChain(response);
   * if (result.valid) {
   *   console.log('Valid, and nothing was asked of any chain');
   * }
   * ```
   */
  async verifyResponseOffChain(
    response: ProofResponse,
    options?: OffChainVerifyOptions
  ): Promise<{ valid: boolean; error?: string }> {
    if (response.status !== 'completed' || !response.proof || !response.publicInputs) {
      return { valid: false, error: 'Invalid or incomplete response' };
    }
    let request: ProofRequestContext | undefined;
    if (response.circuit === 'oidc_domain_attestation' || SIGNAL_HASH_CIRCUIT_IDS.includes(response.circuit)) {
      const found = this.requestFor(response, options?.request);
      if ('error' in found) return { valid: false, error: found.error };
      request = found.request;
    }
    let countryCondition: CountryCondition | undefined;
    if (response.circuit === 'coinbase_country_attestation') {
      const found = this.countryConditionFor(response, options?.countryCondition);
      if ('error' in found) return { valid: false, error: found.error };
      countryCondition = found.condition;
    }
    let minScore: number | undefined;
    if (response.circuit === 'human_passport_score') {
      const found = this.passportMinScoreFor(response, options?.minScore);
      if ('error' in found) return { valid: false, error: found.error };
      minScore = found.minScore;
    }
    return verifyProofOffChain(
      response.circuit,
      response.proof,
      response.publicInputs,
      { ...options, request, countryCondition, minScore, signerVariant: response.signerVariant, oprfEnvironment: this.oprfEnvironment() ?? options?.oprfEnvironment }
    );
  }

  // ============ Utility Methods ============

  /**
   * Gets the deployed verifier contract address for a circuit.
   *
   * Returns the Ethereum address of the Solidity verifier contract for the
   * specified circuit. Uses custom verifier if configured, otherwise returns
   * the default deployed address.
   *
   * @param circuit - Circuit type identifier
   *
   * @returns Ethereum address of the verifier contract (0x...)
   *
   * @example
   * ```typescript
   * const address = sdk.getVerifierAddress('coinbase_attestation');
   * console.log('Verifier deployed at:', address);
   * ```
   */
  getVerifierAddress(circuit: CircuitType): string {
    return this.requireVerifier(circuit).address;
  }

  /** The configured or pinned verifier, or an error saying why there is none. */
  private requireVerifier(circuit: CircuitType): { address: string; chainId: number } {
    const target = this.verifierTarget(circuit);
    if (!target) {
      throw new Error(
        `No verifier configured for circuit '${circuit}'. Configure one in the SDK's verifiers option, or create the SDK with ProofportSDK.create() to use the pinned deployment.`,
      );
    }
    if ('address' in target) return { address: target.address, chainId: target.chainId };
    return { address: getPinnedVerifier(circuit, target.chainId).address, chainId: target.chainId };
  }

  /**
   * Gets the blockchain chain ID where the verifier contract is deployed.
   *
   * Returns the EIP-155 chain ID for the network where the verifier contract
   * is deployed. Uses custom verifier if configured, otherwise returns the
   * default chain ID (Base mainnet: 8453).
   *
   * @param circuit - Circuit type identifier
   *
   * @returns Chain ID number (e.g., 8453 for Base mainnet)
   *
   * @example
   * ```typescript
   * const chainId = sdk.getVerifierChainId('coinbase_attestation');
   * console.log('Verifier on chain:', chainId); // 8453 (Base mainnet)
   * ```
   */
  getVerifierChainId(circuit: CircuitType): number {
    return this.requireVerifier(circuit).chainId;
  }

  /**
   * Gets metadata for a specific circuit type.
   *
   * Returns circuit metadata including display name, description, required inputs,
   * and other configuration details.
   *
   * @param circuit - Circuit type identifier
   *
   * @returns Circuit metadata object with name, description, and configuration
   *
   * @example
   * ```typescript
   * const metadata = sdk.getCircuitMetadata('coinbase_attestation');
   * console.log('Circuit name:', metadata.name);
   * console.log('Description:', metadata.description);
   * ```
   */
  getCircuitMetadata(circuit: CircuitType) {
    return CIRCUIT_METADATA[circuit];
  }

  /**
   * Gets all supported circuit types.
   *
   * Returns an array of all circuit type identifiers that are currently supported
   * by the SDK and ZKProofport app.
   *
   * @returns Array of supported circuit type identifiers
   *
   * @example
   * ```typescript
   * const circuits = sdk.getSupportedCircuits();
   * console.log('Supported circuits:', circuits);
   * // ['coinbase_attestation', 'coinbase_country_attestation']
   * ```
   */
  getSupportedCircuits(): CircuitType[] {
    return Object.keys(CIRCUIT_METADATA) as CircuitType[];
  }

  /**
   * @internal
   * Validates a proof request for completeness and correctness.
   *
   * Checks that the proof request contains all required fields and that the
   * circuit-specific inputs are valid. Useful for catching configuration errors
   * before generating QR codes or sending requests to users.
   *
   * @param request - ProofRequest object to validate
   *
   * @returns Validation result with valid boolean and optional error message
   *
   * @example
   * ```typescript
   * const request = sdk.createCoinbaseKycRequest({ scope: 'myapp.com' });
   * const validation = sdk.validateRequest(request);
   *
   * if (!validation.valid) {
   *   console.error('Invalid request:', validation.error);
   * }
   * ```
   */
  private validateRequest(request: ProofRequest): { valid: boolean; error?: string } {
    return validateProofRequest(request);
  }

  /**
   * @internal
   * Checks if a URL is a ZKProofport deep link.
   *
   * Validates whether the given URL uses the ZKProofport deep link scheme
   * (zkproofport:// by default) and has the correct format for a proof request.
   *
   * @param url - URL string to check
   *
   * @returns True if the URL is a valid ZKProofport deep link
   *
   * @example
   * ```typescript
   * const url = 'zkproofport://proof?requestId=abc123&circuit=coinbase_attestation';
   * if (sdk.isProofportDeepLink(url)) {
   *   const request = sdk.parseDeepLink(url);
   *   console.log('Parsed request:', request);
   * }
   * ```
   */
  private isProofportDeepLink(url: string): boolean {
    return isProofportDeepLink(url, this.config.scheme);
  }

  /**
   * @internal
   * Parses a proof request from a deep link URL.
   *
   * Extracts and decodes the proof request data from a zkproofport:// deep link URL.
   * Useful for handling deep link navigation in web applications or validating
   * deep link URLs before displaying QR codes.
   *
   * @param url - ZKProofport deep link URL string
   *
   * @returns ProofRequest object with all request details, or null if invalid
   *
   * @example
   * ```typescript
   * const deepLink = 'zkproofport://proof?requestId=abc123&circuit=coinbase_attestation&...';
   * const request = sdk.parseDeepLink(deepLink);
   *
   * if (request) {
   *   console.log('Request ID:', request.requestId);
   *   console.log('Circuit:', request.circuit);
   * }
   * ```
   */
  private parseDeepLink(url: string): ProofRequest | null {
    return parseProofRequestUrl(url);
  }

  // ============ Static Factory ============

  /**
   * Creates a new ProofportSDK instance with environment preset or custom config.
   * Defaults to `'production'` if no argument is provided.
   *
   * **Recommended usage** — use the default production relay:
   * ```typescript
   * const sdk = ProofportSDK.create();
   * ```
   *
   * Environment presets:
   * - `'production'` — relay.zkproofport.app (default)
   * - `'staging'` — stg-relay.zkproofport.app
   * - `'local'` — localhost:4001
   *
   * @param envOrConfig - Environment name or custom SDK configuration
   *
   * @returns New ProofportSDK instance
   *
   * @example
   * ```typescript
   * // Environment preset (recommended)
   * const sdk = ProofportSDK.create(); // production (default)
   * const sdk = ProofportSDK.create('staging');
   *
   * // Custom config
   * const sdk = ProofportSDK.create({
   *   relayUrl: 'https://my-custom-relay.example.com',
   * });
   * ```
   */
  static create(envOrConfig?: SDKEnvironment | ProofportConfig): ProofportSDK {
    if (typeof envOrConfig === 'undefined') {
      return ProofportSDK.forEnvironment('production');
    }
    if (typeof envOrConfig === 'string') {
      return ProofportSDK.forEnvironment(envOrConfig);
    }
    return new ProofportSDK(envOrConfig);
  }

  /** @internal An SDK on an environment preset's relay, verifying on that environment's chains. */
  private static forEnvironment(env: SDKEnvironment): ProofportSDK {
    if (!Object.prototype.hasOwnProperty.call(RELAY_URLS, env)) {
      throw new Error(`Unknown environment: ${env}. Use 'production', 'staging', or 'local'.`);
    }
    return new ProofportSDK({ relayUrl: RELAY_URLS[env], environment: env });
  }

  /**
   * Detects if the code is running on a mobile device.
   *
   * Uses user agent detection to determine if the current environment is a mobile
   * browser. This helps the SDK automatically choose between direct deep link
   * navigation (mobile) and QR code display (desktop).
   *
   * @returns True if running on a mobile device (iOS, Android, etc.)
   *
   * @example
   * ```typescript
   * if (ProofportSDK.isMobile()) {
   *   // Open deep link directly
   *   sdk.openProofRequest(request);
   * } else {
   *   // Show QR code
   *   const qr = await sdk.generateQRCode(request);
   *   displayQRCode(qr);
   * }
   * ```
   */
  static isMobile(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod|webOS|BlackBerry|IEMobile|Opera Mini/i.test(
      navigator.userAgent
    );
  }

  // ============ Relay Integration ============

  /**
   * Sets the wallet signer for challenge-signature authentication.
   * The signer will be used to sign challenges from the relay server.
   *
   * @param signer - Wallet signer (ethers v6 Signer or compatible object with signMessage/getAddress)
   *
   * @example
   * ```typescript
   * import { BrowserProvider } from 'ethers';
   *
   * const provider = new BrowserProvider(window.ethereum);
   * const signer = await provider.getSigner();
   * sdk.setSigner(signer);
   * ```
   */
  setSigner(signer: WalletSigner): void {
    this.signer = signer;
  }

  /**
   * Fetches a random challenge from the relay server.
   * The challenge must be signed and included in proof requests.
   *
   * @returns Promise resolving to ChallengeResponse with challenge hex and expiry
   * @throws Error if relayUrl is not configured
   */
  async getChallenge(): Promise<ChallengeResponse> {
    if (!this.relayUrl) {
      throw new Error('relayUrl is required. Set it in ProofportSDK config.');
    }

    const response = await fetch(`${this.relayUrl}/api/v1/challenge`);
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(error.error || `Failed to get challenge: HTTP ${response.status}`);
    }

    return await response.json() as ChallengeResponse;
  }

  /**
   * Creates a proof request through the relay server.
   *
   * This is the recommended way to create proof requests. The relay server:
   * - Issues a server-side requestId (validated by the mobile app)
   * - Tracks request status in Redis
   * - Builds the deep link with relay callback URL
   * - Stores inputs hash for deep link integrity verification
   *
   * @param circuit - Circuit type identifier
   * @param inputs - Circuit-specific inputs
   * @param options - Request options (message, dappName, dappIcon, nonce, returnScheme)
   * @param options.returnScheme - Which app the ZKProofport app should switch back
   *   to once it has finished. Put **your own** deep link scheme here — the bare
   *   scheme your app registers, e.g. `'mydapp://'`. Only a native app has an
   *   answer to this question; a web app omits the option entirely, because
   *   opening its https origin would launch a new browser tab on a fresh page
   *   rather than return the user to the tab they started from.
   *
   *   This is intentionally **not** a URL and not a return address: no path, query
   *   string or fragment is accepted, and the ZKProofport app never sends the proof
   *   there. The proof still comes back to you the same way it always did — over the
   *   relay, via `waitForProof()` / `waitForResult()`. `returnScheme` only answers
   *   "which app should come back to the foreground", exactly like the
   *   `redirect.native` value a wallet uses to hand control back after signing.
   *
   *   **Omit it and the SDK decides for you.** When the request is created from a
   *   page running in Chrome for iOS (`CriOS`) or Firefox for iOS (`FxiOS`), the
   *   SDK fills in `'googlechrome://'` or `'firefox://'` by itself: opening either
   *   scheme bare brings that browser forward without navigating, so the user lands
   *   back on the tab they were already reading. Every other browser sends nothing,
   *   because nothing safe exists to send — Safari has no such scheme, and Brave
   *   and Arc are indistinguishable from Safari on iOS, so guessing would eject the
   *   user into the wrong browser.
   *   On Android nothing is needed at all: the ZKProofport app brings itself to the
   *   back and the browser resumes exactly as it was. When no target is sent and
   *   none can be inferred, the ZKProofport app tells the user the proof was
   *   delivered and lets them switch back themselves.
   *
   *   There is no auto-switch on proof failure; only on success and on the user
   *   declining the request.
   *
   *   Rejected with an error before the request is sent: empty or whitespace values,
   *   anything longer than 128 characters, values carrying a host/path/query/fragment
   *   (including https origins such as `'https://myapp.com'`), and the `http:`,
   *   `file:`, `data:`, `javascript:`, `intent:`, `tel:`, `sms:`, `mailto:` families.
   * @returns Promise resolving to RelayProofRequest with requestId, deepLink, pollUrl
   * @throws Error if signer not set, returnScheme is malformed, or the relay request fails
   *
   * @example
   * ```typescript
   * const sdk = ProofportSDK.create();
   * sdk.setSigner(signer);
   *
   * const relay = await sdk.createRelayRequest('coinbase_attestation', {
   *   scope: 'myapp.com'
   * }, { dappName: 'My DApp', returnScheme: 'mydapp://' });
   *
   * // Generate QR code from relay deep link
   * const qr = await sdk.generateQRCode(relay.deepLink);
   *
   * // Wait for proof (WebSocket primary, polling fallback)
   * const result = await sdk.waitForProof(relay.requestId);
   * ```
   */
  // Which circuits need a wallet signature, from the one record in
  // src/circuits.ts. A typed-out list here once missed a circuit, so a dapp
  // calling createRelayRequest() for it with no signer got no local error and
  // a relay 401 two round trips later.
  private static needsWalletSignature(circuit: CircuitType): boolean {
    if (!isCircuitId(circuit)) {
      throw new Error(`Unknown circuit '${circuit}'. Expected: ${ALL_CIRCUIT_IDS.join(', ')}`);
    }
    return CIRCUIT_NEEDS_WALLET_SIGNATURE[circuit];
  }

  async createRelayRequest(
    circuit: CircuitType,
    inputs: CircuitInputs,
    options: {
      message?: string;
      dappName?: string;
      dappIcon?: string;
      nonce?: string;
      returnScheme?: string;
    } = {}
  ): Promise<RelayProofRequest> {
    if (!this.relayUrl) {
      throw new Error('relayUrl is required. Set it in ProofportSDK config.');
    }

    const needsSignature = ProofportSDK.needsWalletSignature(circuit);

    if (needsSignature && !this.signer) {
      throw new Error('Signer not set. Call setSigner() first. Wallet signature is required for this circuit.');
    }

    // The action, per the circuit's entry in CIRCUIT_ACTION_BINDING. Checked
    // here, before a challenge is burned, because the alternative is a refusal
    // from inside the mobile app -- a screen the dapp developer never sees,
    // reached after the person has already scanned a QR code.
    //
    // The circuit id belongs in the table, not in the check.
    {
      const action = (inputs as { action?: unknown }).action;
      const binding = circuitActionBinding(circuit);
      if (binding === 'none' && action !== undefined) {
        throw new Error(
          `${circuit} has no action inputs, so an action sent with it would not be proved. ` +
          'Remove it, or use a circuit that binds one.'
        );
      }
      if (binding === 'required' || (binding === 'optional' && action !== undefined)) {
        const actionError = validateTypedAction(action);
        if (actionError) {
          throw new Error(`${actionError} (circuit: ${circuit})`);
        }
      }
    }

    // A Human Passport threshold the circuit cannot carry is refused here too.
    if (circuit === 'human_passport_score') {
      try {
        humanPassportScoreUnits((inputs as Partial<HumanPassportScoreInputs>).minScore);
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)} (circuit: ${circuit})`);
      }
    }

    // A Coinbase Country list the circuit would refuse is refused here, before a
    // challenge is burned, as createProofRequest does.
    if (circuit === 'coinbase_country_attestation') {
      const c = inputs as Partial<CoinbaseCountryInputs>;
      const listError = countryListError(c.countryList);
      if (listError) throw new Error(`${listError} (circuit: ${circuit})`);
      if (typeof c.isIncluded !== 'boolean') throw new Error('isIncluded is required for coinbase_country_attestation circuit');
    }

    // Return target: validated before we burn a challenge, so a typo surfaces
    // as a local error instead of a relay 400 on the second round trip.
    if (options.returnScheme !== undefined) {
      const returnSchemeError = validateReturnScheme(options.returnScheme);
      if (returnSchemeError) {
        throw new Error(returnSchemeError);
      }
    }

    // A scope the OPRF node would refuse is refused here, before a challenge
    // is spent and before anyone signs (./requestScope).
    const scopeError = requestScopeError(circuit, inputs);
    if (scopeError) throw new Error(scopeError);
    // The OPRF domain: the dApp's, or in a browser the page's hostname (./requestScope).
    inputs = withOprfDomain(circuit, inputs);

    // Get challenge + requestId from relay
    const { requestId, challenge } = await this.getChallenge();

    const body: Record<string, unknown> = {
      requestId,
      circuitId: circuit,
      inputs,
      challenge,
    };

    // The relay never reads `inputs`, so the scope is also sent on the envelope,
    // where the relay counts requests per scope. The app proves the scope inside
    // `inputs` and uses the envelope copy only when `inputs` has none; both are
    // the same string here.
    const scope = (inputs as { scope?: unknown }).scope;
    if (typeof scope === 'string' && scope.length > 0) body.scope = scope;

    // Sign challenge for circuits that require wallet signature
    if (needsSignature && this.signer) {
      body.signature = await this.signer.signMessage(challenge);
    }

    if (options.message) body.message = options.message;
    if (options.dappName) body.dappName = options.dappName;
    if (options.dappIcon) body.dappIcon = options.dappIcon;
    if (options.nonce) body.nonce = options.nonce;
    // An explicit value always wins. Otherwise ask the SDK to work one out from
    // the page's own user agent — the requesting page is the only side that can
    // (iOS tells the app nothing about who launched it). Both paths can end in
    // "send nothing", which is a legitimate outcome, not a failure.
    const returnScheme = options.returnScheme ?? detectReturnScheme();
    if (returnScheme) body.returnScheme = returnScheme;

    const response = await fetch(`${this.relayUrl}/api/v1/proof/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(error.error || `Relay request failed: HTTP ${response.status}`);
    }

    const created = await response.json() as RelayProofRequest;
    this.rememberRelayRequest(created.requestId, scope, (inputs as { oprfDomain?: unknown }).oprfDomain);
    if (circuit === 'coinbase_country_attestation') this.rememberCountryRequest(created.requestId, inputs);
    if (circuit === 'human_passport_score') this.rememberPassportRequest(created.requestId, inputs);
    return created;
  }

  /**
   * Polls the relay for proof result status.
   *
   * @param requestId - The relay-issued request ID
   * @returns Promise resolving to RelayProofResult
   * @throws Error if relay URL not configured or request not found
   *
   * @example
   * ```typescript
   * const result = await sdk.pollResult(relay.requestId);
   * if (result.status === 'completed') {
   *   console.log('Proof:', result.proof);
   *   console.log('Public inputs:', result.publicInputs);
   * }
   * ```
   */
  async pollResult(requestId: string): Promise<RelayProofResult> {
    if (!this.relayUrl) {
      throw new Error('relayUrl is required. Set it in ProofportSDK config.');
    }

    const response = await fetch(`${this.relayUrl}/api/v1/proof/${requestId}`);

    if (!response.ok) {
      if (response.status === 404) {
        throw new Error('Request not found or expired');
      }
      const error = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(error.error || `Poll failed: HTTP ${response.status}`);
    }

    return await response.json() as RelayProofResult;
  }

  /**
   * Polls the relay until the request reaches a terminal status
   * (`completed`, `error`, `failed`, `cancelled` or `expired`), with
   * configurable interval and timeout. Branch on `result.status`.
   *
   * @param requestId - The relay-issued request ID
   * @param options - Polling options
   * @param options.intervalMs - Polling interval in milliseconds (default: 2000)
   * @param options.timeoutMs - Maximum polling time in milliseconds (default: 600000 = 10 min, `DEFAULT_RELAY_WAIT_MS`)
   * @param options.onStatusChange - Callback when status changes
   * @returns Promise resolving to final RelayProofResult
   * @throws Error if timeout or relay error
   */
  async waitForResult(
    requestId: string,
    options: {
      intervalMs?: number;
      timeoutMs?: number;
      onStatusChange?: (result: RelayProofResult) => void;
    } = {}
  ): Promise<RelayProofResult> {
    const interval = options.intervalMs || 2000;
    const timeout = options.timeoutMs || DEFAULT_RELAY_WAIT_MS;
    const startTime = Date.now();
    let lastStatus = '';

    while (Date.now() - startTime < timeout) {
      const result = await this.pollResult(requestId);

      if (result.status !== lastStatus) {
        lastStatus = result.status;
        options.onStatusChange?.(result);
      }

      // Every terminal status ends the wait, not only success: an app error,
      // a cancellation and a relay-side timeout are answers too, and polling
      // past them would only end in this method's own timeout.
      if (isTerminalRelayStatus(result.status)) {
        return result;
      }

      await new Promise(resolve => setTimeout(resolve, interval));
    }

    throw new Error(`Polling timed out after ${timeout}ms`);
  }

  /**
   * Subscribes to real-time proof status updates via Socket.IO.
   *
   * This is the recommended way to receive proof results. Uses WebSocket
   * connection for instant delivery instead of polling.
   *
   * Requires `socket.io-client` package: `npm install socket.io-client`
   *
   * @param requestId - The relay-issued request ID to subscribe to
   * @param callbacks - Event callbacks for status changes and results
   * @param callbacks.onStatus - Called on status updates (pending, generating)
   * @param callbacks.onResult - Called once with the terminal result: completed, error, failed, cancelled or expired
   * @param callbacks.onError - Called on errors
   * @returns Unsubscribe function to clean up the connection
   * @throws Error if relayUrl not set or socket.io-client not installed
   *
   * @example
   * ```typescript
   * const relay = await sdk.createRelayRequest('coinbase_attestation', { scope: 'myapp.com' });
   * const qr = await sdk.generateQRCode(relay.deepLink);
   *
   * const unsubscribe = await sdk.subscribe(relay.requestId, {
   *   onResult: (result) => {
   *     if (result.status === 'completed') {
   *       console.log('Proof received!', result.proof);
   *     }
   *   },
   *   onError: (error) => console.error('Error:', error),
   * });
   *
   * // Later: clean up
   * unsubscribe();
   * ```
   */
  async subscribe(
    requestId: string,
    callbacks: {
      onStatus?: (data: { requestId: string; status: string; deepLink?: string }) => void;
      onResult?: (result: RelayProofResult) => void;
      onError?: (error: { error: string; code?: number; requestId?: string }) => void;
    }
  ): Promise<() => void> {
    if (!this.relayUrl) {
      throw new Error('relayUrl is required. Set it in ProofportSDK config.');
    }

    let ioConnect: any;
    try {
      const mod: any = await import('socket.io-client');
      ioConnect = mod.io ?? mod.connect ?? mod.default;
    } catch {
      throw new Error(
        'socket.io-client is required for real-time updates. Install it: npm install socket.io-client'
      );
    }

    if (typeof ioConnect !== 'function') {
      throw new Error('Failed to load socket.io-client: io function not found');
    }

    // Connect to relay /proof namespace (no JWT — open connections)
    const socket = ioConnect(`${this.relayUrl}/proof`, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
    });

    this.socket = socket;

    // Subscribe to the request room
    socket.on('connect', () => {
      socket.emit('proof:subscribe', { requestId });
    });

    // Handle connection errors (e.g. rejected by relay middleware)
    socket.on('connect_error', (err: Error) => {
      console.error(`[ProofportSDK] Socket.IO connect_error for requestId=${requestId}: ${err.message}`);
      callbacks.onError?.({ error: err.message, requestId });
    });

    // Listen for events
    if (callbacks.onStatus) {
      socket.on('proof:status', callbacks.onStatus);
    }
    if (callbacks.onResult) {
      socket.on('proof:result', callbacks.onResult);
    }
    if (callbacks.onError) {
      socket.on('proof:error', callbacks.onError);
    }

    // Return unsubscribe function
    return () => {
      socket.off('proof:status');
      socket.off('proof:result');
      socket.off('proof:error');
      socket.disconnect();
      if (this.socket === socket) {
        this.socket = null;
      }
    };
  }

  /**
   * Waits for a proof result using Socket.IO (primary) with polling fallback.
   *
   * Tries Socket.IO first for real-time delivery. If socket.io-client is not
   * installed or connection fails, automatically falls back to HTTP polling.
   *
   * @param requestId - The relay-issued request ID
   * @param options - Configuration options
   * @param options.timeoutMs - Maximum wait time in ms (default: 600000 = 10 min, `DEFAULT_RELAY_WAIT_MS`)
   * @param options.onStatusChange - Callback for status updates
   * @returns Promise resolving to final RelayProofResult
   */
  async waitForProof(
    requestId: string,
    options: {
      timeoutMs?: number;
      onStatusChange?: (result: RelayProofResult | { requestId: string; status: string; deepLink?: string }) => void;
    } = {}
  ): Promise<RelayProofResult> {
    const timeout = options.timeoutMs || DEFAULT_RELAY_WAIT_MS;

    // Try Socket.IO first
    if (this.relayUrl) {
      try {
        return await new Promise<RelayProofResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            unsubscribePromise?.then(fn => fn());
            reject(new Error(`Waiting for proof timed out after ${timeout}ms`));
          }, timeout);

          const unsubscribePromise = this.subscribe(requestId, {
            onStatus: (data) => {
              options.onStatusChange?.(data);
            },
            onResult: (result) => {
              clearTimeout(timer);
              unsubscribePromise?.then(fn => fn());
              resolve(result);
            },
            onError: (error) => {
              clearTimeout(timer);
              unsubscribePromise?.then(fn => fn());
              reject(new Error(error.error));
            },
          });
        });
      } catch (err: any) {
        // Re-throw timeout — that's a real failure the caller should handle
        if (err.message?.includes('timed out')) {
          throw err;
        }
        // socket.io-client missing or connection failed → fall back to polling silently
        console.warn('Socket.IO unavailable, falling back to HTTP polling:', err.message);
      }
    }

    // Fallback: HTTP polling
    return this.waitForResult(requestId, {
      timeoutMs: timeout,
      onStatusChange: options.onStatusChange as any,
    });
  }

  /**
   * Disconnects the Socket.IO connection if active.
   */
  disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }

  // ============ Public Input Utilities ============

  /**
   * Extracts the scope from proof public inputs.
   *
   * The scope is an application-specific identifier (e.g., domain name) encoded
   * as bytes32 in the proof's public inputs.
   *
   * @param publicInputs - Array of public input hex strings from proof response
   * @param circuit - Circuit type to determine field positions
   * @returns Scope as hex string (0x...), or null if inputs are insufficient
   *
   * @example
   * ```typescript
   * const result = await sdk.waitForProof(relay.requestId);
   * if (result.status === 'completed') {
   *   const scope = sdk.extractScope(result.publicInputs, result.circuit);
   *   console.log('Scope:', scope);
   * }
   * ```
   */
  extractScope(publicInputs: string[], circuit: CircuitType): string | null {
    return extractScopeFromPublicInputs(publicInputs, circuit);
  }

  /**
   * Extracts the nullifier (bytes32) from proof public inputs.
   *
   * The nullifier is a unique, deterministic hash derived from the user's attestation
   * and scope. It serves as a privacy-preserving user identifier — the same user
   * with the same scope always produces the same nullifier, enabling duplicate
   * detection without revealing the wallet address.
   *
   * @param publicInputs - Array of hex-encoded field elements from proof result
   * @param circuit - Circuit type that produced the public inputs
   * @returns Nullifier as hex string (bytes32), or null if publicInputs too short
   *
   * @example
   * ```typescript
   * const result = await sdk.waitForProof(relay.requestId);
   * if (result.status === 'completed') {
   *   const nullifier = sdk.extractNullifier(result.publicInputs, result.circuit);
   *   console.log('Nullifier:', nullifier); // '0xabc123...'
   * }
   * ```
   */
  extractNullifier(publicInputs: string[], circuit: CircuitType): string | null {
    return extractNullifierFromPublicInputs(publicInputs, circuit);
  }

  /**
   * Extracts the domain string from OIDC Domain Attestation proof public inputs.
   *
   * Only works with 'oidc_domain_attestation' circuit. Returns null for other circuits.
   *
   * @param publicInputs - Array of hex-encoded field elements from proof result
   * @param circuit - Circuit type that produced the public inputs
   * @returns Domain as ASCII string (e.g., 'example.com'), or null if not applicable
   *
   * @example
   * ```typescript
   * const result = await sdk.waitForProof(relay.requestId);
   * if (result.status === 'completed') {
   *   const domain = sdk.extractDomain(result.publicInputs, result.circuit);
   *   console.log('Domain:', domain); // 'example.com'
   * }
   * ```
   */
  extractDomain(publicInputs: string[], circuit: CircuitType): string | null {
    return extractDomainFromPublicInputs(publicInputs, circuit);
  }

}

export default ProofportSDK;
