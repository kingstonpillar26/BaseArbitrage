
 // arbiterBase.js
// BASE - WETH / USDC / USDT - ENGINE 1 + ENGINE 2
// SAME ARBITRAGE LOGIC | MANUAL FORK / MAINNET BUILDER SELECTION
// FORK = contract behaviour testing
// MAINNET = production execution
//
// MANUAL SWITCH:
// ACTIVE_BUILDER = 'FORK' or 'MAINNET'
//
// COMPETITIVE POOL: pool address registry
// LEAST CONTESTED LEG CLASSIFICATION
// ETH PRICE CACHE: background refresh every 5 seconds
// RETRY: MISSED_BLOCK only, maximum 2 retries
// PROFIT_LOW: consume without rebuilding
// TWO ENGINES | TWO SIGNERS | SAME ARBITER LOGIC

import {
  parseUnits,
  isAddress,
  createPublicClient,
  http
} from 'viem';

import { base } from 'viem/chains';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { arbitrageEngineEvents as engine1 } from './arbitrageEngineBase1.js';
import { arbitrageEngineEvents as engine2 } from './arbitrageEngineBase2.js';

import { buildSwapTxBase } from './buildSwapTxBase.js';
import { buildSwapTxBaseFork } from './buildSwapTxBaseFork.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

// ============================================================
// 1. MANUAL BUILDER SELECTION
// Change only this value when switching environments.
// ============================================================

const ACTIVE_BUILDER = 'FORK'; // 'FORK' or 'MAINNET'

if (!['FORK', 'MAINNET'].includes(ACTIVE_BUILDER)) {
  throw new Error('[BASE ARBITER] ACTIVE_BUILDER must be FORK or MAINNET');
}

const IS_FORK = ACTIVE_BUILDER === 'FORK';

const NETWORK = IS_FORK
  ? 'BASE FORK'
  : 'BASE MAINNET 8453';

const buildSwap = IS_FORK
  ? buildSwapTxBaseFork
  : buildSwapTxBase;

if (typeof buildSwap !== 'function') {
  throw new Error(`[BASE ARBITER] Selected ${ACTIVE_BUILDER} builder is not a function`);
}

// ============================================================
// 2. NETWORK RPC - ETH PRICE READER
// Use the provider belonging to the selected environment.
// ============================================================

const ALCHEMY_KEY = process.env.ALCHEMY_KEY;

const PRICE_RPC_URL = IS_FORK
  ? process.env.BASE_FORK_RPC_URL
  : ALCHEMY_KEY
    ? `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`
    : 'https://mainnet.base.org';

if (!PRICE_RPC_URL) {
  throw new Error('[BASE ARBITER] Missing BASE_FORK_RPC_URL for fork testing');
}

const priceClient = createPublicClient({
  chain: base,
  transport: http(PRICE_RPC_URL, {
    batch: false,
    retryCount: 0,
    timeout: 2500
  })
});

// ============================================================
// 3. TOKEN ADDRESSES
// ============================================================

const WETH_Address =
  IS_FORK
    ? process.env.WETH_BASE_FORK || process.env.WETH_Base || '0x4200000000000000000000000000000000000006'
    : process.env.WETH_Base || '0x4200000000000000000000000000000000000006';

const USDC_Address =
  IS_FORK
    ? process.env.USDC_BASE_FORK || process.env.USDC_Base || '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913'
    : process.env.USDC_Base || '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913';

const USDT_Address =
  IS_FORK
    ? process.env.USDT_BASE_FORK || process.env.USDT_Base || '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2'
    : process.env.USDT_Base || '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';

const TOKEN_ADDRESSES = {
  WETH: WETH_Address,
  USDC: USDC_Address,
  USDT: USDT_Address
};

for (const [symbol, address] of Object.entries(TOKEN_ADDRESSES)) {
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

const ETH_PRICE_REFRESH_MS = 5000;

let cachedEthPriceUsd = null;
let ethPriceUpdatedAt = 0;
let ethPriceRefreshing = false;

async function refreshEthPrice() {
  if (ethPriceRefreshing) return;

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
          console.log(
            `[BASE ARBITER] ETH price caught: $${price.toFixed(2)}`
          );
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

void refreshEthPrice();

const ethPriceTimer = setInterval(
  () => { void refreshEthPrice(); },
  ETH_PRICE_REFRESH_MS
);

ethPriceTimer.unref?.();

export function getCachedEthPriceUsd() {
  return cachedEthPriceUsd;
}

// ============================================================
// 5. POOL ADDRESS REGISTRY - 35 POOLS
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

const POOL_COMPETITION = {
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

function classifyPoolKey(route) {
  let bestKey = null;
  let bestFactor = Infinity;

  for (const hop of route) {
    const key = POOL_KEY_BY_ADDRESS[String(hop.pool).toLowerCase()];

    if (!key) continue;

    const factor = POOL_COMPETITION[key] ?? 10000;

    if (factor < bestFactor) {
      bestFactor = factor;
      bestKey = key;
    }
  }

  return bestKey;
}

// ============================================================
// 6. GAP AGE TRACKING
// ============================================================

const gapFirstSeen = new Map();
const GAP_TTL_MS = 10000;

function trackGap(opp, route, engineId) {
  const now = Date.now();

  const signature =
    route.map(r => String(r.pool).toLowerCase()).join('|') +
    '|' +
    String(opp.borrowAsset ?? opp.direction ?? '').toLowerCase();

  let entry = gapFirstSeen.get(signature);

  if (!entry || now - entry.firstSeenAt > GAP_TTL_MS) {
    entry = {
      firstSeenAt: now,
      engines: new Set()
    };

    gapFirstSeen.set(signature, entry);
  }

  if (engineId != null) {
    entry.engines.add(engineId);
  }

  if (gapFirstSeen.size > 500) {
    for (const [key, value] of gapFirstSeen) {
      if (now - value.firstSeenAt > GAP_TTL_MS) {
        gapFirstSeen.delete(key);
      }
    }
  }

  return {
    gapAgeMs: now - entry.firstSeenAt,
    firstSeenAt: entry.firstSeenAt,
    bothEngines: entry.engines.size > 1,
    signature
  };
}

// ============================================================
// 7. PROFIT CONVERSION HELPERS
// profitUSDC represents USD profit.
// WETH profitWei must be converted using ETH/USD.
// ============================================================

function decimalToUnits(value, decimals, label) {
  if (value == null || value === '') {
    throw new Error(`Missing ${label}`);
  }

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
    throw new Error('[BASE ARBITER] ETH price unavailable for WETH profit conversion');
  }

  const profitUsdScaled = BigInt(Math.round(profitUsd * 1e6));
  const ethPriceScaled = BigInt(Math.round(ethPriceUsd * 1e6));

  return ((profitUsdScaled * 10n ** 18n) / ethPriceScaled).toString();
}

// ============================================================
// 8. OPPORTUNITY ADAPTER
// ============================================================

export function adaptOpp(opp, engineId) {
  if (!opp || typeof opp !== 'object') {
    throw new Error('Invalid opportunity object');
  }

  if (!Array.isArray(opp.route) || !opp.route.length) {
    throw new Error('Invalid or empty opportunity route');
  }

  const borrowToken = String(
    opp.borrowAsset ?? opp.direction ?? ''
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

  if (profitUsdcValue == null) {
    throw new Error('Missing profitUSDC');
  }

  const profitUsd = Number(profitUsdcValue);

  if (!Number.isFinite(profitUsd) || profitUsd < 0) {
    throw new Error('Invalid profitUSDC value');
  }

  // USDC/USDT: USD value represented in 6-decimal token units.
  // WETH: USD value converted into 18-decimal ETH units.
  const profitWei = lower === WETH_Address.toLowerCase()
    ? usdProfitToWethWei(profitUsd, cachedEthPriceUsd)
    : decimalToUnits(
        profitUsdcValue,
        TOKEN_DECIMALS[lower],
        'profitUSDC'
      );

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

    const pool = r.pool;

    if (!isAddress(String(pool))) {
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

    if (
      !Number.isInteger(protocolId) ||
      protocolId < 0 ||
      protocolId > 255
    ) {
      throw new Error(`Invalid uint8 protocolId at route ${index}`);
    }

    return {
      dex: r.dex || 'Unknown',
      protocolId,
      router: r.router ?? null,
      pool: String(pool),
      token0: r.token0 ?? null,
      token1: r.token1 ?? null,
      tokenIn: String(r.tokenIn),
      tokenOut: String(r.tokenOut),
      direct: r.zeroToOne ?? false,
      zeroToOne: r.zeroToOne ?? false,
      fee: r.fee ?? 0,
      stable: r.stable ?? false,
      amountOutMin: String(r.minOut ?? r.amountOutMin ?? '0'),
      minOut: String(r.minOut ?? r.amountOutMin ?? '0'),
      poolKey: POOL_KEY_BY_ADDRESS[String(pool).toLowerCase()] ?? null
    };
  });

  const poolKey = classifyPoolKey(route);

  const {
    gapAgeMs,
    firstSeenAt,
    bothEngines,
    signature
  } = trackGap(opp, route, engineId);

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
    signature,
    retryCount: Number(opp.retryCount ?? 0),
    profitUsd,
    ethPriceUsd: cachedEthPriceUsd,
    ethPriceAgeMs: ethPriceUpdatedAt
      ? Date.now() - ethPriceUpdatedAt
      : null,
    poolKey,
    pair: poolKey,
    isMajorPool: poolKey?.endsWith('-major')
      ? true
      : poolKey?.endsWith('-minor')
        ? false
        : null,
    gapAgeMs: opp.gapAgeMs ?? gapAgeMs,
    firstSeenAt: opp.firstSeenAt ?? firstSeenAt,
    bothEngines,
    signature
  };
}

// ============================================================
// 9. PROFIT FILTER
// ============================================================

function passesProfitFilter(raw) {
  const reported = raw?.profitUSDC ?? raw?.profitUsdc;

  if (reported == null) return true;

  const profit = Number(reported);

  if (!Number.isFinite(profit)) {
    throw new Error('Invalid reported USDC profit');
  }

  return profit >= 1.0;
}

// ============================================================
// 10. RETRY LOG CONSUME
// Same selected builder for initial trades and retries.
// ============================================================

export function consumeRetryLog(log) {
  if (!log || log.type !== 'RETRY_LOG') return;

  console.log(
    `[BASE ARBITER E${log.engineId}] CONSUME ${log.reason} | block=${log.block} | retry=${log.retryCount}/2 | tx=${log.txHash}`
  );

  if (log.reason !== 'MISSED_BLOCK') return;
  if (log.retryCount >= 2) return;
  if (!log.opp) return;

  const retryOpp = {
    ...log.opp,
    retryCount: log.retryCount + 1
  };

  buildSwap(
    retryOpp,
    log.engineId,
    log.block,
    undefined,
    consumeRetryLog
  ).catch(error => {
    console.error(
      `[BASE E${log.engineId} RETRY] ${error?.shortMessage || error?.message}`
    );
  });
}

// ============================================================
// 11. NORMAL TRADE HANDLER
// ============================================================

export function handleBaseTrade(raw, engineId) {
  try {
    if (!passesProfitFilter(raw)) return;

    const opp = adaptOpp(raw, engineId);

    buildSwap(
      opp,
      engineId,
      raw.block,
      undefined,
      consumeRetryLog
    ).catch(error => {
      console.error(
        `[BASE E${engineId}] ${error?.shortMessage || error?.message}`
      );
    });

  } catch (error) {
    console.error(
      `[BASE E${engineId} ADAPT] ${error?.message}`
    );
  }
}

// ============================================================
// 12. ARBITER STARTUP
// ============================================================

let arbiterStarted = false;

export function startArbiterBase() {
  if (arbiterStarted) return;

  arbiterStarted = true;

  void refreshEthPrice();

  engine1.on('executeTrade', raw => handleBaseTrade(raw, 1));
  engine2.on('executeTrade', raw => handleBaseTrade(raw, 2));

  console.log('========================================');
  console.log('BASE ARBITER ONLINE');
  console.log('Network:', NETWORK);
  console.log('Active Builder:', ACTIVE_BUILDER);
  console.log('Assets: WETH / USDC / USDT');
  console.log('Engine1 + Engine2: ENABLED');
  console.log('Event: executeTrade');
  console.log('Profit Filter: $1 USD estimate when available');
  console.log(`Pool Registry: ${REGISTRY_FILLED}/${REGISTRY_TOTAL} addresses filled`);
  console.log('ETH Price Cache:',
    cachedEthPriceUsd != null
      ? `$${cachedEthPriceUsd.toFixed(2)}`
      : 'loading'
  );
  console.log('ETH Price RPC:', IS_FORK ? 'FORK RPC' : 'MAINNET RPC');
  console.log('Retry: MISSED_BLOCK only | Maximum 2 retries');
  console.log('PROFIT_LOW: consumed without rebuilding');

  if (REGISTRY_FILLED < REGISTRY_TOTAL) {
    console.warn(
      '[BASE ARBITER] WARNING: some pool addresses were filtered from registry'
    );
  }

  console.log('========================================');
}

// ============================================================
// 13. STANDALONE EXECUTION
// ============================================================

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startArbiterBase();

  console.log(
    'arbiterBase standalone: listeners ready, engines not started, waiting...'
  );

  setInterval(() => {}, 60000);
}
