// ============================================================
// arbiterBase.js
// BASE - WETH / USDC / USDT - ENGINE 1 + ENGINE 2
// Pending opp stored once by pendingId.
// Another opp get separate pendingId, no overwrite.
// Missed target block: resend same pending opp, no copy/replace.
// Success: delete pending opp.
// Profit low: delete pending opp.
// Reverted: delete pending opp.
// Unknown: delete pending opp.
// Unresolved: delete pending opp.
// Final missed retry: delete pending opp.
// Retry: MISSED_BLOCK only, maximum 2 retries.
// PoolKey is per leg: route[0].poolKey, route[1].poolKey.
// poolKeys[] contains every leg poolKey.
// bidPoolKey is strongest leg poolKey for client bidding.
// AMEND #6: profit filter now covers Aave premium + contract minProfit + buffer.
// AMEND #7: defensive logs on unknown pending and missing identity.
// AMEND #8: builder failure emits synthetic FINAL_LOG for observability.
// AMEND #9 (FIX-1): adaptOpp requires fee/stable/amountOutMin per hop — no
//          silent defaults. Missing routing params throw instead of sending
//          a wrong or unprotected tx to the sequencer.
// AMEND #10 (FIX-2): unknown borrow asset in profit filter returns false
//          instead of flat $1 fallback; adapt rejection logs pool list.
// AMEND #11 (FIX-3): trackGap seeds firstSeenAt from opp.timestamp so first
//          alert shows real gap age, not 0ms.
// AMEND #12 (bonus): poolKey prefers engine-supplied hop.poolKey if present.
// ============================================================

import {
  parseUnits, isAddress, createPublicClient, http
} from 'viem';

import { base } from 'viem/chains';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import {
  arbitrageEngineEvents as engine1
} from './arbitrageEngineBase1.js';

import {
  arbitrageEngineEvents as engine2
} from './arbitrageEngineBase2.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

// ============================================================
// 1. NETWORK / BUILDER SELECTION
// ============================================================

export const ACTIVE_BUILDER = (
  process.env.ACTIVE_BUILDER || 'FORK'
).trim().toUpperCase();

if (!['FORK', 'MAINNET'].includes(ACTIVE_BUILDER)) {
  throw new Error('[BASE ARBITER] ACTIVE_BUILDER must be FORK or MAINNET');
}

export const IS_FORK = ACTIVE_BUILDER === 'FORK';
export const NETWORK = IS_FORK ? 'BASE FORK' : 'BASE MAINNET 8453';
export const CHAIN_ID = IS_FORK ? 31337 : 8453;

const selectedBuilderModule = IS_FORK
  ? await import('./buildSwapTxBaseFork.js')
  : await import('./buildSwapTxBase.js');

export const buildSwap = IS_FORK
  ? selectedBuilderModule.buildSwapTxBaseFork
  : selectedBuilderModule.buildSwapTxBase;

if (typeof buildSwap !== 'function') {
  throw new Error(
    `[BASE ARBITER] Selected ${ACTIVE_BUILDER} builder is not a function`
  );
}

console.log('========================================');
console.log('[BASE ARBITER] NETWORK SELECTION');
console.log('Active Builder:', ACTIVE_BUILDER);
console.log('Network:', NETWORK);
console.log('Expected Chain ID:', CHAIN_ID);
console.log(
  'Selected Builder:',
  IS_FORK ? 'buildSwapTxBaseFork.js' : 'buildSwapTxBase.js'
);
console.log('========================================');

// ============================================================
// 2. ETH PRICE RPC
// ============================================================

const ALCHEMY_KEY = process.env.ALCHEMY_KEY?.trim();

const PRICE_RPC_URL = IS_FORK
  ? process.env.BASE_FORK_RPC_URL?.trim()
  : ALCHEMY_KEY
    ? `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`
    : null;

if (!PRICE_RPC_URL) {
  throw new Error(
    IS_FORK
      ? '[BASE ARBITER] Missing BASE_FORK_RPC_URL'
      : '[BASE ARBITER] Missing ALCHEMY_KEY'
  );
}

const PRICE_CHAIN = IS_FORK
  ? { ...base, id: 31337, name: 'Base Fork' }
  : base;

const priceClient = createPublicClient({
  chain: PRICE_CHAIN,
  transport: http(PRICE_RPC_URL, {
    batch: false, retryCount: 0, timeout: 2500
  })
});

let priceNetworkVerified = false;
let priceNetworkVerificationPromise = null;

export async function verifyArbiterPriceNetwork() {
  if (priceNetworkVerified) return true;
  if (priceNetworkVerificationPromise) {
    return priceNetworkVerificationPromise;
  }

  priceNetworkVerificationPromise = (async () => {
    console.log('[BASE ARBITER] Verifying ETH price RPC...');

    const actualChainId = await priceClient.getChainId();
    console.log('[BASE ARBITER] Price RPC Chain ID:', actualChainId);

    if (actualChainId !== CHAIN_ID) {
      throw new Error(
        `[BASE ARBITER] PRICE RPC NETWORK MISMATCH. ` +
        `Selected ${ACTIVE_BUILDER}, expected ${CHAIN_ID}, ` +
        `received ${actualChainId}.`
      );
    }

    priceNetworkVerified = true;
    console.log('[BASE ARBITER] ETH price RPC verification PASSED');
    return true;
  })();

  try {
    return await priceNetworkVerificationPromise;
  } catch (error) {
    priceNetworkVerified = false;
    priceNetworkVerificationPromise = null;
    throw error;
  }
}

// ============================================================
// 3. TOKENS
// ============================================================

const WETH_Address = IS_FORK
  ? process.env.WETH_BASE_FORK || process.env.WETH_Base ||
    '0x4200000000000000000000000000000000000006'
  : process.env.WETH_Base ||
    '0x4200000000000000000000000000000000000006';

const USDC_Address = IS_FORK
  ? process.env.USDC_BASE_FORK || process.env.USDC_Base ||
    '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913'
  : process.env.USDC_Base ||
    '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913';

const USDT_Address = IS_FORK
  ? process.env.USDT_BASE_FORK || process.env.USDT_Base ||
    '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2'
  : process.env.USDT_Base ||
    '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';

for (const [symbol, address] of Object.entries({
  WETH: WETH_Address, USDC: USDC_Address, USDT: USDT_Address
})) {
  if (!isAddress(address)) {
    throw new Error(`[BASE ARBITER] Invalid ${symbol} address: ${address}`);
  }
}

const TOKEN_DECIMALS = {
  [WETH_Address.toLowerCase()]: 18,
  [USDC_Address.toLowerCase()]: 6,
  [USDT_Address.toLowerCase()]: 6
};

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// ============================================================
// 4. ETH PRICE CACHE
// ============================================================

const ETH_USD_FEED = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';

const ETH_USD_ABI = [{
  type: 'function',
  name: 'latestRoundData',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'roundId', type: 'uint80' },
    { name: 'answer', type: 'int256' },
    { name: 'startedAt', type: 'uint256' },
    { name: 'updatedAt', type: 'uint256' },
    { name: 'answeredInRound', type: 'uint80' }
  ]
}];

let cachedEthPriceUsd = null;
let ethPriceUpdatedAt = 0;
let ethPriceRefreshing = false;

async function refreshEthPrice() {
  if (!priceNetworkVerified || ethPriceRefreshing) return;
  ethPriceRefreshing = true;

  try {
    const round = await priceClient.readContract({
      address: ETH_USD_FEED,
      abi: ETH_USD_ABI,
      functionName: 'latestRoundData'
    });

    if (round[1] > 0n) {
      const price = Number(round[1]) / 1e8;

      if (Number.isFinite(price) && price > 0) {
        const firstCatch = cachedEthPriceUsd == null;
        cachedEthPriceUsd = price;
        ethPriceUpdatedAt = Date.now();

        if (firstCatch) {
          console.log(`[BASE ARBITER] ETH price caught: $${price.toFixed(2)}`);
        }
      }
    }
  } catch (error) {
    console.warn(
      '[BASE ARBITER] ETH price refresh failed:',
      error?.shortMessage || error?.message
    );
  } finally {
    ethPriceRefreshing = false;
  }
}

const ethPriceTimer = setInterval(() => void refreshEthPrice(), 5000);
ethPriceTimer.unref?.();

export const getCachedEthPriceUsd = () => cachedEthPriceUsd;

export function getEthPriceCacheStatus() {
  return {
    price: cachedEthPriceUsd,
    updatedAt: ethPriceUpdatedAt,
    ageMs: ethPriceUpdatedAt ? Date.now() - ethPriceUpdatedAt : null,
    verified: priceNetworkVerified
  };
}

// ============================================================
// 5. POOL REGISTRY - POOLKEY PER LEG
// ============================================================

const POOL_KEY_BY_ADDRESS_RAW = {
  '0x6c561b446416e1a00e8e93e221854d6ea4171372': 'WETH/USDC-major',
  '0x4a7af46bc8abc00048c6c7920a1488daf568366c': 'WETH/USDC-major',
  '0xd0b53d9277642d899df5c87a3966a349a798f224': 'WETH/USDC-major',
  '0x72ab388e2e2f6facef59e3c3fa2c4e29011c2d38': 'WETH/USDC-major',
  '0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59': 'WETH/USDC-major',
  '0x88a43bbdf9d098eec7bceda4e2494615dfd9bb9c': 'WETH/USDC-major',
  '0x3fe04a59ebd38cf06080a6f60a98d124eb59392a': 'WETH/USDC-minor',
  '0xcdac0d6c6c59727a65f871236188350531885c43': 'WETH/USDC-minor',
  '0xb4cb800910b228ed3d0834cf79d697127bbb00e5': 'WETH/USDC-minor',
  '0x0b1c2dcbbfa744ebd3fc17ff1a96a1e1eb4b2d69': 'WETH/USDC-minor',
  '0x42609aa1e58c5dd7e5a012dc74118ffff975f0eac': 'cbBTC/USDC-major',
  '0xfbb6eed8e7aa03b138556eedaf5d271a5e1e43ef': 'cbBTC/USDC-major',
  '0xec558e484cc9f2210714e345298fdc53b253c27d': 'cbBTC/USDC-major',
  '0xb94b22332abf5f89877a14cc88f2abc48c34b3df': 'cbBTC/USDC-minor',
  '0x26e263efdc91f0d3279e2ec2bd58a7ca5c2fce62': 'cbBTC/USDC-minor',
  '0x7aea2e8a3843516afa07293a10ac8e49906dabd1': 'cbBTC/WETH-major',
  '0x8c7080564b5a792a33ef2fd473fba6364d5495e5': 'cbBTC/WETH-major',
  '0xec3c3755b9ded4a2960ef50c9b48c1694ce274c2': 'cbBTC/WETH-major',
  '0xc211e1f853a898bd1302385ccde55f33a8c4b3f3': 'cbBTC/WETH-major',
  '0xd974d59e30054cf1abedef0c9947b0d8baf90029': 'cbBTC/WETH-minor',
  '0x7c7420dd105e2779316423ba3e973f434315efa9': 'cbBTC/WETH-minor',
  '0xc85d5cb72d1aad6f152a8decad228ae4a59ac9b3': 'AERO/WETH-major',
  '0xd0acf293547457fb4fE9eE32ca93e89497626816': 'AERO/USDC-major',
  '0x422df9aa896e883c9cdcbad309c0785b7364a1cf': 'AERO/USDC-minor',
  '0x01784ef301d79e4b2df3a21ad9a536d4cf09a5ce': 'VVV/WETH-major',
  '0x67a11022b7b6ed66f81233f6c8ed6e48f7826530': 'VVV/WETH-major',
  '0x1d2bdb7117a5a7d7fe4c1d95681a92e4df13bb69': 'VVV/WETH-major',
  '0x7ec6c9d993d9832aa654593f2dbc21303650bc6c': 'VVV/WETH-minor',
  '0xba3f945812a83471d709bce9c3ca699a19fb46f7': 'BRETT/WETH-minor',
  '0x4e829f8a5213c42535ab84aa40bd4adcce9cba02': 'BRETT/WETH-minor',
  '0x9c087eb773291e50cf6c6a90ef0f4500e349b903': 'VIRTUAL/WETH-minor',
  '0xe31c372a7af875b3b5e0f3713b17ef51556da667': 'VIRTUAL/WETH-minor',
  '0xc200f21efe67c7f41b81a854c26f9cda80593065': 'VIRTUAL/WETH-minor',
  '0x1d4dab3f27c7f656b6323c1d6ef713b48a8f72f1': 'VIRTUAL/WETH-minor',
  '0x7cb770d0513c30e0cb45e4899e4a2cbeed6f9830': 'VIRTUAL/USDC-minor'
};

const POOL_KEY_BY_ADDRESS = Object.fromEntries(
  Object.entries(POOL_KEY_BY_ADDRESS_RAW)
    .filter(([addr]) => isAddress(addr))
    .map(([addr, key]) => [addr.toLowerCase(), key])
);

const REGISTRY_FILLED = Object.keys(POOL_KEY_BY_ADDRESS).length;
const REGISTRY_TOTAL = Object.keys(POOL_KEY_BY_ADDRESS_RAW).length;

// FIX-2 note: any poolKey added to POOL_KEY_BY_ADDRESS_RAW should also be
// added here, otherwise deriveBidPoolKey defaults to 10000 which beats
// -minor pools (7000). Keep these in sync.
const POOL_COMPETITION = {
  'WETH/USDC-major': 13000, 'WETH/USDC-minor': 7000,
  'cbBTC/USDC-major': 11000, 'cbBTC/USDC-minor': 7000,
  'cbBTC/WETH-major': 11000, 'cbBTC/WETH-minor': 7000,
  'AERO/WETH-major': 8000, 'AERO/WETH-minor': 6000,
  'AERO/USDC-major': 8000, 'AERO/USDC-minor': 6000,
  'VVV/WETH-major': 7000, 'VVV/WETH-minor': 5000,
  'BRETT/WETH-major': 7000, 'BRETT/WETH-minor': 5000,
  'VIRTUAL/WETH-major': 7000, 'VIRTUAL/WETH-minor': 5000,
  'VIRTUAL/USDC-major': 7000, 'VIRTUAL/USDC-minor': 5000
};

const poolKeyForLeg = pool =>
  POOL_KEY_BY_ADDRESS[String(pool).toLowerCase()] ?? null;

function deriveBidPoolKey(route) {
  let bidPoolKey = null;
  let bestFactor = -Infinity;

  for (const hop of route) {
    const key = hop.poolKey ?? poolKeyForLeg(hop.pool);
    if (!key) continue;

    const factor = POOL_COMPETITION[key] ?? 10000;
    if (factor > bestFactor) {
      bestFactor = factor;
      bidPoolKey = key;
    }
  }

  return bidPoolKey;
}

// ============================================================
// 6. GAP AGE
// ============================================================

const gapFirstSeen = new Map();
const GAP_TTL_MS = 10000;

// FIX-3: seed firstSeenAt from opp.timestamp so first alert shows real gap age
function trackGap(opp, route, engineId) {
  const now = Date.now();
  const signature =
    route.map(r => String(r.pool).toLowerCase()).join('|') +
    '|' +
    String(opp.borrowAsset ?? opp.borrowToken ?? opp.direction ?? '')
      .toLowerCase();

  // Use the opp's own timestamp when valid, clamped to now.
  const rawTs = Number(opp.timestamp);
  const seedTime = Number.isFinite(rawTs) && rawTs > 0
    ? Math.min(rawTs, now)
    : now;

  let entry = gapFirstSeen.get(signature);

  if (!entry || now - entry.firstSeenAt > GAP_TTL_MS) {
    entry = { firstSeenAt: seedTime, engines: new Set() };
    gapFirstSeen.set(signature, entry);
  }

  if (engineId != null) entry.engines.add(engineId);

  if (gapFirstSeen.size > 500) {
    for (const [key, value] of gapFirstSeen) {
      if (now - value.firstSeenAt > GAP_TTL_MS) {
        gapFirstSeen.delete(key);
      }
    }
  }

  return {
    gapAgeMs: Math.max(0, now - entry.firstSeenAt),
    firstSeenAt: entry.firstSeenAt,
    bothEngines: entry.engines.size > 1,
    signature
  };
}

// ============================================================
// 7. PROFIT HELPERS
// ============================================================

function decimalToUnits(value, decimals, label) {
  if (value == null || value === '') throw new Error(`Missing ${label}`);

  try {
    return parseUnits(String(value), decimals).toString();
  } catch {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

function usdProfitToWethWei(profitUsd, ethPriceUsd) {
  if (!Number.isFinite(profitUsd) || profitUsd < 0) {
    throw new Error('[BASE ARBITER] Invalid USD profit for WETH');
  }
  if (!Number.isFinite(ethPriceUsd) || ethPriceUsd <= 0) {
    throw new Error('[BASE ARBITER] ETH price unavailable');
  }

  return (
    (BigInt(Math.round(profitUsd * 1e6)) * 10n ** 18n) /
    BigInt(Math.round(ethPriceUsd * 1e6))
  ).toString();
}

// AMEND #6: effective minimum profit floor for a borrow size.
const CONTRACT_MIN_PROFIT_USD = 0.60;
const FLASH_LOAN_PREMIUM_BPS = 5n;         // Aave V3 on Base = 5 bps
const PROFIT_FILTER_BUFFER_USD = 0.50;     // quote-vs-execution drift + builder minOut haircut

function effectiveMinProfitUsd(borrowLower, borrowAmountWei) {
  const decimals = TOKEN_DECIMALS[borrowLower] ?? 18;
  const borrowTokens = Number(borrowAmountWei) / 10 ** decimals;

  let borrowUsd;
  if (borrowLower === WETH_Address.toLowerCase()) {
    if (!Number.isFinite(cachedEthPriceUsd) || cachedEthPriceUsd <= 0) {
      return CONTRACT_MIN_PROFIT_USD + PROFIT_FILTER_BUFFER_USD + 2.0;
    }
    borrowUsd = borrowTokens * cachedEthPriceUsd;
  } else {
    borrowUsd = borrowTokens; // USDC/USDT ≈ $1
  }

  const premiumUsd =
    (borrowUsd * Number(FLASH_LOAN_PREMIUM_BPS)) / 10_000;

  return premiumUsd + CONTRACT_MIN_PROFIT_USD + PROFIT_FILTER_BUFFER_USD;
}

// ============================================================
// 8. ADAPTER
// ============================================================

// FIX-1: validate fee / stable / amountOutMin per hop — no silent defaults.
const UNIV3_FEE_TIERS = new Set([100, 500, 3000, 10000]);

function validateAndReadHopParams(r, index) {
  const protocolId = Number(r.protocolId);

  // fee: UniV3 requires a valid tier; Aerodrome V2/other accepts 0
  let fee;
  if (protocolId === 2) {
    if (r.fee == null) {
      throw new Error(
        `UniV3 hop ${index} (pool=${r.pool}) missing fee tier ` +
        `(expected one of 100/500/3000/10000)`
      );
    }
    const parsedFee = Number(r.fee);
    if (!UNIV3_FEE_TIERS.has(parsedFee)) {
      throw new Error(
        `UniV3 hop ${index} (pool=${r.pool}) invalid fee tier: ${r.fee}`
      );
    }
    fee = parsedFee;
  } else {
    fee = r.fee != null ? Number(r.fee) : 0;
    if (!Number.isInteger(fee) || fee < 0 || fee > 1_000_000) {
      throw new Error(`hop ${index} (pool=${r.pool}) invalid fee: ${r.fee}`);
    }
  }

  // stable: Aerodrome V2 (protocolId 3) requires an explicit bool
  let stable;
  if (protocolId === 3) {
    if (r.stable == null) {
      throw new Error(
        `Aerodrome V2 hop ${index} (pool=${r.pool}) missing stable flag ` +
        `(true=stable pool, false=volatile pool)`
      );
    }
    stable = Boolean(r.stable);
  } else {
    stable = Boolean(r.stable ?? false);
  }

  // amountOutMin: mandatory, must be positive integer string
  const rawMinOut = r.minOut ?? r.amountOutMin;
  if (rawMinOut == null || rawMinOut === '' ||
      rawMinOut === '0' || rawMinOut === 0) {
    throw new Error(
      `hop ${index} (pool=${r.pool}) has no amountOutMin — ` +
      `refusing to send tx with zero slippage protection`
    );
  }
  const minOutStr = String(rawMinOut);
  if (!/^\d+$/.test(minOutStr) || BigInt(minOutStr) <= 0n) {
    throw new Error(
      `hop ${index} (pool=${r.pool}) invalid amountOutMin: ${rawMinOut}`
    );
  }

  return { fee, stable, amountOutMin: minOutStr };
}

export function adaptOpp(opp, engineId) {
  if (!opp || typeof opp !== 'object') {
    throw new Error('Invalid opportunity object');
  }
  if (!Array.isArray(opp.route) || !opp.route.length) {
    throw new Error('Invalid or empty opportunity route');
  }

  const borrowToken = String(
    opp.borrowAsset ?? opp.borrowToken ?? opp.direction ?? ''
  ).trim();

  if (!isAddress(borrowToken)) {
    throw new Error(`Invalid borrow token: ${borrowToken}`);
  }
  if (borrowToken.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Zero address cannot be borrow token');
  }

  const lower = borrowToken.toLowerCase();
  if (TOKEN_DECIMALS[lower] == null) {
    throw new Error(`Unsupported Base borrow token: ${borrowToken}`);
  }

  const profitUsdcValue = opp.profitUSDC ?? opp.profitUsdc ?? null;
  if (profitUsdcValue == null) throw new Error('Missing profitUSDC');

  const profitUsd = Number(profitUsdcValue);
  if (!Number.isFinite(profitUsd) || profitUsd < 0) {
    throw new Error('Invalid profitUSDC value');
  }

  const profitWei = lower === WETH_Address.toLowerCase()
    ? usdProfitToWethWei(profitUsd, cachedEthPriceUsd)
    : decimalToUnits(profitUsdcValue, TOKEN_DECIMALS[lower], 'profitUSDC');

  const inputAmount = opp.inputAmount ?? opp.borrowAmount;
  if (inputAmount == null || inputAmount === '') {
    throw new Error('Missing inputAmount/borrowAmount');
  }

  let normalizedInputAmount;
  try {
    normalizedInputAmount = BigInt(inputAmount).toString();
  } catch {
    throw new Error(`Invalid inputAmount: ${inputAmount}`);
  }

  if (BigInt(normalizedInputAmount) <= 0n) {
    throw new Error('Invalid non-positive inputAmount');
  }

  const route = opp.route.map((r, index) => {
    if (!r || typeof r !== 'object') {
      throw new Error(`Invalid route entry at index ${index}`);
    }
    if (!isAddress(String(r.pool))) {
      throw new Error(`Invalid pool address at route ${index}`);
    }
    if (!isAddress(String(r.tokenIn))) {
      throw new Error(`Invalid tokenIn at route ${index}`);
    }
    if (!isAddress(String(r.tokenOut))) {
      throw new Error(`Invalid tokenOut at route ${index}`);
    }
    if (r.protocolId == null) {
      throw new Error(`Missing protocolId at route ${index}`);
    }

    const protocolId = Number(r.protocolId);
    if (!Number.isInteger(protocolId) ||
        protocolId < 0 || protocolId > 255) {
      throw new Error(`Invalid uint8 protocolId at route ${index}`);
    }

    // FIX-1: throws on missing/invalid fee, stable, or amountOutMin
    const { fee, stable, amountOutMin } =
      validateAndReadHopParams(r, index);

    // AMEND #12: prefer engine-supplied poolKey if present, else registry lookup
    const poolKey = r.poolKey ?? poolKeyForLeg(r.pool);

    return {
      dex: r.dex || 'Unknown',
      protocolId,
      router: r.router ?? null,
      pool: String(r.pool),
      poolKey,
      token0: r.token0 ?? null,
      token1: r.token1 ?? null,
      tokenIn: String(r.tokenIn),
      tokenOut: String(r.tokenOut),
      direct: r.zeroToOne ?? false,
      zeroToOne: r.zeroToOne ?? false,
      fee,
      stable,
      amountOutMin,
      minOut: amountOutMin
    };
  });

  const poolKeys = route.map(hop => hop.poolKey);
  const bidPoolKey = deriveBidPoolKey(route);

  const { gapAgeMs, firstSeenAt, bothEngines, signature } =
    trackGap(opp, route, engineId);

  return {
    borrowToken,
    inputAmount: normalizedInputAmount,
    profitWei,
    profitUsdc: profitUsdcValue,
    profitUSDC: profitUsdcValue,
    type: opp.type,
    block: opp.block,
    timestamp: opp.timestamp,
    route,
    poolKeys,
    bidPoolKey,
    poolKey: bidPoolKey,
    pair: bidPoolKey,
    isMajorPool: poolKeys.some(key => key?.endsWith('-major'))
      ? true
      : poolKeys.some(key => key?.endsWith('-minor'))
        ? false
        : null,
    signature,
    pendingId: null,
    retryCount: 0,
    profitUsd,
    ethPriceUsd: cachedEthPriceUsd,
    ethPriceAgeMs: ethPriceUpdatedAt
      ? Date.now() - ethPriceUpdatedAt
      : null,
    gapAgeMs,
    firstSeenAt,
    bothEngines
  };
}

// ============================================================
// 9. PROFIT FILTER
// AMEND #6: raise floor to cover Aave premium + contract minProfit + buffer.
// FIX-2: unknown borrow asset returns false instead of flat $1 fallback.
// ============================================================

function passesProfitFilter(raw) {
  const reported = raw?.profitUSDC ?? raw?.profitUsdc;
  if (reported == null) return true;

  const profit = Number(reported);
  if (!Number.isFinite(profit)) {
    throw new Error('Invalid reported USDC profit');
  }

  const borrowAsset = String(
    raw?.borrowAsset ?? raw?.borrowToken ?? raw?.direction ?? ''
  ).toLowerCase();
  if (TOKEN_DECIMALS[borrowAsset] == null) {
    // FIX-2: no flat-$1 fallback — adaptOpp will reject anyway.
    console.warn(
      `[BASE ARBITER] Unknown borrow asset in profit filter: ` +
      `${borrowAsset || '(empty)'}`
    );
    return false;
  }

  const rawInput = raw?.inputAmount ?? raw?.borrowAmount ?? '0';
  let borrowAmountWei;
  try {
    borrowAmountWei = BigInt(rawInput);
  } catch {
    return false;
  }

  const minUsd = effectiveMinProfitUsd(borrowAsset, borrowAmountWei);
  return profit >= minUsd;
}

// ============================================================
// 10. PENDING OPP MAP
// ============================================================

const pendingRetryOpps = new Map();
let nextPendingId = 1;

const pendingKey = (engineId, pendingId) =>
  `${engineId}:${pendingId}`;

function storePendingOpp(opp, engineId) {
  opp.pendingId = nextPendingId++;

  const key = pendingKey(engineId, opp.pendingId);
  const entry = {
    opp,
    engineId,
    storedAt: Date.now()
  };

  pendingRetryOpps.set(key, entry);
  return entry;
}

function deletePendingOpp(engineId, pendingId) {
  if (pendingId == null) return;
  pendingRetryOpps.delete(pendingKey(engineId, pendingId));
}

const FINAL_STATUSES = new Set([
  'SUCCESS',
  'PROFIT_LOW',
  'REVERTED',
  'UNKNOWN',
  'UNRESOLVED',
  'MISSED_BLOCK'
]);

export function consumeFinalLog(log) {
  if (!log || log.type !== 'FINAL_LOG') return;
  if (!FINAL_STATUSES.has(log.status)) {
    console.warn(
      `[BASE ARBITER E${log.engineId}] IGNORE FINAL_LOG UNKNOWN STATUS | ` +
      `status=${log.status} | pendingId=${log.pendingId} | tx=${log.txHash}`
    );
    return;
  }

  if (log.engineId == null || log.pendingId == null) {
    console.warn(
      `[BASE ARBITER] FINAL_LOG MISSING IDENTITY | ` +
      `engineId=${log.engineId} | pendingId=${log.pendingId} | ` +
      `status=${log.status} | tx=${log.txHash}`
    );
    return;
  }

  deletePendingOpp(log.engineId, log.pendingId);

  console.log(
    `[BASE ARBITER E${log.engineId}] DELETE PENDING ${log.status} | ` +
    `pendingId=${log.pendingId} | retry=${log.retryCount}/2 | tx=${log.txHash}`
  );
}

export function consumeRetryLog(log) {
  if (!log || log.type !== 'RETRY_LOG') return;
  if (log.reason !== 'MISSED_BLOCK') return;

  if (log.engineId == null || log.pendingId == null) {
    console.warn(
      `[BASE ARBITER] RETRY_LOG MISSING IDENTITY | ` +
      `engineId=${log.engineId} | pendingId=${log.pendingId} | ` +
      `tx=${log.txHash}`
    );
    return;
  }

  console.log(
    `[BASE ARBITER E${log.engineId}] CONSUME ${log.reason} | ` +
    `pendingId=${log.pendingId} | block=${log.block} | ` +
    `retry=${log.retryCount}/2 | tx=${log.txHash}`
  );

  const key = pendingKey(log.engineId, log.pendingId);
  const pending = pendingRetryOpps.get(key);

  if (!pending) {
    console.warn(
      `[BASE ARBITER E${log.engineId}] RETRY UNKNOWN PENDING | ` +
      `pendingId=${log.pendingId} | tx=${log.txHash}`
    );
    return;
  }

  const pendingOpp = pending.opp;

  if (log.retryCount >= 2) {
    deletePendingOpp(log.engineId, log.pendingId);
    return;
  }

  pendingOpp.retryCount = log.retryCount + 1;

  const latestBlock =
    log.receiptBlock ??
    log.headBlock ??
    log.block ??
    pendingOpp.block;

  console.log(
    `[BASE ARBITER E${log.engineId}] RESEND PENDING ${log.reason} | ` +
    `pendingId=${pendingOpp.pendingId} | ` +
    `retry=${pendingOpp.retryCount}/2 | block=${latestBlock}`
  );

  buildSwap(
    pendingOpp,
    log.engineId,
    latestBlock,
    undefined,
    consumeRetryLog,
    consumeFinalLog
  ).catch(error => {
    deletePendingOpp(log.engineId, pendingOpp.pendingId);
    console.error(
      `[BASE E${log.engineId} RETRY] ` +
      `${error?.shortMessage || error?.message}`
    );
    consumeFinalLog({
      type: 'FINAL_LOG',
      status: 'REVERTED',
      engineId: log.engineId,
      pendingId: pendingOpp.pendingId,
      txHash: null,
      retryCount: pendingOpp.retryCount ?? 0,
      receipt: null
    });
  });
}

// ============================================================
// 11. TRADE HANDLER
// ============================================================

// FIX-2: on adapt rejection, log the opp's route pools + field hints so
// detector bugs are traceable from arbiter logs alone.
function describeReject(raw, error) {
  const pools = Array.isArray(raw?.route)
    ? raw.route.map(r => r?.pool ?? '?').join('|')
    : '(no route)';
  const fieldHints = [
    raw?.borrowToken ? 'borrowToken'
      : raw?.borrowAsset ? 'borrowAsset' : 'no-borrow',
    raw?.profitWei != null ? 'profitWei'
      : raw?.profitUSDC != null ? 'profitUSDC' : 'no-profit'
  ].join(',');
  return `pools=${pools} fields=${fieldHints} err=${error?.message}`;
}

export function handleBaseTrade(raw, engineId) {
  try {
    if (!passesProfitFilter(raw)) return;

    const opp = adaptOpp(raw, engineId);
    storePendingOpp(opp, engineId);

    buildSwap(
      opp,
      engineId,
      raw.block,
      undefined,
      consumeRetryLog,
      consumeFinalLog
    ).catch(error => {
      deletePendingOpp(engineId, opp.pendingId);
      console.error(
        `[BASE E${engineId}] ` +
        `${error?.shortMessage || error?.message}`
      );
      consumeFinalLog({
        type: 'FINAL_LOG',
        status: 'REVERTED',
        engineId,
        pendingId: opp.pendingId,
        txHash: null,
        retryCount: opp.retryCount ?? 0,
        receipt: null
      });
    });

  } catch (error) {
    // FIX-2: enriched reject log — pools + which fields were present
    console.error(
      `[BASE E${engineId} ADAPT] ${describeReject(raw, error)}`
    );
  }
}

// ============================================================
// 12. STARTUP
// ============================================================

function engine1TradeHandler(raw) {
  handleBaseTrade(raw, 1);
}

function engine2TradeHandler(raw) {
  handleBaseTrade(raw, 2);
}

let arbiterStarted = false;
let arbiterStartingPromise = null;

export async function startArbiterBase() {
  if (arbiterStarted) return true;
  if (arbiterStartingPromise) return arbiterStartingPromise;

  arbiterStartingPromise = (async () => {
    await verifyArbiterPriceNetwork();
    await refreshEthPrice();

    engine1.on('executeTrade', engine1TradeHandler);
    engine2.on('executeTrade', engine2TradeHandler);

    arbiterStarted = true;

    console.log('========================================');
    console.log('BASE ARBITER ONLINE');
    console.log('Network:', NETWORK);
    console.log('Active Builder:', ACTIVE_BUILDER);
    console.log('Chain ID:', CHAIN_ID);
    console.log('Assets: WETH / USDC / USDT');
    console.log('Engine1 + Engine2: ENABLED');
    console.log('Event: executeTrade');
    console.log(
      'Profit Filter: premium + contractMin + buffer (dynamic per borrow)'
    );
    console.log(`Pool Registry: ${REGISTRY_FILLED}/${REGISTRY_TOTAL}`);
    console.log('PoolKey: per leg | poolKeys[] | bidPoolKey strongest leg');
    console.log(
      'ETH Price Cache:',
      cachedEthPriceUsd != null
        ? `$${cachedEthPriceUsd.toFixed(2)}`
        : 'loading'
    );
    console.log('ETH Price RPC:', IS_FORK ? 'FORK RPC' : 'MAINNET RPC');
    console.log('Price RPC Verification: PASSED');
    console.log('Pending opp map: pendingId per opportunity');
    console.log('Retry: MISSED_BLOCK only | Maximum 2 retries');
    console.log('Resend: same pending opp, no copy, no replace');
    console.log(
      'Delete: SUCCESS, PROFIT_LOW, REVERTED, UNKNOWN, ' +
      'UNRESOLVED, or final MISSED_BLOCK'
    );
    console.log(
      'Strict per-hop validation: fee / stable / amountOutMin required'
    );
    console.log('========================================');

    return true;
  })();

  try {
    return await arbiterStartingPromise;
  } catch (error) {
    arbiterStarted = false;
    arbiterStartingPromise = null;
    throw error;
  }
}

// ============================================================
// 13. SHUTDOWN
// ============================================================

let arbiterClosed = false;

export function closeArbiterBase() {
  if (arbiterClosed) return;
  arbiterClosed = true;

  clearInterval(ethPriceTimer);

  engine1.removeListener('executeTrade', engine1TradeHandler);
  engine2.removeListener('executeTrade', engine2TradeHandler);

  pendingRetryOpps.clear();

  arbiterStarted = false;
  console.log('[BASE ARBITER] Background timers stopped');
}

// ============================================================
// 14. STANDALONE
// ============================================================

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await startArbiterBase();
    console.log(
      'arbiterBase standalone: listeners ready, engines not started, waiting...'
    );
    setInterval(() => {}, 60000);
  } catch (error) {
    console.error(
      '[BASE ARBITER] Standalone startup failed:',
      error?.shortMessage || error?.message || error
    );
    process.exit(1);
  }
}