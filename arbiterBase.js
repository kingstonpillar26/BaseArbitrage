// arbiterBase.js
// BASE FORK - WETH / USDC / USDT - ENGINE 1 + ENGINE 2
// ALIGNED WITH buildSwapTxBaseFork.js - LOCAL ANVIL ONLY
// Later mainnet: change import to buildSwapTxBase.js
import { parseUnits, isAddress } from 'viem';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';
import { arbitrageEngineEvents as engine1 } from './arbitrageEngineBase1.js';
import { arbitrageEngineEvents as engine2 } from './arbitrageEngineBase2.js';
import { buildSwapTxBaseFork } from './buildSwapTxBaseFork.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

const IS_FORK = process.env.NETWORK !== 'mainnet';
const NETWORK = IS_FORK ? 'BASE FORK 31337' : 'BASE MAINNET 8453';

const WETH_Address = process.env.WETH_BASE_FORK || process.env.WETH_Base || '0x4200000000000000000000000000000000000006';
const USDC_Address = process.env.USDC_BASE_FORK || process.env.USDC_Base || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDT_Address = process.env.USDT_BASE_FORK || process.env.USDT_Base || '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';

const TOKEN_ADDRESSES = { WETH: WETH_Address, USDC: USDC_Address, USDT: USDT_Address };
for (const [symbol, address] of Object.entries(TOKEN_ADDRESSES)) {
  if (!isAddress(address)) throw new Error(`[BASE ARBITER] Invalid ${symbol} address: ${address}`);
}
const TOKEN_DECIMALS = {
  [WETH_Address.toLowerCase()]: 18,
  [USDC_Address.toLowerCase()]: 6,
  [USDT_Address.toLowerCase()]: 6
};
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function decimalToUnits(value, decimals, label) {
  if (value == null || value === '') throw new Error(`Missing ${label}`);
  try { return parseUnits(String(value), decimals).toString(); }
  catch { throw new Error(`Invalid ${label}: ${value}`); }
}

export function adaptOpp(opp) {
  if (!opp || typeof opp !== 'object') throw new Error('Invalid opportunity object');
  if (!Array.isArray(opp.route) || !opp.route.length) throw new Error('Invalid or empty opportunity route');

  const borrowToken = String(opp.borrowAsset ?? opp.direction ?? opp.borrowToken ?? '').trim();
  if (!isAddress(borrowToken)) throw new Error(`Invalid borrow token: ${borrowToken}`);
  if (borrowToken.toLowerCase() === ZERO_ADDRESS) throw new Error('Zero address cannot be borrow token');
  const lower = borrowToken.toLowerCase();
  if (TOKEN_DECIMALS[lower] == null) throw new Error(`Unsupported Base borrow token: ${borrowToken}`);

  const profitUsdcValue = opp.profitUSDC ?? opp.profitUsdc ?? null;
  const profitUsdtValue = opp.profitUSDT ?? null;
  const profitWethValue = opp.profitWETH ?? null;

  let profitWei;
  if (opp.profitWei != null) {
    try { profitWei = BigInt(opp.profitWei).toString(); }
    catch { throw new Error(`Invalid profitWei: ${opp.profitWei}`); }
  } else if (lower === USDC_Address.toLowerCase()) profitWei = decimalToUnits(profitUsdcValue, 6, 'profitUSDC');
  else if (lower === USDT_Address.toLowerCase()) profitWei = decimalToUnits(profitUsdtValue, 6, 'profitUSDT');
  else if (lower === WETH_Address.toLowerCase()) profitWei = decimalToUnits(profitWethValue, 18, 'profitWETH');
  else throw new Error(`Cannot determine profit denomination for ${borrowToken}`);

  const inputAmount = opp.inputAmount ?? opp.borrowAmount;
  if (inputAmount == null || inputAmount === '') throw new Error('Missing inputAmount/borrowAmount');
  let normalizedInputAmount;
  try { normalizedInputAmount = BigInt(inputAmount).toString(); }
  catch { throw new Error(`Invalid inputAmount: ${inputAmount}`); }

  const route = opp.route.map((r, index) => {
    if (!r || typeof r !== 'object') throw new Error(`Invalid route entry at index ${index}`);
    const pool = r.pool ?? r.id;
    if (!pool) throw new Error(`Missing pool address at route ${index}`);
    if (!r.tokenIn || !r.tokenOut) throw new Error(`Missing tokenIn/tokenOut at route ${index}`);
    if (r.protocolId == null) throw new Error(`Missing protocolId at route ${index}`);
    return {
      dex: r.dex || r.dexName || 'Unknown',
      protocolId: r.protocolId,
      pool: String(pool),
      tokenIn: String(r.tokenIn),
      tokenOut: String(r.tokenOut),
      direct: r.zeroToOne ?? r.direct ?? false,
      fee: r.fee ?? 0,
      stable: r.stable ?? false,
      amountOutMin: String(r.minOut ?? r.amountOutMin ?? '0'),
      minOut: String(r.minOut ?? r.amountOutMin ?? '0')
    };
  });

  return {
    borrowToken,
    inputAmount: normalizedInputAmount,
    profitWei,
    profitUsdc: profitUsdcValue,
    profitUSDC: profitUsdcValue,
    profitUSDT: profitUsdtValue,
    profitWETH: profitWethValue,
    profit: opp.profit ?? null,
    spread: opp.spread ?? null,
    type: opp.type,
    block: opp.block,
    route
  };
}

function passesProfitFilter(raw) {
  const reported = raw?.profitUSDC ?? raw?.profitUsdc;
  if (reported == null) return true;
  const profit = Number(reported);
  if (!Number.isFinite(profit)) throw new Error('Invalid reported USDC profit');
  return profit >= 1.0;
}

export function handleBaseTrade(raw, engineId) {
  try {
    if (!passesProfitFilter(raw)) return;
    const opp = adaptOpp(raw);
    buildSwapTxBaseFork(opp, engineId, raw.block).catch(error => {
      console.error(`[BASE E${engineId}] ${error?.shortMessage || error?.message}`);
    });
  } catch (error) {
    console.error(`[BASE E${engineId} ADAPT] ${error?.message}`);
  }
}

// START - only when called, prevents double listeners in main.js
let arbiterStarted = false;
export function startArbiterBase() {
  if (arbiterStarted) return;
  arbiterStarted = true;

  engine1.on('executeTrade', raw => handleBaseTrade(raw, 1));
  engine2.on('executeTrade', raw => handleBaseTrade(raw, 2));

  console.log('========================================');
  console.log('BASE ARBITER ONLINE');
  console.log('Network:', NETWORK);
  console.log('Assets: WETH / USDC / USDT');
  console.log('Engine1 + Engine2: ENABLED | Event: executeTrade');
  console.log('Profit Filter: $1 USDC estimate when available');
  console.log('Submission:', IS_FORK ? 'LOCAL ANVIL FORK' : 'MAINNET');
  console.log('========================================');
}

// STANDALONE: node arbiterBase.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startArbiterBase();
  console.log('🧪 arbiterBase standalone: listeners ready, engines not started, waiting...');
  // Keep process alive for test, Ctrl+C to stop
  setInterval(() => {}, 60000);
}