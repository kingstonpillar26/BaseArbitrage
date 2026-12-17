
/*
============================================================
 buildSwapTxBaseFork.js
============================================================

 BASE MAINNET FORK - WETH / USDC / USDT
 ENGINE 1 + ENGINE 2
 LOCAL ANVIL SUBMISSION
 LOCAL BASE MAINNET FORK
 EIP-1559 DYNAMIC GAS
 TELEGRAM + RECEIPT MONITORING
 ALIGNED WITH arbiterBase.js
 CONTRACT ADDRESS + ABI VALIDATION
 NINE-ARGUMENT executeArb()
 NO TITAN
 NO BUNDLE TIP
 NO MAINNET SUBMISSION

============================================================
*/

// ============================================================
// 0. IMPORTS
// ============================================================

import {
  formatUnits,
  decodeEventLog,
  encodeFunctionData,
  isAddress
} from 'viem';

import {
  sendWithBaseFork,
  wsPublicClient,
  ARB_ABI,
  ARB_CONTRACT_Address,
  validateArbContractAddress
} from './clientsBaseFork.js';

import axios from 'axios';

// ============================================================
// 1. TELEGRAM CONFIGURATION
// ============================================================

const TELEGRAM_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN;

const TELEGRAM_CHAT_ID =
  process.env.TELEGRAM_OPP_CHAT_ID;

// ============================================================
// 2. BASE MAINNET TOKEN ADDRESSES
// SAME ADDRESSES ON BASE MAINNET FORK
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
// 3. TOKEN ADDRESS VALIDATION
// ============================================================

const TOKEN_ADDRESSES = {
  WETH: WETH_Address,
  USDC: USDC_Address,
  USDT: USDT_Address
};

for (const [symbol, address] of Object.entries(TOKEN_ADDRESSES)) {

  if (!isAddress(address)) {

    throw new Error(
      `[BASE FORK] Invalid ${symbol} address: ${address}`
    );

  }

}

// ============================================================
// 4. TOKEN DECIMALS
// ============================================================

const DECIMALS = {

  [WETH_Address.toLowerCase()]: 18,

  [USDC_Address.toLowerCase()]: 6,

  [USDT_Address.toLowerCase()]: 6

};

const SYMBOLS = {

  [WETH_Address.toLowerCase()]: 'WETH',

  [USDC_Address.toLowerCase()]: 'USDC',

  [USDT_Address.toLowerCase()]: 'USDT'

};

// ============================================================
// 5. MINIMUM PROFIT
// PROFIT DENOMINATED IN BORROW TOKEN
// ALIGNED WITH NO-TITAN SOLIDITY
// ============================================================

const MIN_PROFIT = {

  [WETH_Address.toLowerCase()]:
    300_000_000_000_000n,

  [USDC_Address.toLowerCase()]:
    600_000n,

  [USDT_Address.toLowerCase()]:
    600_000n

};

// ============================================================
// 6. PROTOCOL ID VALIDATION
// ============================================================

const PROTOCOL_ID = {

  AERODROME_V3: 1,

  UNISWAP_V3: 2,

  AERODROME_V2: 3,

  UNISWAP_V2: 4,

  BASESWAP_V3: 5,

  BASESWAP_V2: 6,

  PANCAKESWAP_V3: 7,

  PANCAKESWAP_V2: 8

};

const MAX_UINT24 = 0xffffffn;

// ============================================================
// 7. TOKEN HELPERS
// ============================================================

function getSymbol(address) {

  return SYMBOLS[address.toLowerCase()] || 'TOKEN';

}

function getDecimals(address) {

  return DECIMALS[address.toLowerCase()] ?? 18;

}

// ============================================================
// 8. BIGINT VALIDATION
// ============================================================

function toNonNegativeBigInt(value, label) {

  let result;

  try {

    result = BigInt(value);

  } catch {

    throw new Error(
      `[BASE FORK] Invalid ${label}: ${value}`
    );

  }

  if (result < 0n) {

    throw new Error(
      `[BASE FORK] Negative ${label} is not allowed`
    );

  }

  return result;

}

// ============================================================
// 9. CONTRACT LOG DECODING
// NO TITAN EVENTS
// ============================================================

function decodeLogs(receipt) {

  return receipt.logs

    .filter(

      log =>

        log.address.toLowerCase() ===
        ARB_CONTRACT_Address.toLowerCase()

    )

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
// 10. TELEGRAM SENDER
// NON-BLOCKING
// ============================================================

function tgSend(message) {

  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return;
  }

  setImmediate(() => {

    axios.post(

      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,

      {

        chat_id: TELEGRAM_CHAT_ID,

        text: message,

        parse_mode: 'Markdown'

      },

      {

        timeout: 4000

      }

    ).catch(() => {});

  });

}

// ============================================================
// 11. MAIN BUILD + SUBMISSION
// LOCAL BASE FORK ONLY
// ============================================================

export async function buildSwapTxBaseFork(

  opp,

  engineId = 1,

  lastBlockNumber,

  cachedGasPrice

) {

  // ==========================================================
  // A. OPPORTUNITY VALIDATION
  // ==========================================================

  if (
    !opp ||
    !Array.isArray(opp.route) ||
    !opp.route.length
  ) {

    throw new Error(
      '[BASE FORK] opp.route empty'
    );

  }

  if (engineId !== 1 && engineId !== 2) {

    throw new Error(
      '[BASE FORK] Invalid engine ID'
    );

  }

  if (!opp.borrowToken) {

    throw new Error(
      '[BASE FORK] borrowToken missing'
    );

  }

  if (
    opp.inputAmount == null ||
    opp.profitWei == null
  ) {

    throw new Error(
      '[BASE FORK] inputAmount/profitWei missing'
    );

  }

  // ==========================================================
  // B. BORROW TOKEN VALIDATION
  // ACCEPTS adaptOpp() OUTPUT
  // ==========================================================

  const borrowAsset = opp.borrowToken;

  if (!isAddress(borrowAsset)) {

    throw new Error(
      `[BASE FORK] Invalid borrow token address: ${borrowAsset}`
    );

  }

  const borrowLower =
    borrowAsset.toLowerCase();

  if (!Object.hasOwn(DECIMALS, borrowLower)) {

    throw new Error(
      `[BASE FORK] Unsupported borrow asset: ${borrowAsset}`
    );

  }

  const decimals =
    getDecimals(borrowAsset);

  const symbol =
    getSymbol(borrowAsset);

  // ==========================================================
  // C. AMOUNT VALIDATION
  // ==========================================================

  const borrowAmountWei =
    toNonNegativeBigInt(
      opp.inputAmount,
      'inputAmount'
    );

  const expectedProfitWei =
    toNonNegativeBigInt(
      opp.profitWei,
      'profitWei'
    );

  if (borrowAmountWei <= 0n) {

    throw new Error(
      '[BASE FORK] Invalid borrow amount'
    );

  }

  if (expectedProfitWei <= 0n) {

    throw new Error(
      '[BASE FORK] Invalid expected profit'
    );

  }

  const minProfitWei =
    MIN_PROFIT[borrowLower];

  // ==========================================================
  // D. MINIMUM PROFIT PROTECTION
  // ==========================================================

  if (expectedProfitWei < minProfitWei) {

    throw new Error(

      `[BASE FORK] Profit too low: ` +

      `${formatUnits(expectedProfitWei, decimals)} ${symbol}`

    );

  }

  // ==========================================================
  // E. SPREAD CALCULATION
  // ==========================================================

  const spread =

    opp.spread != null

      ? Number(opp.spread)

      : Number(

          expectedProfitWei * 10000n /
          borrowAmountWei

        ) / 10000;

  if (!Number.isFinite(spread) || spread < 0) {

    throw new Error(
      '[BASE FORK] Invalid arbitrage spread'
    );

  }

  // ==========================================================
  // F. ROUTE STRUCTURE VALIDATION
  // ALIGNED WITH adaptOpp()
  // ==========================================================

  for (let i = 0; i < opp.route.length; i++) {

    const hop = opp.route[i];

    if (!hop || typeof hop !== 'object') {

      throw new Error(
        `[BASE FORK] Invalid route entry at index ${i}`
      );

    }

    if (!isAddress(hop.pool)) {

      throw new Error(
        `[BASE FORK] Invalid pool address at route ${i}`
      );

    }

    if (!isAddress(hop.tokenIn)) {

      throw new Error(
        `[BASE FORK] Invalid tokenIn at route ${i}`
      );

    }

    if (!isAddress(hop.tokenOut)) {

      throw new Error(
        `[BASE FORK] Invalid tokenOut at route ${i}`
      );

    }

    // --------------------------------------------------------
    // PROTOCOL ID
    // --------------------------------------------------------

    if (hop.protocolId == null) {

      throw new Error(
        `[BASE FORK] Missing protocolId at route ${i}`
      );

    }

    const pid =
      toNonNegativeBigInt(
        hop.protocolId,
        `protocolId at route ${i}`
      );

    if (pid < 1n || pid > 8n) {

      throw new Error(
        `[BASE FORK] Unsupported protocolId at route ${i}: ${pid}`
      );

    }

    // --------------------------------------------------------
    // STABLE FLAG
    // --------------------------------------------------------

    if (
      hop.stable != null &&
      typeof hop.stable !== 'boolean'
    ) {

      throw new Error(
        `[BASE FORK] Invalid stable flag at route ${i}`
      );

    }

    // --------------------------------------------------------
    // CONSECUTIVE TOKEN CONNECTION
    // --------------------------------------------------------

    if (

      i > 0 &&

      opp.route[i - 1].tokenOut.toLowerCase() !==
      hop.tokenIn.toLowerCase()

    ) {

      throw new Error(

        `[BASE FORK] Broken token connection ` +
        `between hops ${i - 1} and ${i}`

      );

    }

  }

  // ==========================================================
  // G. CLOSED ROUTE VALIDATION
  // BORROW TOKEN MUST BE FIRST AND LAST
  // ==========================================================

  if (

    opp.route[0].tokenIn.toLowerCase() !==
    borrowLower

  ) {

    throw new Error(
      '[BASE FORK] Route does not start with borrow token'
    );

  }

  const lastHop =
    opp.route[opp.route.length - 1];

  if (

    lastHop.tokenOut.toLowerCase() !==
    borrowLower

  ) {

    throw new Error(
      '[BASE FORK] Route does not return to borrow token'
    );

  }

  // ==========================================================
  // H. DYNAMIC GAS LIMIT
  // DIRECT = UP TO 2 HOPS
  // TRIANGULAR = 3 HOPS
  // ==========================================================

  const gasLimit =

    opp.route.length <= 2

      ? 280000n

      : 420000n;

  // ==========================================================
  // I. ROUTE ARRAYS
  // ==========================================================

  const pools =
    opp.route.map(r => r.pool);

  const protocolIds =
    opp.route.map((r, i) => {

      const pid = toNonNegativeBigInt(
        r.protocolId,
        `protocolId at route ${i}`
      );

      if (pid < 1n || pid > 8n) {

        throw new Error(
          `[BASE FORK] Invalid protocol ID: ${pid}`
        );

      }

      return pid;

    });

  const tokenIns =
    opp.route.map(r => r.tokenIn);

  const tokenOuts =
    opp.route.map(r => r.tokenOut);

  // ----------------------------------------------------------
  // FEES - UINT24
  // ----------------------------------------------------------

  const fees =
    opp.route.map((r, i) => {

      const fee = toNonNegativeBigInt(
        r.fee ?? 0,
        `fee at route ${i}`
      );

      if (fee > MAX_UINT24) {

        throw new Error(
          `[BASE FORK] Fee exceeds uint24 at route ${i}`
        );

      }

      return fee;

    });

  // ----------------------------------------------------------
  // STABLE FLAGS
  // ----------------------------------------------------------

  const stableFlags =
    opp.route.map(r => r.stable ?? false);

  // ----------------------------------------------------------
  // MINIMUM OUTPUTS
  // ----------------------------------------------------------

  const minOuts =
    opp.route.map((r, i) => {

      return toNonNegativeBigInt(

        r.amountOutMin ?? r.minOut ?? 0,

        `amountOutMin at route ${i}`

      );

    });

  // ----------------------------------------------------------
  // DEX PATH
  // ----------------------------------------------------------

  const dexPath =
    opp.route

      .map(r => r.dex || 'Unknown')

      .join(' -> ');

  // ==========================================================
  // J. CONTRACT VALIDATION
  // LOCAL FORK CHAIN ID + BYTECODE + ADDRESS + ABI
  // ==========================================================

  await validateArbContractAddress();

  // ==========================================================
  // K. ABI ENCODING
  // NO-TITAN executeArb()
  // EXACTLY 9 ARGUMENTS
  // ==========================================================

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

  if (

    !data ||

    data === '0x' ||

    data.length < 10

  ) {

    throw new Error(
      '[BASE FORK] Invalid or empty executeArb calldata'
    );

  }

  // ==========================================================
  // L. TRANSACTION REQUEST
  // DESTINATION = LOCAL FORK CONTRACT
  // ==========================================================

  const request = {

    to: ARB_CONTRACT_Address,

    data,

    gas: gasLimit,

    value: 0n,

    profitWei: expectedProfitWei

  };

  // ==========================================================
  // M. LOCAL ANVIL SUBMISSION
  // NO BASE SEQUENCER
  // ==========================================================

  const txHash = await sendWithBaseFork(

    request,

    engineId,

    lastBlockNumber ?? opp.block

  );

  if (!txHash) return null;

  // ==========================================================
  // N. TELEGRAM - LOCAL FORK SUBMITTED
  // ==========================================================

  tgSend(

    `*BASE FORK SUBMITTED [E${engineId}]*\n` +

    `*Network:* Local Anvil\n` +

    `*Chain ID:* 8453\n` +

    `*Contract:* ${ARB_CONTRACT_Address}\n` +

    `*DEX:* ${dexPath}\n` +

    `*Borrow:* ${formatUnits(borrowAmountWei, decimals)} ${symbol}\n` +

    `*Expected:* ${formatUnits(expectedProfitWei, decimals)} ${symbol}\n` +

    `*Spread:* ${(spread * 100).toFixed(2)}%\n` +

    `*Gas Limit:* ${gasLimit}\n` +

    `*ProtocolIds:* ${protocolIds.join(', ')}\n` +

    `*Pools:*\n${pools.join('\n')}\n` +

    `*Tx Hash:* ${txHash}`

  );

  // ==========================================================
  // O. RECEIPT MONITORING
  // LOCAL FORK WEBSOCKET
  // ==========================================================

  setImmediate(() => {

    wsPublicClient.waitForTransactionReceipt({

      hash: txHash,

      timeout: 8000

    })

    .then(receipt => {

      // ======================================================
      // SUCCESSFUL TRANSACTION
      // ======================================================

      if (receipt.status === 'success') {

        const logs =
          decodeLogs(receipt);

        // ----------------------------------------------------
        // PROFIT CHECKED EVENT
        // ----------------------------------------------------

        const profitLog = logs.find(

          l => l.eventName === 'ProfitChecked'

        );

        // ----------------------------------------------------
        // PROFIT SENT EVENT
        // ----------------------------------------------------

        const profitSentLog = logs.find(

          l => l.eventName === 'ProfitSent'

        );

        const finalProfit =

          profitLog?.args?.profit ??

          profitSentLog?.args?.amount;

        const actualProfit =

          finalProfit != null

            ? `${formatUnits(BigInt(finalProfit), decimals)} ${symbol}`

            : 'Event data unavailable';

        const swapSteps = logs.filter(

          l => l.eventName === 'SwapStep'

        ).length;

        // ----------------------------------------------------
        // TELEGRAM CONFIRMATION
        // ----------------------------------------------------

        tgSend(

          `*✅ BASE FORK CONFIRMED E${engineId}*\n` +

          `*Network:* Local Anvil\n` +

          `*DEX:* ${dexPath}\n` +

          `*Borrow:* ${formatUnits(borrowAmountWei, decimals)} ${symbol}\n` +

          `*Actual Profit:* ${actualProfit}\n` +

          `*Swap Steps:* ${swapSteps}\n` +

          `*Block:* ${receipt.blockNumber}\n` +

          `*Tx Hash:* ${txHash}`

        );

      }

      // ======================================================
      // REVERTED TRANSACTION
      // ======================================================

      else {

        tgSend(

          `*❌ BASE FORK FAILED E${engineId}*\n` +

          `*Network:* Local Anvil\n` +

          `*DEX:* ${dexPath}\n` +

          `*Borrow:* ${symbol}\n` +

          `*Status:* ${receipt.status}\n` +

          `*Block:* ${receipt.blockNumber}\n` +

          `*Tx Hash:* ${txHash}`

        );

      }

    })

    .catch(error => {

      console.warn(

        `[BASE FORK E${engineId}] Receipt monitoring pending:`,

        error?.shortMessage || error?.message

      );

    });

  });

  // ==========================================================
  // P. RETURN
  // ==========================================================

  return {

    hash: txHash,

    txHash,

    success: true,

    network: 'BASE_FORK',

    chainId: 8453,

    engineId,

    borrowAsset,

    expectedProfitWei,

    gasLimit

  };

}

// ============================================================
// 12. OPTIONAL BACKWARD-COMPATIBILITY EXPORT
// ============================================================

export const buildSwapTxBase =
  buildSwapTxBaseFork;

// ============================================================
// END OF buildSwapTxBaseFork.js
// ============================================================
