// buildSwapTxBaseFork.js
// BASE MAINNET FORK - WETH / USDC / USDT
// ENGINE 1 + ENGINE 2
// LOCAL ANVIL SUBMISSION - CHAIN ID 31337
// EIP-1559 DYNAMIC GAS MIRROR MAINNET: profit 15%/20% x pool competition x gap age
// COMPETITIVE POOL: arbiter classify by pool address registry.
//   Builder respect arbiter poolKey even if null (unknown pool).
//   Derivation fallback only for old opp format without poolKey field.
// TELEGRAM + RECEIPT MONITORING
// NO CONTRACT VALIDATION IN HOT PATH
// NO TITAN
// RETRY LOG OUT MIRROR MAINNET: builder emit, arbiter consume + resend,
// contract recheck profit on retry.
//   NO ADDITIONAL LATENCY: no RPC check, no revert decode replay.
//   MAX 2 RETRY / 2 FLASHBLOCK:
//     block 0 original, check 200ms -> retry 1
//     block 1 retry 1,  check 200ms -> retry 2
//     block 2 retry 2,  check 200ms -> stop, no retry 3
//   MISSED_BLOCK  no receipt after first flashblock 200ms, telegram alert
//   PROFIT_LOW    receipt revert, profit low for that block, telegram alert
//   Success/skip  no log

import {
  formatUnits,
  decodeEventLog,
  encodeFunctionData,
  isAddress
} from 'viem';

import {
  sendWithBaseFork,
  isSkipError,
  wsPublicClient,
  ARB_ABI,
  ARB_CONTRACT_Address
} from './clientsBaseFork.js';

import axios from 'axios';

// ============================================================
// 1. TELEGRAM
// ============================================================

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_OPP_CHAT_ID;

// ============================================================
// 2. BASE TOKEN ADDRESSES - SAME ON FORK
// ============================================================

const WETH_Address =
  process.env.WETH_BASE_FORK ||
  process.env.WETH_Base ||
  '0x4200000000000000000000000000000000000006';

const USDC_Address =
  process.env.USDC_BASE_FORK ||
  process.env.USDC_Base ||
  '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const USDT_Address =
  process.env.USDT_BASE_FORK ||
  process.env.USDT_Base ||
  '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';

// ============================================================
// 3. TOKEN ADDRESS VALIDATION - STARTUP ONLY
// ============================================================

const TOKEN_ADDRESSES = {
  WETH: WETH_Address,
  USDC: USDC_Address,
  USDT: USDT_Address
};

for (const [symbol, address] of Object.entries(TOKEN_ADDRESSES)) {
  if (!isAddress(address)) {
    throw new Error(`[BASE FORK] Invalid ${symbol} address: ${address}`);
  }
}

// ============================================================
// 4. TOKEN DECIMALS
// ============================================================

const ARB_LOWER = ARB_CONTRACT_Address.toLowerCase();
const WETH_LOWER = WETH_Address.toLowerCase();
const USDC_LOWER = USDC_Address.toLowerCase();
const USDT_LOWER = USDT_Address.toLowerCase();

const DECIMALS = {
  [WETH_LOWER]: 18,
  [USDC_LOWER]: 6,
  [USDT_LOWER]: 6
};

const SYMBOLS = {
  [WETH_LOWER]: 'WETH',
  [USDC_LOWER]: 'USDC',
  [USDT_LOWER]: 'USDT'
};

// ============================================================
// 5. MINIMUM PROFIT
// WETH: 0.0003 ETH | USDC/USDT: $0.60
// ============================================================

const MIN_PROFIT = {
  [WETH_LOWER]: 300_000_000_000_000n,
  [USDC_LOWER]: 600_000n,
  [USDT_LOWER]: 600_000n
};

// ============================================================
// 6. TOKEN HELPERS
// ============================================================

function getSymbol(address) {
  return SYMBOLS[address.toLowerCase()] || 'TOKEN';
}

function getDecimals(address) {
  return DECIMALS[address.toLowerCase()] ?? 18;
}

// ============================================================
// 7. BIGINT VALIDATION
// ============================================================

function toNonNegativeBigInt(value, label) {
  let result;
  try {
    result = BigInt(value);
  } catch {
    throw new Error(`[BASE FORK] Invalid ${label}: ${value}`);
  }
  if (result < 0n) {
    throw new Error(`[BASE FORK] Negative ${label} is not allowed`);
  }
  return result;
}

// ============================================================
// 7.5 DYNAMIC BID CONTEXT - MIRROR MAINNET EXACT
// ============================================================

function deriveBidContext(opp, borrowLower, expectedProfitWei) {
  const ethPriceUsd =
    opp.ethPriceUsd ?? opp.ethPrice ?? opp.wethPriceUsd ?? undefined;

  let profitUsd = opp.profitUsd ?? opp.expectedProfitUsd ?? undefined;

  if (profitUsd == null) {
    if (borrowLower === USDC_LOWER || borrowLower === USDT_LOWER) {
      profitUsd = Number(expectedProfitWei) / 1e6;
    } else if (borrowLower === WETH_LOWER && Number.isFinite(ethPriceUsd)) {
      profitUsd = (Number(expectedProfitWei) / 1e18) * ethPriceUsd;
    }
  }

  const arbiterClassified = Object.hasOwn(opp, 'poolKey');
  let poolKey = opp.poolKey ?? undefined;

  if (!poolKey && !arbiterClassified && opp.pair) {
    poolKey = opp.pair;
    if (poolKey === 'WETH/USDC' && opp.poolTier) {
      poolKey = `WETH/USDC-${opp.poolTier}`;
    } else if (poolKey === 'WETH/USDC' && opp.isMajorPool != null) {
      poolKey = opp.isMajorPool ? 'WETH/USDC-major' : 'WETH/USDC-minor';
    }
  }

  if (!poolKey && !arbiterClassified && opp.route?.[0]) {
    const a = getSymbol(opp.route[0].tokenIn);
    const b = getSymbol(opp.route[0].tokenOut);
    if (a !== 'TOKEN' && b !== 'TOKEN') {
      const pair = [a, b].sort().join('/');
      poolKey = pair === 'USDC/WETH' ? 'WETH/USDC-major'
        : pair === 'USDC/USDT' ? 'USDC/USDT'
        : `${a}/${b}`;
      if (poolKey === 'WETH/USDC-major' && opp.isMajorPool === false) {
        poolKey = 'WETH/USDC-minor';
      }
    }
  }

  const gapAgeMs =
    opp.gapAgeMs ??
    (opp.firstSeenAt != null ? Date.now() - opp.firstSeenAt
      : opp.detectedAt != null ? Date.now() - opp.detectedAt
      : opp.gapFirstSeenAt != null ? Date.now() - opp.gapFirstSeenAt
      : undefined);

  return {
    profitUsd: Number.isFinite(profitUsd) ? profitUsd : undefined,
    ethPriceUsd: Number.isFinite(ethPriceUsd) ? ethPriceUsd : undefined,
    poolKey,
    gapAgeMs: Number.isFinite(gapAgeMs) && gapAgeMs >= 0 ? gapAgeMs : undefined
  };
}

// ============================================================
// 8. CONTRACT LOG DECODING
// ============================================================

function decodeLogs(receipt) {
  return receipt.logs
    .filter(log => log.address.toLowerCase() === ARB_LOWER)
    .map(log => {
      try {
        return decodeEventLog({
          abi: ARB_ABI,
          data: log.data,
          topics: log.topics
        });
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// ============================================================
// 9. TELEGRAM SENDER - NON-BLOCKING
// ============================================================

function tgSend(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  setImmediate(() => {
    axios.post(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      { chat_id: TELEGRAM_CHAT_ID, text: message, parse_mode: 'Markdown' },
      { timeout: 4000 }
    ).catch(() => {});
  });
}

// ============================================================
// 10. MAIN BUILD + SUBMISSION
// onRetryLog: arbiter callback consume retry log, mirror mainnet.
// ============================================================

export async function buildSwapTxBaseFork(
  opp,
  engineId = 1,
  lastBlockNumber,
  cachedGasPrice,
  onRetryLog
) {

  // RETRY LOG EMIT: full opp inside, arbiter resend without rebuild.
  // Reason only MISSED_BLOCK or PROFIT_LOW. Max 2 retry / 2 block.
  const emitRetryLog = (reason, txHash, receipt) => {
    const retryCount = opp?.retryCount ?? 0;

    if (retryCount >= 2) {
      console.log(
        `[BASE FORK E${engineId}] RETRY_LIMIT ${reason} | retry=${retryCount} | tx=${txHash}`
      );
      return;
    }

    const retryLog = {
      type: 'RETRY_LOG',
      reason,
      signature: opp?.signature ?? null,
      engineId,
      block: lastBlockNumber ?? opp?.block ?? null,
      txHash: txHash ?? null,
      receiptBlock: receipt?.blockNumber ?? null,
      retryCount,
      opp
    };
    console.log(
      `[BASE FORK E${engineId}] RETRY_LOG ${reason} | block=${retryLog.block} | retry=${retryCount} | tx=${txHash}`
    );
    try { onRetryLog?.(retryLog); } catch {}
  };

  // A. OPPORTUNITY VALIDATION
  if (!opp || !Array.isArray(opp.route) || !opp.route.length) {
    throw new Error('[BASE FORK] opp.route empty');
  }
  if (engineId !== 1 && engineId !== 2) {
    throw new Error('[BASE FORK] Invalid engine ID');
  }
  if (!opp.borrowToken) {
    throw new Error('[BASE FORK] borrowToken missing');
  }
  if (opp.inputAmount == null || opp.profitWei == null) {
    throw new Error('[BASE FORK] inputAmount/profitWei missing');
  }

  // B. BORROW TOKEN VALIDATION
  const borrowAsset = opp.borrowToken;
  if (!isAddress(borrowAsset)) {
    throw new Error(`[BASE FORK] Invalid borrow token address: ${borrowAsset}`);
  }
  const borrowLower = borrowAsset.toLowerCase();
  if (!Object.hasOwn(DECIMALS, borrowLower)) {
    throw new Error(`[BASE FORK] Unsupported borrow asset: ${borrowAsset}`);
  }
  const decimals = getDecimals(borrowAsset);
  const symbol = getSymbol(borrowAsset);

  // C. AMOUNT VALIDATION
  const borrowAmountWei = toNonNegativeBigInt(opp.inputAmount, 'inputAmount');
  const expectedProfitWei = toNonNegativeBigInt(opp.profitWei, 'profitWei');
  if (borrowAmountWei <= 0n) throw new Error('[BASE FORK] Invalid borrow amount');
  if (expectedProfitWei <= 0n) throw new Error('[BASE FORK] Invalid expected profit');

  // D. MINIMUM PROFIT PROTECTION
  const minProfitWei = MIN_PROFIT[borrowLower];
  if (expectedProfitWei < minProfitWei) {
    throw new Error(
      `[BASE FORK] Profit too low: ${formatUnits(expectedProfitWei, decimals)} ${symbol}`
    );
  }

  // E. SPREAD CALCULATION
  const spread =
    opp.spread != null
      ? Number(opp.spread)
      : Number(expectedProfitWei * 10000n / borrowAmountWei) / 10000;
  if (!Number.isFinite(spread) || spread < 0) {
    throw new Error('[BASE FORK] Invalid arbitrage spread');
  }

  // F + H. ROUTE VALIDATION + ARRAYS IN ONE PASS
  const routeLen = opp.route.length;
  const pools = new Array(routeLen);
  const protocolIds = new Array(routeLen);
  const tokenIns = new Array(routeLen);
  const tokenOuts = new Array(routeLen);
  const fees = new Array(routeLen);
  const stableFlags = new Array(routeLen);
  const minOuts = new Array(routeLen);
  const dexNames = new Array(routeLen);

  let prevTokenOutLower = null;

  for (let i = 0; i < routeLen; i++) {
    const hop = opp.route[i];
    if (!hop || typeof hop !== 'object') {
      throw new Error(`[BASE FORK] Invalid route entry at index ${i}`);
    }
    if (!isAddress(hop.pool)) throw new Error(`[BASE FORK] Invalid pool address at route ${i}`);
    if (!isAddress(hop.tokenIn)) throw new Error(`[BASE FORK] Invalid tokenIn at route ${i}`);
    if (!isAddress(hop.tokenOut)) throw new Error(`[BASE FORK] Invalid tokenOut at route ${i}`);
    if (hop.protocolId == null) throw new Error(`[BASE FORK] Missing protocolId at route ${i}`);
    if (hop.stable != null && typeof hop.stable !== 'boolean') {
      throw new Error(`[BASE FORK] Invalid stable flag at route ${i}`);
    }

    const tokenInLower = hop.tokenIn.toLowerCase();
    if (i > 0 && prevTokenOutLower !== tokenInLower) {
      throw new Error(`[BASE FORK] Broken token connection between hops ${i - 1} and ${i}`);
    }
    prevTokenOutLower = hop.tokenOut.toLowerCase();

    pools[i] = hop.pool;
    protocolIds[i] = toNonNegativeBigInt(hop.protocolId, `protocolId at route ${i}`);
    tokenIns[i] = hop.tokenIn;
    tokenOuts[i] = hop.tokenOut;
    fees[i] = toNonNegativeBigInt(hop.fee ?? 0, `fee at route ${i}`);
    stableFlags[i] = hop.stable ?? false;
    const rawMinOut = toNonNegativeBigInt(
      hop.amountOutMin ?? hop.minOut ?? 0,
      `amountOutMin at route ${i}`
    );
    minOuts[i] = rawMinOut === 0n ? 0n : (rawMinOut * 99n) / 100n;
    dexNames[i] = hop.dex || 'Unknown';
  }

  const dexPath = dexNames.join(' -> ');

  // G. DYNAMIC GAS LIMIT - SAME AS MAINNET
  const gasLimit = routeLen <= 2 ? 380000n : 520000n;

  // I. ABI ENCODING - NO VALIDATION, NO RPC HERE
  const data = encodeFunctionData({
    abi: ARB_ABI,
    functionName: 'executeArb',
    args: [
      borrowAsset,
      borrowAmountWei,
      pools,
      protocolIds,
      tokenIns,
      tokenOuts,
      fees,
      stableFlags,
      minOuts
    ]
  });

  if (!data || data === '0x' || data.length < 10) {
    throw new Error('[BASE FORK] Invalid or empty executeArb calldata');
  }

  // J. TRANSACTION REQUEST + DYNAMIC BID CONTEXT
  const bidContext = deriveBidContext(opp, borrowLower, expectedProfitWei);

  const request = {
    to: ARB_CONTRACT_Address,
    data,
    gas: gasLimit,
    value: 0n,
    profitWei: expectedProfitWei,
    profitUsd: bidContext.profitUsd,
    ethPriceUsd: bidContext.ethPriceUsd,
    poolKey: bidContext.poolKey,
    gapAgeMs: bidContext.gapAgeMs
  };

  // K. LOCAL ANVIL SUBMISSION
  // SKIP = normal return, no retry log
  let txHash;
  try {
    txHash = await sendWithBaseFork(
      request,
      engineId,
      lastBlockNumber ?? opp.block
    );
  } catch (e) {
    if (isSkipError(e)) {
      console.log(
        `[BASE FORK E${engineId}] SKIP | Profit=${bidContext.profitUsd != null ? '$' + bidContext.profitUsd.toFixed(2) : 'N/A'} | Pool=${bidContext.poolKey ?? 'N/A'} | ${dexPath}`
      );
      return {
        hash: null,
        txHash: null,
        success: false,
        skipped: true,
        network: 'BASE_FORK',
        chainId: 31337,
        engineId,
        borrowAsset,
        expectedProfitWei,
        gasLimit,
        ...bidContext
      };
    }
    throw e;
  }

  if (!txHash) return null;

  // L + M. TELEGRAM + RECEIPT - BACKGROUND, 0ms BLOCK
  setImmediate(() => {
    tgSend(
      `*BASE FORK SENT [E${engineId}]*\n` +
      `*Network:* Local Anvil\n` +
      `*Contract:* ${ARB_CONTRACT_Address}\n` +
      `*DEX:* ${dexPath}\n` +
      `*Borrow:* ${formatUnits(borrowAmountWei, decimals)} ${symbol}\n` +
      `*Expected:* ${formatUnits(expectedProfitWei, decimals)} ${symbol}` +
      `${bidContext.profitUsd != null ? ` ($${bidContext.profitUsd.toFixed(2)})` : ''}\n` +
      `*Pool:* ${bidContext.poolKey ?? 'N/A'} | *GapAge:* ${bidContext.gapAgeMs ?? 'N/A'}ms\n` +
      `*Spread:* ${(spread * 100).toFixed(2)}%\n` +
      `*Gas Limit:* ${gasLimit}\n` +
      `*ProtocolIds:* ${protocolIds.join(', ')}\n` +
      `*Pools:*\n${pools.join('\n')}\n` +
      `*Tx Hash:* ${txHash}`
    );

    let settled = false;

    // MISSED_BLOCK: check after first block 200ms, no RPC.
    // Emit log first for arbiter, telegram after, no latency join.
    setTimeout(() => {
      if (settled) return;
      emitRetryLog('MISSED_BLOCK', txHash, null);
      tgSend(
        `*⏰ BASE FORK MISSED BLOCK E${engineId}*\n` +
        `*Reason:* MISSED_BLOCK\n` +
        `*Retry:* ${opp.retryCount ?? 0}/2\n` +
        `*DEX:* ${dexPath}\n` +
        `*Expected:* ${formatUnits(expectedProfitWei, decimals)} ${symbol}\n` +
        `*Tx Hash:* ${txHash}`
      );
    }, 200);

    wsPublicClient.waitForTransactionReceipt({
      hash: txHash,
      pollingInterval: 100,
      timeout: 2000
    })
    .then(receipt => {
      settled = true;

      if (receipt.status === 'success') {
        const logs = decodeLogs(receipt);
        const profitLog = logs.find(
          l => l.eventName === 'ProfitChecked' || l.eventName === 'ProfitCalculated'
        );
        const profitSentLog = logs.find(l => l.eventName === 'ProfitSent');
        const finalProfit =
          profitLog?.args?.profit ??
          profitLog?.args?.netProfit ??
          profitSentLog?.args?.amount ??
          expectedProfitWei;

        tgSend(
          `*✅ BASE FORK CONFIRMED E${engineId}*\n` +
          `*DEX:* ${dexPath}\n` +
          `*Profit:* ${formatUnits(BigInt(finalProfit), decimals)} ${symbol}\n` +
          `*GasUsed:* ${receipt.gasUsed}\n` +
          `*Block:* ${receipt.blockNumber}\n` +
          `*Tx Hash:* ${txHash}`
        );
        return;
      }

      // PROFIT_LOW: receipt revert = profit low that block.
      // Emit log first, telegram after, no decode, no RPC.
      emitRetryLog('PROFIT_LOW', txHash, receipt);

      tgSend(
        `*❌ BASE FORK FAILED E${engineId}*\n` +
        `*Reason:* PROFIT_LOW\n` +
        `*Retry:* ${opp.retryCount ?? 0}/2\n` +
        `*DEX:* ${dexPath}\n` +
        `*GasUsed:* ${receipt.gasUsed}\n` +
        `*Block:* ${receipt.blockNumber}\n` +
        `*Tx Hash:* ${txHash}`
      );
    })
    .catch(error => {
      console.warn(
        `[BASE FORK E${engineId}] Receipt monitor timeout:`,
        error?.shortMessage || error?.message
      );
    });
  });

  // N. RETURN IMMEDIATE
  return {
    hash: txHash,
    txHash,
    success: true,
    skipped: false,
    network: 'BASE_FORK',
    chainId: 31337,
    engineId,
    borrowAsset,
    expectedProfitWei,
    gasLimit,
    ...bidContext
  };
}

export const buildSwapTxBase = buildSwapTxBaseFork;