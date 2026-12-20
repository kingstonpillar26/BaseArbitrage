
// clientsBase.js
// BASE MAINNET — ENGINE 1 + ENGINE 2
// LOW-LATENCY SIGNING OPTIMISATION
//
// ARCHITECTURE PRESERVED:
// Alchemy WSS + Persistent Alchemy HTTP
// Persistent Base Sequencer + Undici Keep-Alive
// Viem Local Signing + Two Independent Signers
// EIP-1559 + Serialized Nonces + Uncertain TX Reconciliation
// Cached Gas + Dynamic Profit-Based Bidding
// Background Profit Conversion
//
// OPTIMISATIONS:
// Local signer warm-up for both engines
// Signing latency P50/P95/P99 monitoring
// Cached nonce fast path
// Reduced hot-path allocations
// Precomputed pool competition factors
// No additional RPC in normal signing path
//
// IMPORTANT:
// Sub-1ms is a target for local signing, not a guarantee.
// No private key is transmitted to an RPC provider.

import {
  createWalletClient,
  createPublicClient,
  getContract,
  parseGwei,
  formatGwei,
  http,
  webSocket,
  keccak256,
  isAddress,
  isHex,
  getAddress,
  encodeFunctionData
} from 'viem';

import { base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Pool, fetch as undiciFetch } from 'undici';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

// ======================================================
// 1. ENVIRONMENT
// ======================================================

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`[BASE] Missing environment variable: ${name}`);
  return value;
}

function loadPrivateKey(name) {
  let key = requiredEnv(name);
  if (!key.startsWith('0x')) key = `0x${key}`;

  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error(`[BASE] Invalid private key format: ${name}`);
  }

  return key;
}

export const account1 =
  privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE1'));

export const account2 =
  privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE2'));

if (account1.address.toLowerCase() === account2.address.toLowerCase()) {
  throw new Error('[BASE] Engine 1 and Engine 2 must use different accounts');
}

const rawArbContractAddress = requiredEnv('ARB_CONTRACT_BASE');

if (!isAddress(rawArbContractAddress)) {
  throw new Error('[BASE] Invalid ARB_CONTRACT_BASE address');
}

export const ARB_CONTRACT_Address = getAddress(rawArbContractAddress);
const ARB_LOWER = ARB_CONTRACT_Address.toLowerCase();

const ALCHEMY_KEY = requiredEnv('ALCHEMY_KEY');

const ALCHEMY_WSS =
  `wss://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;

const ALCHEMY_HTTP =
  `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;

const BASE_SEQUENCER_HTTP =
  process.env.BASE_SEQUENCER_HTTP ||
  'https://mainnet-sequencer.base.org';

export const BASE_SUBMIT_ROUTE =
  (process.env.BASE_SUBMIT_ROUTE || 'sequencer').toLowerCase();

if (!['sequencer', 'alchemy'].includes(BASE_SUBMIT_ROUTE)) {
  throw new Error('[BASE] BASE_SUBMIT_ROUTE must be sequencer or alchemy');
}

// ======================================================
// 2. ABI VALIDATION — LOCAL STARTUP ONLY
// ======================================================

export const ARB_ABI = JSON.parse(
  readFileSync(join(__dirname, 'abi.json'), 'utf8')
);

if (!Array.isArray(ARB_ABI) || !ARB_ABI.length) {
  throw new Error('[BASE] Invalid or empty contract ABI');
}

const executeArbEntries = ARB_ABI.filter(
  i => i?.type === 'function' && i?.name === 'executeArb'
);

if (executeArbEntries.length !== 1) {
  throw new Error('[BASE] ABI must contain exactly one executeArb function');
}

const EXPECTED = [
  'address',
  'uint256',
  'address[]',
  'uint8[]',
  'address[]',
  'address[]',
  'uint24[]',
  'bool[]',
  'uint256[]'
];

const actual = executeArbEntries[0].inputs?.map(i => i.type) || [];

if (actual.length !== EXPECTED.length) {
  throw new Error('[BASE] executeArb must contain exactly 9 arguments');
}

for (let i = 0; i < EXPECTED.length; i++) {
  if (actual[i] !== EXPECTED[i]) {
    throw new Error(
      `[BASE] executeArb argument ${i} mismatch. Expected ${EXPECTED[i]}, received ${actual[i]}`
    );
  }
}

for (const name of [
  'ProfitChecked',
  'ProfitCredited',
  'ProfitConvertedToEth'
]) {
  if (!ARB_ABI.find(i => i?.type === 'event' && i?.name === name)) {
    throw new Error(`[BASE] ABI missing ${name} event`);
  }
}

for (const name of ['convertProfitToEth', 'engineProfit']) {
  if (!ARB_ABI.find(i => i?.type === 'function' && i?.name === name)) {
    throw new Error(`[BASE] ABI missing ${name} function`);
  }
}

console.log('[BASE] ABI LOADED | executeArb 9 arguments verified');

// ======================================================
// 3. PERSISTENT UNDICI CONNECTION POOLS
// ======================================================

const alchemyPool = new Pool(ALCHEMY_HTTP, {
  connections: 50,
  pipelining: 1,
  keepAliveTimeout: 120000,
  keepAliveMaxTimeout: 120000
});

const sequencerPool = new Pool(BASE_SEQUENCER_HTTP, {
  connections: 30,
  pipelining: 1,
  keepAliveTimeout: 120000,
  keepAliveMaxTimeout: 120000
});

function poolHttp(pool, url, timeout = 2500) {
  return http(url, {
    fetch: (requestUrl, init) =>
      undiciFetch(requestUrl, {
        ...(init || {}),
        dispatcher: pool
      }),
    batch: false,
    retryCount: 0,
    timeout
  });
}

const alchemyTransport =
  poolHttp(alchemyPool, ALCHEMY_HTTP, 2500);

const sequencerTransport =
  poolHttp(sequencerPool, BASE_SEQUENCER_HTTP, 1500);

// ======================================================
// 3.5 SEQUENCER KEEP-WARM
// ======================================================

const SEQUENCER_WARM_CONNECTIONS = 2;
const SEQUENCER_WARM_MS = 15000;

let sequencerWarmInFlight = false;

export async function warmSequencerConnection() {
  if (sequencerWarmInFlight) return;

  sequencerWarmInFlight = true;

  try {
    await Promise.allSettled(
      Array.from(
        { length: SEQUENCER_WARM_CONNECTIONS },
        () =>
          undiciFetch(BASE_SEQUENCER_HTTP, {
            method: 'POST',
            dispatcher: sequencerPool,
            headers: {
              'content-type': 'application/json'
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'eth_chainId',
              params: []
            }),
            signal: AbortSignal.timeout(3000)
          }).then(r => r.text())
      )
    );
  } catch (e) {
    console.warn('[BASE] Sequencer warm-up:', e.message);
  } finally {
    sequencerWarmInFlight = false;
  }
}

void warmSequencerConnection();

const sequencerWarmTimer = setInterval(
  () => void warmSequencerConnection(),
  SEQUENCER_WARM_MS
);

sequencerWarmTimer.unref?.();

// ======================================================
// 4. CLIENTS
// ======================================================

export const wsPublicClient = createPublicClient({
  chain: base,
  transport: webSocket(ALCHEMY_WSS, {
    batch: true,
    reconnect: {
      attempts: 100,
      delay: 200
    },
    keepAlive: {
      interval: 5000,
      timeout: 5000
    },
    retryCount: 10
  })
});

export const httpPublicClient = createPublicClient({
  chain: base,
  transport: alchemyTransport
});

export const sequencerClient = createPublicClient({
  chain: base,
  transport: sequencerTransport
});

export const walletClient1 = createWalletClient({
  account: account1,
  chain: base,
  transport: alchemyTransport
});

export const walletClient2 = createWalletClient({
  account: account2,
  chain: base,
  transport: alchemyTransport
});

export const arbContract = getContract({
  address: ARB_CONTRACT_Address,
  abi: ARB_ABI,
  client: {
    public: httpPublicClient,
    wallet: walletClient1
  }
});

export const arbContract2 = getContract({
  address: ARB_CONTRACT_Address,
  abi: ARB_ABI,
  client: {
    public: httpPublicClient,
    wallet: walletClient2
  }
});

// ======================================================
// 4.5 LOCAL SIGNER WARM-UP
// ======================================================

const SIGNER_WARMUP_ITERATIONS = 20;

const signerWarmState = {
  1: false,
  2: false
};

const signerWarmPromises = {
  1: null,
  2: null
};

async function warmSigner(account, engineId) {
  const tx = {
    type: 'eip1559',
    chainId: base.id,
    nonce: 0,
    to: ARB_CONTRACT_Address,
    data: '0x1234',
    value: 0n,
    gas: 21000n,
    maxFeePerGas: parseGwei('0.1'),
    maxPriorityFeePerGas: parseGwei('0.01')
  };

  for (let i = 0; i < SIGNER_WARMUP_ITERATIONS; i++) {
    await account.signTransaction(tx);
  }

  signerWarmState[engineId] = true;

  console.log(`[BASE E${engineId}] LOCAL SIGNER WARM`);
}

function ensureSignerWarm(engineId, account) {
  if (signerWarmState[engineId]) {
    return Promise.resolve();
  }

  if (!signerWarmPromises[engineId]) {
    signerWarmPromises[engineId] =
      warmSigner(account, engineId).catch(error => {
        signerWarmPromises[engineId] = null;
        console.error(
          `[BASE E${engineId}] SIGNER WARM-UP ERROR:`,
          error.message
        );
        throw error;
      });
  }

  return signerWarmPromises[engineId];
}

export const signerWarmupPromise = Promise.all([
  ensureSignerWarm(1, account1),
  ensureSignerWarm(2, account2)
]);

// ======================================================
// 4.6 SIGNING LATENCY MONITOR
// ======================================================

const SIGN_METRICS = {
  1: [],
  2: []
};

const SIGN_METRIC_LIMIT = 1000;

function recordSignerLatency(engineId, duration) {
  const samples = SIGN_METRICS[engineId];

  samples.push(duration);

  if (samples.length > SIGN_METRIC_LIMIT) {
    samples.shift();
  }
}

export function getSignerLatency(engineId) {
  const samples = SIGN_METRICS[engineId];

  if (!samples || samples.length === 0) {
    return null;
  }

  const sorted = [...samples].sort((a, b) => a - b);

  const percentile = p =>
    sorted[Math.floor((sorted.length - 1) * p)];

  return {
    samples: sorted.length,
    minMs: sorted[0],
    averageMs:
      samples.reduce((sum, value) => sum + value, 0) /
      samples.length,
    p50Ms: percentile(0.50),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    maxMs: sorted[sorted.length - 1]
  };
}

// ======================================================
// 5. SERIALIZED NONCE MANAGEMENT
// ======================================================

const engineState = {
  1: {
    nextNonce: null,
    queue: Promise.resolve(),
    uncertain: null
  },
  2: {
    nextNonce: null,
    queue: Promise.resolve(),
    uncertain: null
  }
};

function serializeEngineSend(engineId, task) {
  const state = engineState[engineId];

  const result = state.queue.then(task, task);

  state.queue = result.then(
    () => undefined,
    () => undefined
  );

  return result;
}

function getEngineAccount(id) {
  if (id === 1) return account1;
  if (id === 2) return account2;

  throw new Error(`[BASE] Invalid engine ID: ${id}`);
}

async function initializeNonce(engineId, account) {
  const state = engineState[engineId];

  if (state.nextNonce !== null) {
    return state.nextNonce;
  }

  const nonce = BigInt(
    await httpPublicClient.getTransactionCount({
      address: account.address,
      blockTag: 'pending'
    })
  );

  state.nextNonce = nonce;

  console.log(
    `[BASE E${engineId}] NONCE INITIALIZED: ${nonce}`
  );

  return nonce;
}

// ======================================================
// 6. ERROR CLASSIFICATION
// ======================================================

function errorMessage(e) {
  return [
    e?.shortMessage,
    e?.message,
    e?.cause?.message
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

const isAlreadyKnown = e =>
  /already known|known transaction|already imported/.test(
    errorMessage(e)
  );

const isNonceTooLow = e =>
  errorMessage(e).includes('nonce too low');

export const isSkipError = e =>
  errorMessage(e).includes('[base] skip');

function isAmbiguous(e) {
  if (isAlreadyKnown(e) || isNonceTooLow(e)) {
    return true;
  }

  const words = [
    'timeout',
    'timed out',
    'fetch failed',
    'network error',
    'socket',
    'econnreset',
    'econnrefused',
    'und_err',
    'connection reset',
    'connection closed',
    'aborted',
    'terminated',
    'gateway timeout',
    '502',
    '503',
    '504'
  ];

  return words.some(word =>
    errorMessage(e).includes(word)
  );
}

// ======================================================
// 6.5 RAW TRANSACTION SUBMISSION
// ======================================================

async function submitRawTransaction(raw) {
  if (BASE_SUBMIT_ROUTE === 'sequencer') {
    return sequencerClient.sendRawTransaction({
      serializedTransaction: raw
    });
  }

  return httpPublicClient.sendRawTransaction({
    serializedTransaction: raw
  });
}

// ======================================================
// 6.6 UNCERTAIN TRANSACTION RECONCILIATION
// ======================================================

async function resolveUncertain(engineId) {
  const state = engineState[engineId];
  const prev = state.uncertain;

  if (!prev) return;

  console.warn(
    `[BASE E${engineId}] Resolving previous transaction: ${prev.hash}`
  );

  const [receipt, tx] = await Promise.all([
    httpPublicClient
      .getTransactionReceipt({ hash: prev.hash })
      .catch(() => null),

    httpPublicClient
      .getTransaction({ hash: prev.hash })
      .catch(() => null)
  ]);

  if (receipt || tx) {
    state.nextNonce = prev.nonce + 1n;
    state.uncertain = null;
    return;
  }

  try {
    const h = await submitRawTransaction(prev.raw);

    if (h.toLowerCase() !== prev.hash.toLowerCase()) {
      throw new Error('Transaction hash mismatch');
    }

    state.nextNonce = prev.nonce + 1n;
    state.uncertain = null;
  } catch (e) {
    if (isAlreadyKnown(e)) {
      state.nextNonce = prev.nonce + 1n;
      state.uncertain = null;
      return;
    }

    throw new Error(
      `[BASE E${engineId}] Previous submission unresolved. ` +
      `Nonce ${prev.nonce} Hash ${prev.hash} Cause ${errorMessage(e)}`
    );
  }
}

// ======================================================
// 7. BACKGROUND GAS CACHE
// ======================================================

const GAS_REFRESH_MS = 200;
const PRIORITY_FLOOR = parseGwei('0.01');

let cachedFee = {
  baseFeePerGas: 0n,
  maxPriorityFeePerGas: PRIORITY_FLOOR,
  maxFeePerGas: parseGwei('0.05'),
  updatedAt: 0,
  blockNumber: null
};

let feeRefreshing = false;

async function refreshFeeDefaults() {
  if (feeRefreshing) return;

  feeRefreshing = true;

  try {
    const [block, estimate] = await Promise.all([
      httpPublicClient.getBlock({
        blockTag: 'latest'
      }),

      httpPublicClient.estimateFeesPerGas({
        type: 'eip1559'
      })
    ]);

    const baseFeePerGas = block.baseFeePerGas ?? 0n;

    const maxPriorityFeePerGas =
      estimate.maxPriorityFeePerGas != null &&
      estimate.maxPriorityFeePerGas > PRIORITY_FLOOR
        ? estimate.maxPriorityFeePerGas
        : PRIORITY_FLOOR;

    let maxFeePerGas =
      estimate.maxFeePerGas ??
      (baseFeePerGas + maxPriorityFeePerGas * 2n);

    const minimumMaxFee =
      baseFeePerGas + maxPriorityFeePerGas;

    if (maxFeePerGas < minimumMaxFee) {
      maxFeePerGas = minimumMaxFee;
    }

    const congestedMaxFee =
      (baseFeePerGas * 150n) / 100n +
      maxPriorityFeePerGas;

    if (maxFeePerGas < congestedMaxFee) {
      maxFeePerGas = congestedMaxFee;
    }

    cachedFee = {
      baseFeePerGas,
      maxPriorityFeePerGas,
      maxFeePerGas,
      updatedAt: Date.now(),
      blockNumber: block.number
    };
  } catch {
    // Retain last valid cached quote.
  } finally {
    feeRefreshing = false;
  }
}

void refreshFeeDefaults();

const gasTimer = setInterval(
  () => void refreshFeeDefaults(),
  GAS_REFRESH_MS
);

gasTimer.unref?.();

export function getCachedFees() {
  return cachedFee;
}

export const getCachedGasPrice = getCachedFees;

// ======================================================
// 7.5 DYNAMIC PROFIT + COMPETITION GAS BID
// ======================================================

export const POOL_COMPETITION = {
  'WETH/USDC-major': 13000,
  'WETH/USDC-minor': 7000,
  'cbBTC/USDC-major': 11000,
  'cbBTC/USDC-minor': 7000,
  'cbBTC/WETH-major': 11000,
  'cbBTC/WETH-minor': 7000,
  'AERO/WETH-major': 8000,
  'AERO/WETH-minor': 6000,
  'AERO/USDC-major': 8000,
  'AERO/USDC-minor': 6000,
  'VVV/WETH-major': 7000,
  'VVV/WETH-minor': 5000,
  'BRETT/WETH-major': 7000,
  'BRETT/WETH-minor': 5000,
  'VIRTUAL/WETH-major': 7000,
  'VIRTUAL/WETH-minor': 5000,
  'VIRTUAL/USDC-major': 7000,
  'VIRTUAL/USDC-minor': 5000
};

// Precompute BigInt competition factors once at startup.
const COMPETITION_BIGINT = Object.fromEntries(
  Object.entries(POOL_COMPETITION).map(
    ([key, value]) => [key, BigInt(value)]
  )
);

function competitionFactor(poolKey) {
  if (poolKey && COMPETITION_BIGINT[poolKey] !== undefined) {
    return COMPETITION_BIGINT[poolKey];
  }

  if (poolKey?.endsWith('-minor')) return 7000n;
  if (poolKey?.endsWith('-major')) return 11000n;

  return 10000n;
}

const MAX_PRIORITY_CAP = parseGwei('1.5');

const MIN_PROFIT_USD = 0.60;
const MIN_SHARE_BPS = 500n;
const MAX_SHARE_BPS = 3000n;

export function shareBpsFor(profitUsd, poolKey, gapAgeMs) {
  let share = profitUsd >= 5 ? 2000n : 1500n;

  share = (share * competitionFactor(poolKey)) / 10000n;

  if (gapAgeMs != null && gapAgeMs < 200) {
    share = (share * 120n) / 100n;
  } else if (gapAgeMs != null && gapAgeMs > 1000) {
    share = (share * 70n) / 100n;
  }

  if (share > MAX_SHARE_BPS) share = MAX_SHARE_BPS;
  if (share < MIN_SHARE_BPS) share = MIN_SHARE_BPS;

  return share;
}

export function computeDynamicBid(
  request,
  gasLimit,
  feeQuote = cachedFee
) {
  const {
    profitUsd,
    ethPriceUsd,
    poolKey,
    gapAgeMs
  } = request ?? {};

  if (
    !Number.isFinite(profitUsd) ||
    !Number.isFinite(ethPriceUsd) ||
    ethPriceUsd <= 0
  ) {
    return null;
  }

  const shareBps = shareBpsFor(
    profitUsd,
    poolKey,
    gapAgeMs
  );

  const profitWei =
    (BigInt(Math.round(profitUsd * 1e6)) * 10n ** 18n) /
    BigInt(Math.round(ethPriceUsd * 1e6));

  const tipBudgetWei =
    (profitWei * shareBps) / 10000n;

  const profitPriority =
    tipBudgetWei / gasLimit;

  let priority =
    profitPriority > feeQuote.maxPriorityFeePerGas
      ? profitPriority
      : feeQuote.maxPriorityFeePerGas;

  if (priority < PRIORITY_FLOOR) {
    priority = PRIORITY_FLOOR;
  }

  if (
    priority > MAX_PRIORITY_CAP &&
    feeQuote.maxPriorityFeePerGas <= MAX_PRIORITY_CAP
  ) {
    priority = MAX_PRIORITY_CAP;
  }

  let maxFee =
    (feeQuote.baseFeePerGas * 150n) / 100n +
    priority;

  const minMaxFee =
    feeQuote.baseFeePerGas + priority;

  if (maxFee < minMaxFee) {
    maxFee = minMaxFee;
  }

  if (
    feeQuote.baseFeePerGas === 0n &&
    maxFee < feeQuote.maxFeePerGas
  ) {
    maxFee = feeQuote.maxFeePerGas;
  }

  const gasCostWei =
    gasLimit * (feeQuote.baseFeePerGas + priority);

  const gasCostUsd =
    (Number(gasCostWei) / 1e18) * ethPriceUsd;

  return {
    priority,
    maxFee,
    shareBps,
    tipBudgetWei,
    gasCostUsd
  };
}

// ======================================================
// 8. MAIN TRANSACTION SENDER
// ======================================================

export async function sendWithBaseSequencer(
  request,
  engineId = 1,
  lastBlockNumber
) {
  if (engineId !== 1 && engineId !== 2) {
    throw new Error('[BASE] Invalid engine ID');
  }

  return serializeEngineSend(engineId, async () => {
    const startedAt = performance.now();

    const account = getEngineAccount(engineId);
    const state = engineState[engineId];

    // Transaction validation.
    if (!request?.to || !isAddress(request.to)) {
      throw new Error('[BASE] Invalid transaction destination');
    }

    if (request.to.toLowerCase() !== ARB_LOWER) {
      throw new Error(
        `[BASE] Unauthorized transaction destination: ${request.to}`
      );
    }

    if (
      !request?.data ||
      !isHex(request.data) ||
      request.data === '0x' ||
      request.data.length < 10
    ) {
      throw new Error('[BASE] Invalid or empty transaction calldata');
    }

    const gasLimit = BigInt(request.gas ?? 380000n);
    const txValue = BigInt(request.value ?? 0n);

    if (gasLimit <= 0n || txValue < 0n) {
      throw new Error('[BASE] Invalid gas or transaction value');
    }

    // ----------------------------------------------
    // FEE SELECTION — LOCAL CACHE ONLY
    // ----------------------------------------------

    const feeQuote = cachedFee;

    let maxPriorityFeePerGas;
    let maxFeePerGas;
    let bidMeta = null;

    if (
      request.maxPriorityFeePerGas != null ||
      request.maxFeePerGas != null
    ) {
      maxPriorityFeePerGas =
        request.maxPriorityFeePerGas != null
          ? BigInt(request.maxPriorityFeePerGas)
          : feeQuote.maxPriorityFeePerGas;

      maxFeePerGas =
        request.maxFeePerGas != null
          ? BigInt(request.maxFeePerGas)
          : feeQuote.maxFeePerGas;

    } else if (
      (bidMeta = computeDynamicBid(
        request,
        gasLimit,
        feeQuote
      ))
    ) {
      // Expected value protection.
      if (
        request.profitUsd < MIN_PROFIT_USD ||
        request.profitUsd < bidMeta.gasCostUsd * 2.5
      ) {
        throw new Error(
          `[BASE] SKIP thin margin | ` +
          `Profit=$${request.profitUsd.toFixed(2)} ` +
          `GasCost=$${bidMeta.gasCostUsd.toFixed(3)} ` +
          `Pool=${request.poolKey ?? 'N/A'} ` +
          `Share=${Number(bidMeta.shareBps) / 100}%`
        );
      }

      maxPriorityFeePerGas = bidMeta.priority;
      maxFeePerGas = bidMeta.maxFee;

    } else {
      // Original network fee fallback.
      maxPriorityFeePerGas =
        feeQuote.maxPriorityFeePerGas;

      maxFeePerGas =
        feeQuote.maxFeePerGas;

      if (feeQuote.baseFeePerGas > 0n) {
        if (maxPriorityFeePerGas < PRIORITY_FLOOR) {
          maxPriorityFeePerGas = PRIORITY_FLOOR;
        }

        const congestedMaxFee =
          (feeQuote.baseFeePerGas * 150n) / 100n +
          maxPriorityFeePerGas;

        if (maxFeePerGas < congestedMaxFee) {
          maxFeePerGas = congestedMaxFee;
        }
      }
    }

    // Fee safety.
    if (
      maxPriorityFeePerGas < 0n ||
      maxFeePerGas <= 0n ||
      maxFeePerGas < maxPriorityFeePerGas
    ) {
      throw new Error('[BASE] Invalid EIP-1559 fee parameters');
    }

    if (
      feeQuote.baseFeePerGas > 0n &&
      maxFeePerGas <
        feeQuote.baseFeePerGas + maxPriorityFeePerGas
    ) {
      throw new Error(
        '[BASE] maxFeePerGas below base fee plus priority fee'
      );
    }

    // ----------------------------------------------
    // NONCE FAST PATH
    // ----------------------------------------------

    if (state.nextNonce === null) {
      await initializeNonce(engineId, account);
    }

    if (state.uncertain !== null) {
      await resolveUncertain(engineId);
    }

    if (state.nextNonce === null) {
      throw new Error(`[BASE E${engineId}] Nonce unavailable`);
    }

    const activeNonce = state.nextNonce;

    if (!Number.isSafeInteger(Number(activeNonce))) {
      throw new Error(`[BASE E${engineId}] Nonce exceeds safe integer range`);
    }

    // ----------------------------------------------
    // LOCAL SIGNER WARM-UP CHECK
    // ----------------------------------------------

    if (!signerWarmState[engineId]) {
      await ensureSignerWarm(engineId, account);
    }

    // ----------------------------------------------
    // LOCAL TRANSACTION SIGNING
    // ----------------------------------------------

    const signStarted = performance.now();

    const raw = await account.signTransaction({
      type: 'eip1559',
      chainId: base.id,
      nonce: Number(activeNonce),
      to: ARB_CONTRACT_Address,
      data: request.data,
      value: txValue,
      gas: gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    const signMs = performance.now() - signStarted;

    recordSignerLatency(engineId, signMs);

    // Local transaction hash.
    const hashStarted = performance.now();
    const localHash = keccak256(raw);
    const hashMs = performance.now() - hashStarted;

    const submitStarted = performance.now();

    // ----------------------------------------------
    // SUBMISSION
    // ----------------------------------------------

    try {
      const returnedHash = await submitRawTransaction(raw);

      if (returnedHash.toLowerCase() !== localHash.toLowerCase()) {
        throw new Error(
          `Returned hash mismatch: ${returnedHash}`
        );
      }

      state.nextNonce = activeNonce + 1n;
      state.uncertain = null;

      const rpcMs = performance.now() - submitStarted;
      const totalMs = performance.now() - startedAt;

      console.log(
        `[BASE E${engineId}] SUBMITTED | ` +
        `Route=${BASE_SUBMIT_ROUTE} | ` +
        `Hash=${returnedHash} | ` +
        `Nonce=${activeNonce} | ` +
        `Sign=${signMs.toFixed(3)}ms | ` +
        `Hashing=${hashMs.toFixed(3)}ms | ` +
        `RPC=${rpcMs.toFixed(2)}ms | ` +
        `Total=${totalMs.toFixed(2)}ms | ` +
        `Priority=${formatGwei(maxPriorityFeePerGas)} gwei | ` +
        `MaxFee=${formatGwei(maxFeePerGas)} gwei | ` +
        `Gas=${gasLimit} | ` +
        `Block=${lastBlockNumber ?? 'N/A'} | ` +
        `GasBlock=${feeQuote.blockNumber ?? 'fallback'} | ` +
        `GasAge=${feeQuote.updatedAt ? Date.now() - feeQuote.updatedAt : 'fallback'}ms | ` +
        `Profit=${request.profitUsd != null ? '$' + request.profitUsd.toFixed(2) : 'N/A'} | ` +
        `Pool=${request.poolKey ?? 'N/A'} | ` +
        `Share=${bidMeta ? Number(bidMeta.shareBps) / 100 + '%' : 'network'} | ` +
        `GasCost=${bidMeta ? '$' + bidMeta.gasCostUsd.toFixed(3) : 'N/A'} | ` +
        `GapAge=${request.gapAgeMs ?? 'N/A'}ms`
      );

      return returnedHash;

    } catch (e) {
      if (isAlreadyKnown(e)) {
        state.nextNonce = activeNonce + 1n;
        state.uncertain = null;

        console.log(
          `[BASE E${engineId}] TRANSACTION ALREADY KNOWN: ${localHash}`
        );

        return localHash;
      }

      if (isAmbiguous(e)) {
        state.uncertain = {
          nonce: activeNonce,
          hash: localHash,
          raw
        };

        console.error(
          `[BASE E${engineId}] SUBMISSION UNCERTAIN | ` +
          `Nonce=${activeNonce} | Hash=${localHash} | ${errorMessage(e)}`
        );
      }

      throw e;
    }
  });
}

export async function sendWithTitan(
  request,
  engineId = 1,
  lastBlockNumber,
  cachedGasPrice
) {
  return sendWithBaseSequencer(
    request,
    engineId,
    lastBlockNumber
  );
}

// ======================================================
// 9. PROFIT CONVERSION — BACKGROUND ONLY
// ======================================================

const CONVERT_CHECK_MS = 30000;
const CONVERT_COOLDOWN_MS = 60000;

const CONVERT_TOKENS = [
  {
    symbol: 'USDC',
    address: '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913',
    threshold: 10000000n,
    pool: process.env.CONVERT_USDC_POOL,
    pid: Number(process.env.CONVERT_USDC_PID || 2),
    fee: Number(process.env.CONVERT_USDC_FEE || 500),
    stable: process.env.CONVERT_USDC_STABLE === 'true'
  },
  {
    symbol: 'USDT',
    address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
    threshold: 10000000n,
    pool: process.env.CONVERT_USDT_POOL,
    pid: Number(process.env.CONVERT_USDT_PID || 2),
    fee: Number(process.env.CONVERT_USDT_FEE || 500),
    stable: process.env.CONVERT_USDT_STABLE === 'true'
  },
  {
    symbol: 'WETH',
    address: '0x4200000000000000000000000000000000000006',
    threshold: 33n * 10n ** 14n,
    pool: '0x0000000000000000000000000000000000000000',
    pid: 0,
    fee: 0,
    stable: false
  }
];

const converting = new Set();
const convertLastAttempt = new Map();

let convertChecking = false;

const POOL_READ_ABI = [
  {
    type: 'function',
    name: 'token0',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'address' }]
  },
  {
    type: 'function',
    name: 'slot0',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { type: 'uint160' },
      { type: 'int24' },
      { type: 'uint16' },
      { type: 'uint16' },
      { type: 'uint16' },
      { type: 'uint8' },
      { type: 'bool' }
    ]
  },
  {
    type: 'function',
    name: 'getReserves',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { type: 'uint112' },
      { type: 'uint112' },
      { type: 'uint32' }
    ]
  },
  {
    type: 'function',
    name: 'getAmountOut',
    stateMutability: 'view',
    inputs: [
      { type: 'uint256' },
      { type: 'address' }
    ],
    outputs: [{ type: 'uint256' }]
  }
];

async function estimateConvertMinOut(token, amount) {
  if (token.symbol === 'WETH') return 0n;

  if (!token.pool || !isAddress(token.pool)) {
    throw new Error(
      `[BASE] Missing CONVERT_${token.symbol}_POOL env`
    );
  }

  let estimate;

  if (token.pid === 3) {
    estimate = await httpPublicClient.readContract({
      address: token.pool,
      abi: POOL_READ_ABI,
      functionName: 'getAmountOut',
      args: [amount, token.address]
    });

  } else if ([1, 2, 5, 7].includes(token.pid)) {
    const [token0, slot0] = await Promise.all([
      httpPublicClient.readContract({
        address: token.pool,
        abi: POOL_READ_ABI,
        functionName: 'token0'
      }),

      httpPublicClient.readContract({
        address: token.pool,
        abi: POOL_READ_ABI,
        functionName: 'slot0'
      })
    ]);

    const sqrtPriceX96 = slot0[0];
    const q192 = 1n << 192n;

    estimate =
      token.address.toLowerCase() === token0.toLowerCase()
        ? (amount * sqrtPriceX96 * sqrtPriceX96) / q192
        : (amount * q192) / (sqrtPriceX96 * sqrtPriceX96);

  } else {
    const [token0, reserves] = await Promise.all([
      httpPublicClient.readContract({
        address: token.pool,
        abi: POOL_READ_ABI,
        functionName: 'token0'
      }),

      httpPublicClient.readContract({
        address: token.pool,
        abi: POOL_READ_ABI,
        functionName: 'getReserves'
      })
    ]);

    const tokenInIs0 =
      token.address.toLowerCase() === token0.toLowerCase();

    const reserveIn = tokenInIs0 ? reserves[0] : reserves[1];
    const reserveOut = tokenInIs0 ? reserves[1] : reserves[0];

    if (reserveIn <= 0n) {
      throw new Error(`[BASE] Invalid conversion reserves ${token.symbol}`);
    }

    const feePpm = BigInt(token.fee || 3000);

    const amountInWithFee =
      amount * (1000000n - feePpm);

    estimate =
      (amountInWithFee * reserveOut) /
      (reserveIn * 1000000n + amountInWithFee);
  }

  if (estimate <= 0n) {
    throw new Error(`[BASE] Convert estimate zero ${token.symbol}`);
  }

  return (estimate * 9950n) / 10000n;
}

async function convertEngineProfit(engineId, token, amount) {
  const key = `${engineId}-${token.symbol}`;

  if (converting.has(key)) return;

  if (
    Date.now() - (convertLastAttempt.get(key) || 0) <
    CONVERT_COOLDOWN_MS
  ) {
    return;
  }

  converting.add(key);
  convertLastAttempt.set(key, Date.now());

  try {
    const minOut = await estimateConvertMinOut(token, amount);

    const data = encodeFunctionData({
      abi: ARB_ABI,
      functionName: 'convertProfitToEth',
      args: [
        token.address,
        token.pool,
        token.pid,
        token.fee,
        token.stable,
        minOut
      ]
    });

    const hash = await sendWithBaseSequencer(
      {
        to: ARB_CONTRACT_Address,
        data,
        gas: 250000n
      },
      engineId
    );

    console.log(
      `[BASE E${engineId}] PROFIT CONVERT SUBMITTED | ` +
      `Token=${token.symbol} | Amount=${amount} | ` +
      `MinOut=${minOut} | Hash=${hash}`
    );

    const receipt =
      await httpPublicClient.waitForTransactionReceipt({
        hash,
        timeout: 30000
      });

    console.log(
      `[BASE E${engineId}] PROFIT CONVERT ` +
      `${receipt.status === 'success' ? 'CONFIRMED' : 'FAILED'} | ` +
      `Token=${token.symbol} | Hash=${hash} | ` +
      `GasUsed=${receipt.gasUsed}`
    );

  } catch (e) {
    console.error(
      `[BASE E${engineId}] PROFIT CONVERT ERROR | ` +
      `Token=${token.symbol} | ${errorMessage(e)}`
    );

  } finally {
    converting.delete(key);
  }
}

export async function checkProfitConversion() {
  if (convertChecking) return;

  convertChecking = true;

  try {
    for (const engineId of [1, 2]) {
      const signer = getEngineAccount(engineId).address;

      const amounts = await Promise.all(
        CONVERT_TOKENS.map(token =>
          httpPublicClient.readContract({
            address: ARB_CONTRACT_Address,
            abi: ARB_ABI,
            functionName: 'engineProfit',
            args: [signer, token.address]
          }).catch(() => 0n)
        )
      );

      for (let i = 0; i < CONVERT_TOKENS.length; i++) {
        const token = CONVERT_TOKENS[i];
        const amount = amounts[i];

        if (amount >= token.threshold) {
          void convertEngineProfit(engineId, token, amount);
        }
      }
    }
  } finally {
    convertChecking = false;
  }
}

const convertTimer = setInterval(
  () => void checkProfitConversion(),
  CONVERT_CHECK_MS
);

convertTimer.unref?.();

// ======================================================
// 10. SHUTDOWN
// ======================================================

export async function closeBaseHttpPools() {
  clearInterval(gasTimer);
  clearInterval(sequencerWarmTimer);
  clearInterval(convertTimer);

  await Promise.allSettled([
    alchemyPool.close(),
    sequencerPool.close()
  ]);

  console.log('[BASE] HTTP connection pools closed');
}

// ======================================================
// 11. STARTUP INFORMATION
// ======================================================

console.log('========================================');

console.log(
  '[BASE] TRANSACTION CLIENT ONLINE | Chain',
  base.id,
  '| Target block interval 200ms'
);

console.log('[BASE] Arbitrage Contract:', ARB_CONTRACT_Address);
console.log('[BASE] Engine1:', account1.address);
console.log('[BASE] Engine2:', account2.address);

console.log(
  '[BASE] Submission:',
  BASE_SUBMIT_ROUTE,
  '| Sequencer:',
  BASE_SEQUENCER_HTTP
);

console.log('[BASE] Sequencer Keep-Warm: 2 connections, every 15s');
console.log('[BASE] Reads: Alchemy HTTP | Events: Alchemy WSS');

console.log('[BASE] Local Signer Warm-Up: 20 iterations per engine');
console.log('[BASE] Signer Metrics: P50 / P95 / P99 / Average');

console.log('[BASE] Gas Cache: 200ms background refresh');

console.log(
  '[BASE] Dynamic Bid: profit 15%/20% x competition x gap age'
);

console.log(
  '[BASE] Dynamic Bid Cap: 1.5 gwei | Share cap: 30%'
);

console.log(
  '[BASE] EV Guard: min profit $0.60, profit >= gasCost x2.5'
);

console.log(
  '[BASE] Profit Conversion: $10 threshold, background 30s'
);

console.log('[BASE] Contract Validation: LOCAL ABI ONLY');
console.log('========================================');
