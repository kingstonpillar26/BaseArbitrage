import type { Abi, Address, PublicClient } from "viem";

/* =========================================================
   TYPES
========================================================= */

export type SupportedV3Protocol =
  | "UNISWAP_V3"
  | "PANCAKESWAP_V3"
  | "QUICKSWAP_V3"
  | "SUSHISWAP_V3"
  | "AERODROME_SLIPSTREAM";

export interface V3PoolLike {
  address: Address;
  protocol: SupportedV3Protocol;
}

export interface LoadedV3Tick {
  tick: number;
  liquidityGross: bigint;
  liquidityNet: bigint;
  sqrtPriceX96: bigint;
}

export interface LoadedV3Pool {
  address: Address;
  protocol: SupportedV3Protocol;
  blockNumber: bigint;

  tickSpacing: number;
  currentTick: number;
  currentSqrtPriceX96: bigint;

  ticks: LoadedV3Tick[];
}

export interface LoadTicksOptions {
  /**
   * Number of bitmap words to scan on each side
   * of the current price.
   *
   * wordRadius: 2 scans 5 words total.
   */
  wordRadius?: number;

  /**
   * Maximum concurrent RPC requests.
   */
  concurrency?: number;

  /**
   * Optional block number.
   * All reads will use this block.
   */
  blockNumber?: bigint;
}

/* =========================================================
   PROTOCOL SUPPORT
========================================================= */

const SUPPORTED_PROTOCOLS: SupportedV3Protocol[] = [
  "UNISWAP_V3",
  "PANCAKESWAP_V3",
  "QUICKSWAP_V3",
  "SUSHISWAP_V3",
  "AERODROME_SLIPSTREAM",
];

export function isSupportedV3Protocol(
  protocol: string
): protocol is SupportedV3Protocol {
  return SUPPORTED_PROTOCOLS.includes(
    protocol as SupportedV3Protocol
  );
}

/* =========================================================
   TICKMATH CONSTANTS
   Canonical Uniswap V3 TickMath constants.
========================================================= */

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

export const MIN_SQRT_RATIO =
  4295128739n;

export const MAX_SQRT_RATIO =
  1461446703485210103287273052203988822378723970342n;

const MAX_UINT256 =
  (1n << 256n) - 1n;

const Q32 =
  1n << 32n;

const Q96 =
  1n << 96n;

/* =========================================================
   GET SQRT RATIO AT TICK

   This follows the canonical Uniswap V3 TickMath
   algorithm and constants.
========================================================= */

export function getSqrtRatioAtTick(
  tick: number
): bigint {
  if (
    !Number.isInteger(tick) ||
    tick < MIN_TICK ||
    tick > MAX_TICK
  ) {
    throw new Error(`Invalid tick: ${tick}`);
  }

  const absTick = Math.abs(tick);

  let ratio =
    (absTick & 0x1) !== 0
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;

  if ((absTick & 0x2) !== 0)
    ratio =
      (ratio * 0xfff97272373d413259a46990580e213an) >> 128n;

  if ((absTick & 0x4) !== 0)
    ratio =
      (ratio * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;

  if ((absTick & 0x8) !== 0)
    ratio =
      (ratio * 0xffe5caca7e10e4e61c3624eaa0945a0n) >> 128n;

  if ((absTick & 0x10) !== 0)
    ratio =
      (ratio * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;

  if ((absTick & 0x20) !== 0)
    ratio =
      (ratio * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;

  if ((absTick & 0x40) !== 0)
    ratio =
      (ratio * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;

  if ((absTick & 0x80) !== 0)
    ratio =
      (ratio * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;

  if ((absTick & 0x100) !== 0)
    ratio =
      (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;

  if ((absTick & 0x200) !== 0)
    ratio =
      (ratio * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;

  if ((absTick & 0x400) !== 0)
    ratio =
      (ratio * 0xf3392b0822b70005940c7a398e4b70fn) >> 128n;

  if ((absTick & 0x800) !== 0)
    ratio =
      (ratio * 0xe7159475a2c29b7443b29c7fa6e889dcn) >> 128n;

  if ((absTick & 0x1000) !== 0)
    ratio =
      (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;

  if ((absTick & 0x2000) !== 0)
    ratio =
      (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;

  if ((absTick & 0x4000) !== 0)
    ratio =
      (ratio * 0x70d869a156d2a1b890bb3df62baf32fn) >> 128n;

  if ((absTick & 0x8000) !== 0)
    ratio =
      (ratio * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;

  if ((absTick & 0x10000) !== 0)
    ratio =
      (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;

  if ((absTick & 0x20000) !== 0)
    ratio =
      (ratio * 0x5d6af8dedb81196699c329225ee604n) >> 128n;

  if ((absTick & 0x40000) !== 0)
    ratio =
      (ratio * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;

  if ((absTick & 0x80000) !== 0)
    ratio =
      (ratio * 0x48a170391f7dc42444e8fa2n) >> 128n;

  if (tick > 0) {
    ratio = MAX_UINT256 / ratio;
  }

  // Round up when converting Q128.128 to Q128.96.
  const remainder = ratio & (Q32 - 1n);

  return (ratio >> 32n) +
    (remainder === 0n ? 0n : 1n);
}

/* =========================================================
   STANDARD UNISWAP V3 POOL ABI

   Use this adapter only for deployments whose pool
   interface has been verified to match this ABI.
========================================================= */

export const STANDARD_V3_POOL_ABI = [
  {
    type: "function",
    name: "tickSpacing",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "", type: "int24" },
    ],
  },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "tickBitmap",
    stateMutability: "view",
    inputs: [
      { name: "wordPosition", type: "int16" },
    ],
    outputs: [
      { name: "", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "ticks",
    stateMutability: "view",
    inputs: [
      { name: "tick", type: "int24" },
    ],
    outputs: [
      { name: "liquidityGross", type: "uint128" },
      { name: "liquidityNet", type: "int128" },
      { name: "feeGrowthOutside0X128", type: "uint256" },
      { name: "feeGrowthOutside1X128", type: "uint256" },
      { name: "tickCumulativeOutside", type: "int56" },
      { name: "secondsPerLiquidityOutsideX128", type: "uint160" },
      { name: "secondsOutside", type: "uint32" },
      { name: "initialized", type: "bool" },
    ],
  },
] as const;

/* =========================================================
   PROTOCOL ADAPTER

   Different forks can use different function names,
   ABIs, or return structures.

   Supply the correct ABI and decoder for each deployment.
========================================================= */

export interface V3PoolAdapter {
  abi: Abi;

  tickSpacingFunction: string;
  slot0Function: string;
  tickBitmapFunction: string;
  ticksFunction: string;

  decodeSlot0: (
    result: any
  ) => {
    sqrtPriceX96: bigint;
    tick: number;
  };

  decodeTick: (
    result: any
  ) => {
    liquidityGross: bigint;
    liquidityNet: bigint;
    initialized: boolean;
  };
}

/**
 * Standard Uniswap V3-compatible adapter.
 *
 * This is NOT automatically valid for every fork.
 */
export const STANDARD_V3_ADAPTER: V3PoolAdapter = {
  abi: STANDARD_V3_POOL_ABI as unknown as Abi,

  tickSpacingFunction: "tickSpacing",
  slot0Function: "slot0",
  tickBitmapFunction: "tickBitmap",
  ticksFunction: "ticks",

  decodeSlot0(result: any) {
    return {
      sqrtPriceX96: BigInt(
        result.sqrtPriceX96 ?? result[0]
      ),
      tick: Number(
        result.tick ?? result[1]
      ),
    };
  },

  decodeTick(result: any) {
    return {
      liquidityGross: BigInt(
        result.liquidityGross ?? result[0]
      ),
      liquidityNet: BigInt(
        result.liquidityNet ?? result[1]
      ),
      initialized: Boolean(
        result.initialized ?? result[7]
      ),
    };
  },
};

/* =========================================================
   INTERNAL HELPERS
========================================================= */

function floorDiv(
  a: number,
  b: number
): number {
  return Math.floor(a / b);
}

function getWordPosition(
  tick: number,
  tickSpacing: number
): number {
  const compressed = floorDiv(
    tick,
    tickSpacing
  );

  return compressed >> 8;
}

function getBitPosition(
  tick: number,
  tickSpacing: number
): number {
  const compressed = floorDiv(
    tick,
    tickSpacing
  );

  return compressed & 255;
}

function decodeInitializedTicks(
  wordPosition: number,
  bitmap: bigint,
  tickSpacing: number
): number[] {
  const initializedTicks: number[] = [];

  if (bitmap === 0n) {
    return initializedTicks;
  }

  for (let bit = 0; bit < 256; bit++) {
    const mask = 1n << BigInt(bit);

    if ((bitmap & mask) !== 0n) {
      const compressed =
        wordPosition * 256 + bit;

      const tick = compressed * tickSpacing;

      if (
        tick >= MIN_TICK &&
        tick <= MAX_TICK
      ) {
        initializedTicks.push(tick);
      }
    }
  }

  return initializedTicks;
}

async function runInChunks<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];

  for (
    let i = 0;
    i < items.length;
    i += concurrency
  ) {
    const chunk = items.slice(
      i,
      i + concurrency
    );

    const chunkResults = await Promise.all(
      chunk.map(worker)
    );

    results.push(...chunkResults);
  }

  return results;
}

/**
 * Dynamic readContract wrapper.
 *
 * The adapter determines the ABI and function name.
 */
async function readPool<T>(
  client: PublicClient,
  address: Address,
  adapter: V3PoolAdapter,
  functionName: string,
  args: readonly unknown[],
  blockNumber: bigint
): Promise<T> {
  const result = await (client.readContract as any)({
    address,
    abi: adapter.abi,
    functionName,
    args,
    blockNumber,
  });

  return result as T;
}

/* =========================================================
   LOAD TICKS FOR POOL
========================================================= */

export async function loadTicksForPool(
  client: PublicClient,
  pool: V3PoolLike,
  adapter: V3PoolAdapter,
  options: LoadTicksOptions = {}
): Promise<LoadedV3Pool> {
  const {
    wordRadius = 2,
    concurrency = 20,
    blockNumber,
  } = options;

  if (!isSupportedV3Protocol(pool.protocol)) {
    throw new Error(
      `Unsupported V3 protocol: ${pool.protocol}`
    );
  }

  if (!Number.isInteger(wordRadius) || wordRadius < 0) {
    throw new Error("wordRadius must be a non-negative integer");
  }

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be at least 1");
  }

  const address = pool.address;

  // Pin all reads to the same block.
  const pinnedBlock =
    blockNumber ?? await client.getBlockNumber();

  /* -----------------------------------------
     1. Read tick spacing
  ----------------------------------------- */

  const rawSpacing = await readPool<any>(
    client,
    address,
    adapter,
    adapter.tickSpacingFunction,
    [],
    pinnedBlock
  );

  const tickSpacing = Number(rawSpacing);

  if (
    !Number.isInteger(tickSpacing) ||
    tickSpacing <= 0
  ) {
    throw new Error(
      `Invalid tick spacing for ${address}: ${rawSpacing}`
    );
  }

  /* -----------------------------------------
     2. Read current pool state
  ----------------------------------------- */

  const rawSlot0 = await readPool<any>(
    client,
    address,
    adapter,
    adapter.slot0Function,
    [],
    pinnedBlock
  );

  const slot0 = adapter.decodeSlot0(rawSlot0);

  const currentTick = slot0.tick;
  const currentSqrtPriceX96 = slot0.sqrtPriceX96;

  if (
    currentTick < MIN_TICK ||
    currentTick > MAX_TICK
  ) {
    throw new Error(
      `Pool returned invalid current tick: ${currentTick}`
    );
  }

  /* -----------------------------------------
     3. Find current bitmap word
  ----------------------------------------- */

  const centerWord = getWordPosition(
    currentTick,
    tickSpacing
  );

  const minWord = getWordPosition(
    MIN_TICK,
    tickSpacing
  );

  const maxWord = getWordPosition(
    MAX_TICK,
    tickSpacing
  );

  const startWord = Math.max(
    minWord,
    centerWord - wordRadius
  );

  const endWord = Math.min(
    maxWord,
    centerWord + wordRadius
  );

  const wordPositions: number[] = [];

  for (
    let word = startWord;
    word <= endWord;
    word++
  ) {
    wordPositions.push(word);
  }

  /* -----------------------------------------
     4. Load bitmap words
  ----------------------------------------- */

  const bitmapResults = await runInChunks(
    wordPositions,
    concurrency,
    async (wordPosition) => {
      const bitmap = await readPool<bigint>(
        client,
        address,
        adapter,
        adapter.tickBitmapFunction,
        [wordPosition],
        pinnedBlock
      );

      return {
        wordPosition,
        bitmap: BigInt(bitmap),
      };
    }
  );

  /* -----------------------------------------
     5. Decode initialized ticks
  ----------------------------------------- */

  const initializedTicks = new Set<number>();

  for (const result of bitmapResults) {
    const decoded = decodeInitializedTicks(
      result.wordPosition,
      result.bitmap,
      tickSpacing
    );

    for (const tick of decoded) {
      initializedTicks.add(tick);
    }
  }

  const sortedTicks = Array.from(
    initializedTicks
  ).sort((a, b) => a - b);

  /* -----------------------------------------
     6. Load tick liquidity data
  ----------------------------------------- */

  const loadedTicks = await runInChunks(
    sortedTicks,
    concurrency,
    async (tick): Promise<LoadedV3Tick | null> => {
      const rawTick = await readPool<any>(
        client,
        address,
        adapter,
        adapter.ticksFunction,
        [tick],
        pinnedBlock
      );

      const decoded = adapter.decodeTick(rawTick);

      if (!decoded.initialized) {
        return null;
      }

      return {
        tick,
        liquidityGross: decoded.liquidityGross,
        liquidityNet: decoded.liquidityNet,
        sqrtPriceX96: getSqrtRatioAtTick(tick),
      };
    }
  );

  const ticks = loadedTicks.filter(
    (tick): tick is LoadedV3Tick => tick !== null
  );

  /* -----------------------------------------
     7. Return pool data
  ----------------------------------------- */

  return {
    address,
    protocol: pool.protocol,
    blockNumber: pinnedBlock,

    tickSpacing,
    currentTick,
    currentSqrtPriceX96,

    ticks,
  };
}