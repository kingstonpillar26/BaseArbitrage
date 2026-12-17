// clientsBaseFork.js
// BASE MAINNET FORK - ENGINE 1 + ENGINE 2
// LOCAL ANVIL FORK - CHAIN ID 31337
// LOCAL HTTP + WEBSOCKET
// NO MAINNET TRANSACTION SUBMISSION

import {
  defineChain, createWalletClient, createPublicClient, getContract,
  parseGwei, formatGwei, formatEther, http, webSocket,
  keccak256, isAddress, isHex, getAddress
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

// 5. ABI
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
if (!ARB_ABI.find(i => i?.type === 'event' && i?.name === 'ProfitChecked'))
  throw new Error('[BASE FORK] ABI missing ProfitChecked event');
console.log('[BASE FORK] ABI VALIDATED | executeArb 9 args | Titan DISABLED');

// 6. CLIENTS
const forkPool = new Pool(BASE_FORK_HTTP_URL, { connections: 20, pipelining: 10, keepAliveTimeout: 120000, keepAliveMaxTimeout: 120000 });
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

// 7. VALIDATION
let validationPromise = null;
export function validateArbContractAddress() {
  if (!validationPromise) {
    validationPromise = (async () => {
      const chainId = await httpPublicClient.getChainId();
      if (chainId !== FORK_CHAIN_ID) throw new Error(`[BASE FORK] Wrong chain ID. Expected ${FORK_CHAIN_ID}, received ${chainId}`);
      const bytecode = await httpPublicClient.getBytecode({ address: ARB_CONTRACT_Address });
      if (!bytecode || bytecode === '0x') throw new Error(`[BASE FORK] No deployed contract bytecode at ${ARB_CONTRACT_Address}`);
      console.log(`[BASE FORK] CONTRACT VALID | ${ARB_CONTRACT_Address} | Chain ${chainId} | Bytecode ${(bytecode.length - 2) / 2} bytes`);
      return true;
    })().catch(e => { validationPromise = null; throw e; });
  }
  return validationPromise;
}
export const arbContract = getContract({ address: ARB_CONTRACT_Address, abi: ARB_ABI, client: { public: httpPublicClient, wallet: walletClient1 } });

// 8. NONCE STATE - ALL BIGINT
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

// 9. ERRORS
function errorMessage(e) { return [e?.shortMessage, e?.message, e?.cause?.message].filter(Boolean).join(' ').toLowerCase(); }
const isAlreadyKnown = e => /already known|known transaction|already imported/.test(errorMessage(e));
const isNonceTooLow = e => errorMessage(e).includes('nonce too low');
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

// 10. FEES
async function getFeeDefaults() {
  try {
    const [block, estimate] = await Promise.all([
      httpPublicClient.getBlock({ blockTag: 'latest' }),
      httpPublicClient.estimateFeesPerGas({ type: 'eip1559' })
    ]);
    const baseFeePerGas = block.baseFeePerGas ?? 0n;
    const maxPriorityFeePerGas = estimate.maxPriorityFeePerGas ?? parseGwei('0.001');
    let maxFeePerGas = estimate.maxFeePerGas ?? (baseFeePerGas + maxPriorityFeePerGas * 2n);
    const min = baseFeePerGas + maxPriorityFeePerGas;
    if (maxFeePerGas < min) maxFeePerGas = min;
    return { baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas };
  } catch {
    return { baseFeePerGas: 0n, maxPriorityFeePerGas: parseGwei('0.001'), maxFeePerGas: parseGwei('0.05') };
  }
}

// 11. SEND
export async function sendWithBaseFork(request, engineId = 1, lastBlockNumber) {
  if (engineId !== 1 && engineId !== 2) throw new Error('[BASE FORK] Invalid engine ID');
  return serializeEngineSend(engineId, async () => {
    const startedAt = performance.now();
    const account = getEngineAccount(engineId);
    const state = engineState[engineId];
    if (!request?.to || !isAddress(request.to)) throw new Error('[BASE FORK] Invalid transaction destination');
    if (request.to.toLowerCase() !== ARB_CONTRACT_Address.toLowerCase()) throw new Error(`[BASE FORK] Unauthorized destination: ${request.to}`);
    if (!request?.data || !isHex(request.data) || request.data === '0x' || request.data.length < 10) throw new Error('[BASE FORK] Invalid calldata');
    await validateArbContractAddress();
    const gasLimit = BigInt(request.gas ?? 280000n);
    const txValue = BigInt(request.value ?? 0n);
    if (gasLimit <= 0n || txValue < 0n) throw new Error('[BASE FORK] Invalid gas/value');
    await initializeNonce(engineId, account);
    await resolveUncertain(engineId, account);
    const activeNonce = state.nextNonce;
    const feeQuote = (request.maxPriorityFeePerGas == null || request.maxFeePerGas == null) ? await getFeeDefaults() : null;
    const maxPriorityFeePerGas = request.maxPriorityFeePerGas != null ? BigInt(request.maxPriorityFeePerGas) : feeQuote.maxPriorityFeePerGas;
    const maxFeePerGas = request.maxFeePerGas != null ? BigInt(request.maxFeePerGas) : feeQuote.maxFeePerGas;
    if (maxPriorityFeePerGas < 0n || maxFeePerGas <= 0n || maxFeePerGas < maxPriorityFeePerGas) throw new Error('[BASE FORK] Invalid EIP-1559 fees');
    if (feeQuote?.baseFeePerGas > 0n && maxFeePerGas < feeQuote.baseFeePerGas + maxPriorityFeePerGas) throw new Error('[BASE FORK] maxFeePerGas below baseFee + priority');
    const signStarted = performance.now();
    const raw = await account.signTransaction({
      type: 'eip1559', chainId: FORK_CHAIN_ID, nonce: Number(activeNonce),
      to: ARB_CONTRACT_Address, data: request.data, value: txValue,
      gas: gasLimit, maxFeePerGas, maxPriorityFeePerGas
    });
    const signMs = performance.now() - signStarted;
    const localHash = keccak256(raw);
    const submitStarted = performance.now();
    try {
      const returnedHash = await submitRaw(raw);
      if (returnedHash.toLowerCase() !== localHash.toLowerCase()) throw new Error(`Returned hash mismatch: ${returnedHash}`);
      state.nextNonce = activeNonce + 1n; state.uncertain = null;
      console.log(`[BASE FORK E${engineId}] SUBMITTED | Hash=${returnedHash} | Nonce=${activeNonce} | Sign=${signMs.toFixed(2)}ms | RPC=${(performance.now()-submitStarted).toFixed(2)}ms | Total=${(performance.now()-startedAt).toFixed(2)}ms | Priority=${formatGwei(maxPriorityFeePerGas)} gwei | MaxFee=${formatGwei(maxFeePerGas)} gwei | Gas=${gasLimit} | Block=${lastBlockNumber ?? 'N/A'}`);
      return returnedHash;
    } catch (e) {
      if (isAlreadyKnown(e)) { state.nextNonce = activeNonce + 1n; state.uncertain = null; return localHash; }
      if (isAmbiguous(e)) { state.uncertain = { nonce: activeNonce, hash: localHash, raw }; console.error(`[BASE FORK E${engineId}] UNCERTAIN | Nonce=${activeNonce} | Hash=${localHash}`); }
      throw e;
    }
  });
}
export const sendWithBaseSequencer = sendWithBaseFork;
export async function closeBaseForkHttpPool() { await forkPool.close(); console.log('[BASE FORK] HTTP pool closed'); }
export const closeBaseHttpPools = closeBaseForkHttpPool;
export const BASE_SUBMIT_ROUTE = 'local-anvil';

console.log('========================================');
console.log('[BASE FORK] CLIENT ONLINE | Chain', FORK_CHAIN_ID);
console.log('[BASE FORK] HTTP:', BASE_FORK_HTTP_URL, '| WS:', BASE_FORK_WS_URL);
console.log('[BASE FORK] Contract:', ARB_CONTRACT_Address);
console.log('[BASE FORK] Engine1:', account1.address);
console.log('[BASE FORK] Engine2:', account2.address);
console.log('[BASE FORK] Mainnet Submission: BLOCKED');
console.log('========================================');

// 12. STANDALONE TEST: node clientsBaseFork.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    console.log('🧪 clientsBaseFork standalone test');
    await validateArbContractAddress();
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
    if (bal1 === 0n || bal2 === 0n) console.warn('⚠️ One engine has 0 fork ETH. Fund with anvil_setBalance.');
    console.log('✅ clientsBaseFork ready');
    process.exit(0);
  })().catch(e => { console.error('❌ Test failed:', e?.shortMessage || e?.message || e); process.exit(1); });
}