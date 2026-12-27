
// arbitrageEngineBase1.js

import * as fs from 'fs';
import { readFileSync } from 'fs';
import { parseAbiItem, parseAbi, formatUnits } from 'viem';
import { performance } from 'perf_hooks';
import { wsPublicClient } from './clientBase.js';
import path from 'path';
import 'dotenv/config';
import { EventEmitter } from 'events';

import {
  loadTicksForPool,
  STANDARD_V3_ADAPTER,
  type SupportedV3Protocol,
} from "./v3_Ticks.js";


export const arbitrageEngineEvents = new EventEmitter();

export let cachedWethPrice = 3500;
export let cachedUsdtInUsdc = 1.0;


// 1. TYPES

export type ArbRoute = {
  dex: string;
  protocolId: number;
  router: `0x${string}`;
  pool: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  zeroToOne: boolean;
  fee: number;            // AMEND
  stable: boolean;        // AMEND
  amountOutMin: string;   // AMEND
};

export type PoolObj = {
  id: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  symbol0: string;
  symbol1: string;
  zeroToOne: boolean;
  fee: number;
  dexName: string;
  protocol: 'V2' | 'V3';
  protocolId: number;
  router: `0x${string}`;
  rawPrice: number;
  priceInUSDC: number;
  liquidityUSDC: number;
  tvlUSDC: number;
  side0USDC: number;
  side1USDC: number;

  // Onchain data
  reserve0: bigint;
  reserve1: bigint;
  sqrtPriceX96: bigint;
  tick: number;
  tickSpacing: number;
  ticksCenter: number;
  ticks?: Record<number, {
    liquidityNet: bigint;
    sqrtPriceX96: bigint;
  }>;
  liquidity: bigint;

  // Decimals
  dec0: number;
  dec1: number;

  // Engine cached fields
  token0Lower: string;
  token1Lower: string;
  scalar0: number;
  scalar1: number;
  lastUpdated: number;
  lastUpdatedISO: string;
  lastUpdatedBlock: number;
}

export type ArbOpportunity = {
  type: "DIRECT" | "TRIANGULAR";
  direction: `0x${string}`;
  profitUSDC: number;
  inputAmount: string;
  borrowAsset: `0x${string}`;
  borrowAmount: string;
  route: ArbRoute[];
  block: number;
  timestamp: number;
}


const client = wsPublicClient;


// 2. RAM STATE

const poolsMap = new Map<string, any>();
const pairGroups = new Map<string, any[]>();
const token1Groups = new Map<string, any[]>();
const ticksPoolRegistry = new Map<string, any[]>();


// 3. TOKEN ADDRESSES (BASE)

const USDT_Address =
  "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2";

const USDC_Address =
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const WETH_Address =
  "0x4200000000000000000000000000000000000006";

const WETH =
  "0x4200000000000000000000000000000000000006" as `0x${string}`;

const USDC =
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as `0x${string}`;

const USDT =
  "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2" as `0x${string}`;
  
  // Hoisted once, not per call - place AFTER USDC/WETH/USDT addresses
const USDC_L = USDC_Address.toLowerCase();
const WETH_L = WETH_Address.toLowerCase();
const USDT_L = USDT_Address.toLowerCase();
const Q96_C = 1n << 96n;
const ZERO_LIQ = Object.freeze({ minUSDC: 0, tvlUSDC: 0, side0USDC: 0, side1USDC: 0 });
// Top, once - reuse the ones you already put at top
// const USDC_L, WETH_L, USDT_L already defined
const MICROS_C = 1_000_000n;
const WETH_SCALE_C = 10n ** 18n;
const IMPACT_SMALL = [0.0009, 0.001, 0.0015, 0.002, 0.0025, 0.003, 0.0035, 0.004, 0.005];
const IMPACT_LARGE = [0.0009, 0.001, 0.0015, 0.002, 0.0025, 0.003, 0.0035, 0.004, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2];
const ZERO_OPT = Object.freeze({ bestInputAmount: 0n, finalProfitUSDC: -1 });


// 4. PROTOCOL MAPPING

const mapProtocolForTicks = (
  p: any
): SupportedV3Protocol => {
  switch (p.dexName) {
    case "AerodromeV3":
      return "AERODROME_SLIPSTREAM";

    case "BaseSwapV3":
      return "BASESWAP_V3";

    case "PancakeV3":
      return "PANCAKESWAP_V3";

    case "UniswapV3":
    case "UniswapV3Base":
      return "UNISWAP_V3";

    default:
      throw new Error(
        `Unsupported V3 DEX: ${p.dexName}`
      );
  }
};


export const PROTOCOL_ID = {
  AERODROME_V3: 1,
  UNISWAP_V3: 2,
  AERODROME_V2: 3,
  UNISWAP_V2: 4,
  BASESWAP_V3: 5,
  BASESWAP_V2: 6,
  PANCAKESWAP_V3: 7,
  PANCAKESWAP_V2: 8,
} as const;


// 5. ROUTER ADDRESSES (BASE)

export const ROUTER_ADDRESS: Partial<Record<number, `0x${string}`>> = {

  [PROTOCOL_ID.AERODROME_V3]:
    "0xcbBb8035cAc7D4B3Ca7aBb74cF7BdF900215Ce0D",

  [PROTOCOL_ID.UNISWAP_V3]:
    "0x2626664c2603336E57B271c5C0b26F421741e481",

  [PROTOCOL_ID.AERODROME_V2]:
    "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874e43",

  [PROTOCOL_ID.UNISWAP_V2]:
    "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24",

  [PROTOCOL_ID.BASESWAP_V2]:
    "0x327Df1E6de05895d2ab085b87F4CcFb4e1bE23d8",

  [PROTOCOL_ID.PANCAKESWAP_V3]:
    "0xFE6508f0015C778Bdcc1fB5465bA5ebE224C9912",

};

// DEEPEST POOL ON BASE - USED FOR ORACLE AND FINAL CLOSE

export const USDC_USDT_POOL_OBJ: any = {
  id: "0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1" as `0x${string}`,

  token0: USDC_Address as `0x${string}`,
  token1: USDT_Address as `0x${string}`,

  symbol0: "USDC",
  symbol1: "USDT",

  fee: 100,
  dexName: "UniswapV3",
  protocol: "V3" as const,
  protocolId: PROTOCOL_ID.UNISWAP_V3,

  router: "0x2626664c2603336E57B271c5C0b26F421741e481" as `0x${string}`,

  rawPrice: 1.0,
  priceInUSDC: 1.0,
  priceInUSDT: 1.0,

  liquidityUSDC: 0,
  tvlUSDC: 0,
  side0USDC: 0,
  side1USDC: 0,

  reserve0: 0n,
  reserve1: 0n,

  sqrtPriceX96: 0n,
  tick: 0,
  tickSpacing: 1,
  ticksCenter: 0,
  ticks: undefined,

  liquidity: 0n,

  dec0: 6,
  dec1: 6,

  token0Lower: USDC_Address,
  token1Lower: USDT_Address,

  scalar0: 1_000_000,
  scalar1: 1_000_000,

  lastUpdated: 0,
  lastUpdatedISO: "",
  lastUpdatedBlock: 0,
};


// WETH / USDC BASE UNISWAP V3 POOL

export const WETH_USDC_POOL_OBJ: any = {
  id: "0xd0b53D9277642d899DF5C87A3966A349A798F224" as `0x${string}`,

  protocol: "V3" as const,
  dexName: "UniswapV3",
  protocolId: PROTOCOL_ID.UNISWAP_V3,

  router: "0x2626664c2603336E57B271c5C0b26F421741e481" as `0x${string}`,

  token0: WETH_Address as `0x${string}`,
  token1: USDC_Address as `0x${string}`,

  symbol0: "WETH",
  symbol1: "USDC",

  fee: 500,

  reserve0: 0n,
  reserve1: 0n,

  liquidity: 0n,

  dec0: 18,
  dec1: 6,

  sqrtPriceX96: 0n,
  tick: 0,
  tickSpacing: 10,
  ticksCenter: 0,
  ticks: undefined,

  rawPrice: 0,
  priceInUSDC: 0,
  priceInUSDT: 0,

  liquidityUSDC: 0,
  tvlUSDC: 0,
  side0USDC: 0,
  side1USDC: 0,

  token0Lower: WETH_Address,
  token1Lower: USDC_Address,

  scalar0: 1e18,
  scalar1: 1_000_000,

  lastUpdated: 0,
  lastUpdatedISO: "",
  lastUpdatedBlock: 0,
};


let lastBlockNumber = 0;
let lastLogRecvAt = 0;

const impactRange = [
  0.0009, 0.001, 0.0015, 0.002,
  0.0025, 0.003, 0.0035, 0.004,
  0.005, 0.006, 0.007, 0.008,
  0.009, 0.01
];


const MIN_TRADE_USD = 100;

let cachedGasPrice = 1000000000n;
let fetchGasPrice =0


// TOKEN DECIMALS

const DECIMALS: Record<string, number> = {
  [USDC_Address]: 6,
  [WETH_Address]: 18,
  [USDT_Address]: 6,

  "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f": 8,  // WBTC
  "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22": 18, // cbETH
  "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452": 18, // WSTETH
};

const DECIMALS_L = Object.fromEntries(
  Object.entries(DECIMALS).map(([k, v]) => [k.toLowerCase(), v])
);

const V2_ABI = [
  parseAbiItem(
    'function getReserves() view returns (uint112,uint112,uint32)'
  )
];


const V3_ABI = [
  parseAbiItem(
    'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)'
  )
];


const LIQ_ABI = [
  parseAbiItem(
    'function liquidity() view returns (uint128)'
  )
];


// --- CONSTANTS YOU PROVIDED ---

const TRACKED_PAIRS = JSON.parse(
  readFileSync(path.resolve('./pairs_base1.json'), 'utf-8')
);


const isValidAddress = (addr: any): addr is `0x${string}` =>
  typeof addr === "string" &&
  /^0x[a-fA-F0-9]{40}$/.test(addr) &&
  addr.toLowerCase() !==
    "0x0000000000000000000000000000000000000000";

function bigintSqrt(value: bigint) {
  if (value < 0n) return 0n; if (value <= 1n) return value;
  let x0 = value >> 1n; let x1 = (x0 + value / x0) >> 1n;
  while (x1 < x0) { x0 = x1; x1 = (x0 + value / x0) >> 1n; }
  return x0;
}

function getCanonicalPairKey(t0: string, t1: string): string {
  return t0 < t1? `${t0}-${t1}` : `${t1}-${t0}`;
}


function getPrice(pool: PoolObj): number {
  return pool.priceInUSDC;
}

function getDir(pool: PoolObj, _in: string, _out: string){
  const t0 = pool.token0.toLowerCase();
  const t1 = pool.token1.toLowerCase();
  const i = _in.toLowerCase();
  const o = _out.toLowerCase();
  if(t0 === i && t1 === o) return {in: pool.token0, out: pool.token1, zeroToOne: true}; // FIX
  if(t1 === i && t0 === o) return {in: pool.token1, out: pool.token0, zeroToOne: false}; // FIX
  return null;
}



// --- 1. BOOTSTRAP ONCE ---

export async function initializeHighFrequencyStateMatrix() {
  poolsMap.clear(); pairGroups.clear(); token1Groups.clear(); ticksPoolRegistry.clear();
  const poolMap = TRACKED_PAIRS;
  const USDC_L = USDC_Address.toLowerCase(); const WETH_L = WETH_Address.toLowerCase();
  const symbolMapPath = path.resolve('./symbolBase1.json');
  const symbolMap = JSON.parse(fs.readFileSync(symbolMapPath, 'utf8')) as { symbol0: Record<string, string>; symbol1: Record<string, string>; };
  // ===== LOWERCASE SYMBOL LOOKUP =====
  const symbol0Map: Record<string, string> = {};
  for (const [k, v] of Object.entries(symbolMap.symbol0)) symbol0Map[k.toLowerCase()] = v;
  const symbol1Map: Record<string, string> = {};
  for (const [k, v] of Object.entries(symbolMap.symbol1)) symbol1Map[k.toLowerCase()] = v;
  // ===== V3 CONFIG ABI =====
  const V3_CONFIG_ABI = parseAbi(['function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)']);
  const getTickSpacingFromFee = (fee: number): number => fee === 100 ? 1 : fee === 500 ? 10 : fee === 3000 ? 60 : fee === 10000 ? 200 : 60;
  const v3PoolsToInitialize: PoolObj[] = [];
  // ===== STEP 1: BUILD POOLSMAP + PAIRGROUPS =====
  for (const config of poolMap) {
    const t0 = config.token0.toLowerCase() as `0x${string}`; const t1 = config.token1.toLowerCase() as `0x${string}`;
    const zeroToOne = !!config.zeroToOne;
    const symbol0 = symbol0Map[t0]; const symbol1 = symbol1Map[t1];
    if (!symbol0 || !symbol1) continue;
    const dec0 = DECIMALS_L[t0] ?? 18; const dec1 = DECIMALS_L[t1] ?? 18;
    const platforms = [
      { key: config.aerodrome_v3_pair, dexName: 'AerodromeV3', protocol: 'V3', protocolId: PROTOCOL_ID.AERODROME_V3, fee: 500 },
      { key: config.uniswap_v3_pair, dexName: 'UniswapV3', protocol: 'V3', protocolId: PROTOCOL_ID.UNISWAP_V3, fee: 500 },
      { key: config.baseswap_v3_pair, dexName: 'BaseSwapV3', protocol: 'V3', protocolId: PROTOCOL_ID.BASESWAP_V3, fee: 500 },
      { key: config.pancakeswap_v3_pair, dexName: 'PancakeV3', protocol: 'V3', protocolId: PROTOCOL_ID.PANCAKESWAP_V3, fee: 500 },
      { key: config.aerodrome_v2_pair, dexName: 'AerodromeV2', protocol: 'V2', protocolId: PROTOCOL_ID.AERODROME_V2, fee: 200 },
      { key: config.uniswap_v2_pair, dexName: 'UniswapV2', protocol: 'V2', protocolId: PROTOCOL_ID.UNISWAP_V2, fee: 300 },
      { key: config.baseswap_v2_pair, dexName: 'BaseSwapV2', protocol: 'V2', protocolId: PROTOCOL_ID.BASESWAP_V2, fee: 200 },
      { key: config.pancakeswap_v2_pair, dexName: 'PancakeV2', protocol: 'V2', protocolId: PROTOCOL_ID.PANCAKESWAP_V2, fee: 250 }
    ];
    for (const p of platforms) {
      if (p.key == null) continue;
      const poolAddr = p.key.toLowerCase() as `0x${string}`;
      if (poolsMap.has(poolAddr)) continue;
      const poolObj: PoolObj = {
        id: poolAddr,
        token0: t0,
        token1: t1,
        symbol0,
        symbol1,
        zeroToOne,
        fee: p.fee,
        dexName: p.dexName,
        protocol: p.protocol as 'V2' | 'V3',
        protocolId: p.protocolId,
        router: ROUTER_ADDRESS[p.protocolId] as `0x${string}`,
        rawPrice: 0,
        priceInUSDC: 0,
        liquidityUSDC: 0,
        tvlUSDC: 0,
        side0USDC: 0,
        side1USDC: 0,
        reserve0: 0n,
        reserve1: 0n,
        sqrtPriceX96: 0n,
        tick: 0,
        tickSpacing: p.protocol === 'V3' ? getTickSpacingFromFee(p.fee) : 0,
        ticksCenter: 0,
        ticks: undefined,
        liquidity: 0n,
        dec0,
        dec1,
        token0Lower: t0,
        token1Lower: t1,
        scalar0: 10 ** dec0,
        scalar1: 10 ** dec1,
        lastUpdated: 0,
        lastUpdatedISO: '',
        lastUpdatedBlock: 0
      };
      poolsMap.set(poolAddr, poolObj);
      const pairKey = getCanonicalPairKey(t0, t1);
      if (!pairGroups.has(pairKey)) pairGroups.set(pairKey, []);
      pairGroups.get(pairKey)!.push(poolObj);
      if (p.protocol === 'V3') v3PoolsToInitialize.push(poolObj);
    }
  }
  console.log(`[MATRIX] STEP 1 done: ${poolsMap.size} pools, ${pairGroups.size} pairGroups assembled`);
  // ===== STEP 1.5: CONCURRENT V3 FEE + TICK SPACING =====
  const V3_BATCH_SIZE = 10;
  for (let i = 0; i < v3PoolsToInitialize.length; i += V3_BATCH_SIZE) {
    const batch = v3PoolsToInitialize.slice(i, i + V3_BATCH_SIZE);
    await Promise.all(batch.map(async (pool) => {
      const fallbackFee = pool.fee;
      const [feeResult, spacingResult] = await Promise.allSettled([client.readContract({ address: pool.id, abi: V3_CONFIG_ABI, functionName: 'fee' }), client.readContract({ address: pool.id, abi: V3_CONFIG_ABI, functionName: 'tickSpacing' })]);
      // ===== ORIGINAL FEE LOGIC =====
      if (feeResult.status === 'fulfilled') {
        const feeNum = Number(feeResult.value);
        if (Number.isInteger(feeNum) && feeNum >= 0 && feeNum < 1_000_000) { pool.fee = feeNum; pool.tickSpacing = getTickSpacingFromFee(feeNum); }
        else { pool.fee = fallbackFee; pool.tickSpacing = 10; }
      } else { pool.fee = fallbackFee; pool.tickSpacing = 10; }
      // ===== ACTUAL ON-CHAIN TICK SPACING =====
      if (spacingResult.status === 'fulfilled') { const spacingNum = Number(spacingResult.value); if (Number.isInteger(spacingNum) && spacingNum > 0) pool.tickSpacing = spacingNum; }
    }));
    console.log(`[MATRIX] V3 configuration batch ${Math.floor(i / V3_BATCH_SIZE) + 1}/${Math.ceil(v3PoolsToInitialize.length / V3_BATCH_SIZE)} completed`);
  }
  console.log(`[MATRIX] V3 configuration initialized: ${v3PoolsToInitialize.length} pools`);
  // ===== STEP 2: BUILD TOKEN1GROUPS FROM poolsMap.values() =====
  for (const pool of poolsMap.values()) {
    const t0 = pool.token0.toLowerCase(); const t1 = pool.token1.toLowerCase();
    let otherToken: `0x${string}` | null = null;
    if (t1 === USDC_L || t1 === WETH_L) otherToken = pool.token0;
    else if (t0 === USDC_L || t0 === WETH_L) otherToken = pool.token1;
    if (otherToken) { if (!token1Groups.has(otherToken)) token1Groups.set(otherToken, []); token1Groups.get(otherToken)!.push(pool); }
  }
  // ===== FINAL MATRIX STATUS =====
  console.log(`[MATRIX] STEP 2 done: ${token1Groups.size} token1Groups assembled`);
  console.log(`Matrix bootstrapped. ${poolsMap.size} pools. ${pairGroups.size} pairGroups. ${token1Groups.size} base tokens`);
}
      // GLOBAL - put this ABOVE startBlockEngine

export const getLiquidityStats = (pool: any, _usdc?: number, _weth?: number, tokenPricesUSDC?: ReadonlyMap<string, number>) => {
  try {
    if (!pool) return ZERO_LIQ;
    const getTokenPriceUSDC = (lower: string): number => {
      if (lower === USDC_L) return 1;
      if (lower === USDT_L) return cachedUsdtInUsdc > 0 ? cachedUsdtInUsdc : 0;
      if (lower === WETH_L) return cachedWethPrice > 0 ? cachedWethPrice : 0;
      const price = tokenPricesUSDC?.get(lower);
      return Number.isFinite(price) && price! > 0 ? price! : 0;
    };
    // Resolve token prices once per call.
    const token0Price = getTokenPriceUSDC(pool.token0Lower);
    const token1Price = getTokenPriceUSDC(pool.token1Lower);
    // Tick version: increment whenever pool.ticks changes.
    const ticksVersion = pool._ticksVersion ?? 0;
    // Complete cache key: all values affecting the result.
    const cacheKey = `${pool.protocol}|${pool.liquidity}|${pool.sqrtPriceX96}|${pool.tick}|` + `${pool.reserve0}|${pool.reserve1}|${pool.scalar0}|${pool.scalar1}|` + `${pool.token0Lower}|${pool.token1Lower}|${token0Price}|${token1Price}|` + `${cachedWethPrice}|${cachedUsdtInUsdc}|${ticksVersion}`;
    // Fast cached result.
    if (pool._liqKey === cacheKey && pool._liqVal) {
      return pool._liqVal;
    }
    const toUSDC = (amt: number, price: number): number => {
      if (!Number.isFinite(amt) || amt < 0) return 0;
      return price > 0 ? amt * price : 0;
    };
    let out: { minUSDC: number; tvlUSDC: number; side0USDC: number; side1USDC: number } = { minUSDC: 0, tvlUSDC: 0, side0USDC: 0, side1USDC: 0 };
    if (pool.protocol === 'V2') {
      if (pool.reserve0 > 0n && pool.reserve1 > 0n && pool.scalar0 && pool.scalar1) {
        const r0USDC = toUSDC(Number(pool.reserve0) / pool.scalar0, token0Price);
        const r1USDC = toUSDC(Number(pool.reserve1) / pool.scalar1, token1Price);
        if (r0USDC > 0 && r1USDC > 0) {
          out = { minUSDC: Math.min(r0USDC, r1USDC), tvlUSDC: r0USDC + r1USDC, side0USDC: r0USDC, side1USDC: r1USDC };
        }
      }
    } else if (pool.protocol === 'V3') {
      if (pool.liquidity && pool.sqrtPriceX96 && pool.scalar0 && pool.scalar1 && pool.ticks) {
        const L = BigInt(pool.liquidity);
        const sqrtP = BigInt(pool.sqrtPriceX96);
        const currentTick = Number(pool.tick);
        if (L > 0n && sqrtP > 0n && Number.isInteger(currentTick)) {
          // Reuse sorted ticks until their version changes.
          let sorted = pool._sortedTicks;
          if (!Array.isArray(sorted) || pool._sortedTicksVersion !== ticksVersion) {
            sorted = [];
            for (const tickKey in pool.ticks) {
              const v = pool.ticks[tickKey];
              const tick = Number(tickKey);
              if (!Number.isInteger(tick) || !v?.sqrtPriceX96 || v.liquidityNet == null) continue;
              const sqrtPriceX96 = BigInt(v.sqrtPriceX96);
              if (sqrtPriceX96 <= 0n) continue;
              sorted.push({ tick, sqrtPriceX96, liquidityNet: BigInt(v.liquidityNet) });
            }
            sorted.sort((a: any, b: any) => a.tick - b.tick);
            pool._sortedTicks = sorted;
            pool._sortedTicksVersion = ticksVersion;
          }
          if (sorted.length) {
            // Binary search: O(log n).
            let lo = 0;
            let hi = sorted.length - 1;
            let idx = -1;
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              if (sorted[mid].tick <= currentTick) { idx = mid; lo = mid + 1; } else { hi = mid - 1; }
            }
            if (idx >= 0 && idx + 1 < sorted.length) {
              const lowData = pool.ticks[sorted[idx].tick];
              const highData = pool.ticks[sorted[idx + 1].tick];
              if (lowData?.sqrtPriceX96 && highData?.sqrtPriceX96) {
                const sqrtPLow = BigInt(lowData.sqrtPriceX96);
                const sqrtPHigh = BigInt(highData.sqrtPriceX96);
                if (sqrtPLow > 0n && sqrtPHigh > 0n && sqrtPLow < sqrtP && sqrtP < sqrtPHigh) {
                  const amount0 = Number((L * (sqrtPHigh - sqrtP) * Q96_C) / (sqrtP * sqrtPHigh)) / pool.scalar0;
                  const amount1 = Number((L * (sqrtP - sqrtPLow)) / Q96_C) / pool.scalar1;
                  const amount0USDC = toUSDC(amount0, token0Price);
                  const amount1USDC = toUSDC(amount1, token1Price);
                  if (amount0USDC > 0 && amount1USDC > 0) {
                    out = { minUSDC: Math.min(amount0USDC, amount1USDC), tvlUSDC: amount0USDC + amount1USDC, side0USDC: amount0USDC, side1USDC: amount1USDC };
                  }
                }
              }
            }
          }
        }
      }
    }
    // Cache the calculated result.
    pool._liqKey = cacheKey;
    pool._liqVal = out;
    return out;
  } catch {
    return ZERO_LIQ;
  }
};
// Engine 1 Base
export const refreshTicksForPool = async (pool: any, tickCache?: Map<string, any>) => {
  if (pool.protocol !== 'V3') return;
  const key = pool.id.toLowerCase();
  const targets = new Set([pool, ...(ticksPoolRegistry.get(key) ?? [])]);
  if ([...targets].some(q => q.ticksLoading)) { for (const q of targets) q.ticksRefreshPending = true; return; }
  for (const q of targets) q.ticksLoading = true;
  let refreshAgain = false;
  try {
    const radii = [10, 20, 40, 80, 160, 320];
    const blockNumber = await client.getBlockNumber();
    let data: any = null; let hasCompleteRange = false;
    for (const wordRadius of radii) {
      data = await loadTicksForPool(client, { address: pool.id, protocol: mapProtocolForTicks(pool) }, STANDARD_V3_ADAPTER, { wordRadius, concurrency: 20, blockNumber });
      if (!data || !Array.isArray(data.ticks)) throw new Error('Invalid tick loader response');
      const currentTick = Number(data.currentTick);
      if (!Number.isFinite(currentTick)) throw new Error('Invalid current tick');
      const initializedTicks = data.ticks.map((t: any) => Number(t.tick)).filter(Number.isFinite);
      // ===== BINARY SEARCH =====
      initializedTicks.sort((a, b) => a - b);
      let lo = 0; let hi = initializedTicks.length - 1; let idx = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (initializedTicks[mid] <= currentTick) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
      const hasLower = idx >= 0; const hasUpper = idx + 1 < initializedTicks.length;
      // ===== END BINARY SEARCH =====
      console.log(`[TICKS] ${pool.dexName} ${pool.id} radius=${wordRadius} ticks=${initializedTicks.length} lower=${hasLower} upper=${hasUpper}`);
      if (hasLower && hasUpper) { hasCompleteRange = true; break; }
    }
    if (!data?.ticks?.length) { console.warn(`[TICKS] Empty tick result; retaining previous ticks: ${pool.id}`); return; }
    if (!hasCompleteRange) { console.warn(`[TICKS] Incomplete tick range after maximum radius; retaining previous ticks: ${pool.id}`); return; }
    // ===== BUILD NEW TICK RECORD AND SORTED CACHE =====
    const rec: any = {}; const sortedTicks: any[] = [];
    for (const t of data.ticks) {
      const tick = Number(t.tick);
      if (!Number.isInteger(tick)) continue;
      try {
        const sqrtPriceX96 = BigInt(t.sqrtPriceX96); const liquidityNet = BigInt(t.liquidityNet);
        if (sqrtPriceX96 <= 0n) continue;
        const entry = { tick, liquidityNet, sqrtPriceX96 };
        rec[tick] = { liquidityNet, sqrtPriceX96 };
        sortedTicks.push(entry);
      } catch { continue; }
    }
    sortedTicks.sort((a, b) => a.tick - b.tick);
    if (!sortedTicks.length) { console.warn(`[TICKS] No valid initialized ticks; retaining previous ticks: ${pool.id}`); return; }
    // ===== VALIDATE SORTED RANGE =====
    const currentTick = Number(data.currentTick);
    let lo = 0; let hi = sortedTicks.length - 1; let idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (sortedTicks[mid].tick <= currentTick) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    const hasLower = idx >= 0; const hasUpper = idx + 1 < sortedTicks.length;
    if (!hasLower || !hasUpper) { console.warn(`[TICKS] Validated sorted range incomplete; retaining previous ticks: ${pool.id}`); return; }
    // ===== END VALIDATION =====
    // ===== ATOMIC TICK CACHE UPDATE =====
    for (const q of targets) { q.ticks = rec; q.ticksCenter = data.currentTick; q.tickSpacing = data.tickSpacing; q._sortedTicks = sortedTicks; }
    if (tickCache) tickCache.set(key, data);
    // ===== END TICK CACHE UPDATE =====
  } catch (err) { console.warn(`[TICKS] Failed to refresh ${pool.dexName} ${pool.id}:`, err); }
  finally {
    for (const q of targets) { q.ticksLoading = false; if (q.ticksRefreshPending) { refreshAgain = true; q.ticksRefreshPending = false; } }
    if (refreshAgain) refreshTicksForPool(pool, tickCache).catch(() => {});
  }
};

export const maybeRefreshTicks = (pool: any, tickCache?: Map<string, any>) => {
  if (pool.protocol !== 'V3') return;
  const refresh = () => { refreshTicksForPool(pool, tickCache).catch(() => {}); };
  const currentTick = Number(pool.tick);
  if (!Number.isFinite(currentTick)) { refresh(); return; }
  if (!pool.ticks || typeof pool.ticks !== 'object') { refresh(); return; }
  // ===== BINARY SEARCH =====
  const sorted = pool._sortedTicks;
  if (Array.isArray(sorted) && sorted.length > 0) {
    let lo = 0; let hi = sorted.length - 1; let idx = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (sorted[mid].tick <= currentTick) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    const hasLowerTick = idx >= 0; const hasUpperTick = idx + 1 < sorted.length;
    if (!hasLowerTick || !hasUpperTick) { refresh(); return; }
  } else {
    const keys = Object.keys(pool.ticks).map(Number).filter(Number.isFinite);
    if (!keys.length) { refresh(); return; }
    const hasLowerTick = keys.some(t => t <= currentTick); const hasUpperTick = keys.some(t => t > currentTick);
    if (!hasLowerTick || !hasUpperTick) { refresh(); return; }
  }
  // ===== END BINARY SEARCH =====
  // ===== TICK CENTER REFRESH =====
  const ticksCenter = Number(pool.ticksCenter); const tickSpacing = Number(pool.tickSpacing);
  if (!Number.isFinite(ticksCenter) || !Number.isFinite(tickSpacing) || tickSpacing <= 0) { refresh(); return; }
  if (Math.abs(currentTick - ticksCenter) >= (tickSpacing * 40)) refresh();
  // ===== END TICK CENTER REFRESH =====
};

// Engine 1 Base

function stampPool(pool, block) {
  pool.lastUpdated = Date.now();
  pool.lastUpdatedISO = new Date().toISOString();
  pool.lastUpdatedBlock = block;
}

export const startBlockEngine = (tickCache?: Map<string, any>) => {
  console.log("[BASE1] Engine active - QUEUE + TOUCHED-ONLY");
  const USDT = USDT_Address.toLowerCase();
  const USDC = USDC_Address.toLowerCase();
  const WETH = WETH_Address.toLowerCase();
  const poolArray = Array.from(poolsMap.values());
  const addrToPool = new Map<string, any>();
  for (const p of poolArray) addrToPool.set(p.id.toLowerCase(), p);
  addrToPool.set(WETH_USDC_POOL_OBJ.id.toLowerCase(), WETH_USDC_POOL_OBJ);
  addrToPool.set(USDC_USDT_POOL_OBJ.id.toLowerCase(), USDC_USDT_POOL_OBJ);
  const ALL_ADDRS = [...new Set([...poolArray.map(p => p.id.toLowerCase()), WETH_USDC_POOL_OBJ.id.toLowerCase(), USDC_USDT_POOL_OBJ.id.toLowerCase()])];
  let baseserver: any;
  import('./baseserver.js').then(m => { baseserver = m; });
  const deriveUsdcPrice = (chainPrice: number, t0L: string, t1L: string): number => {
    if (!Number.isFinite(chainPrice) || chainPrice <= 0) return 0;
    if (t1L === USDC) return chainPrice;
    if (t0L === USDC) return 1 / chainPrice;
    if (t1L === USDT) return chainPrice * cachedUsdtInUsdc;
    if (t0L === USDT) return (1 / chainPrice) * cachedUsdtInUsdc;
    if (t1L === WETH) return chainPrice * cachedWethPrice;
    if (t0L === WETH) return (1 / chainPrice) * cachedWethPrice;
    return 0;
  };
  const deriveUsdtInUsdc = (chainPrice: number, t0L: string, t1L: string): number => {
    if (!Number.isFinite(chainPrice) || chainPrice <= 0) return 0;
    if (t0L === USDC && t1L === USDT) return 1 / chainPrice;
    if (t0L === USDT && t1L === USDC) return chainPrice;
    return 0;
  };
  for (const p of poolArray) registerTickPool(p);
  registerTickPool(WETH_USDC_POOL_OBJ);
  registerTickPool(USDC_USDT_POOL_OBJ);
  const POOL_ABI = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)']);
  const V2_PAIR_ABI = parseAbi(['function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)']);
  let seedInterval: ReturnType<typeof setInterval> | null = null;
  let lastWethSwap = 0;
  let lastStableSwap = 0;
  let logQueue: any[] = [];
  let isProcessing = false;
  const v2Seeded = new Set<string>();
  const pendingV2Logs = new Map<string, any[]>();
  const clearSeedInterval = () => { if (seedInterval) { clearInterval(seedInterval); seedInterval = null; } };
  const broadcastStable = () => { try { baseserver?.broadcastUpdates('engine1'); } catch {} };
  const addBaseToken = (baseTokens: Map<string, Set<string>>, token: string, poolId: string) => {
    const t = token.toLowerCase();
    if (!baseTokens.has(t)) baseTokens.set(t, new Set());
    baseTokens.get(t)!.add(poolId.toLowerCase());
  };
  const addPoolBaseToken = (baseTokens: Map<string, Set<string>>, pool: any) => {
    const isQuote0 = pool.token0Lower === WETH || pool.token0Lower === USDT || pool.token0Lower === USDC;
    const isQuote1 = pool.token1Lower === WETH || pool.token1Lower === USDT || pool.token1Lower === USDC;
    if (!isQuote0) addBaseToken(baseTokens, pool.token0Lower, pool.id);
    else if (!isQuote1) addBaseToken(baseTokens, pool.token1Lower, pool.id);
  };
  const refreshAllPoolPrices = () => {
    for (const p of poolArray) {
      if (p.rawPrice <= 0) continue;
      p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
      p.priceInUSDT = p.priceInUSDC / cachedUsdtInUsdc;
      const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
      p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
    }
    broadcastStable();
  };
  // ===== V2 SWAP PROCESSING =====
  const applyV2Swap = (pool: any, log: any): boolean => {
    const args = log.args ?? {};
    const a0In = args.amount0In ?? args[1];
    const a1In = args.amount1In ?? args[2];
    const a0Out = args.amount0Out ?? args[3];
    const a1Out = args.amount1Out ?? args[4];
    if (a0In === undefined || a1In === undefined || a0Out === undefined || a1Out === undefined) return false;
    let nextReserve0: bigint; let nextReserve1: bigint; let nextLiquidity: bigint; let chainPrice: number;
    try {
      const amount0In = BigInt(a0In); const amount1In = BigInt(a1In); const amount0Out = BigInt(a0Out); const amount1Out = BigInt(a1Out);
      nextReserve0 = pool.reserve0 + amount0In - amount0Out;
      nextReserve1 = pool.reserve1 + amount1In - amount1Out;
      if (nextReserve0 <= 0n || nextReserve1 <= 0n) return false;
      chainPrice = (Number(nextReserve1) / pool.scalar1) / (Number(nextReserve0) / pool.scalar0);
      if (!Number.isFinite(chainPrice) || chainPrice <= 0) return false;
      nextLiquidity = bigintSqrt(nextReserve0 * nextReserve1);
    } catch (err) { console.error('[BASE1] V2 swap validation failed:', pool.id, err); return false; }
    pool.reserve0 = nextReserve0; pool.reserve1 = nextReserve1; pool.liquidity = nextLiquidity; pool.rawPrice = chainPrice;
    pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower);
    pool.priceInUSDT = pool.priceInUSDC / cachedUsdtInUsdc;
    stampPool(pool, Number(log.blockNumber));
    const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPrice);
    pool.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC;
    return true;
  };
  // ===== V2 RESERVE INITIALIZATION =====
  const seedV2Reserves = async () => {
    const v2Pools = poolArray.filter(p => p.protocol === 'V2');
    if (!v2Pools.length) return;
    try {
      const snapshotBlock = await client.getBlockNumber();
      const snapshotNumber = Number(snapshotBlock);
      const replayTouchedAddrs = new Set<string>();
      const replayBaseTokens = new Map<string, Set<string>>();
      let replayHighestBlock = snapshotNumber;
      await Promise.all(v2Pools.map(async p => {
        const poolId = p.id.toLowerCase();
        try {
          const reserves = await client.readContract({ address: p.id, abi: V2_PAIR_ABI, functionName: 'getReserves', blockNumber: snapshotBlock });
          p.reserve0 = reserves[0]; p.reserve1 = reserves[1];
          if (p.reserve0 <= 0n || p.reserve1 <= 0n) return;
          p.liquidity = bigintSqrt(p.reserve0 * p.reserve1);
          p.rawPrice = (Number(p.reserve1) / p.scalar1) / (Number(p.reserve0) / p.scalar0);
          p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
          p.priceInUSDT = p.priceInUSDC / cachedUsdtInUsdc;
          const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
          p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
          stampPool(p, snapshotNumber); v2Seeded.add(poolId);
          const pending = pendingV2Logs.get(poolId) ?? [];
          pending.sort((a, b) => { const blockDiff = Number(a.blockNumber) - Number(b.blockNumber); if (blockDiff !== 0) return blockDiff; return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0); });
          pendingV2Logs.delete(poolId);
          for (const log of pending) {
            const logBlock = Number(log.blockNumber);
            if (logBlock <= snapshotNumber) continue;
            if (!applyV2Swap(p, log)) continue;
            replayHighestBlock = Math.max(replayHighestBlock, logBlock);
            replayTouchedAddrs.add(poolId); addPoolBaseToken(replayBaseTokens, p);
          }
          console.log(`[BASE1] V2 seeded: ${poolId}`);
        } catch (err) { console.error(`[BASE1] V2 getReserves failed: ${p.id}`, err); }
      }));
      if (replayTouchedAddrs.size > 0) {
        try { scanBlockArbitrageMatrix(replayHighestBlock, cachedGasPrice, cachedUsdtInUsdc, cachedWethPrice, replayTouchedAddrs, replayBaseTokens); }
        catch (err) { console.error('[BASE1] V2 seed replay scan error:', err); }
      }
      refreshAllPoolPrices();
      console.log(`[BASE1] V2 reserve initialization completed at block ${snapshotNumber}`);
    } catch (err) { console.error('[BASE1] V2 snapshot initialization failed:', err); }
  };
  // ===== GAS FETCH =====
  const fetchGasPrice = async () => { try { const gas = await client.getGasPrice(); if (gas > 0n) cachedGasPrice = gas; } catch {} };
  const startGasInterval = () => { if (gasInterval) return; fetchGasPrice(); gasInterval = setInterval(fetchGasPrice, 5000); };
  startGasInterval();
  // ===== REFERENCE PRICE SEED INTERVAL =====
  const startSeedInterval = () => {
    if (seedInterval) return;
    seedInterval = setInterval(() => {
      const now = Date.now();
      const needWeth = now - lastWethSwap > 1000;
      const needStable = now - lastStableSwap > 1000;
      if (needWeth) {
        client.readContract({ address: WETH_USDC_POOL_OBJ.id, abi: POOL_ABI, functionName: 'slot0' }).then(slot0 => {
          const p = WETH_USDC_POOL_OBJ;
          const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
          const price = deriveUsdcPrice(chainPrice, p.token0Lower, p.token1Lower);
          if (price <= 0) return;
          cachedWethPrice = price; p.rawPrice = chainPrice; p.priceInUSDC = price; p.priceInUSDT = price / cachedUsdtInUsdc;
          p.sqrtPriceX96 = slot0[0]; p.tick = slot0[1]; maybeRefreshTicks(p, tickCache);
          const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
          p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
          stampPool(p, lastBlockNumber); refreshAllPoolPrices();
        }).catch(() => {});
      }
      if (needStable) {
        client.readContract({ address: USDC_USDT_POOL_OBJ.id, abi: POOL_ABI, functionName: 'slot0' }).then(slot0 => {
          const p = USDC_USDT_POOL_OBJ;
          const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
          const usdtPrice = deriveUsdtInUsdc(chainPrice, p.token0Lower, p.token1Lower);
          if (usdtPrice < 0.98 || usdtPrice > 1.02) return;
          cachedUsdtInUsdc = usdtPrice; p.rawPrice = chainPrice; p.priceInUSDC = usdtPrice; p.priceInUSDT = 1;
          p.sqrtPriceX96 = slot0[0]; p.tick = slot0[1]; maybeRefreshTicks(p, tickCache); stampPool(p, lastBlockNumber); refreshAllPoolPrices();
        }).catch(() => { if (!cachedUsdtInUsdc) { cachedUsdtInUsdc = 1.0; refreshAllPoolPrices(); } });
      }
    }, 1000);
  };
  // ===== INITIAL REFERENCE PRICE FETCH =====
  (() => {
    client.readContract({ address: WETH_USDC_POOL_OBJ.id, abi: POOL_ABI, functionName: 'slot0' }).then(slot0 => {
      const p = WETH_USDC_POOL_OBJ;
      const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
      const price = deriveUsdcPrice(chainPrice, p.token0Lower, p.token1Lower);
      if (price <= 0) return;
      cachedWethPrice = price; p.rawPrice = chainPrice; p.priceInUSDC = price; p.priceInUSDT = price / cachedUsdtInUsdc;
      p.sqrtPriceX96 = slot0[0]; p.tick = slot0[1]; maybeRefreshTicks(p, tickCache);
      const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
      p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
      stampPool(p, 0); refreshAllPoolPrices();
    }).catch(() => {});
    client.readContract({ address: USDC_USDT_POOL_OBJ.id, abi: POOL_ABI, functionName: 'slot0' }).then(slot0 => {
      const p = USDC_USDT_POOL_OBJ;
      const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
      const usdtPrice = deriveUsdtInUsdc(chainPrice, p.token0Lower, p.token1Lower);
      if (usdtPrice > 0.98 && usdtPrice < 1.02) cachedUsdtInUsdc = usdtPrice; else cachedUsdtInUsdc = 1.0;
      p.rawPrice = chainPrice; p.priceInUSDC = cachedUsdtInUsdc; p.priceInUSDT = 1;
      p.sqrtPriceX96 = slot0[0]; p.tick = slot0[1]; maybeRefreshTicks(p, tickCache); stampPool(p, 0);
      refreshAllPoolPrices(); broadcastStable(); startSeedInterval();
    }).catch(() => { if (!cachedUsdtInUsdc) cachedUsdtInUsdc = 1.0; refreshAllPoolPrices(); startSeedInterval(); });
  })();
  // ===== QUEUED SWAP EVENT PROCESSING =====
  client.watchEvent({
    address: ALL_ADDRS,
    events: [parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'), parseAbiItem('event Swap(address indexed sender, uint amount0In, uint amount1In, uint amount0Out, uint amount1Out, address indexed to)')],
    onLogs: (logs) => {
      if (!logs.length) return;
      const recvAt = Date.now();
      const gapMs = lastLogRecvAt ? recvAt - lastLogRecvAt : 0;
      lastLogRecvAt = recvAt;
      logQueue.push(...logs);
      if (isProcessing) return;
      isProcessing = true;
      try {
        while (logQueue.length > 0) {
          const queued = logQueue.splice(0, logQueue.length);
          const rank = (addr: string) => { const l = addr.toLowerCase(); if (l === WETH_USDC_POOL_OBJ.id.toLowerCase()) return 0; if (l === USDC_USDT_POOL_OBJ.id.toLowerCase()) return 1; return 2; };
          queued.sort((a, b) => { const blockDiff = Number(a.blockNumber) - Number(b.blockNumber); if (blockDiff !== 0) return blockDiff; const rankDiff = rank(a.address) - rank(b.address); if (rankDiff !== 0) return rankDiff; return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0); });
          const blockGroups = new Map<number, any[]>();
          for (const log of queued) { const block = Number(log.blockNumber); if (!blockGroups.has(block)) blockGroups.set(block, []); blockGroups.get(block)!.push(log); }
          for (const [blockNumber, batch] of blockGroups) {
            lastBlockNumber = blockNumber;
            try { baseserver?.recordSwapLogs(batch.length, lastBlockNumber, 'engine1', batch.map(l => l.address)); } catch {}
            const touchedAddrs = new Set<string>();
            const baseTokens = new Map<string, Set<string>>();
            let wethUpdated = false; let stableUpdated = false;
            for (const log of batch) {
              const pool = addrToPool.get(log.address.toLowerCase());
              if (!pool) continue;
              const args = log.args ?? {};
              if (args.sqrtPriceX96 !== undefined) {
                if (!args.sqrtPriceX96) continue;
                pool.sqrtPriceX96 = args.sqrtPriceX96;
                if (args.liquidity !== undefined) pool.liquidity = args.liquidity;
                if (args.tick !== undefined) pool.tick = Number(args.tick);
                maybeRefreshTicks(pool, tickCache);
                const chainPrice = getPriceFromSqrtX96(args.sqrtPriceX96, pool.dec0, pool.dec1);
                const poolId = pool.id.toLowerCase();
                if (poolId === WETH_USDC_POOL_OBJ.id.toLowerCase()) {
                  const price = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower);
                  if (price > 0) { cachedWethPrice = price; pool.rawPrice = chainPrice; pool.priceInUSDC = price; pool.priceInUSDT = price / cachedUsdtInUsdc; wethUpdated = true; lastWethSwap = Date.now(); clearSeedInterval(); stampPool(pool, lastBlockNumber); }
                  continue;
                }
                if (poolId === USDC_USDT_POOL_OBJ.id.toLowerCase()) {
                  const usdtPrice = deriveUsdtInUsdc(chainPrice, pool.token0Lower, pool.token1Lower);
                  if (usdtPrice > 0.98 && usdtPrice < 1.02) { cachedUsdtInUsdc = usdtPrice; pool.rawPrice = chainPrice; pool.priceInUSDC = usdtPrice; pool.priceInUSDT = 1; stableUpdated = true; lastStableSwap = Date.now(); clearSeedInterval(); stampPool(pool, lastBlockNumber); }
                  continue;
                }
                pool.rawPrice = chainPrice;
                pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower);
                pool.priceInUSDT = pool.priceInUSDC / cachedUsdtInUsdc;
                stampPool(pool, lastBlockNumber);
                touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, pool);
              } else {
                const poolId = pool.id.toLowerCase();
                if (!v2Seeded.has(poolId)) { const pending = pendingV2Logs.get(poolId) ?? []; pending.push(log); pendingV2Logs.set(poolId, pending); continue; }
                if (!applyV2Swap(pool, log)) continue;
                touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, pool);
              }
              const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPrice);
              pool.liquidityUSDC = s.minUSDC; pool.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC;
            }
            // ===== BASE TOKEN DEPENDENCY REFRESH =====
            if (baseTokens.size > 0) {
              for (const [baseToken, poolIds] of baseTokens) {
                for (const p of poolArray) {
                  const poolId = p.id.toLowerCase();
                  if (touchedAddrs.has(poolId)) continue;
                  if (p.token0Lower !== baseToken && p.token1Lower !== baseToken && !poolIds.has(poolId)) continue;
                  if (p.rawPrice <= 0) continue;
                  p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
                  p.priceInUSDT = p.priceInUSDC / cachedUsdtInUsdc;
                  const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
                  p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
                  addBaseToken(baseTokens, baseToken, p.id);
                }
              }
            }
            // ===== WETH REFERENCE PRICE REFRESH =====
            if (wethUpdated) {
              for (const p of poolArray) {
                const poolId = p.id.toLowerCase();
                if (touchedAddrs.has(poolId)) continue;
                if (p.token0Lower !== WETH && p.token1Lower !== WETH) continue;
                if (p.rawPrice <= 0) continue;
                p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
                p.priceInUSDT = p.priceInUSDC / cachedUsdtInUsdc;
                const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
                p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
                touchedAddrs.add(poolId);
                if (p.token0Lower !== WETH) addBaseToken(baseTokens, p.token0Lower, p.id);
                else if (p.token1Lower !== WETH) addBaseToken(baseTokens, p.token1Lower, p.id);
              }
            }
            // ===== STABLECOIN REFERENCE PRICE REFRESH =====
            if (stableUpdated) {
              const stableChanged = Math.abs(cachedUsdtInUsdc - 1.0) > 0.0005;
              if (stableChanged) {
                for (const p of poolArray) {
                  const poolId = p.id.toLowerCase();
                  if (touchedAddrs.has(poolId)) continue;
                  if (p.rawPrice <= 0) continue;
                  p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
                  p.priceInUSDT = p.priceInUSDC / cachedUsdtInUsdc;
                  const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPrice);
                  p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
                  touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, p);
                }
              }
            }
            // ===== RESTART REFERENCE PRICE SEEDING =====
            setTimeout(() => { const now = Date.now(); if (now - lastWethSwap > 1000 || now - lastStableSwap > 1000) startSeedInterval(); }, 1100);
            // ===== ARBITRAGE MATRIX SCAN =====
            const t0 = performance.now();
            try { scanBlockArbitrageMatrix(lastBlockNumber, cachedGasPrice, cachedUsdtInUsdc, cachedWethPrice, touchedAddrs, baseTokens); }
            catch (err) { console.error('[BASE1] Scan error:', err); }
            const scanMs = performance.now() - t0;
            if (scanMs > 20) console.log(`[SCAN SLOW] engine1 block=${lastBlockNumber} scanMs=${scanMs.toFixed(2)}ms touched=${touchedAddrs.size}`);
            try { baseserver?.broadcastUpdates('engine1'); } catch {}
            touchedAddrs.clear(); baseTokens.clear();
          }
        }
      } finally { isProcessing = false; }
    },
  });
  // ===== INITIALIZE V2 RESERVES =====
  seedV2Reserves().catch(err => { console.error('[BASE1] V2 initialization error:', err); });
};

export function getPriceFromSqrtX96(sqrtX96: bigint, dec0: number, dec1: number): number {
  if (sqrtX96 <= 0n || !Number.isInteger(dec0) || !Number.isInteger(dec1) || dec0 < 0 || dec0 > 255 || dec1 < 0 || dec1 > 255) return 0;
  const Q192 = 1n << 192n; const SCALE = 10n ** 18n;
  let numerator = sqrtX96 * sqrtX96; let denominator = Q192;
  if (dec0 >= dec1) numerator *= 10n ** BigInt(dec0 - dec1);
  else denominator *= 10n ** BigInt(dec1 - dec0);
  const scaledPrice = (numerator * SCALE + denominator / 2n) / denominator;
  const price = Number(scaledPrice) / 1e18;
  return Number.isFinite(price) && price > 0 ? price : 0;
}


function getSmallPool(
  pathPools: any[],
  tokenPricesUSDC?: ReadonlyMap<string, number>
): { pool: any | null; minUSDC: number } {
  if (!Array.isArray(pathPools) || pathPools.length === 0) {
    return { pool: null, minUSDC: 0 };
  }

  let smallest: any = null;
  let smallestLiq = Infinity;

  // for loop, not for-of - no iterator allocation
  for (let i = 0; i < pathPools.length; i++) {
    const p = pathPools[i];
    if (!p) continue;

    // Cached - 0.002ms on hit
    const minUSDC = getLiquidityStats(p, undefined, undefined, tokenPricesUSDC).minUSDC;

    // minUSDC is already Math.min(side0, side1), and 0 if either side invalid
    // So one check replaces 4 checks + Math.min()
    if (!Number.isFinite(minUSDC) || minUSDC <= 0) continue;

    if (minUSDC < smallestLiq) {
      smallestLiq = minUSDC;
      smallest = p;
    }
  }

  // Same return shape, same conservative selection
  return smallest ? { pool: smallest, minUSDC: smallestLiq } : { pool: null, minUSDC: 0 };
}

export const getAmountOutV2 = (amountIn: bigint, reserveIn: bigint, reserveOut: bigint, fee: number): bigint => {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || !Number.isInteger(fee) || fee < 0 || fee >= 1_000_000) return 0n;
  const feeDenom = 1_000_000n; const feeMultiplier = feeDenom - BigInt(fee); const amountInWithFee = amountIn * feeMultiplier;
  return (amountInWithFee * reserveOut) / (reserveIn * feeDenom + amountInWithFee);
};
export const getAmountOutV3Estimate = (pool: any, amountIn: bigint, zeroToOne: boolean): bigint => {
  if (!pool || !pool.liquidity || !pool.sqrtPriceX96 || amountIn <= 0n) return 0n;
  try {
    const Q96 = 1n << 96n; const FEE_DENOM = 1_000_000n;
    let L = BigInt(pool.liquidity); let sqrtP = BigInt(pool.sqrtPriceX96); let remainingIn = amountIn; let amountOut = 0n; let tick = Number(pool.tick ?? 0);
    const fee = BigInt(pool.fee ?? 3000);
    if (fee < 0n || fee >= FEE_DENOM || L <= 0n || sqrtP <= 0n || !Number.isInteger(tick)) return 0n;
    // ===== ROUNDING HELPERS =====
    const divRoundingUp = (numerator: bigint, denominator: bigint): bigint => { if (denominator <= 0n) return 0n; return (numerator + denominator - 1n) / denominator; };
    const amount0Delta = (liquidity: bigint, sqrtA: bigint, sqrtB: bigint): bigint => { if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA]; return divRoundingUp(liquidity * (sqrtB - sqrtA) * Q96, sqrtB * sqrtA); };
    const amount1Delta = (liquidity: bigint, sqrtA: bigint, sqrtB: bigint): bigint => { if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA]; return divRoundingUp(liquidity * (sqrtB - sqrtA), Q96); };
    // ===== SORTED TICK CACHE =====
    let tickEntries = Array.isArray(pool._sortedTicks) ? pool._sortedTicks : [];
    if (tickEntries.length === 0 && pool.ticks && typeof pool.ticks === 'object') {
      const rebuiltTicks: any[] = [];
      for (const [tickKey, tickData] of Object.entries(pool.ticks) as [string, any][]) {
        const tickValue = Number(tickKey);
        if (!Number.isInteger(tickValue) || !tickData || tickData.liquidityNet == null || tickData.sqrtPriceX96 == null) continue;
        try {
          const liquidityNet = BigInt(tickData.liquidityNet); const sqrtPriceX96 = BigInt(tickData.sqrtPriceX96);
          if (sqrtPriceX96 <= 0n) continue;
          rebuiltTicks.push({ tick: tickValue, liquidityNet, sqrtPriceX96 });
        } catch { continue; }
      }
      rebuiltTicks.sort((a, b) => a.tick - b.tick);
      pool._sortedTicks = rebuiltTicks; tickEntries = rebuiltTicks;
    }
    // ===== END SORTED TICK CACHE =====
    if (!tickEntries.length) return 0n;
    // ===== BINARY SEARCH: FIND NEXT INITIALIZED TICK =====
    const findNextTick = () => {
      let lo = 0; let hi = tickEntries.length - 1; let idx = -1;
      if (zeroToOne) {
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (tickEntries[mid].tick < tick) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
        return idx >= 0 ? tickEntries[idx] : null;
      } else {
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (tickEntries[mid].tick > tick) { idx = mid; hi = mid - 1; } else lo = mid + 1; }
        return idx >= 0 ? tickEntries[idx] : null;
      }
    };
    // ===== END BINARY SEARCH =====
    // ===== PARTIAL SWAP WITHIN CURRENT TICK RANGE =====
    const executePartialSwap = (amountInWithFee: bigint): boolean => {
      if (amountInWithFee <= 0n) return false;
      if (zeroToOne) {
        const denominator = L * Q96 + amountInWithFee * sqrtP;
        if (denominator <= 0n) return false;
        const sqrtNext = divRoundingUp(L * Q96 * sqrtP, denominator);
        if (sqrtNext <= 0n || sqrtNext > sqrtP) return false;
        amountOut += L * (sqrtP - sqrtNext) / Q96;
      } else {
        const sqrtNext = sqrtP + amountInWithFee * Q96 / L;
        if (sqrtNext < sqrtP) return false;
        amountOut += L * (sqrtNext - sqrtP) * Q96 / (sqrtNext * sqrtP);
      }
      remainingIn = 0n; return true;
    };
    // ===== END PARTIAL SWAP =====
    // ===== V3 SWAP SIMULATION =====
    for (let step = 0; step < 100; step++) {
      if (remainingIn <= 0n) break;
      if (L <= 0n) return 0n;
      const amountInWithFee = remainingIn * (FEE_DENOM - fee) / FEE_DENOM;
      if (amountInWithFee <= 0n) return 0n;
      // ===== FIND NEXT TICK =====
      const next = findNextTick();
      if (!next) return 0n;
      // ===== NEXT TICK =====
      const sqrtTarget = BigInt(next.sqrtPriceX96);
      if (sqrtTarget <= 0n) return 0n;
      if (zeroToOne ? sqrtTarget >= sqrtP : sqrtTarget <= sqrtP) return 0n;
      let amountInNet: bigint; let amountOutToTick: bigint;
      if (zeroToOne) { amountInNet = amount0Delta(L, sqrtTarget, sqrtP); amountOutToTick = L * (sqrtP - sqrtTarget) / Q96; }
      else { amountInNet = amount1Delta(L, sqrtP, sqrtTarget); amountOutToTick = L * (sqrtTarget - sqrtP) * Q96 / (sqrtTarget * sqrtP); }
      // ===== INPUT REQUIRED TO REACH TICK =====
      const amountInToTick = divRoundingUp(amountInNet * FEE_DENOM, FEE_DENOM - fee);
      // ===== SWAP DOES NOT REACH NEXT TICK =====
      if (remainingIn < amountInToTick) { if (!executePartialSwap(amountInWithFee)) return 0n; break; }
      // ===== CROSS INITIALIZED TICK =====
      remainingIn -= amountInToTick; amountOut += amountOutToTick; sqrtP = sqrtTarget;
      const liquidityNet = BigInt(next.liquidityNet);
      L = zeroToOne ? L - liquidityNet : L + liquidityNet;
      tick = zeroToOne ? next.tick - 1 : next.tick;
      if (remainingIn === 0n) break;
      if (L <= 0n) return 0n;
    }
    // ===== FINAL VALIDATION =====
    if (remainingIn > 0n) return 0n;
    return amountOut;
  } catch { return 0n; }
};

// --- Your optimizePathLoan: UNCHANGED, only calls new V3 function ---


export const optimizePathLoan = (pathPools: any[], pathTokens: `0x${string}`[], gasWei: bigint, cachedWethPrice: number, spreadBps: number, tokenPricesUSDC?: ReadonlyMap<string, number>) => {
  try {
    if (!Array.isArray(pathPools) || !Array.isArray(pathTokens) || typeof gasWei !== 'bigint') return ZERO_OPT;
    const pathLen = pathPools.length;
    if (pathLen < 2 || pathLen > 3 || pathTokens.length !== pathLen + 1) return ZERO_OPT;
    if (gasWei < 0n || !Number.isFinite(spreadBps) || spreadBps <= 0) return ZERO_OPT;
    if (!Number.isFinite(cachedWethPrice) || cachedWethPrice <= 0 || !Number.isFinite(cachedUsdtInUsdc) || cachedUsdtInUsdc <= 0) return ZERO_OPT;

    // No map(), no toLowerCase() x3 - use top constants
    const borrowLower = pathTokens[0].toLowerCase();
    const isBorrowWETH = borrowLower === WETH_L;
    const isBorrowUSDC = borrowLower === USDC_L;
    const isBorrowUSDT = borrowLower === USDT_L;
    if (!isBorrowWETH && !isBorrowUSDC && !isBorrowUSDT) return ZERO_OPT;
    if (pathTokens[pathLen].toLowerCase() !== borrowLower) return ZERO_OPT;

    // Steps - no object spread, no extra toLowerCase()
    // Reuse small fixed arrays instead of allocating
    const stepPool: any[] = [null, null, null];
    const stepIsV2: boolean[] = [false, false, false];
    const stepZeroToOne: boolean[] = [false, false, false];
    const stepReserveIn: bigint[] = [0n, 0n, 0n];
    const stepReserveOut: bigint[] = [0n, 0n, 0n];
    const stepFee: number[] = [0, 0, 0];

    for (let i = 0; i < pathLen; i++) {
      const pool = pathPools[i];
      if (!pool || !pool.id) return ZERO_OPT;
      const tokenIn = i === 0 ? borrowLower : pathTokens[i].toLowerCase();
      const tokenOut = pathTokens[i + 1].toLowerCase();
      // token0Lower / token1Lower are ALREADY lower - do NOT toLowerCase() again
      const token0 = pool.token0Lower;
      const token1 = pool.token1Lower;
      if (!token0 || !token1 || token0 === token1) return ZERO_OPT;
      const zeroToOne = token0 === tokenIn;
      if (!((zeroToOne && token1 === tokenOut) || (!zeroToOne && token0 === tokenOut && token1 === tokenIn))) return ZERO_OPT;
      if (pool.protocol !== 'V2' && pool.protocol !== 'V3') return ZERO_OPT;

      stepPool[i] = pool;
      stepZeroToOne[i] = zeroToOne;
      if (pool.protocol === 'V2') {
        if (typeof pool.reserve0 !== 'bigint' || typeof pool.reserve1 !== 'bigint' || pool.reserve0 <= 0n || pool.reserve1 <= 0n) return ZERO_OPT;
        stepIsV2[i] = true;
        stepReserveIn[i] = zeroToOne ? pool.reserve0 : pool.reserve1;
        stepReserveOut[i] = zeroToOne ? pool.reserve1 : pool.reserve0;
        stepFee[i] = pool.fee;
      } else {
        if (!pool.sqrtPriceX96 || !pool.liquidity) return ZERO_OPT;
        // Avoid BigInt() if already bigint
        const sqrtP = typeof pool.sqrtPriceX96 === 'bigint' ? pool.sqrtPriceX96 : BigInt(pool.sqrtPriceX96);
        const liq = typeof pool.liquidity === 'bigint' ? pool.liquidity : BigInt(pool.liquidity);
        if (sqrtP <= 0n || liq <= 0n) return ZERO_OPT;
        stepIsV2[i] = false;
      }
    }

    const { pool: smallestPool, minUSDC: smallLiqOneSide } = getSmallPool(pathPools, tokenPricesUSDC);
    if (!smallestPool || !Number.isFinite(smallLiqOneSide) || smallLiqOneSide <= 0) return ZERO_OPT;

    const maxTotalImpact = Math.max(0, (spreadBps - 20) / 10000);
    if (maxTotalImpact <= 0) return ZERO_OPT;

    // No filter().map().sort().Set() - single pass, already sorted, dedupe by last value
    const range = spreadBps > 1000 ? IMPACT_LARGE : IMPACT_SMALL;
    const uniqueTestUSD: number[] = [];
    let lastFloored = -1;
    for (let i = 0; i < range.length; i++) {
      const imp = range[i];
      if (imp > maxTotalImpact || imp > 0.1) continue;
      const usd = smallLiqOneSide * imp;
      if (!Number.isFinite(usd) || usd < 20) continue;
      const floored = Math.floor(usd);
      if (floored === lastFloored) continue;
      lastFloored = floored;
      uniqueTestUSD.push(floored);
    }
    if (!uniqueTestUSD.length) return ZERO_OPT;

    const wethPriceMicros = BigInt(Math.round(cachedWethPrice * 1_000_000));
    const usdtPriceMicros = BigInt(Math.round(cachedUsdtInUsdc * 1_000_000));
    if (wethPriceMicros <= 0n || usdtPriceMicros <= 0n) return ZERO_OPT;

    const firstPool = pathPools[0];
    const borrowScale = firstPool.token0Lower === borrowLower ? BigInt(firstPool.scalar0) : BigInt(firstPool.scalar1);
    if (borrowScale <= 0n) return ZERO_OPT;

    const gasCostUSDCMicros = (gasWei * wethPriceMicros + WETH_SCALE_C - 1n) / WETH_SCALE_C;

    let bestProfitMicros = 0n;
    let bestInputAmount = 0n;
    let bestHopOuts: bigint[] | null = null;   // AMEND: track winning per-hop outputs

    for (let u = 0; u < uniqueTestUSD.length; u++) {
      const usd = uniqueTestUSD[u];
      const usdMicros = BigInt(Math.floor(usd * 1_000_000));
      // Inline usdToInputAmount - no closure call
      let amountIn: bigint;
      if (isBorrowUSDC) amountIn = (usdMicros * borrowScale) / MICROS_C;
      else if (isBorrowUSDT) amountIn = (usdMicros * borrowScale) / usdtPriceMicros;
      else amountIn = (usdMicros * borrowScale) / wethPriceMicros;
      if (amountIn <= 0n) continue;

      let curAmt = amountIn;
      let valid = true;
      const hopOuts: bigint[] = new Array(pathLen);   // AMEND: per-hop outputs
      for (let i = 0; i < pathLen; i++) {
        if (stepIsV2[i]) curAmt = getAmountOutV2(curAmt, stepReserveIn[i], stepReserveOut[i], stepFee[i]);
        else curAmt = getAmountOutV3Estimate(stepPool[i], curAmt, stepZeroToOne[i]);
        if (curAmt <= 0n) { valid = false; break; }
        hopOuts[i] = curAmt;   // AMEND: save hop output
      }
      if (!valid) continue;

      const profitAmount = curAmt - amountIn;
      if (profitAmount <= 0n) continue;

      // Inline profitToUSDCMicros
      let grossProfitMicros: bigint;
      if (isBorrowUSDC) grossProfitMicros = (profitAmount * MICROS_C) / borrowScale;
      else if (isBorrowUSDT) grossProfitMicros = (profitAmount * usdtPriceMicros) / borrowScale;
      else grossProfitMicros = (profitAmount * wethPriceMicros) / borrowScale;

      const netProfitMicros = grossProfitMicros - gasCostUSDCMicros;
      if (netProfitMicros > bestProfitMicros) {
        bestProfitMicros = netProfitMicros;
        bestInputAmount = amountIn;
        bestHopOuts = hopOuts;   // AMEND: remember winning hop outputs
      }
    }

    if (bestInputAmount <= 0n || bestProfitMicros <= 0n || !bestHopOuts) return ZERO_OPT;
    const finalProfitUSDC = Number(bestProfitMicros) / 1_000_000;
    if (!Number.isFinite(finalProfitUSDC)) return ZERO_OPT;

    // AMEND: 1% slippage per hop → amountOutMin per leg
    const hopMinOuts: bigint[] = bestHopOuts.map(out => (out * 99n) / 100n);
    return { bestInputAmount, finalProfitUSDC, hopMinOuts };
  } catch { return ZERO_OPT; }
};
// --- 4. SCANNER  HELPER---
function insertTopBySpread<T extends { spread: number }>(items: T[], candidate: T, limit: number): void {
  let index = items.length;
  if (index === limit) {
    if (!(candidate.spread - items[index - 1].spread > 0)) return;
    index--;
  } else {
    items.push(candidate);
  }
  // Stable descending insertion.
  // Equal spreads retain their original discovery order.
  while (index > 0 && candidate.spread - items[index - 1].spread > 0) {
    if (index < limit) {
      items[index] = items[index - 1];
    }
    index--;
  }
  items[index] = candidate;
}


// --- 4. SCANNER ---
export function scanBlockArbitrageMatrix(lastBlockNumber: number, cachedGasPrice: bigint, cachedUsdtInUsdc: number, cachedWethPrice: number, touchedAddrs: Set<string>, baseTokens: Map<string, Set<string>>): void {
  if (touchedAddrs.size === 0) return;
  const GAS_LIMIT_DIRECT = 280000n;
  const GAS_LIMIT_TRI = 420000n;
  const TOP_N_DIRECT = 20;
  const TOP_N_TRI = 15;
  const gasWeiDirect = cachedGasPrice * GAS_LIMIT_DIRECT;
  const gasWeiTri = cachedGasPrice * GAS_LIMIT_TRI;
  // ===== BASE POOL IDS =====
  // Rebuilt each scan to remain correct if baseTokens changes.
  const basePoolIds = new Set<string>();
  for (const poolIds of baseTokens.values()) {
    for (const id of poolIds) {
      basePoolIds.add(id.toLowerCase());
    }
  }
  // ===== 1. DIRECT =====
  const topJobs: any[] = [];
  for (const pools of pairGroups.values()) {
    const poolCount = pools.length;
    if (poolCount < 2) continue;
    // TRIGGER: touched ONLY.
    let hasTouched = false;
    for (let k = 0; k < poolCount; k++) {
      const p = pools[k];
      const idL = p.idLower ?? (p.idLower = p.id.toLowerCase());
      if (touchedAddrs.has(idL)) {
        hasTouched = true;
        break;
      }
    }
    if (!hasTouched) continue;
    const firstPool = pools[0];
    const tokenA = firstPool.token0 as `0x${string}`;
    const tokenB = firstPool.token1 as `0x${string}`;
    const tokenAL = firstPool.token0Lower ?? tokenA.toLowerCase();
    const tokenBL = firstPool.token1Lower ?? tokenB.toLowerCase();
    // Borrow eligibility checked once per group.
    const canBorrowUSDC = USDC_L === tokenAL || USDC_L === tokenBL;
    const canBorrowWETH = WETH_L === tokenAL || WETH_L === tokenBL;
    if (!canBorrowUSDC && !canBorrowWETH) continue;
    for (let i = 0; i < poolCount; i++) {
      const pool1 = pools[i];
      const price1 = pool1.priceInUSDC;
      if (price1 <= 0) continue;
      const id1L = pool1.idLower ?? (pool1.idLower = pool1.id.toLowerCase());
      const pool1IsTouched = touchedAddrs.has(id1L);
      const pool1IsBase = basePoolIds.has(id1L);
      for (let j = i + 1; j < poolCount; j++) {
        const pool2 = pools[j];
        if (pool1.id === pool2.id) continue;
        const price2 = pool2.priceInUSDC;
        if (price2 <= 0) continue;
        const id2L = pool2.idLower ?? (pool2.idLower = pool2.id.toLowerCase());
        const pool2IsTouched = touchedAddrs.has(id2L);
        const pool2IsBase = basePoolIds.has(id2L);
        // Preserve original comparison rules.
        if (!(pool1IsTouched || pool1IsBase || pool2IsTouched || pool2IsBase)) continue;
        const minPrice = price1 < price2 ? price1 : price2;
        const diff = Math.abs(price1 - price2) / minPrice;
        if (diff < 0.003) continue;
        const buyPool = price1 < price2 ? pool1 : pool2;
        const sellPool = price1 < price2 ? pool2 : pool1;
        // USDC candidate.
        if (canBorrowUSDC && (topJobs.length < TOP_N_DIRECT || diff - topJobs[TOP_N_DIRECT - 1].spread > 0)) {
          insertTopBySpread(topJobs, { buyPool, sellPool, tokenA, tokenB, borrowAsset: USDC_Address as `0x${string}`, spread: diff }, TOP_N_DIRECT);
        }
        // WETH candidate.
        if (canBorrowWETH && (topJobs.length < TOP_N_DIRECT || diff - topJobs[TOP_N_DIRECT - 1].spread > 0)) {
          insertTopBySpread(topJobs, { buyPool, sellPool, tokenA, tokenB, borrowAsset: WETH_Address as `0x${string}`, spread: diff }, TOP_N_DIRECT);
        }
      }
    }
  }
  // topJobs is already sorted and capped at TOP_N_DIRECT.
  // No final sort or truncation required.
  // ===== 2. TRIANGULAR =====
  const topTri: any[] = [];
  for (const [contract, pools] of token1Groups) {
    const cl = contract.toLowerCase();
    if (cl === USDC_L || cl === WETH_L) continue;
    const poolCount = pools.length;
    if (poolCount < 2) continue;
    // TRIGGER: touched ONLY.
    let hasTouched = false;
    for (let k = 0; k < poolCount; k++) {
      const p = pools[k];
      const idL = p.idLower ?? (p.idLower = p.id.toLowerCase());
      if (touchedAddrs.has(idL)) {
        hasTouched = true;
        break;
      }
    }
    if (!hasTouched) continue;
    let minUSDC = Infinity;
    let maxUSDC = 0;
    let poolMinUSDC: any = null;
    let poolMaxUSDC: any = null;
    let minWETH = Infinity;
    let maxWETH = 0;
    let poolMinWETH: any = null;
    let poolMaxWETH: any = null;
    // Compare ALL pools, preserving original behaviour.
    // Removed unused touched/base membership checks here.
    for (let i = 0; i < poolCount; i++) {
      const p = pools[i];
      const price = p.priceInUSDC;
      if (price <= 0) continue;
      if (p.token0Lower === USDC_L || p.token1Lower === USDC_L) {
        if (price < minUSDC) {
          minUSDC = price;
          poolMinUSDC = p;
        }
        if (price > maxUSDC) {
          maxUSDC = price;
          poolMaxUSDC = p;
        }
      }
      if (p.token0Lower === WETH_L || p.token1Lower === WETH_L) {
        if (price < minWETH) {
          minWETH = price;
          poolMinWETH = p;
        }
        if (price > maxWETH) {
          maxWETH = price;
          poolMaxWETH = p;
        }
      }
    }
    if (!poolMinUSDC && !poolMinWETH) continue;
    // WETH -> TOKEN -> USDC
    if (poolMinWETH && poolMaxUSDC) {
      const spread = (maxUSDC - minWETH) / minWETH;
      if (spread > 0.003) {
        if (topTri.length < TOP_N_TRI || spread - topTri[TOP_N_TRI - 1].spread > 0) {
          insertTopBySpread(topTri, { poolBuy: poolMinWETH, poolSell: poolMaxUSDC, tokenA: USDC_Address as `0x${string}`, tokenB: contract as `0x${string}`, tokenC: WETH_Address as `0x${string}`, borrowAsset: WETH_Address as `0x${string}`, spread }, TOP_N_TRI);
        }
      }
    }
    // USDC -> TOKEN -> WETH
    if (poolMinUSDC && poolMaxWETH) {
      const spread = (maxWETH - minUSDC) / minUSDC;
      if (spread > 0.003) {
        if (topTri.length < TOP_N_TRI || spread - topTri[TOP_N_TRI - 1].spread > 0) {
          insertTopBySpread(topTri, { poolBuy: poolMinUSDC, poolSell: poolMaxWETH, tokenA: USDC_Address as `0x${string}`, tokenB: contract as `0x${string}`, tokenC: WETH_Address as `0x${string}`, borrowAsset: USDC_Address as `0x${string}`, spread }, TOP_N_TRI);
        }
      }
    }
  }
  // topTri is already sorted and capped at TOP_N_TRI.
  // ===== KEEP YOUR EXISTING TAIL BELOW THIS LINE UNCHANGED =====
  // Your existing optimizePathLoan processing goes here.
}
  
    // ===== 3. EXECUTE - SYNC ONLY, NO AWAIT =====
    const allOpps: ArbOpportunity[] = [];

    for (let i = 0; i < topJobs.length; i++) {
      try {
        const j = topJobs[i];
        const r = processDirectPair(j.buyPool, j.sellPool, j.tokenA, j.tokenB, j.borrowAsset, gasWeiDirect, lastBlockNumber, cachedWethPrice);
        if (r && r.profitUSDC > MIN_PROFIT) allOpps.push(r);
      } catch {}
    }

    for (let i = 0; i < topTri.length; i++) {
      try {
        const c = topTri[i];
        const r = processTriPair(c.tokenA, c.tokenB, c.tokenC, c.poolBuy, c.poolSell, c.borrowAsset, gasWeiTri, lastBlockNumber, cachedWethPrice);
        if (r && r.profitUSDC > MIN_PROFIT) allOpps.push(r);
      } catch {}
    }

    if (allOpps.length === 0) return;
    allOpps.sort((a, b) => b.profitUSDC - a.profitUSDC);

    const usedTokens = new Set<string>();
    const winners: ArbOpportunity[] = [];
    for (const opp of allOpps) {
      const tokensInRoute = new Set<string>();
      opp.route.forEach((r: any) => { tokensInRoute.add(r.token0.toLowerCase()); tokensInRoute.add(r.token1.toLowerCase()); });
      tokensInRoute.delete(USDC_L); tokensInRoute.delete(WETH_L);
      const targetToken = Array.from(tokensInRoute)[0];
      if (!targetToken || usedTokens.has(targetToken)) continue;
      winners.push(opp); usedTokens.add(targetToken);
    }

    if (winners.length > 0) {
      winners.forEach(w => {
        try { arbitrageEngineEvents.emit('executeTrade', w); } catch {}
      });
    }
  } catch {}
}
function processDirectPair(
  buyPool: PoolObj,
  sellPool: PoolObj,
  tokenA: `0x${string}`,
  tokenB: `0x${string}`,
  borrowAsset: `0x${string}`,
  gasWei: bigint,
  block: number,
  cachedWethPrice: number
): ArbOpportunity | null {

  const borrowL = borrowAsset.toLowerCase();
  const tokenAL = tokenA.toLowerCase();
  const tokenIn = borrowAsset;
  const tokenOut = borrowL === tokenAL ? tokenB : tokenA;

  const buy = getDir(buyPool, tokenIn, tokenOut);
  if (!buy) return null;
  const sell = getDir(sellPool, tokenOut, tokenIn);
  if (!sell) return null;

  const priceBuy = buyPool.priceInUSDC;
  const priceSell = sellPool.priceInUSDC;
  if (priceBuy <= 0 || priceSell <= 0) return null;

  const minP = priceBuy < priceSell ? priceBuy : priceSell;
  const spreadBps = Math.floor(Math.abs(priceBuy - priceSell) / minP * 10000);

  const pathPools = [buyPool, sellPool];
  const pathTokens = [tokenIn, tokenOut, tokenIn] as `0x${string}`[];

  const opt = optimizePathLoan(pathPools, pathTokens, gasWei, cachedWethPrice, spreadBps);
  if (!opt || opt.finalProfitUSDC <= 0) return null;
  // AMEND: require per-hop minOut — refuse opp rather than send minOut=0
  if (!opt.hopMinOuts || opt.hopMinOuts.length !== 2) return null;

  // AMEND: Aerodrome V2 stable flag (USDC+USDT = stable, else volatile)
  const stableOf = (p: PoolObj): boolean => {
    if (p.protocolId !== PROTOCOL_ID.AERODROME_V2) return false;
    const t0 = (p as any).token0Lower ?? p.token0.toLowerCase();
    const t1 = (p as any).token1Lower ?? p.token1.toLowerCase();
    return (t0 === USDC_L || t0 === USDT_L) && (t1 === USDC_L || t1 === USDT_L);
  };

  return {
    type: "DIRECT",
    direction: borrowAsset,
    profitUSDC: opt.finalProfitUSDC,
    inputAmount: opt.bestInputAmount.toString(),
    borrowAsset,
    borrowAmount: opt.bestInputAmount.toString(),
    route: [
      { dex: buyPool.dexName, protocolId: buyPool.protocolId, router: buyPool.router, pool: buyPool.id, token0: buyPool.token0, token1: buyPool.token1, tokenIn: buy.in, tokenOut: buy.out, zeroToOne: buy.zeroToOne,
        // AMEND: routing params
        fee: buyPool.fee, stable: stableOf(buyPool), amountOutMin: opt.hopMinOuts[0].toString() },
      { dex: sellPool.dexName, protocolId: sellPool.protocolId, router: sellPool.router, pool: sellPool.id, token0: sellPool.token0, token1: sellPool.token1, tokenIn: sell.in, tokenOut: sell.out, zeroToOne: sell.zeroToOne,
        // AMEND: routing params
        fee: sellPool.fee, stable: stableOf(sellPool), amountOutMin: opt.hopMinOuts[1].toString() }
    ],
    block,
    timestamp: Date.now()
  };
}

function processTriPair(
  tokenA: `0x${string}`, // USDC
  tokenB: `0x${string}`, // tokenX
  tokenC: `0x${string}`, // WETH
  poolBuy: PoolObj,
  poolSell: PoolObj,
  borrowAsset: `0x${string}`,
  gasWei: bigint,
  block: number,
  cachedWethPrice: number
): ArbOpportunity | null {

  const borrowL = borrowAsset.toLowerCase();
  const tokenAL = tokenA.toLowerCase();
  const tokenCL = tokenC.toLowerCase();

  const isUsdcStart = borrowL === tokenAL;
  const isWethStart = borrowL === tokenCL;
  if (!isUsdcStart && !isWethStart) return null;

  // Reuse static WETH/USDC pool object - no spread copy
  const poolReturnAsset = WETH_USDC_POOL_OBJ as PoolObj;

  let leg1, leg2, leg3;
  let pathTokens: `0x${string}`[];

  if (isUsdcStart) {
    leg1 = getDir(poolBuy, tokenA, tokenB); // USDC -> TOKEN
    if (!leg1) return null;
    leg2 = getDir(poolSell, tokenB, tokenC); // TOKEN -> WETH
    if (!leg2) return null;
    leg3 = getDir(poolReturnAsset, tokenC, tokenA); // WETH -> USDC
    if (!leg3) return null;
    pathTokens = [tokenA, tokenB, tokenC, tokenA];
  } else {
    leg1 = getDir(poolBuy, tokenC, tokenB); // WETH -> TOKEN
    if (!leg1) return null;
    leg2 = getDir(poolSell, tokenB, tokenA); // TOKEN -> USDC
    if (!leg2) return null;
    leg3 = getDir(poolReturnAsset, tokenA, tokenC); // USDC -> WETH
    if (!leg3) return null;
    pathTokens = [tokenC, tokenB, tokenA, tokenC];
  }

  // Fast route continuity check using cached dirs, not route array yet
  if (leg1.out.toLowerCase() !== leg2.in.toLowerCase() || leg2.out.toLowerCase() !== leg3.in.toLowerCase()) return null;

  const priceBuy = poolBuy.priceInUSDC;
  const priceSell = poolSell.priceInUSDC;
  if (priceBuy <= 0 || priceSell <= 0) return null;

  const minP = priceBuy < priceSell ? priceBuy : priceSell;
  const spreadBps = Math.floor(Math.abs(priceBuy - priceSell) / minP * 10000);

  const pathPools = [poolBuy, poolSell, poolReturnAsset];

  const opt = optimizePathLoan(pathPools, pathTokens, gasWei, cachedWethPrice, spreadBps);
  if (!opt || opt.finalProfitUSDC <= 0.5) return null;
  // AMEND: require 3 hop min-outs — refuse opp rather than send minOut=0
  if (!opt.hopMinOuts || opt.hopMinOuts.length !== 3) return null;

  // AMEND: Aerodrome V2 stable flag (USDC+USDT = stable, else volatile)
  const stableOf = (p: PoolObj): boolean => {
    if (p.protocolId !== PROTOCOL_ID.AERODROME_V2) return false;
    const t0 = (p as any).token0Lower ?? p.token0.toLowerCase();
    const t1 = (p as any).token1Lower ?? p.token1.toLowerCase();
    return (t0 === USDC_L || t0 === USDT_L) && (t1 === USDC_L || t1 === USDT_L);
  };

  return {
    type: "TRIANGULAR",
    direction: borrowAsset,
    profitUSDC: opt.finalProfitUSDC,
    inputAmount: opt.bestInputAmount.toString(),
    borrowAsset,
    borrowAmount: opt.bestInputAmount.toString(),
    route: [
      { dex: poolBuy.dexName, protocolId: poolBuy.protocolId, router: poolBuy.router, pool: poolBuy.id, token0: poolBuy.token0, token1: poolBuy.token1, tokenIn: leg1.in, tokenOut: leg1.out, zeroToOne: leg1.zeroToOne,
        // AMEND: routing params
        fee: poolBuy.fee, stable: stableOf(poolBuy), amountOutMin: opt.hopMinOuts[0].toString() },
      { dex: poolSell.dexName, protocolId: poolSell.protocolId, router: poolSell.router, pool: poolSell.id, token0: poolSell.token0, token1: poolSell.token1, tokenIn: leg2.in, tokenOut: leg2.out, zeroToOne: leg2.zeroToOne,
        // AMEND: routing params
        fee: poolSell.fee, stable: stableOf(poolSell), amountOutMin: opt.hopMinOuts[1].toString() },
      { dex: poolReturnAsset.dexName, protocolId: poolReturnAsset.protocolId, router: poolReturnAsset.router, pool: poolReturnAsset.id, token0: poolReturnAsset.token0, token1: poolReturnAsset.token1, tokenIn: leg3.in, tokenOut: leg3.out, zeroToOne: leg3.zeroToOne,
        // AMEND: routing params
        fee: poolReturnAsset.fee, stable: stableOf(poolReturnAsset), amountOutMin: opt.hopMinOuts[2].toString() },
    ],
    block,
    timestamp: Date.now()
  };
}

export { poolsMap, lastBlockNumber };

export function getPoolSnapshot1() {
  return [
    USDC_USDT_POOL_OBJ,
    WETH_USDC_POOL_OBJ,
    ...Array.from(poolsMap.values())
  ].map((p:any) => {
    const tickKeys = p.ticks ? Object.keys(p.ticks).map(Number) : [];
    return {
      engine: 1,
      address: p.id,
      token0: p.token0, token1: p.token1,
      symbol0: p.symbol0, symbol1: p.symbol1,
      dexName: p.dexName, protocolId: p.protocolId, protocol: p.protocol,
      price: p.priceInUSDC,
      liquidity: p.liquidity?.toString?.() ?? "0",
      liquidityUSDC: p.liquidityUSDC || 0, tvlUSDC: p.tvlUSDC || 0,
      side0USDC: p.side0USDC || 0, side1USDC: p.side1USDC || 0,
      priceInUSDC: p.priceInUSDC, dec0: p.dec0, dec1: p.dec1,
      tick: p.tick ?? 0, tickSpacing: p.tickSpacing ?? 0,
      ticksCenter: p.ticksCenter ?? null,
      ticksCount: tickKeys.length,
      ticksMin: tickKeys.length ? Math.min(...tickKeys) : null,
      ticksMax: tickKeys.length ? Math.max(...tickKeys) : null,
      sqrtPriceX96: p.sqrtPriceX96?.toString?.() ?? "0",
      lastUpdated: p.lastUpdated || 0, lastUpdatedISO: p.lastUpdatedISO || '',
      lastUpdatedBlock: p.lastUpdatedBlock || 0,
    };
  });
}

export async function startEngine1() {
  console.log("🚀 BASE Arb Engine Starting... Direct + Triangular");
  await initializeHighFrequencyStateMatrix();
  const tickCache = new Map();
  startBlockEngine(tickCache);
  arbitrageEngineEvents.on('executeTrade', (opp) => {
    if (opp.profitUSDC < 1.0) return;
    console.log(`[${opp.type}] $${opp.profitUSDC.toFixed(2)} profit`);
  });
  console.log("🟢 Engine1 Online. Waiting for blocks...");
}