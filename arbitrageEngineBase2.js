//arbitrageEngineBase2.js
import { createPublicClient, websocket, parseAbiItem, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';
import * as fs from 'fs'; // FIX: was readFileSync only
import path from 'path'; 
import 'dotenv/config';

import { EventEmitter } from 'events';
import { performance } from 'perf_hooks';
import { wsPublicClient } from './clientBase.js'
import {
  loadTicksForPool,
  STANDARD_V3_ADAPTER,
  type SupportedV3Protocol,
} from "./v3_Ticks.js";




export const arbitrageEngineEvents = new EventEmitter();

let isProcessing = false;

// 1. TYPES - PUT IT HERE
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

// 1. FAST RPC

const client = wsPublicClient


// 2. RAM STATE
const poolsMap = new Map<string, any>();
const pairGroups = new Map<string, any[]>();
const token1Groups = new Map<string, any[]>();
const ticksPoolRegistry = new Map<string, any[]>();

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as `0x${string}`;

const USDT = '0xfde4c96c8593536E31F229EA8f37b2ada2699bb2' as `0x${string}`;

const WETH = '0x4200000000000000000000000000000000000006' as `0x${string}`;

const USDC_Address = USDC.toLowerCase();
const USDT_Address = USDT.toLowerCase();
const WETH_Address = WETH.toLowerCase();

const ETH_PRICE_USDC = 4000;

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

// DEEPEST POOL ON BASE - USED FOR ORACLE AND FINAL CLOSE
// Name must match startBlockEngine: USDC_USDT_Pool_obj, NOT USDC_USDT_POOL_OBJ
export const USDC_USDT_Pool_obj: any = {
  id: "0xd56da2b74ba826f19015e6b7dd9dae1903e85da1" as `0x${string}`,
  idLower: "0xd56da2b74ba826f19015e6b7dd9dae1903e85da1",

  token0: USDC_Address as `0x${string}`,
  token1: USDT_Address as `0x${string}`,

  symbol0: "USDC",
  symbol1: "USDT",

  fee: 100,
  dexName: "UniswapV3",
  protocol: "V3" as const,
  protocolId: PROTOCOL_ID.UNISWAP_V3,

  router: ROUTER_ADDRESS[PROTOCOL_ID.UNISWAP_V3] as `0x${string}`,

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
// Name must match startBlockEngine: WETH_USDC_Pool_obj, NOT WETH_USDC_POOL_OBJ
export const WETH_USDC_Pool_obj: any = {
  id: "0xd0b53d9277642d899df5c87a3966a349a798f224" as `0x${string}`,
  idLower: "0xd0b53d9277642d899df5c87a3966a349a798f224",

  protocol: "V3" as const,
  dexName: "UniswapV3",
  protocolId: PROTOCOL_ID.UNISWAP_V3,

  router: ROUTER_ADDRESS[PROTOCOL_ID.UNISWAP_V3] as `0x${string}`,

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

let cachedWethPrice = 0;
let cachedUsdtInUsdc = 1.0;
let lastBlockNumber = 0;
let cachedGasPrice = 2_000_000_000n; // fallback until first poll

const DECIMALS: Record<string, number> = {
  [USDC_Address]: 6,
  [USDT_Address]: 6, // CHANGED: was WETH 18
  "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f": 8,
  "0x50c5725949A6F0c72E6C4a641F24049A6970226F": 18,
  "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22": 18,
  "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452": 18,
}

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


// --- Normalized DECIMALS (lowercase keys) ---
const DECIMALS_L = Object.fromEntries(
  Object.entries(DECIMALS).map(([k, v]) => [k.toLowerCase(), v])
);

const V2_ABI = [parseAbiItem('function getReserves() view returns (uint112,uint112,uint32)')];
const V3_ABI = [parseAbiItem('function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)')];
const LIQ_ABI = [parseAbiItem('function liquidity() view returns (uint128)')];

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

// --- CONSTANTS YOU PROVIDED ---
const TRACKED_PAIRS = JSON.parse(fs.readFileSync(path.resolve('./pairs_base2.json'), 'utf-8')); // FIXED: fs
// CORRECT:
const isValidAddress = (addr: any) => addr && typeof addr === 'string' && addr.length === 42 && addr.toLowerCase() !== '0x0000000000000000000000000000000000000000';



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

function bigintSqrt(value: bigint) {
  if (value < 0n) return 0n; if (value <= 1n) return value;
  let x0 = value >> 1n; let x1 = (x0 + value / x0) >> 1n;
  while (x1 < x0) { x0 = x1; x1 = (x0 + value / x0) >> 1n; }
  return x0;
}

function getCanonicalPairKey(t0: string, t1: string): string {
  return t0 < t1? `${t0}-${t1}` : `${t1}-${t0}`;
}

function getPrice(pool: PoolObj): number { return pool.priceInUSDC; }

function getDir(pool: PoolObj, _in: `0x${string}`, _out: `0x${string}`): {in: `0x${string}`, out: `0x${string}`, zeroToOne: boolean} | null {
  const t0 = pool.token0.toLowerCase();
  const t1 = pool.token1.toLowerCase();
  const i = _in.toLowerCase();
  const o = _out.toLowerCase();
  if(t0 === i && t1 === o) return {in: pool.token0, out: pool.token1, zeroToOne: true};
  if(t1 === i && t0 === o) return {in: pool.token1, out: pool.token0, zeroToOne: false};
  return null;
}

// --- 1. BOOTSTRAP ONCE ---
export async function initializeHighFrequencyStateMatrix() {
  poolsMap.clear(); pairGroups.clear(); token1Groups.clear(); ticksPoolRegistry.clear();
  // ============================================================ ENGINE 2 - USDC + USDT QUOTE MATRIX ============================================================
  const poolMap = TRACKED_PAIRS;
  const USDC_L = USDC_Address.toLowerCase(); const USDT_L = USDT_Address.toLowerCase();
  const symbolMapPath = path.resolve('./symbolBase2.json');
  const symbolMap = JSON.parse(fs.readFileSync(symbolMapPath, 'utf8')) as { symbol0: Record<string, string>; symbol1: Record<string, string>; };
  // ============================================================ 1. LOWERCASE SYMBOL LOOKUP ============================================================
  const symbol0Map: Record<string, string> = {};
  for (const [k, v] of Object.entries(symbolMap.symbol0)) symbol0Map[k.toLowerCase()] = v;
  const symbol1Map: Record<string, string> = {};
  for (const [k, v] of Object.entries(symbolMap.symbol1)) symbol1Map[k.toLowerCase()] = v;
  // ============================================================ 2. V3 CONFIG ABI ============================================================
  const V3_CONFIG_ABI = parseAbi(['function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)']);
  const getTickSpacingFromFee = (fee: number): number => fee === 100 ? 1 : fee === 500 ? 10 : fee === 3000 ? 60 : fee === 10000 ? 200 : 60;
  const v3PoolsToInitialize: PoolObj[] = [];
  // ============================================================ STEP 1: BUILD POOLSMAP + PAIRGROUPS ============================================================
  for (const config of poolMap) {
    const t0 = config.token0.toLowerCase() as `0x${string}`; const t1 = config.token1.toLowerCase() as `0x${string}`;
    const zeroToOne = !!config.zeroToOne;
    // ONLY symbolBase2.json assigns symbols
    const symbol0 = symbol0Map[t0]; const symbol1 = symbol1Map[t1];
    if (!symbol0 || !symbol1) continue;
    // Existing decimal configuration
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
      if (!isValidAddress(p.key)) continue;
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
        // Onchain state
        reserve0: 0n,
        reserve1: 0n,
        sqrtPriceX96: 0n,
        tick: 0,
        tickSpacing: p.protocol === 'V3' ? getTickSpacingFromFee(p.fee) : 0,
        ticksCenter: 0,
        ticks: undefined,
        liquidity: 0n,
        // Decimals
        dec0,
        dec1,
        // Engine cached fields
        token0Lower: t0,
        token1Lower: t1,
        scalar0: 10 ** dec0,
        scalar1: 10 ** dec1,
        lastUpdated: 0,
        lastUpdatedISO: '',
        lastUpdatedBlock: 0
      };
      // Register immediately to preserve original matrix construction
      poolsMap.set(poolAddr, poolObj);
      const pairKey = getCanonicalPairKey(t0, t1);
      if (!pairGroups.has(pairKey)) pairGroups.set(pairKey, []);
      pairGroups.get(pairKey)!.push(poolObj);
      // Collect V3 pools for concurrent on-chain configuration
      if (p.protocol === 'V3') v3PoolsToInitialize.push(poolObj);
    }
  }
  console.log(`[MATRIX] STEP 1 done: ${poolsMap.size} pools, ${pairGroups.size} pairGroups assembled`);
  // ============================================================ STEP 1.5: CONCURRENT V3 FEE + ACTUAL TICK SPACING ============================================================
  const V3_BATCH_SIZE = 10;
  for (let i = 0; i < v3PoolsToInitialize.length; i += V3_BATCH_SIZE) {
    const batch = v3PoolsToInitialize.slice(i, i + V3_BATCH_SIZE);
    await Promise.all(batch.map(async (pool) => {
      const fallbackFee = pool.fee;
      const [feeResult, spacingResult] = await Promise.allSettled([
        client.readContract({ address: pool.id, abi: V3_CONFIG_ABI, functionName: 'fee' }),
        client.readContract({ address: pool.id, abi: V3_CONFIG_ABI, functionName: 'tickSpacing' })
      ]);
      // ====================================================== ORIGINAL FEE LOGIC + VALIDATION ======================================================
      if (feeResult.status === 'fulfilled') {
        const feeNum = Number(feeResult.value);
        if (Number.isInteger(feeNum) && feeNum >= 0 && feeNum < 1_000_000) { pool.fee = feeNum; pool.tickSpacing = getTickSpacingFromFee(feeNum); }
        else { pool.fee = fallbackFee; pool.tickSpacing = getTickSpacingFromFee(fallbackFee); }
      } else { pool.fee = fallbackFee; pool.tickSpacing = getTickSpacingFromFee(fallbackFee); }
      // ====================================================== ACTUAL ONCHAIN TICK SPACING ======================================================
      if (spacingResult.status === 'fulfilled') {
        const spacingNum = Number(spacingResult.value);
        if (Number.isInteger(spacingNum) && spacingNum > 0) pool.tickSpacing = spacingNum;
      }
    }));
    console.log(`[MATRIX] V3 configuration batch ${Math.floor(i / V3_BATCH_SIZE) + 1}/${Math.ceil(v3PoolsToInitialize.length / V3_BATCH_SIZE)} completed`);
  }
  console.log(`[MATRIX] V3 configuration initialized: ${v3PoolsToInitialize.length} pools`);
  // ============================================================ STEP 2: BUILD TOKEN1GROUPS - USDC + USDT ONLY ============================================================
  for (const pool of poolsMap.values()) {
    const t0 = pool.token0Lower; const t1 = pool.token1Lower;
    let otherToken: `0x${string}` | null = null;
    if (t1 === USDC_L || t1 === USDT_L) otherToken = pool.token0;
    else if (t0 === USDC_L || t0 === USDT_L) otherToken = pool.token1;
    if (otherToken) {
      if (!token1Groups.has(otherToken)) token1Groups.set(otherToken, []);
      token1Groups.get(otherToken)!.push(pool);
    }
  }
  // ============================================================ FINAL MATRIX STATUS ============================================================
  console.log(`[MATRIX] STEP 2 done: ${token1Groups.size} token1Groups assembled`);
  console.log(`Matrix bootstrapped. ${poolsMap.size} pools. ${pairGroups.size} pairGroups. ${token1Groups.size} base tokens`);
}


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

function stampPool(pool, block) {
  pool.lastUpdated = Date.now();
  pool.lastUpdatedISO = new Date().toISOString();
  pool.lastUpdatedBlock = block;
}



export function startBlockEngine(tickCache?: Map<string, any>) {
  console.log("[BASE] Engine 2 active - QUEUE + TOUCHED-ONLY - USDC QUOTES");
  const USDT = USDT_Address.toLowerCase(); const USDC = USDC_Address.toLowerCase(); const WETH = WETH_Address.toLowerCase();
  const poolArray = Array.from(poolsMap.values()); const addrToPool = new Map<string, any>();
  // STEP 1: Register all actual trading pools.
  for (const p of poolArray) addrToPool.set(p.id.toLowerCase(), p);
  // STEP 2: Retrieve trading objects sharing oracle addresses.
  const WETH_ID = WETH_USDC_Pool_obj.id.toLowerCase(); const STABLE_ID = USDC_USDT_Pool_obj.id.toLowerCase();
  const wethPoolMap = poolsMap.get(WETH_ID); const stablePoolMap = poolsMap.get(STABLE_ID);
  // STEP 3: Oracle fallback only. Never overwrite an existing trading pool object.
  if (!addrToPool.has(WETH_ID)) addrToPool.set(WETH_ID, WETH_USDC_Pool_obj);
  if (!addrToPool.has(STABLE_ID)) addrToPool.set(STABLE_ID, USDC_USDT_Pool_obj);
  // STEP 4: Subscribe to all unique pool addresses.
  const ALL_ADDRS = [...new Set([...poolArray.map(p => p.id.toLowerCase()), WETH_ID, STABLE_ID])];
  let baseserver: any;
  import('./baseserver.js').then(m => { baseserver = m; }).catch(err => console.error('[BASE] Server import failed:', err));
  // ============================================================ 1. V2 FIXED-POINT PRICE + RPC CONCURRENCY HELPERS ============================================================
  const V2_PRICE_SCALE = 10n ** 18n; const V2_SEED_CONCURRENCY = 20;
  const getV2PriceFromReserves = (pool: any, reserve0: bigint, reserve1: bigint): number => {
    try {
      if (reserve0 <= 0n || reserve1 <= 0n) return 0;
      const dec0 = Number(pool.dec0); const dec1 = Number(pool.dec1);
      if (!Number.isInteger(dec0) || !Number.isInteger(dec1) || dec0 < 0 || dec1 < 0 || dec0 > 255 || dec1 > 255) return 0;
      const scalar0 = 10n ** BigInt(dec0); const scalar1 = 10n ** BigInt(dec1);
      const numerator = reserve1 * scalar0 * V2_PRICE_SCALE; const denominator = reserve0 * scalar1;
      if (denominator <= 0n) return 0;
      const priceX18 = (numerator + denominator / 2n) / denominator; const price = Number(priceX18) / 1e18;
      return Number.isFinite(price) && price > 0 ? price : 0;
    } catch { return 0; }
  };
  const forEachConcurrent = async (items: any[], concurrency: number, worker: (item: any) => Promise<void>): Promise<void> => {
    let cursor = 0; const workerCount = Math.min(Math.max(1, concurrency), items.length);
    const workers = Array.from({ length: workerCount }, async () => { while (true) { const index = cursor++; if (index >= items.length) break; await worker(items[index]); } });
    await Promise.all(workers);
  };
  // ============================================================ ORIGINAL PRICE DERIVATION ============================================================
  const deriveUsdcPrice = (chainPrice: number, t0L: string, t1L: string): number => {
    if (!Number.isFinite(chainPrice) || chainPrice <= 0) return 0;
    if (t1L === USDC) return chainPrice; if (t0L === USDC) return 1 / chainPrice;
    if (t1L === USDT) return chainPrice * cachedUsdtInUsdc; if (t0L === USDT) return (1 / chainPrice) * cachedUsdtInUsdc;
    return 0;
  };
  // ============================================================ TICK REGISTRATION ============================================================
  for (const p of poolArray) registerTickPool(p);
  registerTickPool(WETH_USDC_Pool_obj); registerTickPool(USDC_USDT_Pool_obj);
  if (wethPoolMap) registerTickPool(wethPoolMap); if (stablePoolMap) registerTickPool(stablePoolMap);
  const POOL_ABI = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)']);
  const V2_PAIR_ABI = parseAbi(['function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)']);
  // ============================================================ ENGINE STATE ============================================================
  let seedInterval: ReturnType<typeof setInterval> | null = null; let gasInterval: ReturnType<typeof setInterval> | null = null;
  let lastWethSwap = 0; let lastStableSwap = 0;
  let logQueue: any[] = []; let isProcessing = false;
  let gasFetchInFlight = false; let wethAnchorReadInFlight = false; let stableAnchorReadInFlight = false;
  const v2Seeded = new Set<string>(); const pendingV2Logs = new Map<string, any[]>();
  const clearSeedInterval = () => { if (seedInterval) { clearInterval(seedInterval); seedInterval = null; } };
  const broadcastStable = () => { try { if (baseserver) baseserver.broadcastUpdates('engine2'); } catch {} };
  // ============================================================ BASE TOKEN HELPERS ============================================================
  const addBaseToken = (baseTokens: Map<string, Set<string>>, token: string, poolId: string) => { const t = token.toLowerCase(); if (!baseTokens.has(t)) baseTokens.set(t, new Set()); baseTokens.get(t)!.add(poolId.toLowerCase()); };
  const addPoolBaseToken = (baseTokens: Map<string, Set<string>>, pool: any) => {
    const isQuote0 = pool.token0Lower === USDT || pool.token0Lower === USDC; const isQuote1 = pool.token1Lower === USDT || pool.token1Lower === USDC;
    if (!isQuote0) addBaseToken(baseTokens, pool.token0Lower, pool.id); else if (!isQuote1) addBaseToken(baseTokens, pool.token1Lower, pool.id);
  };
 // ============================================================ WETH ANCHOR - ORACLE + TRADING OBJECT SYNCHRONIZATION ============================================================
const updateWethAnchor = (chainPrice: number, sqrtPriceX96: any, liquidity: any, tick: any, block: number) => {
  const p = WETH_USDC_Pool_obj;
  const price = deriveUsdcPrice(chainPrice, p.token0Lower, p.token1Lower);
  if (!Number.isFinite(price) || price <= 0) return false;
  cachedWethPriceInUSDC = price;
  const update = (pool: any) => {
    if (!pool) return;
    pool.rawPrice = chainPrice; pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower);
    if (sqrtPriceX96) pool.sqrtPriceX96 = sqrtPriceX96;
    if (liquidity !== undefined && liquidity !== null) pool.liquidity = liquidity;
    if (tick !== undefined) pool.tick = tick;
    stampPool(pool, block);
    // UPDATE LIQUIDITY STATISTICS ON EACH OBJECT
    const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPriceInUSDC);
    pool.liquidityUSDC = s.minUSDC; pool.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC;
  };
  // Update oracle object
  update(p);
  // Update actual trading object without duplicating the same object
  if (wethPoolMap && wethPoolMap !== p) update(wethPoolMap);
  maybeRefreshTicks(p, tickCache);
  return true;
};
// ============================================================ USDT STABLE ANCHOR - ORACLE + TRADING OBJECT SYNCHRONIZATION ============================================================
const updateStableAnchor = (chainPrice: number, sqrtPriceX96: any, liquidity: any, tick: any, block: number) => {
  if (!Number.isFinite(chainPrice) || chainPrice <= 0.98 || chainPrice >= 1.02) return false;
  const p0 = USDC_USDT_Pool_obj;
  if (p0.token0Lower === USDC && p0.token1Lower === USDT) cachedUsdtInUsdc = 1 / chainPrice;
  else if (p0.token0Lower === USDT && p0.token1Lower === USDC) cachedUsdtInUsdc = chainPrice;
  else cachedUsdtInUsdc = 1;
  const update = (pool: any) => {
    if (!pool) return;
    pool.rawPrice = chainPrice; pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower);
    if (sqrtPriceX96) pool.sqrtPriceX96 = sqrtPriceX96;
    if (liquidity !== undefined && liquidity !== null) pool.liquidity = liquidity;
    if (tick !== undefined) pool.tick = tick;
    stampPool(pool, block);
    // UPDATE LIQUIDITY STATISTICS ON EACH OBJECT
    const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPriceInUSDC);
    pool.liquidityUSDC = s.minUSDC; pool.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC;
  };
  // Update oracle object
  update(USDC_USDT_Pool_obj);
  // Update actual trading object without duplicating the same object
  if (stablePoolMap && stablePoolMap !== USDC_USDT_Pool_obj) update(stablePoolMap);
  maybeRefreshTicks(USDC_USDT_Pool_obj, tickCache);
  return true;
};
 
  // ============================================================ REFRESH ALL POOL PRICES ============================================================
  const refreshAllPoolPrices = () => {
    for (const p of poolArray) {
      if (!p.rawPrice || p.rawPrice <= 0) continue;
      p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
      const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPriceInUSDC); p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
    }
    broadcastStable();
  };
  // ============================================================ 2. V2 SWAP UPDATE - BIGINT PRICE + SAFE STATE COMMIT ============================================================
  const applyV2Swap = (pool: any, log: any): boolean => {
    try {
      if (!pool || pool.protocol !== 'V2') return false;
      const args = log.args ?? {};
      const a0In = args.amount0In ?? args[1]; const a1In = args.amount1In ?? args[2]; const a0Out = args.amount0Out ?? args[3]; const a1Out = args.amount1Out ?? args[4];
      if (a0In == null || a1In == null || a0Out == null || a1Out == null) return false;
      const amount0In = BigInt(a0In); const amount1In = BigInt(a1In); const amount0Out = BigInt(a0Out); const amount1Out = BigInt(a1Out);
      if (amount0In < 0n || amount1In < 0n || amount0Out < 0n || amount1Out < 0n) return false;
      const nextReserve0 = pool.reserve0 + amount0In - amount0Out; const nextReserve1 = pool.reserve1 + amount1In - amount1Out;
      if (nextReserve0 <= 0n || nextReserve1 <= 0n) return false;
      const chainPrice = getV2PriceFromReserves(pool, nextReserve0, nextReserve1);
      if (!Number.isFinite(chainPrice) || chainPrice <= 0) return false;
      const nextLiquidity = bigintSqrt(nextReserve0 * nextReserve1);
      const block = Number(log.blockNumber ?? lastBlockNumber);
      if (!Number.isSafeInteger(block) || block < 0) return false;
      pool.reserve0 = nextReserve0; pool.reserve1 = nextReserve1; pool.liquidity = nextLiquidity; pool.rawPrice = chainPrice;
      pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower); stampPool(pool, block);
      const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPriceInUSDC); pool.liquidityUSDC = s.minUSDC; pool.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC;
      return true;
    } catch (err) { console.warn(`[BASE] V2 swap update failed: ${pool?.id}`, err); return false; }
  };
  // ============================================================ 3. V2 INITIALIZATION - BOUNDED RPC + SNAPSHOT REPLAY ============================================================
  const seedV2Reserves = async () => {
    const v2Pools = poolArray.filter(p => p.protocol === 'V2'); if (!v2Pools.length) return;
    try {
      const snapshotBlock = await client.getBlockNumber(); const snapshotNumber = Number(snapshotBlock);
      await forEachConcurrent(v2Pools, V2_SEED_CONCURRENCY, async (p) => {
        const poolId = p.id.toLowerCase();
        try {
          const reserves = await client.readContract({ address: p.id, abi: V2_PAIR_ABI, functionName: 'getReserves', blockNumber: snapshotBlock });
          const reserve0 = reserves[0]; const reserve1 = reserves[1]; if (reserve0 <= 0n || reserve1 <= 0n) return;
          const chainPrice = getV2PriceFromReserves(p, reserve0, reserve1); if (!Number.isFinite(chainPrice) || chainPrice <= 0) return;
          p.reserve0 = reserve0; p.reserve1 = reserve1; p.liquidity = bigintSqrt(reserve0 * reserve1); p.rawPrice = chainPrice;
          p.priceInUSDC = deriveUsdcPrice(chainPrice, p.token0Lower, p.token1Lower);
          const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPriceInUSDC); p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
          stampPool(p, snapshotNumber); v2Seeded.add(poolId);
          const pending = pendingV2Logs.get(poolId) ?? [];
          pending.sort((a, b) => { const diff = Number(a.blockNumber) - Number(b.blockNumber); if (diff !== 0) return diff; return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0); });
          pendingV2Logs.delete(poolId);
          const touchedAddrs = new Set<string>(); const baseTokens = new Map<string, Set<string>>(); let highestBlock = snapshotNumber;
          for (const log of pending) { const logBlock = Number(log.blockNumber); if (logBlock <= snapshotNumber) continue; if (!applyV2Swap(p, log)) continue; highestBlock = Math.max(highestBlock, logBlock); touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, p); }
          if (touchedAddrs.size > 0) { try { scanBlockArbitrageMatrix(highestBlock, cachedGasPrice, cachedUsdtInUsdc, cachedWethPriceInUSDC, touchedAddrs, baseTokens); } catch (err) { console.error('[BASE] V2 replay scan error:', err); } }
          console.log(`[BASE] V2 seeded: ${poolId}`);
        } catch (err) { console.error(`[BASE] V2 getReserves failed: ${p.id}`, err); }
      });
      refreshAllPoolPrices(); console.log(`[BASE] V2 initialization completed at block ${snapshotNumber}`);
    } catch (err) { console.error('[BASE] V2 snapshot initialization failed:', err); }
  };
  // ============================================================ 4. GAS PRICE - SINGLE IN-FLIGHT REQUEST ============================================================
  const fetchGasPrice = async () => {
    if (gasFetchInFlight) return; gasFetchInFlight = true;
    try { const gas = await client.getGasPrice(); if (typeof gas === 'bigint' && gas > 0n) cachedGasPrice = gas; } catch {} finally { gasFetchInFlight = false; }
  };
  const startGasInterval = () => { if (gasInterval) return; void fetchGasPrice(); gasInterval = setInterval(() => { void fetchGasPrice(); }, 5000); };
  // ============================================================ 5. ANCHOR READS - PREVENT OVERLAPPING RPC ============================================================
  const refreshWethAnchor = async (block: number) => {
    if (wethAnchorReadInFlight) return; wethAnchorReadInFlight = true;
    try {
      const slot0 = await client.readContract({ address: WETH_USDC_Pool_obj.id, abi: POOL_ABI, functionName: 'slot0' });
      const p = WETH_USDC_Pool_obj; const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
      if (updateWethAnchor(chainPrice, slot0[0], null, slot0[1], block)) refreshAllPoolPrices();
    } catch {} finally { wethAnchorReadInFlight = false; }
  };
  const refreshStableAnchor = async (block: number) => {
    if (stableAnchorReadInFlight) return; stableAnchorReadInFlight = true;
    try {
      const slot0 = await client.readContract({ address: USDC_USDT_Pool_obj.id, abi: POOL_ABI, functionName: 'slot0' });
      const p = USDC_USDT_Pool_obj; const chainPrice = getPriceFromSqrtX96(slot0[0], p.dec0, p.dec1);
      if (updateStableAnchor(chainPrice, slot0[0], null, slot0[1], block)) refreshAllPoolPrices(); else if (!cachedUsdtInUsdc) cachedUsdtInUsdc = 1.0;
      broadcastStable();
    } catch { if (!cachedUsdtInUsdc) cachedUsdtInUsdc = 1.0; refreshAllPoolPrices(); } finally { stableAnchorReadInFlight = false; }
  };
  // ============================================================ ANCHOR SEED INTERVAL ============================================================
  const startSeedInterval = () => {
    if (seedInterval) return;
    seedInterval = setInterval(() => {
      const now = Date.now(); const needWeth = now - lastWethSwap > 1000; const needStable = now - lastStableSwap > 1000;
      if (needWeth && !wethAnchorReadInFlight) void refreshWethAnchor(lastBlockNumber);
      if (needStable && !stableAnchorReadInFlight) void refreshStableAnchor(lastBlockNumber);
    }, 1000);
  };
  // ============================================================ INITIAL ANCHOR BOOTSTRAP ============================================================
  void refreshWethAnchor(0); void refreshStableAnchor(0).finally(() => { startSeedInterval(); startGasInterval(); });
  // ============================================================ 6. EVENT QUEUE - NO SPREAD / NO SPLICE ============================================================
  const rankPoolAddress = (addr: string): number => { const l = addr.toLowerCase(); if (l === WETH_ID) return 0; if (l === STABLE_ID) return 1; return 2; };
  // ============================================================ EVENT WATCHER ============================================================
  client.watchEvent({
    address: ALL_ADDRS,
    events: [parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'), parseAbiItem('event Swap(address indexed sender, uint amount0In, uint amount1In, uint amount0Out, uint amount1Out, address indexed to)')],
    onLogs: (logs) => {
      if (!logs.length) return;
      const recvAt = Date.now(); const gapMs = lastLogRecvAt ? recvAt - lastLogRecvAt : 0; lastLogRecvAt = recvAt;
      for (const log of logs) logQueue.push(log);
      if (isProcessing) return; isProcessing = true;
      try {
        while (logQueue.length > 0) {
          const queued = logQueue; logQueue = [];
          queued.sort((a, b) => { const blockDiff = Number(a.blockNumber) - Number(b.blockNumber); if (blockDiff !== 0) return blockDiff; const rankDiff = rankPoolAddress(a.address) - rankPoolAddress(b.address); if (rankDiff !== 0) return rankDiff; return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0); });
          const blockGroups = new Map<number, any[]>();
          for (const log of queued) { const block = Number(log.blockNumber); if (!blockGroups.has(block)) blockGroups.set(block, []); blockGroups.get(block)!.push(log); }
          for (const [blockNumber, batch] of blockGroups) {
            lastBlockNumber = blockNumber;
            try { if (baseserver) baseserver.recordSwapLogs(batch.length, lastBlockNumber, 'engine2', batch.map(l => l.address)); } catch {}
            const touchedAddrs = new Set<string>(); const baseTokens = new Map<string, Set<string>>(); let stableUpdated = false;
            for (const log of batch) {
              const poolId = log.address.toLowerCase(); const pool = addrToPool.get(poolId); if (!pool) continue; const args = log.args ?? {};
              if (args.sqrtPriceX96 !== undefined) {
                if (!args.sqrtPriceX96) continue;
                const chainPrice = getPriceFromSqrtX96(args.sqrtPriceX96, pool.dec0, pool.dec1); if (!Number.isFinite(chainPrice) || chainPrice <= 0) continue;
                if (poolId === WETH_ID) { if (updateWethAnchor(chainPrice, args.sqrtPriceX96, args.liquidity, args.tick, lastBlockNumber)) { lastWethSwap = Date.now(); clearSeedInterval(); touchedAddrs.add(WETH_ID); } continue; }
                if (poolId === STABLE_ID) { if (updateStableAnchor(chainPrice, args.sqrtPriceX96, args.liquidity, args.tick, lastBlockNumber)) { stableUpdated = true; lastStableSwap = Date.now(); clearSeedInterval(); touchedAddrs.add(STABLE_ID); } continue; }
                pool.sqrtPriceX96 = args.sqrtPriceX96; if (args.liquidity !== undefined) pool.liquidity = args.liquidity; if (args.tick !== undefined) pool.tick = Number(args.tick);
                maybeRefreshTicks(pool, tickCache); pool.rawPrice = chainPrice; pool.priceInUSDC = deriveUsdcPrice(chainPrice, pool.token0Lower, pool.token1Lower); stampPool(pool, lastBlockNumber); touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, pool);
              } else {
                if (!v2Seeded.has(poolId)) { const pending = pendingV2Logs.get(poolId) ?? []; pending.push(log); pendingV2Logs.set(poolId, pending); continue; }
                if (!applyV2Swap(pool, log)) continue; touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, pool);
              }
              // 7. AVOID DUPLICATE V2 LIQUIDITY CALCULATIONS - V2 already inside applyV2Swap. Only V3 reaches this.
              if (pool.protocol !== 'V2') { const s = getLiquidityStats(pool, cachedUsdtInUsdc, cachedWethPriceInUSDC); pool.liquidityUSDC = s.minUSDC; pool.tvlUSDC = s.tvlUSDC; pool.side0USDC = s.side0USDC; pool.side1USDC = s.side1USDC; }
            }
            if (baseTokens.size > 0) {
              for (const [baseToken, poolIds] of baseTokens) {
                for (const p of poolArray) {
                  const poolId = p.id.toLowerCase(); if (touchedAddrs.has(poolId)) continue;
                  if (p.token0Lower !== baseToken && p.token1Lower !== baseToken && !poolIds.has(poolId)) continue;
                  if (!p.rawPrice || p.rawPrice <= 0) continue;
                  p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
                  const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPriceInUSDC); p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
                  addBaseToken(baseTokens, baseToken, p.id);
                }
              }
            }
            if (stableUpdated) {
              const stableChanged = Math.abs(cachedUsdtInUsdc - 1.0) > 0.0005;
              if (stableChanged) {
                for (const p of poolArray) {
                  const poolId = p.id.toLowerCase();
                  if (touchedAddrs.has(poolId)) continue;
                  // Accept both USDC-quoted and USDT-quoted pools.
                  const isUSDCQuoted = p.token0Lower === USDC || p.token1Lower === USDC;
                  const isUSDTQuoted = p.token0Lower === USDT || p.token1Lower === USDT;
                  if (!isUSDCQuoted && !isUSDTQuoted) continue;
                  if (!p.rawPrice || p.rawPrice <= 0) continue;
                  p.priceInUSDC = deriveUsdcPrice(p.rawPrice, p.token0Lower, p.token1Lower);
                  const s = getLiquidityStats(p, cachedUsdtInUsdc, cachedWethPriceInUSDC);
                  p.liquidityUSDC = s.minUSDC; p.tvlUSDC = s.tvlUSDC; p.side0USDC = s.side0USDC; p.side1USDC = s.side1USDC;
                  touchedAddrs.add(poolId); addPoolBaseToken(baseTokens, p);
                }
              }
            }
            setTimeout(() => { const now = Date.now(); if (now - lastWethSwap > 1000 || now - lastStableSwap > 1000) startSeedInterval(); }, 1100);
            const t0 = performance.now();
            try { scanBlockArbitrageMatrix(lastBlockNumber, cachedGasPrice, cachedUsdtInUsdc, cachedWethPriceInUSDC, touchedAddrs, baseTokens); } catch (err) { console.error('[BASE Engine 2 scan error:', err); }
            const scanMs = performance.now() - t0; if (scanMs > 20) console.log(`[SCAN SLOW] block=${lastBlockNumber} scanMs=${scanMs.toFixed(2)}ms touched=${touchedAddrs.size}`);
            try { if (baseserver) baseserver.broadcastUpdates('engine2'); } catch {}
            touchedAddrs.clear(); baseTokens.clear();
          }
        }
      } finally { isProcessing = false; }
    }
  });
  // ============================================================ START V2 SEEDING ============================================================
  seedV2Reserves().catch(err => { console.error('[BASE] V2 initialization error:', err); });
  startGasInterval();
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
  // Maintain descending spread order.
  // Preserve discovery order when spreads are equal.
  while (index > 0 && candidate.spread - items[index - 1].spread > 0) {
    if (index < limit) {
      items[index] = items[index - 1];
    }
    index--;
  }
  items[index] = candidate;
}
// --- 4. SCANNER ---
export async function scanBlockArbitrageMatrix(lastBlockNumber: number, cachedGasPrice: bigint, cachedUsdtInUsdc: number, cachedWethPrice: number, touchedAddrs: Set<string>, baseTokens: Map<string, Set<string>>) {
  if (touchedAddrs.size === 0) {
    return { topJobs: [], topTri: [] };
  }
  const GAS_LIMIT_DIRECT = 280000n;
  const GAS_LIMIT_TRI = 420000n;
  const TOP_N_DIRECT = 20;
  const TOP_N_TRI = 15;
  const gasWeiDirect = cachedGasPrice * GAS_LIMIT_DIRECT;
  const gasWeiTri = cachedGasPrice * GAS_LIMIT_TRI;
  // ===== BASE POOL IDS =====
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
    // TRIGGER: TOUCHED ONLY.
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
    // Only USDT/USDC pairs qualify.
    if (tokenAL !== USDT_L && tokenAL !== USDC_L && tokenBL !== USDT_L && tokenBL !== USDC_L) continue;
    const canBorrowUSDT = USDT_L === tokenAL || USDT_L === tokenBL;
    const canBorrowUSDC = USDC_L === tokenAL || USDC_L === tokenBL;
    if (!canBorrowUSDT && !canBorrowUSDC) continue;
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
        // PRESERVE ORIGINAL COMPARISON RULE.
        if (!(pool1IsTouched || pool1IsBase || pool2IsTouched || pool2IsBase)) continue;
        const minPrice = price1 < price2 ? price1 : price2;
        const diff = Math.abs(price1 - price2) / minPrice;
        if (diff < 0.003) continue;
        const buyPool = price1 < price2 ? pool1 : pool2;
        const sellPool = price1 < price2 ? pool2 : pool1;
        // USDT BORROW.
        if (canBorrowUSDT && (topJobs.length < TOP_N_DIRECT || diff - topJobs[TOP_N_DIRECT - 1].spread > 0)) {
          insertTopBySpread(topJobs, { buyPool, sellPool, tokenA, tokenB, borrowAsset: USDT_Address as `0x${string}`, spread: diff }, TOP_N_DIRECT);
        }
        // USDC BORROW.
        if (canBorrowUSDC && (topJobs.length < TOP_N_DIRECT || diff - topJobs[TOP_N_DIRECT - 1].spread > 0)) {
          insertTopBySpread(topJobs, { buyPool, sellPool, tokenA, tokenB, borrowAsset: USDC_Address as `0x${string}`, spread: diff }, TOP_N_DIRECT);
        }
      }
    }
  }
  // topJobs is already sorted and limited to 20.
  // ===== 2. TRIANGULAR =====
  const topTri: any[] = [];
  for (const [contract, pools] of token1Groups) {
    const cl = contract.toLowerCase();
    if (cl === USDT_L || cl === USDC_L) continue;
    const poolCount = pools.length;
    if (poolCount < 2) continue;
    // TRIGGER: TOUCHED ONLY.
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
    let minUSDT = Infinity;
    let maxUSDT = 0;
    let poolMinUSDT: any = null;
    let poolMaxUSDT: any = null;
    let minUSDC = Infinity;
    let maxUSDC = 0;
    let poolMinUSDC: any = null;
    let poolMaxUSDC: any = null;
    // COMPARE ALL POOLS.
    // Preserve original price and pool selection logic.
    for (let i = 0; i < poolCount; i++) {
      const p = pools[i];
      const price = p.priceInUSDC;
      if (price <= 0) continue;
      // Preserve cached lowercase ID population.
      // Removed unused touched/base membership checks.
      const idL = p.idLower ?? (p.idLower = p.id.toLowerCase());
      if (p.token0Lower === USDT_L || p.token1Lower === USDT_L) {
        if (price < minUSDT) {
          minUSDT = price;
          poolMinUSDT = p;
        }
        if (price > maxUSDT) {
          maxUSDT = price;
          poolMaxUSDT = p;
        }
      }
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
    }
    if (!poolMinUSDT && !poolMinUSDC) continue;
    // USDC -> TOKEN -> USDT
    if (poolMinUSDC && poolMaxUSDT) {
      const spread = (maxUSDT - minUSDC) / minUSDC;
      if (spread > 0.003 && (topTri.length < TOP_N_TRI || spread - topTri[TOP_N_TRI - 1].spread > 0)) {
        insertTopBySpread(topTri, { tokenA: USDT_Address as `0x${string}`, tokenB: contract as `0x${string}`, tokenC: USDC_Address as `0x${string}`, poolBuy: poolMinUSDC, poolSell: poolMaxUSDT, borrowAsset: USDC_Address as `0x${string}`, spread }, TOP_N_TRI);
      }
    }
    // USDT -> TOKEN -> USDC
    if (poolMinUSDT && poolMaxUSDC) {
      const spread = (maxUSDC - minUSDT) / minUSDT;
      if (spread > 0.003 && (topTri.length < TOP_N_TRI || spread - topTri[TOP_N_TRI - 1].spread > 0)) {
        insertTopBySpread(topTri, { tokenA: USDT_Address as `0x${string}`, tokenB: contract as `0x${string}`, tokenC: USDC_Address as `0x${string}`, poolBuy: poolMinUSDT, poolSell: poolMaxUSDC, borrowAsset: USDT_Address as `0x${string}`, spread }, TOP_N_TRI);
      }
    }
  }
  // Already sorted and limited to 15.
  return { topJobs, topTri };
}

  // ===== 3. EXECUTE - INSIDE FUNCTION =====
  const directResults: (ArbOpportunity | null)[] = [];
  for (let i = 0; i < topJobs.length; i++) {
    const j = topJobs[i];
    directResults.push(processDirectPair(j.buyPool, j.sellPool, j.tokenA, j.tokenB, j.borrowAsset, gasWeiDirect, lastBlockNumber, cachedUsdtInUsdc, cachedWethPrice));
  }

  const triResults: (ArbOpportunity | null)[] = [];
  for (let i = 0; i < topTri.length; i++) {
    const c = topTri[i];
    triResults.push(processTriPair(c.tokenA, c.tokenB, c.tokenC, c.poolBuy, c.poolSell, c.borrowAsset, gasWeiTri, lastBlockNumber, cachedUsdtInUsdc, cachedWethPrice));
  }

  let allOpps = [...directResults, ...triResults].filter((r): r is ArbOpportunity => !!r && r.profitUSDC > MIN_PROFIT);
  console.log(`[ARB-BASE2] Found ${allOpps.length} opps. DIRECT: ${directResults.filter(Boolean).length}, TRI: ${triResults.filter(Boolean).length}`);
  if (allOpps.length === 0) return;

  allOpps.sort((a, b) => b.profitUSDC - a.profitUSDC);
  console.log(`[ARB-BASE2] Top: ${allOpps[0].type} $${allOpps[0].profitUSDC.toFixed(2)}`);

  const usedTokens = new Set<string>();
  const winners: ArbOpportunity[] = [];
  for (const opp of allOpps) {
    const tokensInRoute = new Set<string>();
    opp.route.forEach((r: any) => { tokensInRoute.add(r.token0.toLowerCase()); tokensInRoute.add(r.token1.toLowerCase()); });
    tokensInRoute.delete(USDC_Address.toLowerCase() as any);
    tokensInRoute.delete(USDT_Address.toLowerCase() as any);
    tokensInRoute.delete(WETH_Address.toLowerCase() as any);
    const targetToken = Array.from(tokensInRoute)[0];
    if (!usedTokens.has(targetToken)) { winners.push(opp); usedTokens.add(targetToken); }
  }

  console.log(`[ARB-BASE2] Firing ${winners.length} trade(s)`);
  winners.forEach(w => arbitrageEngineEvents.emit('executeTrade', w));
}
function processDirectPair(
  buyPool: PoolObj,
  sellPool: PoolObj,
  tokenA: `0x${string}`,
  tokenB: `0x${string}`,
  borrowAsset: `0x${string}`,
  gasWei: bigint,
  block: number,
  cachedUsdtInUsdc: number,
  cachedWethPrice: number
): ArbOpportunity | null {

  const tokenIn = borrowAsset;
  const tokenOut = borrowAsset.toLowerCase() === tokenA.toLowerCase() ? tokenB : tokenA;
  const buy = getDir(buyPool, tokenIn, tokenOut);
  if(!buy) return null;
  const sell = getDir(sellPool, tokenOut, tokenIn);
  if(!sell) return null;

  const priceBuy = buyPool.priceInUSDC;
  const priceSell = sellPool.priceInUSDC;
  if(priceBuy <=0 || priceSell <=0) return null;
  const spreadBps = Math.abs(Math.floor((priceBuy - priceSell) / Math.min(priceBuy, priceSell) * 10000));

  const pathPools = [buyPool, sellPool];
  const pathTokens = [tokenIn, tokenOut, tokenIn] as `0x${string}`[];
  const opt = optimizePathLoan(pathPools, pathTokens, gasWei, cachedWethPrice, spreadBps);
  if(!opt || opt.finalProfitUSDC <= 0.5) return null;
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
    type: "DIRECT", direction: borrowAsset,
    profitUSDC: opt.finalProfitUSDC,
    inputAmount: opt.bestInputAmount.toString(), borrowAsset, borrowAmount: opt.bestInputAmount.toString(),
    route: [
      { dex: buyPool.dexName, protocolId: buyPool.protocolId, router: buyPool.router, pool: buyPool.id, token0: buyPool.token0, token1: buyPool.token1, tokenIn: buy.in, tokenOut: buy.out, zeroToOne: buy.zeroToOne,
        // AMEND: routing params
        fee: buyPool.fee, stable: stableOf(buyPool), amountOutMin: opt.hopMinOuts[0].toString() },
      { dex: sellPool.dexName, protocolId: sellPool.protocolId, router: sellPool.router, pool: sellPool.id, token0: sellPool.token0, token1: sellPool.token1, tokenIn: sell.in, tokenOut: sell.out, zeroToOne: sell.zeroToOne,
        // AMEND: routing params
        fee: sellPool.fee, stable: stableOf(sellPool), amountOutMin: opt.hopMinOuts[1].toString() }
    ], block, timestamp: Date.now()
  };
}

function processTriPair(
  tokenA: `0x${string}`, tokenB: `0x${string}`, tokenC: `0x${string}`,
  poolBuy: PoolObj, poolSell: PoolObj, borrowAsset: `0x${string}`,
  gasWei: bigint, block: number, cachedUsdtInUsdc: number,
  cachedWethPrice: number
): ArbOpportunity | null {

  const poolReturnAsset = USDC_USDT_POOL_OBJ as PoolObj;
  const isUsdtStart = borrowAsset.toLowerCase() === tokenA.toLowerCase();
  const isUsdcStart = borrowAsset.toLowerCase() === tokenC.toLowerCase();
  if (!isUsdtStart && !isUsdcStart) return null;

  let route: ArbRoute[] = [];
  if (isUsdtStart) {
    const leg1 = getDir(poolBuy, tokenA, tokenB); const leg2 = getDir(poolSell, tokenB, tokenC); const leg3 = getDir(poolReturnAsset, tokenC, tokenA);
    if(!leg1 || !leg2 || !leg3) return null;
    route = [
      { dex: poolBuy.dexName, protocolId: poolBuy.protocolId, router: poolBuy.router, pool: poolBuy.id, token0: poolBuy.token0, token1: poolBuy.token1, tokenIn: leg1.in, tokenOut: leg1.out, zeroToOne: leg1.zeroToOne },
      { dex: poolSell.dexName, protocolId: poolSell.protocolId, router: poolSell.router, pool: poolSell.id, token0: poolSell.token0, token1: poolSell.token1, tokenIn: leg2.in, tokenOut: leg2.out, zeroToOne: leg2.zeroToOne },
      { dex: poolReturnAsset.dexName, protocolId: poolReturnAsset.protocolId, router: poolReturnAsset.router, pool: poolReturnAsset.id, token0: poolReturnAsset.token0, token1: poolReturnAsset.token1, tokenIn: leg3.in, tokenOut: leg3.out, zeroToOne: leg3.zeroToOne },
    ]
  } else {
    const leg1 = getDir(poolBuy, tokenC, tokenB); const leg2 = getDir(poolSell, tokenB, tokenA); const leg3 = getDir(poolReturnAsset, tokenA, tokenC);
    if(!leg1 || !leg2 || !leg3) return null;
    route = [
      { dex: poolBuy.dexName, protocolId: poolBuy.protocolId, router: poolBuy.router, pool: poolBuy.id, token0: poolBuy.token0, token1: poolBuy.token1, tokenIn: leg1.in, tokenOut: leg1.out, zeroToOne: leg1.zeroToOne },
      { dex: poolSell.dexName, protocolId: poolSell.protocolId, router: poolSell.router, pool: poolSell.id, token0: poolSell.token0, token1: poolSell.token1, tokenIn: leg2.in, tokenOut: leg2.out, zeroToOne: leg2.zeroToOne },
      { dex: poolReturnAsset.dexName, protocolId: poolReturnAsset.protocolId, router: poolReturnAsset.router, pool: poolReturnAsset.id, token0: poolReturnAsset.token0, token1: poolReturnAsset.token1, tokenIn: leg3.in, tokenOut: leg3.out, zeroToOne: leg3.zeroToOne },
    ]
  }

  const pathPools = [poolBuy, poolSell, poolReturnAsset];
  const pathTokens = isUsdtStart ? [tokenA, tokenB, tokenC, tokenA] as `0x${string}`[] : [tokenC, tokenB, tokenA, tokenC] as `0x${string}`[];
  const spreadBps = Math.abs(Math.floor((poolBuy.priceInUSDC - poolSell.priceInUSDC) / Math.min(poolBuy.priceInUSDC, poolSell.priceInUSDC) * 10000));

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

  // AMEND: attach fee / stable / amountOutMin to each hop in the route already built
  const fees = [poolBuy.fee, poolSell.fee, poolReturnAsset.fee];
  const stables = [stableOf(poolBuy), stableOf(poolSell), stableOf(poolReturnAsset)];
  const minOuts = opt.hopMinOuts;
  for (let i = 0; i < 3; i++) {
    (route[i] as any).fee = fees[i];
    (route[i] as any).stable = stables[i];
    (route[i] as any).amountOutMin = minOuts[i].toString();
  }

  return {
    type: "TRIANGULAR",
    direction: borrowAsset,
    profitUSDC: opt.finalProfitUSDC,
    inputAmount: opt.bestInputAmount.toString(),
    borrowAsset,
    borrowAmount: opt.bestInputAmount.toString(),
    route,
    block,
    timestamp: Date.now()
  };
}

export { poolsMap, lastBlockNumber };
  


export function getPoolSnapshot2() {
  // Use Pool_obj names - must match startBlockEngine
  // Dedup: poolsMap may already contain these 2 oracle pools
  const seen = new Set<string>();
  const all = [USDC_USDT_Pool_obj, WETH_USDC_Pool_obj, ...poolsMap.values()];
  const out: any[] = [];

  for (const p of all) {
    const idL = p.id.toLowerCase();
    if (seen.has(idL)) continue;
    seen.add(idL);

    const tickKeys = p.ticks ? Object.keys(p.ticks).map(Number) : [];
    let ticksMin: number | null = null;
    let ticksMax: number | null = null;
    if (tickKeys.length) {
      ticksMin = tickKeys[0];
      ticksMax = tickKeys[0];
      for (let i = 1; i < tickKeys.length; i++) {
        if (tickKeys[i] < ticksMin) ticksMin = tickKeys[i];
        if (tickKeys[i] > ticksMax) ticksMax = tickKeys[i];
      }
    }

    out.push({
      engine: 2,
      address: p.id,
      token0: p.token0,
      token1: p.token1,
      symbol0: p.symbol0,
      symbol1: p.symbol1,
      dexName: p.dexName,
      protocolId: p.protocolId,
      protocol: p.protocol,
      price: p.priceInUSDC,
      liquidity: p.liquidity?.toString?.() ?? "0",
      liquidityUSDC: (p as any).liquidityUSDC || 0,
      tvlUSDC: (p as any).tvlUSDC || 0,
      side0USDC: (p as any).side0USDC || 0,
      side1USDC: (p as any).side1USDC || 0,
      dec0: p.dec0,
      dec1: p.dec1,
      tick: p.tick ?? 0,
      tickSpacing: p.tickSpacing ?? 0,
      ticksCenter: (p as any).ticksCenter ?? null,
      ticksCount: tickKeys.length,
      ticksMin,
      ticksMax,
      ticksInRange: ticksMin !== null && ticksMax !== null && p.tick !== undefined
        ? (p.tick >= ticksMin && p.tick <= ticksMax)
        : false,
      sqrtPriceX96: p.sqrtPriceX96?.toString?.() ?? "0",
      lastUpdated: p.lastUpdated || 0,
      lastUpdatedISO: p.lastUpdatedISO || "",
      lastUpdatedBlock: p.lastUpdatedBlock || 0,
    });
  }
  return out;
}

export async function startEngine2() {
  console.log("🚀 Base Arb Engine2 Starting... USDC/USDT");
  await initializeHighFrequencyStateMatrix();
  const tickCache = new Map();
  startBlockEngine(tickCache);
  arbitrageEngineEvents.on('executeTrade', (opp) => {
    if (opp.profitUSDC < 1.0) return;
    console.log(`\n[${opp.type}] $${opp.profitUSDC.toFixed(2)} profit | Block ${opp.block}`);
  });
  console.log("🟢 Engine2 Online. Waiting for blocks...");
}