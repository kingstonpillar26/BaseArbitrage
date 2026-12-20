// clientsBaseFork.js
// BASE MAINNET FORK - ENGINE 1 + ENGINE 2
// LOCAL ANVIL FORK - CHAIN ID 31337
// LOCAL HTTP + WEBSOCKET, NO MAINNET SUBMISSION
// EIP-1559 | SERIALIZED NONCES | UNCERTAIN TX RECONCILIATION
// NO CONTRACT VALIDATION RPC
// GAS CACHED - BACKGROUND REFRESH EVERY 200ms
// DYNAMIC GAS BID MIRROR MAINNET: profit tier (15% / 20%) x pool competition x gap age
//   pool competition: major bid up, minor bid down, match clientsBase + arbiterBase
//   priority = max(profitPriority, networkEstimate, floor), cap 1.5 gwei
//   maxFee = 1.5x baseFee + priority
//   EV guard: profit >= $0.60 and profit >= gasCost x 2.5, else SKIP
//   No profitUsd/ethPriceUsd in request = network bid fallback
//   Explicit maxPriorityFeePerGas/maxFeePerGas override still wins
// LOW-LATENCY SIGNING MIRROR MAINNET:
// Local signer warm-up for both engines
// Signing latency P50/P95/P99 monitoring
// Cached nonce fast path
// Precomputed pool competition factors
// No additional RPC in normal signing path
// Background Profit Conversion
// Sub-1ms is a target for local signing, not a guarantee.
import {
  defineChain, createWalletClient, createPublicClient, getContract,
  parseGwei, formatGwei, formatEther, http, webSocket,
  keccak256, isAddress, isHex, getAddress, encodeFunctionData
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readFileSync } from 'fs';
import { dirname, join, isAbsolute } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { Pool, fetch as undiciFetch } from 'undici';
import dotenv from 'dotenv';
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });
// 1. CONFIG
export const FORK_CHAIN_ID = 31337;
export const BASE_FORK_HTTP_URL = process.env.BASE_FORK_HTTP_URL?.trim() || 'http://127.0.0.1:8545';
function validateLocalUrl(value, protocols, label) {
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new Error(`[BASE FORK] Invalid ${label}: ${value}`); }
  const allowedHosts = ['localhost', '127.0.0.1', '::1', '[::1]'];
  if (!allowedHosts.includes(parsed.hostname.toLowerCase()))
    throw new Error(`[BASE FORK] ${label} must use a local address. Received: ${parsed.hostname}`);
  if (!protocols.includes(parsed.protocol))
    throw new Error(`[BASE FORK] Invalid ${label} protocol: ${parsed.protocol}`);
  return parsed;
}
validateLocalUrl(BASE_FORK_HTTP_URL, ['http:'], 'HTTP RPC');
const defaultWsUrl = new URL(BASE_FORK_HTTP_URL);
defaultWsUrl.protocol = 'ws:';
export const BASE_FORK_WS_URL = process.env.BASE_FORK_WS_URL?.trim() || defaultWsUrl.toString();
validateLocalUrl(BASE_FORK_WS_URL, ['ws:'], 'WebSocket RPC');
export const baseFork = defineChain({
  id: FORK_CHAIN_ID,
  name: 'Base Mainnet Fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [BASE_FORK_HTTP_URL], webSocket: [BASE_FORK_WS_URL] } },
  testnet: true
});
// 2. ENV
function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`[BASE FORK] Missing environment variable: ${name}`);
  return value;
}
function loadPrivateKey(name) {
  let key = requiredEnv(name);
  if (!key.startsWith('0x')) key = `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`[BASE FORK] Invalid private key format: ${name}`);
  return key;
}
// 3. ACCOUNTS
export const account1 = privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE1_FORK'));
export const account2 = privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE2_FORK'));
if (account1.address.toLowerCase() === account2.address.toLowerCase())
  throw new Error('[BASE FORK] Engine 1 and Engine 2 must use different signing accounts');
// 4. CONTRACT
const rawArbContractAddress = requiredEnv('ARB_CONTRACT_BASE_FORK');
if (!isAddress(rawArbContractAddress)) throw new Error('[BASE FORK] Invalid ARB_CONTRACT_BASE_FORK address');
export const ARB_CONTRACT_Address = getAddress(rawArbContractAddress);
const ARB_LOWER = ARB_CONTRACT_Address.toLowerCase();
// 5. ABI - STARTUP ONLY, LOCAL FILE, EXACT TYPES
const abiEnvPath = process.env.BASE_FORK_ABI_PATH?.trim();
const ABI_PATH = abiEnvPath ? (isAbsolute(abiEnvPath) ? abiEnvPath : join(__dirname, abiEnvPath)) : join(__dirname, 'abi.json');
export const ARB_ABI = JSON.parse(readFileSync(ABI_PATH, 'utf8'));
if (!Array.isArray(ARB_ABI) || ARB_ABI.length === 0) throw new Error('[BASE FORK] Invalid or empty contract ABI');
const executeArbEntries = ARB_ABI.filter(i => i?.type === 'function' && i?.name === 'executeArb');
if (executeArbEntries.length !== 1) throw new Error('[BASE FORK] ABI must contain exactly one executeArb function');
const EXPECTED = ['address','uint256','address[]','uint8[]','address[]','address[]','uint24[]','bool[]','uint256[]'];
const actual = executeArbEntries[0].inputs?.map(i => i.type) || [];
if (actual.length !== EXPECTED.length) throw new Error('[BASE FORK] executeArb must contain exactly 9 arguments');
for (let i = 0; i < EXPECTED.length; i++)
  if (actual[i] !== EXPECTED[i]) throw new Error(`[BASE FORK] executeArb argument ${i} mismatch. Expected ${EXPECTED[i]}, received ${actual[i]}`);
for (const name of ['ProfitChecked', 'ProfitCredited', 'ProfitConvertedToEth'])
  if (!ARB_ABI.find(i => i?.type === 'event' && i?.name === name))
    throw new Error(`[BASE FORK] ABI missing ${name} event`);
for (const name of ['convertProfitToEth', 'engineProfit'])
  if (!ARB_ABI.find(i => i?.type === 'function' && i?.name === name))
    throw new Error(`[BASE FORK] ABI missing ${name} function`);
console.log('[BASE FORK] ABI LOADED | executeArb 9 args exact types');
// 6. CLIENTS
const forkPool = new Pool(BASE_FORK_HTTP_URL, { connections: 20, pipelining: 1, keepAliveTimeout: 120000, keepAliveMaxTimeout: 120000 });
const forkTransport = http(BASE_FORK_HTTP_URL, {
  fetch: (url, init) => undiciFetch(url, { ...(init || {}), dispatcher: forkPool }),
  batch: false, retryCount: 0, timeout: 10000
});
export const wsPublicClient = createPublicClient({
  chain: baseFork,
  transport: webSocket(BASE_FORK_WS_URL, { batch: true, reconnect: { attempts: 100, delay: 200 }, keepAlive: { interval: 5000, timeout: 5000 }, retryCount: 10 })
});
export const httpPublicClient = createPublicClient({ chain: baseFork, transport: forkTransport });
export const forkPublicClient = httpPublicClient;
export const sequencerClient = forkPublicClient;
export const walletClient1 = createWalletClient({ account: account1, chain: baseFork, transport: forkTransport });
export const walletClient2 = createWalletClient({ account: account2, chain: baseFork, transport: forkTransport });
export const arbContract = getContract({ address: ARB_CONTRACT_Address, abi: ARB_ABI, client: { public: httpPublicClient, wallet: walletClient1 } });
export const arbContract2 = getContract({ address: ARB_CONTRACT_Address, abi: ARB_ABI, client: { public: httpPublicClient, wallet: walletClient2 } });
// 6.5 LOCAL SIGNER WARM-UP, MIRROR MAINNET
const SIGNER_WARMUP_ITERATIONS = 20;
const signerWarmState = { 1: false, 2: false };
const signerWarmPromises = { 1: null, 2: null };
async function warmSigner(account, engineId) {
  const tx = {
    type: 'eip1559', chainId: FORK_CHAIN_ID, nonce: 0,
    to: ARB_CONTRACT_Address, data: '0x1234', value: 0n, gas: 21000n,
    maxFeePerGas: parseGwei('0.1'), maxPriorityFeePerGas: parseGwei('0.01')
  };
  for (let i = 0; i < SIGNER_WARMUP_ITERATIONS; i++) await account.signTransaction(tx);
  signerWarmState[engineId] = true;
  console.log(`[BASE FORK E${engineId}] LOCAL SIGNER WARM`);
}
function ensureSignerWarm(engineId, account) {
  if (signerWarmState[engineId]) return Promise.resolve();
  if (!signerWarmPromises[engineId]) {
    signerWarmPromises[engineId] = warmSigner(account, engineId).catch(error => {
      signerWarmPromises[engineId] = null;
      console.error(`[BASE FORK E${engineId}] SIGNER WARM-UP ERROR:`, error.message);
      throw error;
    });
  }
  return signerWarmPromises[engineId];
}
export const signerWarmupPromise = Promise.all([ensureSignerWarm(1, account1), ensureSignerWarm(2, account2)]);
// 6.6 SIGNING LATENCY MONITOR, MIRROR MAINNET
const SIGN_METRICS = { 1: [], 2: [] };
const SIGN_METRIC_LIMIT = 1000;
function recordSignerLatency(engineId, duration) {
  const samples = SIGN_METRICS[engineId];
  samples.push(duration);
  if (samples.length > SIGN_METRIC_LIMIT) samples.shift();
}
export function getSignerLatency(engineId) {
  const samples = SIGN_METRICS[engineId];
  if (!samples || samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = p => sorted[Math.floor((sorted.length - 1) * p)];
  return {
    samples: sorted.length, minMs: sorted[0],
    averageMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
    maxMs: sorted[sorted.length - 1]
  };
}
// 7. NONCE STATE - ALL BIGINT
const engineState = { 1: { nextNonce: null, queue: Promise.resolve(), uncertain: null }, 2: { nextNonce: null, queue: Promise.resolve(), uncertain: null } };
function serializeEngineSend(engineId, task) {
  const state = engineState[engineId];
  const result = state.queue.then(task, task);
  state.queue = result.then(() => undefined, () => undefined);
  return result;
}
function getEngineAccount(id) { if (id === 1) return account1; if (id === 2) return account2; throw new Error(`[BASE FORK] Invalid engine ID: ${id}`); }
async function initializeNonce(engineId, account) {
  const state = engineState[engineId];
  if (state.nextNonce !== null) return state.nextNonce;
  const nonce = BigInt(await httpPublicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }));
  state.nextNonce = nonce;
  console.log(`[BASE FORK E${engineId}] NONCE INITIALIZED: ${nonce}`);
  return nonce;
}
// 8. ERRORS
function errorMessage(e) { return [e?.shortMessage, e?.message, e?.cause?.message].filter(Boolean).join(' ').toLowerCase(); }
const isAlreadyKnown = e => /already known|known transaction|already imported/.test(errorMessage(e));
const isNonceTooLow = e => errorMessage(e).includes('nonce too low');
export const isSkipError = e => errorMessage(e).includes('[base fork] skip') || errorMessage(e).includes('[base] skip');
function isAmbiguous(e) {
  if (isAlreadyKnown(e) || isNonceTooLow(e)) return true;
  const words = ['timeout','timed out','fetch failed','network error','socket','econnreset','econnrefused','und_err','connection reset','connection closed','aborted','terminated','gateway timeout','502','503','504'];
  if (words.some(w => errorMessage(e).includes(w))) return true;
  const code = e?.code ?? e?.cause?.code;
  return typeof code !== 'number';
}
const submitRaw = raw => forkPublicClient.sendRawTransaction({ serializedTransaction: raw });
async function resolveUncertain(engineId, account) {
  const state = engineState[engineId];
  const prev = state.uncertain;
  if (!prev) return;
  console.warn(`[BASE FORK E${engineId}] Resolving previous transaction: ${prev.hash}`);
  const [receipt, tx] = await Promise.all([
    httpPublicClient.getTransactionReceipt({ hash: prev.hash }).catch(() => null),
    httpPublicClient.getTransaction({ hash: prev.hash }).catch(() => null)
  ]);
  if (receipt || tx) {
    const pending = BigInt(await httpPublicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }));
    const expected = prev.nonce + 1n;
    state.nextNonce = pending > expected ? pending : expected;
    state.uncertain = null;
    return;
  }
  try {
    const h = await submitRaw(prev.raw);
    if (h.toLowerCase() !== prev.hash.toLowerCase()) throw new Error('Transaction hash mismatch');
    state.nextNonce = prev.nonce + 1n; state.uncertain = null;
  } catch (e) {
    if (isAlreadyKnown(e)) { state.nextNonce = prev.nonce + 1n; state.uncertain = null; return; }
    throw new Error(`[BASE FORK E${engineId}] Previous submission unresolved. Nonce ${prev.nonce} Hash ${prev.hash} Cause ${errorMessage(e)}`);
  }
}
// 9. FEES - NETWORK GAS CACHE, REFRESH EVERY 200ms, MIRROR MAINNET
const GAS_REFRESH_MS = 200;
const PRIORITY_FLOOR = parseGwei('0.01');
let cachedFee = {
  baseFeePerGas: 0n, maxPriorityFeePerGas: PRIORITY_FLOOR,
  maxFeePerGas: parseGwei('0.05'), updatedAt: 0, blockNumber: null
};
let feeRefreshing = false;
async function refreshFeeDefaults() {
  if (feeRefreshing) return;
  feeRefreshing = true;
  try {
    const [block, estimate] = await Promise.all([
      httpPublicClient.getBlock({ blockTag: 'latest' }),
      httpPublicClient.estimateFeesPerGas({ type: 'eip1559' })
    ]);
    const baseFeePerGas = block.baseFeePerGas ?? 0n;
    const maxPriorityFeePerGas =
      estimate.maxPriorityFeePerGas != null && estimate.maxPriorityFeePerGas > PRIORITY_FLOOR
        ? estimate.maxPriorityFeePerGas : PRIORITY_FLOOR;
    let maxFeePerGas = estimate.maxFeePerGas ?? (baseFeePerGas + maxPriorityFeePerGas * 2n);
    const minimumMaxFee = baseFeePerGas + maxPriorityFeePerGas;
    if (maxFeePerGas < minimumMaxFee) maxFeePerGas = minimumMaxFee;
    const congestedMaxFee = (baseFeePerGas * 150n) / 100n + maxPriorityFeePerGas;
    if (maxFeePerGas < congestedMaxFee) maxFeePerGas = congestedMaxFee;
    cachedFee = { baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas, updatedAt: Date.now(), blockNumber: block.number };
  } catch {
    // Keep last cached fee, never block hot path
  } finally { feeRefreshing = false; }
}
void refreshFeeDefaults();
const gasTimer = setInterval(() => { void refreshFeeDefaults(); }, GAS_REFRESH_MS);
gasTimer.unref?.();
export function getCachedFees() { return cachedFee; }
export const getCachedGasPrice = getCachedFees;
// 9.5 PROFIT + COMPETITION DYNAMIC BID, MIRROR MAINNET EXACT
export const POOL_COMPETITION = {
  'WETH/USDC-major': 13000, 'WETH/USDC-minor': 7000,
  'cbBTC/USDC-major': 11000, 'cbBTC/USDC-minor': 7000,
  'cbBTC/WETH-major': 11000, 'cbBTC/WETH-minor': 7000,
  'AERO/WETH-major': 8000, 'AERO/WETH-minor': 6000,
  'AERO/USDC-major': 8000, 'AERO/USDC-minor': 6000,
  'VVV/WETH-major': 7000, 'VVV/WETH-minor': 5000,
  'BRETT/WETH-major': 7000, 'BRETT/WETH-minor': 5000,
  'VIRTUAL/WETH-major': 7000, 'VIRTUAL/WETH-minor': 5000,
  'VIRTUAL/USDC-major': 7000, 'VIRTUAL/USDC-minor': 5000,
};
const COMPETITION_BIGINT = Object.fromEntries(Object.entries(POOL_COMPETITION).map(([key, value]) => [key, BigInt(value)]));
function competitionFactor(poolKey) {
  if (poolKey && COMPETITION_BIGINT[poolKey] !== undefined) return COMPETITION_BIGINT[poolKey];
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
  if (gapAgeMs != null && gapAgeMs < 200) share = (share * 120n) / 100n;
  else if (gapAgeMs != null && gapAgeMs > 1000) share = (share * 70n) / 100n;
  if (share > MAX_SHARE_BPS) share = MAX_SHARE_BPS;
  if (share < MIN_SHARE_BPS) share = MIN_SHARE_BPS;
  return share;
}
export function computeDynamicBid(request, gasLimit, feeQuote = cachedFee) {
  const { profitUsd, ethPriceUsd, poolKey, gapAgeMs } = request ?? {};
  if (!Number.isFinite(profitUsd) || !Number.isFinite(ethPriceUsd) || ethPriceUsd <= 0) return null;
  const shareBps = shareBpsFor(profitUsd, poolKey, gapAgeMs);
  const profitWei = (BigInt(Math.round(profitUsd * 1e6)) * 10n ** 18n) / BigInt(Math.round(ethPriceUsd * 1e6));
  const tipBudgetWei = (profitWei * shareBps) / 10000n;
  const profitPriority = tipBudgetWei / gasLimit;
  let priority = profitPriority > feeQuote.maxPriorityFeePerGas ? profitPriority : feeQuote.maxPriorityFeePerGas;
  if (priority < PRIORITY_FLOOR) priority = PRIORITY_FLOOR;
  if (priority > MAX_PRIORITY_CAP && feeQuote.maxPriorityFeePerGas <= MAX_PRIORITY_CAP) priority = MAX_PRIORITY_CAP;
  let maxFee = (feeQuote.baseFeePerGas * 150n) / 100n + priority;
  const minMaxFee = feeQuote.baseFeePerGas + priority;
  if (maxFee < minMaxFee) maxFee = minMaxFee;
  if (feeQuote.baseFeePerGas === 0n && maxFee < feeQuote.maxFeePerGas) maxFee = feeQuote.maxFeePerGas;
  const gasCostWei = gasLimit * (feeQuote.baseFeePerGas + priority);
  const gasCostUsd = (Number(gasCostWei) / 1e18) * ethPriceUsd;
  return { priority, maxFee, shareBps, tipBudgetWei, gasCostUsd };
}
// 10. SEND - NO VALIDATION RPC, NO GAS RPC
export async function sendWithBaseFork(request, engineId = 1, lastBlockNumber) {
  if (engineId !== 1 && engineId !== 2) throw new Error('[BASE FORK] Invalid engine ID');
  return serializeEngineSend(engineId, async () => {
    const startedAt = performance.now();
    const account = getEngineAccount(engineId);
    const state = engineState[engineId];
    if (!request?.to || !isAddress(request.to)) throw new Error('[BASE FORK] Invalid transaction destination');
    if (request.to.toLowerCase() !== ARB_LOWER) throw new Error(`[BASE FORK] Unauthorized transaction destination: ${request.to}`);
    if (!request?.data || !isHex(request.data) || request.data === '0x' || request.data.length < 10) throw new Error('[BASE FORK] Invalid or empty transaction calldata');
    const gasLimit = BigInt(request.gas ?? 380000n);
    const txValue = BigInt(request.value ?? 0n);
    if (gasLimit <= 0n || txValue < 0n) throw new Error('[BASE FORK] Invalid gas or transaction value');
    const feeQuote = cachedFee;
    let maxPriorityFeePerGas, maxFeePerGas, bidMeta = null;
    if (request.maxPriorityFeePerGas != null || request.maxFeePerGas != null) {
      maxPriorityFeePerGas = request.maxPriorityFeePerGas != null ? BigInt(request.maxPriorityFeePerGas) : feeQuote.maxPriorityFeePerGas;
      maxFeePerGas = request.maxFeePerGas != null ? BigInt(request.maxFeePerGas) : feeQuote.maxFeePerGas;
    } else if ((bidMeta = computeDynamicBid(request, gasLimit, feeQuote))) {
      if (request.profitUsd < MIN_PROFIT_USD || request.profitUsd < bidMeta.gasCostUsd * 2.5)
        throw new Error(`[BASE FORK] SKIP thin margin | Profit=$${request.profitUsd.toFixed(2)} GasCost=$${bidMeta.gasCostUsd.toFixed(3)} Pool=${request.poolKey ?? 'N/A'} Share=${Number(bidMeta.shareBps) / 100}%`);
      maxPriorityFeePerGas = bidMeta.priority;
      maxFeePerGas = bidMeta.maxFee;
    } else {
      maxPriorityFeePerGas = feeQuote.maxPriorityFeePerGas;
      maxFeePerGas = feeQuote.maxFeePerGas;
      if (feeQuote.baseFeePerGas > 0n) {
        if (maxPriorityFeePerGas < PRIORITY_FLOOR) maxPriorityFeePerGas = PRIORITY_FLOOR;
        const congestedMaxFee = (feeQuote.baseFeePerGas * 150n) / 100n + maxPriorityFeePerGas;
        if (maxFeePerGas < congestedMaxFee) maxFeePerGas = congestedMaxFee;
      }
    }
    if (maxPriorityFeePerGas < 0n || maxFeePerGas <= 0n || maxFeePerGas < maxPriorityFeePerGas) throw new Error('[BASE FORK] Invalid EIP-1559 fee parameters');
    if (feeQuote.baseFeePerGas > 0n && maxFeePerGas < feeQuote.baseFeePerGas + maxPriorityFeePerGas) throw new Error('[BASE FORK] maxFeePerGas is below current base fee plus priority fee');
    if (state.nextNonce === null) await initializeNonce(engineId, account);
    if (state.uncertain !== null) await resolveUncertain(engineId, account);
    if (state.nextNonce === null) throw new Error(`[BASE FORK E${engineId}] Nonce unavailable`);
    const activeNonce = state.nextNonce;
    if (!Number.isSafeInteger(Number(activeNonce))) throw new Error(`[BASE FORK E${engineId}] Nonce exceeds safe integer range`);
    if (!signerWarmState[engineId]) await ensureSignerWarm(engineId, account);
    const signStarted = performance.now();
    const raw = await account.signTransaction({
      type: 'eip1559', chainId: FORK_CHAIN_ID, nonce: Number(activeNonce),
      to: ARB_CONTRACT_Address, data: request.data, value: txValue,
      gas: gasLimit, maxFeePerGas, maxPriorityFeePerGas
    });
    const signMs = performance.now() - signStarted;
    recordSignerLatency(engineId, signMs);
    const hashStarted = performance.now();
    const localHash = keccak256(raw);
    const hashMs = performance.now() - hashStarted;
    const submitStarted = performance.now();
    try {
      const returnedHash = await submitRaw(raw);
      if (returnedHash.toLowerCase() !== localHash.toLowerCase()) throw new Error(`Returned hash mismatch: ${returnedHash}`);
      state.nextNonce = activeNonce + 1n; state.uncertain = null;
      console.log(`[BASE FORK E${engineId}] SUBMITTED | Route=local-anvil | Contract=${ARB_CONTRACT_Address} | Hash=${returnedHash} | Nonce=${activeNonce} | Sign=${signMs.toFixed(3)}ms | Hashing=${hashMs.toFixed(3)}ms | RPC=${(performance.now()-submitStarted).toFixed(2)}ms | Total=${(performance.now()-startedAt).toFixed(2)}ms | Priority=${formatGwei(maxPriorityFeePerGas)} gwei | MaxFee=${formatGwei(maxFeePerGas)} gwei | Gas=${gasLimit} | Block=${lastBlockNumber ?? 'N/A'} | GasBlock=${feeQuote.blockNumber ?? 'fallback'} | GasAge=${feeQuote.updatedAt ? Date.now() - feeQuote.updatedAt : 'fallback'}ms | Profit=${request.profitUsd != null ? '$' + request.profitUsd.toFixed(2) : 'N/A'} | Pool=${request.poolKey ?? 'N/A'} | Share=${bidMeta ? Number(bidMeta.shareBps) / 100 + '%' : 'network'} | GasCost=${bidMeta ? '$' + bidMeta.gasCostUsd.toFixed(3) : 'N/A'} | GapAge=${request.gapAgeMs ?? 'N/A'}ms`);
      return returnedHash;
    } catch (e) {
      if (isAlreadyKnown(e)) { state.nextNonce = activeNonce + 1n; state.uncertain = null; console.log(`[BASE FORK E${engineId}] TRANSACTION ALREADY KNOWN: ${localHash}`); return localHash; }
      if (isAmbiguous(e)) { state.uncertain = { nonce: activeNonce, hash: localHash, raw }; console.error(`[BASE FORK E${engineId}] SUBMISSION UNCERTAIN | Nonce=${activeNonce} | Hash=${localHash} | ${errorMessage(e)}`); }
      throw e;
    }
  });
}
export const sendWithBaseSequencer = sendWithBaseFork;
export async function sendWithTitan(request, engineId = 1, lastBlockNumber, cachedGasPrice) {
  return sendWithBaseFork(request, engineId, lastBlockNumber);
}
// 10.5 PROFIT CONVERSION - BACKGROUND ONLY, MIRROR MAINNET
const CONVERT_CHECK_MS = 30000;
const CONVERT_COOLDOWN_MS = 60000;
const CONVERT_TOKENS = [
  { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913', threshold: 10000000n, pool: process.env.CONVERT_USDC_POOL, pid: Number(process.env.CONVERT_USDC_PID || 2), fee: Number(process.env.CONVERT_USDC_FEE || 500), stable: process.env.CONVERT_USDC_STABLE === 'true' },
  { symbol: 'USDT', address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', threshold: 10000000n, pool: process.env.CONVERT_USDT_POOL, pid: Number(process.env.CONVERT_USDT_PID || 2), fee: Number(process.env.CONVERT_USDT_FEE || 500), stable: process.env.CONVERT_USDT_STABLE === 'true' },
  { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', threshold: 33n * 10n ** 14n, pool: '0x0000000000000000000000000000000000000000', pid: 0, fee: 0, stable: false }
];
const converting = new Set();
const convertLastAttempt = new Map();
let convertChecking = false;
const POOL_READ_ABI = [
  { type: 'function', name: 'token0', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'slot0', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint160' }, { type: 'int24' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint8' }, { type: 'bool' }] },
  { type: 'function', name: 'getReserves', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint112' }, { type: 'uint112' }, { type: 'uint32' }] },
  { type: 'function', name: 'getAmountOut', stateMutability: 'view', inputs: [{ type: 'uint256' }, { type: 'address' }], outputs: [{ type: 'uint256' }] }
];
async function estimateConvertMinOut(token, amount) {
  if (token.symbol === 'WETH') return 0n;
  if (!token.pool || !isAddress(token.pool)) throw new Error(`[BASE FORK] Missing CONVERT_${token.symbol}_POOL env`);
  let estimate;
  if (token.pid === 3) {
    estimate = await httpPublicClient.readContract({ address: token.pool, abi: POOL_READ_ABI, functionName: 'getAmountOut', args: [amount, token.address] });
  } else if ([1, 2, 5, 7].includes(token.pid)) {
    const [token0, slot0] = await Promise.all([
      httpPublicClient.readContract({ address: token.pool, abi: POOL_READ_ABI, functionName: 'token0' }),
      httpPublicClient.readContract({ address: token.pool, abi: POOL_READ_ABI, functionName: 'slot0' })
    ]);
    const sqrtPriceX96 = slot0[0];
    const q192 = 1n << 192n;
    estimate = token.address.toLowerCase() === token0.toLowerCase() ? (amount * sqrtPriceX96 * sqrtPriceX96) / q192 : (amount * q192) / (sqrtPriceX96 * sqrtPriceX96);
  } else {
    const [token0, reserves] = await Promise.all([
      httpPublicClient.readContract({ address: token.pool, abi: POOL_READ_ABI, functionName: 'token0' }),
      httpPublicClient.readContract({ address: token.pool, abi: POOL_READ_ABI, functionName: 'getReserves' })
    ]);
    const tokenInIs0 = token.address.toLowerCase() === token0.toLowerCase();
    const reserveIn = tokenInIs0 ? reserves[0] : reserves[1];
    const reserveOut = tokenInIs0 ? reserves[1] : reserves[0];
    if (reserveIn <= 0n) throw new Error(`[BASE FORK] Invalid conversion reserves ${token.symbol}`);
    const feePpm = BigInt(token.fee || 3000);
    const amountInWithFee = amount * (1000000n - feePpm);
    estimate = (amountInWithFee * reserveOut) / (reserveIn * 1000000n + amountInWithFee);
  }
  if (estimate <= 0n) throw new Error(`[BASE FORK] Convert estimate zero ${token.symbol}`);
  return (estimate * 9950n) / 10000n;
}
async function convertEngineProfit(engineId, token, amount) {
  const key = `${engineId}-${token.symbol}`;
  if (converting.has(key)) return;
  if (Date.now() - (convertLastAttempt.get(key) || 0) < CONVERT_COOLDOWN_MS) return;
  converting.add(key);
  convertLastAttempt.set(key, Date.now());
  try {
    const minOut = await estimateConvertMinOut(token, amount);
    const data = encodeFunctionData({ abi: ARB_ABI, functionName: 'convertProfitToEth', args: [token.address, token.pool, token.pid, token.fee, token.stable, minOut] });
    const hash = await sendWithBaseFork({ to: ARB_CONTRACT_Address, data, gas: 250000n }, engineId);
    console.log(`[BASE FORK E${engineId}] PROFIT CONVERT SUBMITTED | Token=${token.symbol} | Amount=${amount} | MinOut=${minOut} | Hash=${hash}`);
    const receipt = await httpPublicClient.waitForTransactionReceipt({ hash, timeout: 30000 });
    console.log(`[BASE FORK E${engineId}] PROFIT CONVERT ${receipt.status === 'success' ? 'CONFIRMED' : 'FAILED'} | Token=${token.symbol} | Hash=${hash} | GasUsed=${receipt.gasUsed}`);
  } catch (e) {
    console.error(`[BASE FORK E${engineId}] PROFIT CONVERT ERROR | Token=${token.symbol} | ${errorMessage(e)}`);
  } finally { converting.delete(key); }
}
export async function checkProfitConversion() {
  if (convertChecking) return;
  convertChecking = true;
  try {
    for (const engineId of [1, 2]) {
      const signer = getEngineAccount(engineId).address;
      const amounts = await Promise.all(CONVERT_TOKENS.map(token =>
        httpPublicClient.readContract({ address: ARB_CONTRACT_Address, abi: ARB_ABI, functionName: 'engineProfit', args: [signer, token.address] }).catch(() => 0n)
      ));
      for (let i = 0; i < CONVERT_TOKENS.length; i++) {
        const token = CONVERT_TOKENS[i];
        const amount = amounts[i];
        if (amount >= token.threshold) void convertEngineProfit(engineId, token, amount);
      }
    }
  } finally { convertChecking = false; }
}
const convertTimer = setInterval(() => void checkProfitConversion(), CONVERT_CHECK_MS);
convertTimer.unref?.();
export async function closeBaseForkHttpPool() {
  clearInterval(gasTimer);
  clearInterval(convertTimer);
  await forkPool.close();
  console.log('[BASE FORK] HTTP pool closed');
}
export const closeBaseHttpPools = closeBaseForkHttpPool;
export const BASE_SUBMIT_ROUTE = 'local-anvil';
console.log('========================================');
console.log('[BASE FORK] TRANSACTION CLIENT ONLINE | Chain', FORK_CHAIN_ID);
console.log('[BASE FORK] HTTP:', BASE_FORK_HTTP_URL, '| WS:', BASE_FORK_WS_URL);
console.log('[BASE FORK] Arbitrage Contract:', ARB_CONTRACT_Address);
console.log('[BASE FORK] Engine1:', account1.address);
console.log('[BASE FORK] Engine2:', account2.address);
console.log('[BASE FORK] Submission: local-anvil | Mainnet: BLOCKED');
console.log('[BASE FORK] Local Signer Warm-Up: 20 iterations per engine');
console.log('[BASE FORK] Signer Metrics: P50 / P95 / P99 / Average');
console.log('[BASE FORK] Gas Cache: 200ms network refresh');
console.log('[BASE FORK] Dynamic Bid: profit 15%/20% x pool competition (major up / minor down) x gap age, cap 30% share / 1.5 gwei');
console.log('[BASE FORK] EV Guard: min profit $0.60, profit >= gasCost x2.5');
console.log('[BASE FORK] Profit Conversion: $10 threshold, background 30s');
console.log('[BASE FORK] Contract Validation: LOCAL ABI ONLY');
console.log('========================================');
// 11. STANDALONE TEST: node clientsBaseFork.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    console.log('🧪 clientsBaseFork standalone test');
    await signerWarmupPromise;
    const [block, bal1, bal2, nonce1, nonce2] = await Promise.all([
      httpPublicClient.getBlockNumber(),
      httpPublicClient.getBalance({ address: account1.address }),
      httpPublicClient.getBalance({ address: account2.address }),
      httpPublicClient.getTransactionCount({ address: account1.address }),
      httpPublicClient.getTransactionCount({ address: account2.address })
    ]);
    console.log('Block:', block.toString());
    console.log('Engine1:', account1.address, formatEther(bal1), 'ETH, nonce', nonce1);
    console.log('Engine2:', account2.address, formatEther(bal2), 'ETH, nonce', nonce2);
    console.log('Cached Fees:', {
      baseFeePerGas: formatGwei(cachedFee.baseFeePerGas) + ' gwei',
      maxPriorityFeePerGas: formatGwei(cachedFee.maxPriorityFeePerGas) + ' gwei',
      maxFeePerGas: formatGwei(cachedFee.maxFeePerGas) + ' gwei',
      blockNumber: cachedFee.blockNumber?.toString() ?? 'pending first refresh',
      ageMs: cachedFee.updatedAt ? Date.now() - cachedFee.updatedAt : 'fallback'
    });
    console.log('Dynamic Bid Test:', {
      majorFresh: shareBpsFor(10, 'WETH/USDC-major', 100).toString() + ' bps',
      minorOld: shareBpsFor(2, 'WETH/USDC-minor', 1500).toString() + ' bps',
      cbBtcMinor: shareBpsFor(2, 'cbBTC/WETH-minor', 500).toString() + ' bps',
      virtualMinor: shareBpsFor(2, 'VIRTUAL/WETH-minor', 500).toString() + ' bps',
      unknown: shareBpsFor(2, null, 500).toString() + ' bps'
    });
    if (bal1 === 0n || bal2 === 0n) console.warn('⚠️ One engine has 0 fork ETH. Fund with anvil_setBalance.');
    console.log('✅ clientsBaseFork ready');
    process.exit(0);
  })().catch(e => { console.error('❌ Test failed:', e?.shortMessage || e?.message || e); process.exit(1); });
}