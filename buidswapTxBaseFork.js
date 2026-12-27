// buildSwapTxBaseFork.js
// BASE FORK - WETH / USDC / USDT
// ENGINE 1 + ENGINE 2
// LOCAL ANVIL SUBMISSION - CHAIN ID 31337
// Same pending opp from arbiter, identified by pendingId.
// PoolKey is per leg, bound to pool address:
// legs[0] = { pool, poolKey }, legs[1] = { pool, poolKey }.
// Client receives legs[], pools[], poolKeys[], bidLeg, bidPoolKey.
// bidLeg is strongest leg. bidPoolKey is bidLeg.poolKey.
// poolKey kept for client compat, same value as bidPoolKey.
// No fallback poolKey. No invented major/minor.
// Client checks hash in target block + receipt.
// Success ProfitChecked log: client SUCCESS -> builder FINAL_LOG -> arbiter delete pending.
// Missed: client -> builder RETRY_LOG MISSED_BLOCK -> arbiter resend same opp.
// Revert PROFIT_BELOW_MIN* reason: client PROFIT_LOW -> builder FINAL_LOG -> arbiter delete pending, no resend.
// Other revert reason: client REVERTED -> builder FINAL_LOG -> arbiter delete pending, no resend.
// Success no ProfitChecked log: client UNKNOWN -> builder FINAL_LOG -> arbiter delete pending, no resend.
// Missed retry limit: builder FINAL_LOG -> arbiter delete pending.
// Max 2 missed-block retries through opp.retryCount.

import {
  formatUnits, decodeEventLog, encodeFunctionData, isAddress
} from 'viem';

import {
  sendWithBaseFork, wsPublicClient,
  arbContract, ARB_CONTRACT_Address
} from './clientsBaseFork.js';

import axios from 'axios';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_OPP_CHAT_ID;

const WETH_Address =
  process.env.WETH_BASE_FORK ||
  process.env.WETH_Base ||
  '0x4200000000000000000000000000000000000006';
const USDC_Address =
  process.env.USDC_BASE_FORK ||
  process.env.USDC_Base ||
  '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913';
const USDT_Address =
  process.env.USDT_BASE_FORK ||
  process.env.USDT_Base ||
  '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';

for (const [symbol, address] of Object.entries({
  WETH: WETH_Address, USDC: USDC_Address, USDT: USDT_Address
})) {
  if (!isAddress(address)) {
    throw new Error(`[BASE FORK] Invalid ${symbol} address: ${address}`);
  }
}

const ARB_LOWER = ARB_CONTRACT_Address.toLowerCase();
const WETH_LOWER = WETH_Address.toLowerCase();
const USDC_LOWER = USDC_Address.toLowerCase();
const USDT_LOWER = USDT_Address.toLowerCase();

const DECIMALS = {
  [WETH_LOWER]: 18, [USDC_LOWER]: 6, [USDT_LOWER]: 6
};

const SYMBOLS = {
  [WETH_LOWER]: 'WETH', [USDC_LOWER]: 'USDC', [USDT_LOWER]: 'USDT'
};

const MIN_PROFIT = {
  [WETH_LOWER]: 300_000_000_000_000n,
  [USDC_LOWER]: 600_000n,
  [USDT_LOWER]: 600_000n
};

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

const getSymbol = a => SYMBOLS[a.toLowerCase()] || 'TOKEN';
const getDecimals = a => DECIMALS[a.toLowerCase()] ?? 18;

function toNonNegativeBigInt(value, label) {
  let result;
  try { result = BigInt(value); }
  catch { throw new Error(`[BASE FORK] Invalid ${label}: ${value}`); }
  if (result < 0n) throw new Error(`[BASE FORK] Negative ${label}`);
  return result;
}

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

  const legs = opp.route.map((hop, i) => ({
    pool: hop.pool,
    poolKey: hop?.poolKey ?? opp.poolKeys?.[i] ?? null
  }));

  const pools = legs.map(leg => leg.pool);
  const poolKeys = legs.map(leg => leg.poolKey);

  let bidLeg;
  let bestFactor = -Infinity;

  for (const leg of legs) {
    if (!leg.poolKey) continue;
    const factor = POOL_COMPETITION[leg.poolKey] ??
      (leg.poolKey.endsWith('-major') ? 11000 :
       leg.poolKey.endsWith('-minor') ? 7000 : 10000);
    if (factor > bestFactor) {
      bestFactor = factor;
      bidLeg = leg;
    }
  }

  const bidPoolKey = bidLeg?.poolKey;

  const gapAgeMs =
    opp.gapAgeMs ??
    (opp.firstSeenAt != null ? Date.now() - opp.firstSeenAt
      : opp.detectedAt != null ? Date.now() - opp.detectedAt
      : opp.gapFirstSeenAt != null ? Date.now() - opp.gapFirstSeenAt
      : undefined);

  return {
    profitUsd: Number.isFinite(profitUsd) ? profitUsd : undefined,
    ethPriceUsd: Number.isFinite(ethPriceUsd) ? ethPriceUsd : undefined,
    legs,
    pools,
    poolKeys,
    bidLeg,
    bidPoolKey,
    poolKey: bidPoolKey,
    gapAgeMs:
      Number.isFinite(gapAgeMs) && gapAgeMs >= 0 ? gapAgeMs : undefined
  };
}

function decodeLogs(receipt) {
  return (receipt?.logs || [])
    .filter(log => log.address.toLowerCase() === ARB_LOWER)
    .map(log => {
      try {
        return decodeEventLog({
          abi: arbContract.abi, data: log.data, topics: log.topics
        });
      } catch { return null; }
    })
    .filter(Boolean);
}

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

const shortAddress = address =>
  address ? `${address.slice(0, 6)}...${address.slice(-4)}` : 'N/A';

const tokenLabel = address => {
  const symbol = getSymbol(address);
  return symbol === 'TOKEN' ? shortAddress(address) : symbol;
};

function formatTokenAmount(value, decimals) {
  const amount = Number(formatUnits(BigInt(value), decimals));
  return amount.toLocaleString('en-US', {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6
  });
}

const formatInteger = value =>
  BigInt(value).toLocaleString('en-US');

function formatSpread(spread) {
  return `${(spread * 100).toFixed(4).replace(/0+$/, '').replace(/\.$/, '.00')}%`;
}

const formatPoolKeys = poolKeys =>
  poolKeys.map(key => key ?? 'N/A').join(' + ');

function formatRouteForTelegram(route, legs) {
  return route.map((hop, i) => {
    const outDecimals = getDecimals(hop.tokenOut);
    const minOut = BigInt(hop.amountOutMin ?? hop.minOut ?? 0);

    return (
      `${i + 1}. ${hop.dex || 'Unknown'}\n` +
      `   ${tokenLabel(hop.tokenIn)} -> ${tokenLabel(hop.tokenOut)}\n` +
      `   Pool: ${shortAddress(legs[i].pool)}\n` +
      `   PoolKey: ${legs[i].poolKey ?? 'N/A'}\n` +
      `   ProtocolId: ${hop.protocolId} | Fee: ${hop.fee ?? 0}\n` +
      `   MinOut: ${formatTokenAmount(minOut, outDecimals)} ${tokenLabel(hop.tokenOut)}`
    );
  }).join('\n\n');
}

export async function buildSwapTxBaseFork(
  opp,
  engineId = 1,
  lastBlockNumber,
  cachedGasPrice,
  onRetryLog,
  onFinalLog
) {
  const emitFinalLog = (status, txHash, receipt, headBlock) => {
    const finalLog = {
      type: 'FINAL_LOG',
      status,
      pendingId: opp?.pendingId ?? null,
      signature: opp?.signature ?? null,
      engineId,
      block: lastBlockNumber ?? opp?.block ?? null,
      headBlock: headBlock ?? receipt?.blockNumber ?? null,
      receiptBlock: receipt?.blockNumber ?? null,
      txHash: txHash ?? null,
      retryCount: opp?.retryCount ?? 0
    };

    console.log(
      `[BASE FORK E${engineId}] FINAL_LOG ${status} | ` +
      `pendingId=${finalLog.pendingId} | retry=${finalLog.retryCount}/2 | tx=${txHash}`
    );

    try { onFinalLog?.(finalLog); } catch {}
  };

  const emitRetryLog = (reason, txHash, receipt, headBlock) => {
    const retryCount = opp?.retryCount ?? 0;

    if (retryCount >= 2) {
      console.log(
        `[BASE FORK E${engineId}] FINAL ${reason} | ` +
        `pendingId=${opp?.pendingId ?? null} | retry=${retryCount}/2 | tx=${txHash}`
      );

      emitFinalLog(reason, txHash, receipt, headBlock);
      return;
    }

    const retryLog = {
      type: 'RETRY_LOG',
      reason,
      pendingId: opp?.pendingId ?? null,
      signature: opp?.signature ?? null,
      engineId,
      block: lastBlockNumber ?? opp?.block ?? null,
      headBlock: headBlock ?? receipt?.blockNumber ?? null,
      receiptBlock: receipt?.blockNumber ?? null,
      txHash: txHash ?? null,
      retryCount,
      opp
    };

    console.log(
      `[BASE FORK E${engineId}] RETRY_LOG ${reason} | ` +
      `pendingId=${retryLog.pendingId} | block=${retryLog.block} | ` +
      `head=${retryLog.headBlock} | retry=${retryCount} | tx=${txHash}`
    );

    try { onRetryLog?.(retryLog); } catch {}
  };

  if (!opp || !Array.isArray(opp.route) || !opp.route.length) {
    throw new Error('[BASE FORK] opp.route empty');
  }
  if (engineId !== 1 && engineId !== 2) {
    throw new Error('[BASE FORK] Invalid engine ID');
  }
  if (!opp.borrowToken) throw new Error('[BASE FORK] borrowToken missing');
  if (opp.inputAmount == null || opp.profitWei == null) {
    throw new Error('[BASE FORK] inputAmount/profitWei missing');
  }

  const borrowAsset = opp.borrowToken;
  if (!isAddress(borrowAsset)) {
    throw new Error(`[BASE FORK] Invalid borrow token: ${borrowAsset}`);
  }

  const borrowLower = borrowAsset.toLowerCase();
  if (!Object.hasOwn(DECIMALS, borrowLower)) {
    throw new Error(`[BASE FORK] Unsupported borrow asset: ${borrowAsset}`);
  }

  const decimals = getDecimals(borrowAsset);
  const symbol = getSymbol(borrowAsset);
  const borrowAmountWei = toNonNegativeBigInt(opp.inputAmount, 'inputAmount');
  const expectedProfitWei = toNonNegativeBigInt(opp.profitWei, 'profitWei');

  if (borrowAmountWei <= 0n) throw new Error('[BASE FORK] Invalid borrow amount');
  if (expectedProfitWei <= 0n) throw new Error('[BASE FORK] Invalid expected profit');

  if (expectedProfitWei < MIN_PROFIT[borrowLower]) {
    throw new Error(
      `[BASE FORK] Profit too low: ${formatUnits(expectedProfitWei, decimals)} ${symbol}`
    );
  }

  const spread = opp.spread != null
    ? Number(opp.spread)
    : Number(expectedProfitWei * 10000n / borrowAmountWei) / 10000;

  if (!Number.isFinite(spread) || spread < 0) {
    throw new Error('[BASE FORK] Invalid arbitrage spread');
  }

  const routeLen = opp.route.length;
  const pools = new Array(routeLen);
  const protocolIds = new Array(routeLen);
  const tokenIns = new Array(routeLen);
  const tokenOuts = new Array(routeLen);
  const fees = new Array(routeLen);
  const stableFlags = new Array(routeLen);
  const minOuts = new Array(routeLen);

  let prevTokenOutLower = null;

  for (let i = 0; i < routeLen; i++) {
    const hop = opp.route[i];

    if (!hop || typeof hop !== 'object') {
      throw new Error(`[BASE FORK] Invalid route entry ${i}`);
    }
    if (!isAddress(hop.pool)) throw new Error(`[BASE FORK] Invalid pool ${i}`);
    if (!isAddress(hop.tokenIn)) throw new Error(`[BASE FORK] Invalid tokenIn ${i}`);
    if (!isAddress(hop.tokenOut)) throw new Error(`[BASE FORK] Invalid tokenOut ${i}`);
    if (hop.protocolId == null) throw new Error(`[BASE FORK] Missing protocolId ${i}`);
    if (hop.stable != null && typeof hop.stable !== 'boolean') {
      throw new Error(`[BASE FORK] Invalid stable flag ${i}`);
    }

    if (i > 0 && prevTokenOutLower !== hop.tokenIn.toLowerCase()) {
      throw new Error(`[BASE FORK] Broken token connection ${i - 1} to ${i}`);
    }
    prevTokenOutLower = hop.tokenOut.toLowerCase();

    pools[i] = hop.pool;
    protocolIds[i] = toNonNegativeBigInt(hop.protocolId, `protocolId ${i}`);
    tokenIns[i] = hop.tokenIn;
    tokenOuts[i] = hop.tokenOut;
    fees[i] = toNonNegativeBigInt(hop.fee ?? 0, `fee ${i}`);
    stableFlags[i] = hop.stable ?? false;

    const rawMinOut = toNonNegativeBigInt(
      hop.amountOutMin ?? hop.minOut ?? 0, `amountOutMin ${i}`
    );
    minOuts[i] = rawMinOut === 0n ? 0n : (rawMinOut * 99n) / 100n;
  }

  const gasLimit = routeLen <= 2 ? 380000n : 520000n;
  const bidContext = deriveBidContext(opp, borrowLower, expectedProfitWei);
  const poolKeysText = formatPoolKeys(bidContext.poolKeys);
  const routeText = formatRouteForTelegram(opp.route, bidContext.legs);

  const data = encodeFunctionData({
    abi: arbContract.abi,
    functionName: 'executeArb',
    args: [
      borrowAsset, borrowAmountWei, pools, protocolIds,
      tokenIns, tokenOuts, fees, stableFlags, minOuts
    ]
  });

  if (!data || data === '0x' || data.length < 10) {
    throw new Error('[BASE FORK] Invalid executeArb calldata');
  }

  const request = {
    to: ARB_CONTRACT_Address,
    data,
    gas: gasLimit,
    value: 0n,
    pendingId: opp.pendingId ?? null,
    retryMissedBlock: true,

    onRetryNeeded: ({ reason, txHash, receipt, targetBlock, headBlock }) => {
      console.log(
        `[BASE FORK E${engineId}] CLIENT RESULT ${reason} | ` +
        `pendingId=${opp.pendingId ?? null} | Target=${targetBlock ?? 'N/A'} | ` +
        `Head=${headBlock ?? receipt?.blockNumber ?? 'N/A'} | tx=${txHash}`
      );

      emitRetryLog(reason, txHash, receipt, headBlock);

      if (reason === 'MISSED_BLOCK') {
        tgSend(
          `*⏰ BASE FORK MISSED BLOCK | E${engineId}*\n` +
          `PendingId: ${opp.pendingId ?? 'N/A'} | Retry: ${opp.retryCount ?? 0}/2\n` +
          `PoolKeys: ${poolKeysText}\n` +
          `BidPoolKey: ${bidContext.bidPoolKey ?? 'N/A'}\n` +
          `BidPool: ${shortAddress(bidContext.bidLeg?.pool)}\n` +
          `Borrow: ${formatTokenAmount(borrowAmountWei, decimals)} ${symbol}\n` +
          `Expected Profit: ${formatTokenAmount(expectedProfitWei, decimals)} ${symbol}\n` +
          `Spread: ${formatSpread(spread)}\n` +
          `Target Block: ${targetBlock ?? 'N/A'} | Head: ${headBlock ?? 'N/A'}\n\n` +
          `Route:\n${routeText}\n\n` +
          `Tx: ${txHash}`
        );
      }
    },

    onFinalNeeded: ({ status, txHash, receipt, headBlock }) => {
      console.log(
        `[BASE FORK E${engineId}] CLIENT FINAL ${status} | ` +
        `pendingId=${opp.pendingId ?? null} | tx=${txHash}`
      );

      emitFinalLog(status, txHash, receipt, headBlock);

      if (status === 'SUCCESS') {
        const logs = decodeLogs(receipt);
        const profitLog = logs.find(
          l => l.eventName === 'ProfitChecked'
        );
        const finalProfit = profitLog?.args?.profit;

        tgSend(
          `*✅ BASE FORK CONFIRMED | E${engineId}*\n` +
          `PendingId: ${opp.pendingId ?? 'N/A'} | Retry: ${opp.retryCount ?? 0}/2\n` +
          `PoolKeys: ${poolKeysText}\n` +
          `BidPoolKey: ${bidContext.bidPoolKey ?? 'N/A'}\n` +
          `BidPool: ${shortAddress(bidContext.bidLeg?.pool)}\n` +
          `Borrow: ${formatTokenAmount(borrowAmountWei, decimals)} ${symbol}\n` +
          `Expected Profit: ${formatTokenAmount(expectedProfitWei, decimals)} ${symbol}\n` +
          `Actual Profit: ${finalProfit != null ? formatTokenAmount(finalProfit, decimals) : 'N/A'} ${symbol}\n` +
          `Spread: ${formatSpread(spread)}\n` +
          `GasUsed: ${receipt?.gasUsed != null ? formatInteger(receipt.gasUsed) : 'N/A'}\n\n` +
          `Route:\n${routeText}\n\n` +
          `Tx: ${txHash}`
        );
        return;
      }

      tgSend(
        `*❌ BASE FORK FAILED | E${engineId}*\n` +
        `Reason: ${status}\n` +
        `PendingId: ${opp.pendingId ?? 'N/A'} | Retry: ${opp.retryCount ?? 0}/2\n` +
        `PoolKeys: ${poolKeysText}\n` +
        `BidPoolKey: ${bidContext.bidPoolKey ?? 'N/A'}\n` +
        `BidPool: ${shortAddress(bidContext.bidLeg?.pool)}\n` +
        `Borrow: ${formatTokenAmount(borrowAmountWei, decimals)} ${symbol}\n` +
        `Expected Profit: ${formatTokenAmount(expectedProfitWei, decimals)} ${symbol}\n` +
        `Spread: ${formatSpread(spread)}\n` +
        `GasUsed: ${receipt?.gasUsed != null ? formatInteger(receipt.gasUsed) : 'N/A'}\n\n` +
        `Route:\n${routeText}\n\n` +
        `Tx: ${txHash}`
      );
    },

    profitWei: expectedProfitWei,
    profitUsd: bidContext.profitUsd,
    ethPriceUsd: bidContext.ethPriceUsd,
    legs: bidContext.legs,
    pools: bidContext.pools,
    poolKeys: bidContext.poolKeys,
    bidLeg: bidContext.bidLeg,
    bidPoolKey: bidContext.bidPoolKey,
    poolKey: bidContext.poolKey,
    gapAgeMs: bidContext.gapAgeMs
  };

  const txHash = await sendWithBaseFork(
    request, engineId, lastBlockNumber ?? opp.block
  );

  if (!txHash) {
    emitFinalLog('NO_HASH', null, null, lastBlockNumber ?? opp.block);
    return null;
  }

  setImmediate(() => {
    tgSend(
      `*🚀 BASE FORK SENT | E${engineId}*\n` +
      `PendingId: ${opp.pendingId ?? 'N/A'} | Retry: ${opp.retryCount ?? 0}/2\n` +
      `PoolKeys: ${poolKeysText}\n` +
      `BidPoolKey: ${bidContext.bidPoolKey ?? 'N/A'}\n` +
      `BidPool: ${shortAddress(bidContext.bidLeg?.pool)}\n` +
      `Borrow: ${formatTokenAmount(borrowAmountWei, decimals)} ${symbol}\n` +
      `Expected Profit: ${formatTokenAmount(expectedProfitWei, decimals)} ${symbol}\n` +
      `Spread: ${formatSpread(spread)}\n` +
      `GapAge: ${bidContext.gapAgeMs ?? 'N/A'}ms\n` +
      `Gas Limit: ${formatInteger(gasLimit)}\n\n` +
      `Route:\n${routeText}\n\n` +
      `Tx: ${txHash}`
    );
  });

  // Optional fork-only follow-up: the client's wsPublicClient will also
  // monitor the receipt via watchBlocks and fire onFinalNeeded. This
  // wsPublicClient.waitForTransactionReceipt is a best-effort local
  // confirmation signal, no builder interaction. It is kept here only
  // so forks without a ws head stream still send the confirmed telegram.
  // Safe to remove if the fork RPC exposes proper websocket newHeads.
  setImmediate(() => {
    wsPublicClient.waitForTransactionReceipt({
      hash: txHash, pollingInterval: 100, timeout: 2000
    }).then(receipt => {
      if (receipt?.status === 'success') {
        const logs = decodeLogs(receipt);
        const profitLog = logs.find(
          l => l.eventName === 'ProfitChecked'
        );
        const finalProfit = profitLog?.args?.profit;
        console.log(
          `[BASE FORK E${engineId}] LOCAL RECEIPT SUCCESS | ` +
          `Profit=${finalProfit != null ? finalProfit.toString() : 'N/A'} | ` +
          `Hash=${txHash}`
        );
      }
    }).catch(error => {
      console.warn(
        `[BASE FORK E${engineId}] LOCAL RECEIPT WATCH TIMEOUT | ` +
        `${error?.shortMessage || error?.message}`
      );
    });
  });

  return {
    hash: txHash, txHash, success: true,
    pendingId: opp.pendingId ?? null,
    engineId, borrowAsset, expectedProfitWei, gasLimit, ...bidContext
  };
}

export const buildSwapTxBase = buildSwapTxBaseFork;