// clientsBase.js
// BASE MAINNET: ENGINE 1 + ENGINE 2
// PoolKey per leg -> strongest leg factor for one tx bid.
// Missed target block -> onRetryNeeded MISSED_BLOCK (once per txHash).
// Retry maximum 2 times -> already in builder/arbiter logic.
// Receipt success + ProfitChecked log -> onFinalNeeded SUCCESS.
// Receipt revert + PROFIT_BELOW_MIN_PRECHECK / PROFIT_BELOW_MIN
//   revert reason -> onFinalNeeded PROFIT_LOW.
// Receipt revert + other revert reason -> onFinalNeeded REVERTED.
// Receipt success + no ProfitChecked log -> onFinalNeeded UNKNOWN.
// AMEND #5: revert reason extraction has eth_call replay fallback
//   so PROFIT_LOW is not misclassified as REVERTED if debug_traceTransaction fails.
// AMEND #6: private keys are AES-256-GCM ciphertext in .env, decrypted
//   ONCE at module load with BASE_ENCRYPTION_KEY. Signing is pure
//   in-memory ECDSA via viem's privateKeyToAccount — no per-tx decrypt.
// AMEND #7: Telegram alert on every ProfitConvertedToEth event
//   (success) plus a fail alert when convertProfitToEth reverts.

import {
  createWalletClient, createPublicClient, getContract, parseGwei,
  formatGwei, http, webSocket, keccak256, isAddress, isHex,
  getAddress, encodeFunctionData, decodeEventLog, decodeAbiParameters,
  formatUnits
} from 'viem';
import { base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { readFileSync, writeFileSync, renameSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Pool, fetch as undiciFetch } from 'undici';
import dotenv from 'dotenv';
import axios from 'axios';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

// ===================== ENV / ACCOUNTS =====================

export const ACTIVE_BUILDER =
  (process.env.ACTIVE_BUILDER || '').trim().toUpperCase();

if (ACTIVE_BUILDER !== 'MAINNET') {
  throw new Error(
    `[BASE MAINNET CLIENT] Invalid environment: ${ACTIVE_BUILDER || 'NOT SET'}`
  );
}

export const CHAIN_ID = 8453;
export const NETWORK = 'BASE MAINNET 8453';

if (base.id !== CHAIN_ID) {
  throw new Error('[BASE MAINNET CLIENT] Viem Base chain ID mismatch');
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`[BASE MAINNET] Missing env: ${name}`);
  return value;
}

// ===================== PRIVATE KEY DECRYPTION (ONE-TIME AT LOAD) =====================
// .env has:
//   PRIVATE_KEY_ENGINE1_ENC — base64(iv || tag || ciphertext)
//   PRIVATE_KEY_ENGINE2_ENC — base64(iv || tag || ciphertext)
//   BASE_ENCRYPTION_KEY     — passphrase string
// All three loaded via dotenv above. Decrypt happens ONCE at module load.
// Signing after that is pure in-memory ECDSA — no per-tx decrypt.

import { createDecipheriv, scryptSync } from 'crypto';

const ENC_KDF_SALT = 'base-key-v1';

function decryptPrivateKey(ciphertextB64, name) {
  const passphrase = requiredEnv('BASE_ENCRYPTION_KEY');
  const key = scryptSync(Buffer.from(passphrase, 'utf8'), ENC_KDF_SALT, 32);

  const buf = Buffer.from(ciphertextB64, 'base64');
  if (buf.length < 12 + 16 + 1) {
    throw new Error(`[BASE MAINNET] Ciphertext too short: ${name}`);
  }

  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ct),
      decipher.final()
    ]).toString('utf8');
    if (!/^0x[0-9a-fA-F]{64}$/.test(plaintext)) {
      throw new Error(`[BASE MAINNET] Decrypted key invalid format: ${name}`);
    }
    return plaintext;
  } catch {
    throw new Error(
      `[BASE MAINNET] Decryption failed for ${name} — wrong passphrase or corrupted .env`
    );
  }
}

function loadPrivateKey(encEnvName) {
  return decryptPrivateKey(requiredEnv(encEnvName), encEnvName);
}

export const account1 =
  privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE1_ENC'));
export const account2 =
  privateKeyToAccount(loadPrivateKey('PRIVATE_KEY_ENGINE2_ENC'));

if (account1.address.toLowerCase() === account2.address.toLowerCase()) {
  throw new Error('[BASE MAINNET] Engines must use different accounts');
}

console.log('[BASE MAINNET] PRIVATE KEYS DECRYPTED AT LOAD');
console.log('[BASE MAINNET] Signer path: in-memory (no per-tx decrypt)');

// ===================== TELEGRAM =====================

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_OPP_CHAT_ID = process.env.TELEGRAM_OPP_CHAT_ID;

function tgSend(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_OPP_CHAT_ID) return;

  setImmediate(() => {
    axios.post(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      { chat_id: TELEGRAM_OPP_CHAT_ID, text: message, parse_mode: 'Markdown' },
      { timeout: 4000 }
    ).catch(() => {});
  });
}

const shortAddress = a =>
  a ? `${a.slice(0, 6)}...${a.slice(-4)}` : 'N/A';

// ===================== CONTRACT / RPC =====================

const rawArb = requiredEnv('ARB_CONTRACT_BASE');
if (!isAddress(rawArb)) {
  throw new Error('[BASE MAINNET] Invalid ARB_CONTRACT_BASE');
}

export const ARB_CONTRACT_Address = getAddress(rawArb);
const ARB_LOWER = ARB_CONTRACT_Address.toLowerCase();

const ALCHEMY_KEY = requiredEnv('ALCHEMY_KEY');
const ALCHEMY_WSS = `wss://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const ALCHEMY_HTTP = `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const BASE_SEQUENCER_HTTP =
  process.env.BASE_SEQUENCER_HTTP?.trim() ||
  'https://mainnet-sequencer.base.org';

export const BASE_SUBMIT_ROUTE =
  (process.env.BASE_SUBMIT_ROUTE || 'sequencer').trim().toLowerCase();

if (!['sequencer', 'alchemy'].includes(BASE_SUBMIT_ROUTE)) {
  throw new Error('[BASE MAINNET] BASE_SUBMIT_ROUTE invalid');
}

// ===================== ABI =====================

export const ARB_ABI = JSON.parse(
  readFileSync(join(__dirname, 'abi.json'), 'utf8')
);

if (!Array.isArray(ARB_ABI) || !ARB_ABI.length) {
  throw new Error('[BASE MAINNET] Invalid ABI');
}

const executeEntries = ARB_ABI.filter(
  i => i?.type === 'function' && i?.name === 'executeArb'
);

const EXPECTED = [
  'address', 'uint256', 'address[]', 'uint8[]', 'address[]',
  'address[]', 'uint24[]', 'bool[]', 'uint256[]'
];

if (
  executeEntries.length !== 1 ||
  JSON.stringify(executeEntries[0].inputs?.map(i => i.type)) !==
    JSON.stringify(EXPECTED)
) {
  throw new Error('[BASE MAINNET] executeArb ABI mismatch');
}

for (const name of ['ProfitChecked', 'ProfitCredited', 'ProfitConvertedToEth']) {
  if (!ARB_ABI.find(i => i?.type === 'event' && i?.name === name)) {
    throw new Error(`[BASE MAINNET] ABI missing event ${name}`);
  }
}

for (const name of ['convertProfitToEth', 'engineProfit']) {
  if (!ARB_ABI.find(i => i?.type === 'function' && i?.name === name)) {
    throw new Error(`[BASE MAINNET] ABI missing function ${name}`);
  }
}

if (!ARB_ABI.find(i => i?.type === 'function' && i?.name === 'sweepEngineProfit')) {
  console.warn(
    '[BASE MAINNET] ABI missing sweepEngineProfit (optional; contract may be older)'
  );
}

// ===================== CLIENTS =====================

const alchemyPool = new Pool(ALCHEMY_HTTP, {
  connections: 50, pipelining: 1,
  keepAliveTimeout: 120000, keepAliveMaxTimeout: 120000
});

const sequencerPool = new Pool(BASE_SEQUENCER_HTTP, {
  connections: 30, pipelining: 1,
  keepAliveTimeout: 120000, keepAliveMaxTimeout: 120000
});

function poolHttp(pool, url, timeout = 2500) {
  return http(url, {
    fetch: (requestUrl, init) =>
      undiciFetch(requestUrl, { ...(init || {}), dispatcher: pool }),
    batch: false, retryCount: 0, timeout
  });
}

const alchemyTransport = poolHttp(alchemyPool, ALCHEMY_HTTP, 2500);
const sequencerTransport = poolHttp(sequencerPool, BASE_SEQUENCER_HTTP, 1500);

export const wsPublicClient = createPublicClient({
  chain: base,
  transport: webSocket(ALCHEMY_WSS, {
    batch: true,
    reconnect: { attempts: 100, delay: 200 },
    keepAlive: { interval: 5000, timeout: 5000 },
    retryCount: 10
  })
});

export const httpPublicClient = createPublicClient({
  chain: base, transport: alchemyTransport
});

export const sequencerClient = createPublicClient({
  chain: base, transport: sequencerTransport
});

export const walletClient1 = createWalletClient({
  account: account1, chain: base, transport: alchemyTransport
});

export const walletClient2 = createWalletClient({
  account: account2, chain: base, transport: alchemyTransport
});

export const arbContract = getContract({
  address: ARB_CONTRACT_Address, abi: ARB_ABI,
  client: { public: httpPublicClient, wallet: walletClient1 }
});

export const arbContract2 = getContract({
  address: ARB_CONTRACT_Address, abi: ARB_ABI,
  client: { public: httpPublicClient, wallet: walletClient2 }
});

// ===================== NETWORK VERIFY =====================

let networkVerified = false;
let networkVerificationPromise = null;
let clientsClosed = false;

export async function verifyBaseClientNetwork() {
  if (clientsClosed) throw new Error('[BASE MAINNET] Client shutting down');
  if (networkVerified) return true;
  if (networkVerificationPromise) return networkVerificationPromise;

  networkVerificationPromise = (async () => {
    const checks = [
      ['ALCHEMY HTTP', httpPublicClient],
      ['ALCHEMY WSS', wsPublicClient]
    ];
    if (BASE_SUBMIT_ROUTE === 'sequencer') {
      checks.push(['BASE SEQUENCER', sequencerClient]);
    }

    await Promise.all(checks.map(async ([name, client]) => {
      const id = await client.getChainId();
      console.log(`[BASE MAINNET] ${name} Chain ID: ${id}`);
      if (id !== CHAIN_ID) {
        throw new Error(`[BASE MAINNET] ${name} network mismatch: ${id}`);
      }
    }));

    networkVerified = true;
    return true;
  })();

  try {
    return await networkVerificationPromise;
  } catch (e) {
    networkVerified = false;
    networkVerificationPromise = null;
    throw e;
  }
}

function assertNetworkVerified() {
  if (clientsClosed) throw new Error('[BASE MAINNET] Client closed');
  if (!networkVerified) throw new Error('[BASE MAINNET] Network not verified');
}

// ===================== SEQUENCER WARM =====================

let sequencerWarmInFlight = false;

export async function warmSequencerConnection() {
  if (!networkVerified || clientsClosed) return;
  if (BASE_SUBMIT_ROUTE !== 'sequencer' || sequencerWarmInFlight) return;

  sequencerWarmInFlight = true;
  try {
    await Promise.all([1, 2].map(async () => {
      const res = await undiciFetch(BASE_SEQUENCER_HTTP, {
        method: 'POST',
        dispatcher: sequencerPool,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: []
        }),
        signal: AbortSignal.timeout(3000)
      });
      const json = await res.json();
      if (!res.ok || json.error ||
          String(json.result).toLowerCase() !== '0x2105') {
        throw new Error('Sequencer warm-up failed');
      }
    }));
  } catch (e) {
    console.warn('[BASE MAINNET] Sequencer warm-up:', e?.message);
  } finally {
    sequencerWarmInFlight = false;
  }
}

const sequencerWarmTimer =
  setInterval(() => void warmSequencerConnection(), 15000);
sequencerWarmTimer.unref?.();

// ===================== SIGNER / NONCE =====================

const signerWarmState = { 1: false, 2: false };
const signerWarmPromises = { 1: null, 2: null };

async function warmSigner(account, engineId) {
  const tx = {
    type: 'eip1559', chainId: CHAIN_ID, nonce: 0,
    to: ARB_CONTRACT_Address, data: '0x1234', value: 0n,
    gas: 21000n, maxFeePerGas: parseGwei('0.1'),
    maxPriorityFeePerGas: parseGwei('0.01')
  };
  for (let i = 0; i < 20; i++) await account.signTransaction(tx);
  signerWarmState[engineId] = true;
  console.log(`[BASE E${engineId}] LOCAL SIGNER WARM`);
}

function ensureSignerWarm(engineId, account) {
  if (signerWarmState[engineId]) return Promise.resolve();
  if (!signerWarmPromises[engineId]) {
    signerWarmPromises[engineId] =
      warmSigner(account, engineId).catch(e => {
        signerWarmPromises[engineId] = null;
        throw e;
      });
  }
  return signerWarmPromises[engineId];
}

const engineState = {
  1: { nextNonce: null, queue: Promise.resolve(), uncertain: null },
  2: { nextNonce: null, queue: Promise.resolve(), uncertain: null }
};

function serializeEngineSend(engineId, task) {
  const state = engineState[engineId];
  const result = state.queue.then(task);
  state.queue = result.then(() => undefined, () => undefined);
  return result;
}

function getEngineAccount(id) {
  const n = Number(id);
  if (n === 1) return account1;
  if (n === 2) return account2;
  throw new Error(`[BASE MAINNET] Invalid engine ID: ${id}`);
}

const NONCE_STATE_PATH = join(__dirname, '.nonce-state.json');

function readPersistedNonce(engineId) {
  try {
    const obj = JSON.parse(readFileSync(NONCE_STATE_PATH, 'utf8'));
    const v = obj?.[String(engineId)];
    if (v != null && /^\d+$/.test(String(v))) return BigInt(v);
  } catch {}
  return null;
}

// AMEND #1: synchronous + atomic. No async race between engines,
// crash mid-write no fit corrupt main file.
function persistNonce(engineId, nonce) {
  try {
    let obj = {};
    try { obj = JSON.parse(readFileSync(NONCE_STATE_PATH, 'utf8')); } catch {}
    obj[String(engineId)] = String(nonce);
    const tmp = `${NONCE_STATE_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    renameSync(tmp, NONCE_STATE_PATH);
  } catch (e) {
    console.warn(`[BASE E${engineId}] NONCE PERSIST FAILED | ${e?.message}`);
  }
}

async function chainNonce(account) {
  const [latest, pending] = await Promise.all([
    httpPublicClient.getTransactionCount({
      address: account.address, blockTag: 'latest'
    }),
    httpPublicClient.getTransactionCount({
      address: account.address, blockTag: 'pending'
    })
  ]);
  return BigInt(latest) > BigInt(pending)
    ? BigInt(latest) : BigInt(pending);
}

async function initializeNonce(engineId, account) {
  const state = engineState[engineId];
  if (state.nextNonce !== null) return state.nextNonce;

  let next = await chainNonce(account);
  const persisted = readPersistedNonce(engineId);

  if (persisted !== null && persisted > next) {
    // AMEND #2: persisted ahead fit mean tx still dey propagate,
    // or tx never land. Recheck chain before trusting either side.
    console.warn(
      `[BASE E${engineId}] PERSISTED NONCE AHEAD | ` +
      `Persisted=${persisted} Chain=${next} | Rechecking...`
    );
    for (let i = 0; i < 5 && next < persisted; i++) {
      await new Promise(r => setTimeout(r, 500));
      next = await chainNonce(account);
    }
    if (next < persisted) {
      console.warn(
        `[BASE E${engineId}] NONCE GAP RESET | ` +
        `Persisted=${persisted} Chain=${next} | Trusting chain`
      );
    }
  }

  state.nextNonce = next;
  persistNonce(engineId, next);
  console.log(`[BASE E${engineId}] NONCE INITIALIZED: ${state.nextNonce}`);
  return state.nextNonce;
}

// ===================== METRICS =====================

const METRICS = {
  queue: { 1: [], 2: [] }, signing: { 1: [], 2: [] },
  hashing: { 1: [], 2: [] }, submission: { 1: [], 2: [] },
  total: { 1: [], 2: [] }
};

function recordMetric(name, engineId, ms) {
  const a = METRICS[name][engineId];
  a.push(ms);
  if (a.length > 1000) a.shift();
}

function summarize(samples) {
  if (!samples?.length) return null;
  const s = [...samples].sort((a, b) => a - b);
  const p = x => s[Math.floor((s.length - 1) * x)];
  return {
    samples: s.length, minMs: s[0],
    averageMs: samples.reduce((a, b) => a + b, 0) / samples.length,
    p50Ms: p(0.5), p95Ms: p(0.95), p99Ms: p(0.99),
    maxMs: s[s.length - 1]
  };
}

export function getSignerLatency(engineId) {
  return summarize(METRICS.signing[Number(engineId)]);
}

export function getBaseLatencyMetrics(engineId) {
  if (![1, 2].includes(Number(engineId))) throw new Error('Invalid engine ID');
  const id = Number(engineId);
  return Object.fromEntries(
    Object.keys(METRICS).map(k => [k, summarize(METRICS[k][id])])
  );
}

// ===================== ERRORS =====================

function errorMessage(e) {
  return [e?.shortMessage, e?.message, e?.cause?.message]
    .filter(Boolean).join(' ').toLowerCase();
}

const isAlreadyKnown = e =>
  /already known|known transaction|already imported/.test(errorMessage(e));

const isNonceTooLow = e =>
  errorMessage(e).includes('nonce too low');

function isAmbiguous(e) {
  if (isAlreadyKnown(e)) return true;
  if (isNonceTooLow(e)) return true;
  return [
    'timeout', 'timed out', 'fetch failed', 'network error', 'socket',
    'econnreset', 'econnrefused', 'und_err', 'connection reset',
    'connection closed', 'aborted', 'terminated', 'gateway timeout',
    'http 502', 'http 503', 'http 504', 'status 502', 'status 503', 'status 504'
  ].some(w => errorMessage(e).includes(w));
}

// ===================== ONCHAIN RESULT TO BUILDER =====================

const pendingBaseTransactions = new Map();
const confirmedBaseTransactions = new Map();
const confirmationInFlight = new Set();
const resultJobs = new Map();

const MAX_CONFIRMATION_HISTORY = 1000;
const MAX_RECEIPT_CHECKS_PER_HEAD = 4;
const MAX_PENDING_AGE_MS = 30 * 60 * 1000;

let confirmationUnwatch = null;
let confirmationMonitorStarted = false;
let confirmationCursor = 0;
let lastConfirmationWarning = 0;
let lastHead = null;

function saveConfirmationHistory(record) {
  confirmedBaseTransactions.set(record.hash.toLowerCase(), record);
  while (confirmedBaseTransactions.size > MAX_CONFIRMATION_HISTORY) {
    confirmedBaseTransactions.delete(
      confirmedBaseTransactions.keys().next().value
    );
  }
}

function trackBaseTransaction(hash, engineId, nonce, state = 'ACKNOWLEDGED') {
  const key = hash.toLowerCase();
  if (pendingBaseTransactions.has(key) ||
      confirmedBaseTransactions.has(key)) return;

  pendingBaseTransactions.set(key, {
    hash, engineId, nonce,
    status: state === 'UNCERTAIN' ? 'SUBMISSION_UNCERTAIN' : 'PENDING',
    submittedAt: Date.now(),
    submittedAtMonotonic: performance.now()
  });
}

function sendRetryToBuilder(job, headBlock) {
  if (typeof job?.request?.onRetryNeeded !== 'function') return;
  if (job.retrySent) return;
  job.retrySent = true;
  job.lastRetryBlock = headBlock;

  try {
    job.request.onRetryNeeded({
      reason: 'MISSED_BLOCK',
      txHash: job.hash,
      receipt: null,
      targetBlock: job.targetBlock,
      headBlock
    });
  } catch (e) {
    console.error(
      `[BASE E${job.engineId}] BUILDER RETRY CALLBACK ERROR | ${e?.message}`
    );
  }
}

function sendFinalToBuilder(job, status, receipt) {
  if (typeof job?.request?.onFinalNeeded !== 'function') return;
  if (job.finalSent) return;
  job.finalSent = true;

  try {
    job.request.onFinalNeeded({
      status,
      txHash: job.hash,
      receipt,
      targetBlock: job.targetBlock,
      headBlock: receipt?.blockNumber ?? job.lastRetryBlock ?? null
    });
  } catch (e) {
    console.error(
      `[BASE E${job.engineId}] BUILDER FINAL CALLBACK ERROR | ${e?.message}`
    );
  }
}

function scheduleResultJob({ hash, engineId, request, lastBlockNumber }) {
  if (typeof request?.onRetryNeeded !== 'function' &&
      typeof request?.onFinalNeeded !== 'function') return;

  const baseBlock =
    lastBlockNumber != null ? BigInt(lastBlockNumber) : lastHead?.number;

  if (baseBlock == null) {
    console.warn(`[BASE E${engineId}] RESULT NOT ARMED | No target block`);
    return;
  }

  const targetBlock = baseBlock + 1n;

  resultJobs.set(hash.toLowerCase(), {
    hash, engineId, targetBlock,
    landedTarget: false, landedBlock: null,
    retrySent: false, lastRetryBlock: null,
    finalSent: false, request
  });

  console.log(
    `[BASE E${engineId}] RESULT ARMED | TargetBlock=${targetBlock} | Hash=${hash}`
  );
}

function processResultJobs(block) {
  if (!block?.number || resultJobs.size === 0) return;

  const included = new Set(
    (block.transactions || []).map(tx =>
      String(typeof tx === 'string' ? tx : tx.hash).toLowerCase()
    )
  );

  for (const job of resultJobs.values()) {
    if (included.has(job.hash.toLowerCase())) {
      job.landedBlock = block.number;
      if (block.number === job.targetBlock) job.landedTarget = true;

      console.log(
        `[BASE E${job.engineId}] HASH LANDED, WAIT RECEIPT | ` +
        `Target=${job.targetBlock} | Block=${block.number} | Hash=${job.hash}`
      );

      void checkBaseTransactionReceipt(job.hash);
    }

    if (job.landedBlock !== null || job.retrySent) continue;
    if (job.request.retryMissedBlock === false) continue;
    if (block.number < job.targetBlock) continue;

    console.warn(
      `[BASE E${job.engineId}] MISSED TARGET BLOCK, SEND RETRY TO BUILDER | ` +
      `Target=${job.targetBlock} | Head=${block.number} | Hash=${job.hash}`
    );

    sendRetryToBuilder(job, block.number);
  }
}

function decodeArbLogs(receipt) {
  let profitChecked = null;

  for (const log of receipt?.logs || []) {
    if (log.address.toLowerCase() !== ARB_LOWER) continue;
    try {
      const decoded = decodeEventLog({
        abi: ARB_ABI, data: log.data, topics: log.topics
      });
      if (decoded.eventName === 'ProfitChecked') {
        profitChecked = decoded.args;
      }
    } catch {}
  }

  return { profitChecked };
}

// Decode any ProfitConvertedToEth event present in a receipt (AMEND #7)
function decodeProfitConvertedEvents(receipt) {
  const events = [];
  for (const log of receipt?.logs || []) {
    if (log.address.toLowerCase() !== ARB_LOWER) continue;
    try {
      const decoded = decodeEventLog({
        abi: ARB_ABI, data: log.data, topics: log.topics
      });
      if (decoded.eventName === 'ProfitConvertedToEth') {
        events.push(decoded.args);
      }
    } catch {}
  }
  return events;
}

function decodeRevertData(data) {
  if (typeof data !== 'string' || !data.startsWith('0x08c379a0')) {
    return null;
  }
  try {
    const [reason] = decodeAbiParameters(
      [{ type: 'string' }],
      `0x${data.slice(10)}`
    );
    return reason;
  } catch {
    return null;
  }
}

async function getContractRevertReason(hash, receipt) {
  try {
    const trace = await httpPublicClient.request({
      method: 'debug_traceTransaction',
      params: [hash, { tracer: 'callTracer' }]
    });
    const r = trace?.revertReason ??
              decodeRevertData(trace?.output) ??
              null;
    if (r) return r;
  } catch (e) {
    // fall through
  }

  try {
    const tx = await httpPublicClient.getTransaction({ hash });
    if (!tx) return null;
    const blockNumber = receipt?.blockNumber != null
      ? receipt.blockNumber - 1n
      : undefined;
    await httpPublicClient.call({
      account: tx.from,
      to: tx.to,
      data: tx.input,
      value: tx.value,
      gas: tx.gas,
      ...(blockNumber != null ? { blockNumber } : {})
    });
    return null;
  } catch (e) {
    const text = [e?.shortMessage, e?.message, e?.details]
      .filter(Boolean).join(' ');
    const match = text.match(/reverted with reason string '([^']+)'/i);
    if (match) return match[1];
    const low = text.toLowerCase();
    if (low.includes('profit_below_min_precheck')) return 'PROFIT_BELOW_MIN_PRECHECK';
    if (low.includes('profit_below_min')) return 'PROFIT_BELOW_MIN';
    return null;
  }
}

async function checkBaseTransactionReceipt(hash) {
  const key = hash.toLowerCase();
  const record = pendingBaseTransactions.get(key);
  if (!record || confirmationInFlight.has(key)) return;

  confirmationInFlight.add(key);
  try {
    const receipt = await httpPublicClient.getTransactionReceipt({ hash });
    const canonical = await httpPublicClient.getBlock({
      blockNumber: receipt.blockNumber
    });

    if (canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      if (Date.now() - lastConfirmationWarning > 30000) {
        lastConfirmationWarning = Date.now();
        console.warn(
          `[BASE MAINNET] REORG DETECTED | Hash=${hash} | ` +
          `ReceiptBlock=${receipt.blockNumber}`
        );
      }
      return;
    }

    const completed = {
      ...record,
      status: receipt.status === 'success' ? 'CONFIRMED' : 'REVERTED',
      confirmedAt: Date.now(),
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      inclusionLatencyMs: performance.now() - record.submittedAtMonotonic
    };

    const job = resultJobs.get(key);

    pendingBaseTransactions.delete(key);
    resultJobs.delete(key);
    saveConfirmationHistory(completed);

    console.log(
      `[BASE E${record.engineId}] ${completed.status} | Hash=${hash} | ` +
      `Nonce=${record.nonce} | Block=${receipt.blockNumber} | ` +
      `GasUsed=${receipt.gasUsed} | ` +
      `Inclusion=${completed.inclusionLatencyMs.toFixed(2)}ms`
    );

    // AMEND #7: fire Telegram on any ProfitConvertedToEth event, regardless
    // of whether this tx was an arb or a standalone convertProfitToEth call.
    const convertedEvents = decodeProfitConvertedEvents(receipt);
    for (const ev of convertedEvents) {
      const token = ev?.token ?? ev?.tokenAddress ?? '?';
      const amountIn = ev?.amountIn ?? ev?.amount ?? 0n;
      const amountEthOut = ev?.ethOut ?? ev?.amountEth ?? 0n;
      tgSend(
        `*💰 BASE PROFIT → ETH | E${record.engineId}*\n` +
        `Token: ${shortAddress(String(token))}\n` +
        `Amount In: ${formatUnits(amountIn, 18)}\n` +
        `ETH Out: ${formatUnits(amountEthOut, 18)} ETH\n` +
        `Tx: https://basescan.org/tx/${hash}`
      );
    }

    if (!job) return;

    if (receipt.status === 'success') {
      const { profitChecked } = decodeArbLogs(receipt);

      if (profitChecked) {
        console.log(
          `[BASE E${record.engineId}] SUCCESS LOG | ` +
          `Balance=${profitChecked.balance} | Repay=${profitChecked.repay} | ` +
          `Profit=${profitChecked.profit} | ` +
          `MinProfit=${profitChecked.minProfit} | Hash=${hash}`
        );
        sendFinalToBuilder(job, 'SUCCESS', receipt);
      } else {
        console.warn(
          `[BASE E${record.engineId}] SUCCESS RECEIPT, NO ProfitChecked LOG | Hash=${hash}`
        );
        sendFinalToBuilder(job, 'UNKNOWN', receipt);
      }
    } else {
      const reason = await getContractRevertReason(hash, receipt);

      if (reason === 'PROFIT_BELOW_MIN_PRECHECK' ||
          reason === 'PROFIT_BELOW_MIN') {
        console.warn(
          `[BASE E${record.engineId}] PROFIT_LOW REVERT | ` +
          `Reason=${reason} | Hash=${hash}`
        );
        sendFinalToBuilder(job, 'PROFIT_LOW', receipt);
      } else {
        console.warn(
          `[BASE E${record.engineId}] REVERTED | ` +
          `Reason=${reason ?? 'UNKNOWN'} | Hash=${hash}`
        );
        sendFinalToBuilder(job, 'REVERTED', receipt);
      }
    }
  } catch (e) {
    const notFound =
      /receipt.*not found|not found|could not be found/
        .test(errorMessage(e));

    if (!notFound && Date.now() - lastConfirmationWarning > 30000) {
      lastConfirmationWarning = Date.now();
      console.warn(
        '[BASE MAINNET] RECEIPT WARNING:',
        e?.shortMessage || e?.message
      );
    }
  } finally {
    confirmationInFlight.delete(key);
  }
}

function sweepPendingBaseTransactions() {
  if (clientsClosed || pendingBaseTransactions.size === 0) return;

  const hashes = [...pendingBaseTransactions.keys()];
  const start = confirmationCursor % hashes.length;
  let checked = 0;

  for (let offset = 0;
       offset < hashes.length && checked < MAX_RECEIPT_CHECKS_PER_HEAD;
       offset++) {
    const hash = hashes[(start + offset) % hashes.length];
    if (confirmationInFlight.has(hash)) continue;

    const record = pendingBaseTransactions.get(hash);
    if (!record) continue;

    if (Date.now() - record.submittedAt > MAX_PENDING_AGE_MS) {
      const job = resultJobs.get(hash);
      if (job) {
        sendFinalToBuilder(job, 'UNRESOLVED', null);
        resultJobs.delete(hash);
      }
      pendingBaseTransactions.delete(hash);
      saveConfirmationHistory({
        ...record, status: 'UNRESOLVED', resolvedAt: Date.now()
      });
      console.warn(
        `[BASE E${record.engineId}] TX UNRESOLVED (age-out) | Hash=${hash}`
      );
      continue;
    }

    checked++;
    void checkBaseTransactionReceipt(hash);
  }

  confirmationCursor = (start + 1) % hashes.length;
}

export function startBaseConfirmationMonitor() {
  if (clientsClosed || !networkVerified) {
    throw new Error('[BASE MAINNET] Verify network before monitoring');
  }
  if (confirmationMonitorStarted) return true;

  confirmationUnwatch = wsPublicClient.watchBlocks({
    blockTag: 'latest', poll: false,
    emitOnBegin: false, emitMissed: false,

    onBlock(block) {
      if (!lastHead || block.number >= lastHead.number) {
        lastHead = { number: block.number, hash: block.hash };
      }
      processResultJobs(block);
      sweepPendingBaseTransactions();
    },

    onError(e) {
      if (Date.now() - lastConfirmationWarning > 30000) {
        lastConfirmationWarning = Date.now();
        console.warn(
          '[BASE MAINNET] NEW HEADS WARNING:',
          e?.shortMessage || e?.message
        );
      }
    }
  });

  confirmationMonitorStarted = true;
  console.log('[BASE MAINNET] ONCHAIN RESULT MONITOR ONLINE');
  return true;
}

export function getBaseTransactionStatus(hash) {
  if (typeof hash !== 'string') return null;
  const key = hash.toLowerCase();
  return pendingBaseTransactions.get(key) ??
         confirmedBaseTransactions.get(key) ?? null;
}

export const getPendingBaseTransactions =
  () => [...pendingBaseTransactions.values()];
export const getConfirmedBaseTransactions =
  () => [...confirmedBaseTransactions.values()];

// ===================== GAS CACHE =====================

const GAS_REFRESH_MS =
  Math.max(500, Number(process.env.BASE_GAS_REFRESH_MS || 1000));
const PRIORITY_FLOOR = parseGwei('0.01');

let cachedFee = {
  baseFeePerGas: 0n,
  maxPriorityFeePerGas: PRIORITY_FLOOR,
  maxFeePerGas: parseGwei('0.05'),
  updatedAt: 0, blockNumber: null
};

let feeRefreshing = false;
let lastGasWarning = 0;

async function refreshFeeDefaults() {
  if (!networkVerified || feeRefreshing || clientsClosed) return;
  feeRefreshing = true;

  try {
    const [block, estimate] = await Promise.all([
      httpPublicClient.getBlock({ blockTag: 'latest' }),
      httpPublicClient.estimateFeesPerGas({ type: 'eip1559' })
    ]);

    const baseFee = block.baseFeePerGas ?? 0n;
    const priority =
      estimate.maxPriorityFeePerGas > PRIORITY_FLOOR
        ? estimate.maxPriorityFeePerGas : PRIORITY_FLOOR;

    let maxFee = estimate.maxFeePerGas ?? (baseFee + priority * 2n);
    const congested = (baseFee * 150n) / 100n + priority;
    if (maxFee < congested) maxFee = congested;

    cachedFee = {
      baseFeePerGas: baseFee,
      maxPriorityFeePerGas: priority,
      maxFeePerGas: maxFee,
      updatedAt: Date.now(),
      blockNumber: block.number
    };
  } catch (e) {
    if (Date.now() - lastGasWarning > 30000) {
      lastGasWarning = Date.now();
      console.warn('[BASE MAINNET] GAS WARNING:', e?.message);
    }
  } finally {
    feeRefreshing = false;
  }
}

const gasTimer = setInterval(() => void refreshFeeDefaults(), GAS_REFRESH_MS);
gasTimer.unref?.();

export const getCachedFees = () => cachedFee;
export const getCachedGasPrice = getCachedFees;

// ===================== DYNAMIC BID PER LEG =====================

export const POOL_COMPETITION = {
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

const MAX_PRIORITY_CAP = parseGwei('1.5');

export function normalizeBidLegs(request) {
  if (Array.isArray(request?.legs) && request.legs.length) {
    return request.legs.map(leg => ({
      pool: leg?.pool ?? null,
      poolKey: leg?.poolKey ?? null
    }));
  }

  if (Array.isArray(request?.poolKeys) && request.poolKeys.length) {
    return request.poolKeys.map((poolKey, i) => ({
      pool: request.pools?.[i] ?? null,
      poolKey: poolKey ?? null
    }));
  }

  if (request?.poolKey) {
    return [{ pool: null, poolKey: request.poolKey }];
  }

  return [];
}

export function competitionFactorForLegs(legs) {
  let bidLeg = null;
  let bestFactor = -Infinity;

  for (const leg of legs || []) {
    if (!leg?.poolKey) continue;

    const factor =
      POOL_COMPETITION[leg.poolKey] ??
      (leg.poolKey.endsWith('-minor') ? 7000 :
       leg.poolKey.endsWith('-major') ? 11000 : 10000);

    if (factor > bestFactor) {
      bestFactor = factor;
      bidLeg = leg;
    }
  }

  return {
    bidLeg,
    bidPoolKey: bidLeg?.poolKey ?? null,
    factor: bidLeg ? bestFactor : 10000
  };
}

export function shareBpsFor(profitUsd, legs, gapAgeMs) {
  let share = profitUsd >= 5 ? 2000n : 1500n;
  const normalizedLegs = Array.isArray(legs)
    ? legs
    : normalizeBidLegs({ poolKey: legs });
  const { factor } = competitionFactorForLegs(normalizedLegs);

  share = (share * BigInt(factor)) / 10000n;
  if (gapAgeMs != null && gapAgeMs < 200) share = (share * 120n) / 100n;
  else if (gapAgeMs != null && gapAgeMs > 1000) share = (share * 70n) / 100n;

  if (share > 3000n) share = 3000n;
  if (share < 500n) share = 500n;
  return share;
}

export function computeDynamicBid(request, gasLimit, feeQuote = cachedFee) {
  const { profitUsd, ethPriceUsd, gapAgeMs } = request ?? {};

  if (!Number.isFinite(profitUsd) || !Number.isFinite(ethPriceUsd) ||
      ethPriceUsd <= 0 || profitUsd <= 0) return null;
  if (gasLimit <= 0n) throw new Error('Invalid gas limit');

  const legs = normalizeBidLegs(request);
  const { bidLeg, bidPoolKey, factor } =
    competitionFactorForLegs(legs);

  const shareBps = shareBpsFor(profitUsd, legs, gapAgeMs);
  const profitWei =
    (BigInt(Math.round(profitUsd * 1e6)) * 10n ** 18n) /
    BigInt(Math.round(ethPriceUsd * 1e6));
  const tipBudgetWei = (profitWei * shareBps) / 10000n;

  let priority = tipBudgetWei / gasLimit;
  if (priority < feeQuote.maxPriorityFeePerGas) {
    priority = feeQuote.maxPriorityFeePerGas;
  }
  if (priority < PRIORITY_FLOOR) priority = PRIORITY_FLOOR;
  if (priority > MAX_PRIORITY_CAP &&
      feeQuote.maxPriorityFeePerGas <= MAX_PRIORITY_CAP) {
    priority = MAX_PRIORITY_CAP;
  }

  let maxFee = (feeQuote.baseFeePerGas * 150n) / 100n + priority;
  if (maxFee < feeQuote.maxFeePerGas) {
    maxFee = feeQuote.maxFeePerGas;
  }

  return {
    priority, maxFee, shareBps, tipBudgetWei,
    legs, bidLeg, bidPoolKey, competitionFactor: factor
  };
}

// ===================== RAW SUBMIT / RECONCILE =====================

async function submitRawTransaction(raw) {
  assertNetworkVerified();
  const client =
    BASE_SUBMIT_ROUTE === 'sequencer' ? sequencerClient : httpPublicClient;
  return client.sendRawTransaction({ serializedTransaction: raw });
}

async function resolveUncertain(engineId) {
  assertNetworkVerified();
  const state = engineState[engineId];
  const previous = state.uncertain;
  if (!previous) return;

  const [receipt, transaction] = await Promise.all([
    httpPublicClient.getTransactionReceipt({ hash: previous.hash })
      .catch(() => null),
    httpPublicClient.getTransaction({ hash: previous.hash })
      .catch(() => null)
  ]);

  if (receipt || transaction) {
    state.nextNonce = previous.nonce + 1n;
    persistNonce(engineId, state.nextNonce);
    state.uncertain = null;
    return;
  }

  const pendingNonce = BigInt(await httpPublicClient.getTransactionCount({
    address: getEngineAccount(engineId).address, blockTag: 'pending'
  }));

  if (pendingNonce > previous.nonce) {
    state.nextNonce = pendingNonce;
    persistNonce(engineId, state.nextNonce);
    state.uncertain = null;
    return;
  }
  if (pendingNonce < previous.nonce) {
    throw new Error(
      `[BASE E${engineId}] NONCE RECONCILIATION FAILED ` +
      `Expected=${previous.nonce} Pending=${pendingNonce}`
    );
  }

  try {
    const returned = await submitRawTransaction(previous.raw);
    if (returned.toLowerCase() !== previous.hash.toLowerCase()) {
      const refreshed = BigInt(await httpPublicClient.getTransactionCount({
        address: getEngineAccount(engineId).address, blockTag: 'pending'
      }));
      state.nextNonce = refreshed > previous.nonce
        ? refreshed : previous.nonce + 1n;
      persistNonce(engineId, state.nextNonce);
      state.uncertain = null;
      console.warn(
        `[BASE E${engineId}] NONCE CONSUMED BY DIFFERENT TX | ` +
        `Nonce=${previous.nonce} -> ${state.nextNonce}`
      );
      return;
    }
  } catch (e) {
    if (!isAlreadyKnown(e) && !isNonceTooLow(e)) throw e;
  }

  state.nextNonce = previous.nonce + 1n;
  persistNonce(engineId, state.nextNonce);
  state.uncertain = null;
}

// ===================== MAIN SENDER =====================

const FEE_MAX_AGE_MS = 15000;

export async function sendWithBaseSequencer(
  request, engineId = 1, lastBlockNumber
) {
  assertNetworkVerified();
  if (![1, 2].includes(Number(engineId))) throw new Error('Invalid engine ID');
  engineId = Number(engineId);

  const queuedAt = performance.now();

  return serializeEngineSend(engineId, async () => {
    assertNetworkVerified();

    const queueWaitMs = performance.now() - queuedAt;
    recordMetric('queue', engineId, queueWaitMs);

    const account = getEngineAccount(engineId);
    const state = engineState[engineId];

    if (!request?.to || !isAddress(request.to) ||
        request.to.toLowerCase() !== ARB_LOWER) {
      throw new Error('[BASE MAINNET] Unauthorized destination');
    }

    if (!request?.data || !isHex(request.data) ||
        request.data === '0x' || request.data.length < 10) {
      throw new Error('[BASE MAINNET] Invalid calldata');
    }

    const gasLimit = BigInt(request.gas ?? 380000n);
    const txValue = BigInt(request.value ?? 0n);
    if (gasLimit <= 0n || txValue < 0n) throw new Error('Invalid gas/value');

    if (cachedFee.updatedAt === 0 ||
        Date.now() - cachedFee.updatedAt > FEE_MAX_AGE_MS) {
      await refreshFeeDefaults();
    }
    const feeQuote = cachedFee;
    if (feeQuote.updatedAt === 0) throw new Error('No cached gas quote');

    let maxPriorityFeePerGas;
    let maxFeePerGas;
    let bidMeta = null;

    if (request.maxPriorityFeePerGas != null ||
        request.maxFeePerGas != null) {
      maxPriorityFeePerGas = BigInt(
        request.maxPriorityFeePerGas ?? feeQuote.maxPriorityFeePerGas
      );
      maxFeePerGas = BigInt(request.maxFeePerGas ?? feeQuote.maxFeePerGas);
      bidMeta = computeDynamicBid(request, gasLimit, feeQuote);
    } else if ((bidMeta = computeDynamicBid(request, gasLimit, feeQuote))) {
      maxPriorityFeePerGas = bidMeta.priority;
      maxFeePerGas = bidMeta.maxFee;
    } else {
      maxPriorityFeePerGas =
        feeQuote.maxPriorityFeePerGas > PRIORITY_FLOOR
          ? feeQuote.maxPriorityFeePerGas : PRIORITY_FLOOR;
      maxFeePerGas = feeQuote.maxFeePerGas;

      const congested =
        (feeQuote.baseFeePerGas * 150n) / 100n + maxPriorityFeePerGas;
      if (maxFeePerGas < congested) maxFeePerGas = congested;
    }

    if (maxPriorityFeePerGas < 0n || maxFeePerGas <= 0n ||
        maxFeePerGas < maxPriorityFeePerGas ||
        (feeQuote.baseFeePerGas > 0n &&
         maxFeePerGas < feeQuote.baseFeePerGas + maxPriorityFeePerGas)) {
      throw new Error('[BASE MAINNET] Invalid EIP-1559 fees');
    }

    if (state.nextNonce === null) await initializeNonce(engineId, account);
    if (state.uncertain !== null) await resolveUncertain(engineId);
    if (state.nextNonce === null) throw new Error('Nonce unavailable');

    const activeNonce = state.nextNonce;
    if (!signerWarmState[engineId]) {
      await ensureSignerWarm(engineId, account);
    }

    const signStarted = performance.now();
    const raw = await account.signTransaction({
      type: 'eip1559', chainId: CHAIN_ID,
      nonce: Number(activeNonce), to: ARB_CONTRACT_Address,
      data: request.data, value: txValue, gas: gasLimit,
      maxFeePerGas, maxPriorityFeePerGas
    });
    recordMetric('signing', engineId, performance.now() - signStarted);

    const hashStarted = performance.now();
    const localHash = keccak256(raw);
    recordMetric('hashing', engineId, performance.now() - hashStarted);

    const submitStarted = performance.now();
    const legs = bidMeta?.legs ?? normalizeBidLegs(request);

    try {
      const returnedHash = await submitRawTransaction(raw);

      if (returnedHash.toLowerCase() !== localHash.toLowerCase()) {
        state.uncertain = { nonce: activeNonce, hash: localHash, raw };
        trackBaseTransaction(localHash, engineId, activeNonce, 'UNCERTAIN');
        scheduleResultJob({
          hash: localHash, engineId, request, lastBlockNumber
        });
        throw new Error('Submission hash mismatch');
      }

      state.nextNonce = activeNonce + 1n;
      persistNonce(engineId, state.nextNonce);
      state.uncertain = null;

      trackBaseTransaction(returnedHash, engineId, activeNonce);
      scheduleResultJob({
        hash: returnedHash, engineId, request, lastBlockNumber
      });

      recordMetric('submission', engineId, performance.now() - submitStarted);
      recordMetric('total', engineId, performance.now() - queuedAt);

      console.log(
        `[BASE E${engineId}] SUBMITTED | Hash=${returnedHash} | ` +
        `Nonce=${activeNonce} | Queue=${queueWaitMs.toFixed(3)}ms | ` +
        `Priority=${formatGwei(maxPriorityFeePerGas)} gwei | ` +
        `Block=${lastBlockNumber ?? 'N/A'} | ` +
        `Profit=${request.profitUsd != null
          ? '$' + Number(request.profitUsd).toFixed(2) : 'N/A'} | ` +
        `Legs=${legs.map(leg =>
          `${leg.pool ?? 'N/A'}:${leg.poolKey ?? 'N/A'}`
        ).join(' + ') || 'N/A'} | ` +
        `BidPoolKey=${bidMeta?.bidPoolKey ?? 'N/A'} | ` +
        `Factor=${bidMeta?.competitionFactor ?? 'N/A'}`
      );

      return returnedHash;
    } catch (e) {
      if (isAlreadyKnown(e)) {
        state.nextNonce = activeNonce + 1n;
        persistNonce(engineId, state.nextNonce);
        state.uncertain = null;
        trackBaseTransaction(localHash, engineId, activeNonce);
        scheduleResultJob({
          hash: localHash, engineId, request, lastBlockNumber
        });
        return localHash;
      }

      if (isAmbiguous(e) || errorMessage(e).includes('hash mismatch')) {
        state.uncertain = { nonce: activeNonce, hash: localHash, raw };
        trackBaseTransaction(localHash, engineId, activeNonce, 'UNCERTAIN');
      }

      throw e;
    }
  });
}

export async function sendWithTitan(request, engineId = 1, lastBlockNumber) {
  return sendWithBaseSequencer(request, engineId, lastBlockNumber);
}

// ===================== STARTUP =====================

export async function warmBaseSigners() {
  await verifyBaseClientNetwork();
  startBaseConfirmationMonitor();

  await Promise.all([
    ensureSignerWarm(1, account1),
    ensureSignerWarm(2, account2)
  ]);

  await Promise.all([
    initializeNonce(1, account1),
    initializeNonce(2, account2)
  ]);

  await refreshFeeDefaults();
  if (cachedFee.updatedAt === 0) {
    throw new Error('[BASE MAINNET] Initial gas quote unavailable');
  }

  void warmSequencerConnection();
  console.log('[BASE MAINNET] Signers, nonces, gas and result monitor ready');
  return true;
}

export const signerWarmupPromise = warmBaseSigners();
signerWarmupPromise.catch(e => {
  console.error('[BASE MAINNET] WARMUP FAILED:', e?.message || e);
});

// ===================== PROFIT CONVERSION =====================

const CONVERT_TOKENS = [
  {
    symbol: 'USDC',
    address: '0x833589fCD6eDb6E08f4c7C32d4f71b54bdA02913',
    threshold: 10000000n,
    pool: process.env.CONVERT_USDC_POOL,
    pid: Number(process.env.CONVERT_USDC_PID || 2),
    fee: Number(process.env.CONVERT_USDC_FEE || 500),
    stable: process.env.CONVERT_USDC_STABLE === 'true'
  },
  {
    symbol: 'USDT',
    address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
    threshold: 10000000n,
    pool: process.env.CONVERT_USDT_POOL,
    pid: Number(process.env.CONVERT_USDT_PID || 2),
    fee: Number(process.env.CONVERT_USDT_FEE || 500),
    stable: process.env.CONVERT_USDT_STABLE === 'true'
  },
  {
    symbol: 'WETH',
    address: '0x4200000000000000000000000000000000000006',
    threshold: 33n * 10n ** 14n,
    pool: '0x0000000000000000000000000000000000000000',
    pid: 0, fee: 0, stable: false
  }
];

const POOL_READ_ABI = [
  { type: 'function', name: 'token0', stateMutability: 'view',
    inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'slot0', stateMutability: 'view',
    inputs: [], outputs: [
      { type: 'uint160' }, { type: 'int24' }, { type: 'uint16' },
      { type: 'uint16' }, { type: 'uint16' }, { type: 'bool' }
    ] },
  { type: 'function', name: 'globalState', stateMutability: 'view',
    inputs: [], outputs: [
      { type: 'uint160' }, { type: 'int24' }, { type: 'uint16' },
      { type: 'uint8' }, { type: 'uint8' }, { type: 'bool' }
    ] },
  { type: 'function', name: 'getReserves', stateMutability: 'view',
    inputs: [], outputs: [
      { type: 'uint112' }, { type: 'uint112' }, { type: 'uint32' }
    ] },
  { type: 'function', name: 'getAmountOut', stateMutability: 'view',
    inputs: [{ type: 'uint256' }, { type: 'address' }],
    outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'stable', stateMutability: 'view',
    inputs: [], outputs: [{ type: 'bool' }] }
];

async function estimateConvertMinOut(token, amount) {
  if (token.symbol === 'WETH') return 0n;
  if (!token.pool || !isAddress(token.pool)) {
    throw new Error(`Missing CONVERT_${token.symbol}_POOL`);
  }

  let estimate;

  if (token.pid === 3) {
    const [stable, est] = await Promise.all([
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI,
        functionName: 'stable'
      }),
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI,
        functionName: 'getAmountOut', args: [amount, token.address]
      })
    ]);
    if (stable !== token.stable) {
      throw new Error(
        `AERO_STABLE_MISMATCH for ${token.symbol}: ` +
        `pool=${stable} env=${token.stable}`
      );
    }
    estimate = est;
  } else if ([1, 2, 5, 7].includes(token.pid)) {
    const priceFn = token.pid === 5 ? 'globalState' : 'slot0';
    const [token0, state] = await Promise.all([
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI, functionName: 'token0'
      }),
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI, functionName: priceFn
      })
    ]);

    const sqrt = state[0];
    if (sqrt <= 0n) throw new Error('Convert pool sqrt price zero');
    const q192 = 1n << 192n;
    estimate =
      token.address.toLowerCase() === token0.toLowerCase()
        ? (amount * sqrt * sqrt) / q192
        : (amount * q192) / (sqrt * sqrt);
  } else {
    const [token0, reserves] = await Promise.all([
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI, functionName: 'token0'
      }),
      httpPublicClient.readContract({
        address: token.pool, abi: POOL_READ_ABI, functionName: 'getReserves'
      })
    ]);

    const is0 = token.address.toLowerCase() === token0.toLowerCase();
    const reserveIn = is0 ? reserves[0] : reserves[1];
    const reserveOut = is0 ? reserves[1] : reserves[0];
    const feePpm = BigInt(token.fee || 3000);

    if (reserveIn <= 0n || reserveOut <= 0n ||
        feePpm < 0n || feePpm >= 1000000n) {
      throw new Error(`Invalid conversion pool ${token.symbol}`);
    }

    const inWithFee = amount * (1000000n - feePpm);
    estimate =
      (inWithFee * reserveOut) / (reserveIn * 1000000n + inWithFee);
  }

  if (estimate <= 0n) throw new Error('Convert estimate zero');
  return (estimate * 9950n) / 10000n;
}

const converting = new Set();
const convertLastAttempt = new Map();
let convertChecking = false;

async function convertEngineProfit(engineId, token, amount) {
  const key = `${engineId}-${token.symbol}`;
  if (converting.has(key)) return;
  if (Date.now() - (convertLastAttempt.get(key) || 0) < 60000) return;

  converting.add(key);
  convertLastAttempt.set(key, Date.now());

  try {
    const minOut = await estimateConvertMinOut(token, amount);
    const data = encodeFunctionData({
      abi: ARB_ABI, functionName: 'convertProfitToEth',
      args: [token.address, token.pool, token.pid,
             token.fee, token.stable, minOut]
    });

    const signer = getEngineAccount(engineId).address;
    let gas = 400000n;
    try {
      const est = await httpPublicClient.estimateGas({
        account: signer,
        to: ARB_CONTRACT_Address,
        data
      });
      gas = (est * 120n) / 100n;
    } catch {}

    const hash = await sendWithBaseSequencer(
      { to: ARB_CONTRACT_Address, data, gas }, engineId
    );

    void httpPublicClient.waitForTransactionReceipt({
      hash, timeout: 30000
    }).then(receipt => {
      console.log(
        `[BASE E${engineId}] PROFIT CONVERT ${receipt.status} | ` +
        `Token=${token.symbol} | Hash=${hash}`
      );
      // AMEND #7: on success, also send Telegram. Event-based path in
      // checkBaseTransactionReceipt may or may not fire (resultJobs may not
      // exist for a conversion tx), so send here as a reliable fallback.
      if (receipt.status === 'success') {
        const convertedEvents = decodeProfitConvertedEvents(receipt);
        if (convertedEvents.length) {
          for (const ev of convertedEvents) {
            tgSend(
              `*💰 BASE PROFIT → ETH | E${engineId}*\n` +
              `Token: ${shortAddress(String(ev?.token ?? token.address))}\n` +
              `Amount In: ${formatUnits(ev?.amountIn ?? amount, 18)}\n` +
              `ETH Out: ${formatUnits(ev?.ethOut ?? ev?.amountEth ?? 0n, 18)} ETH\n` +
              `Tx: https://basescan.org/tx/${hash}`
            );
          }
        } else {
          // No event decoded — still notify, since tx succeeded
          tgSend(
            `*💰 BASE PROFIT → ETH | E${engineId}*\n` +
            `Token: ${token.symbol} (${shortAddress(token.address)})\n` +
            `Amount In: ${formatUnits(amount, 18)}\n` +
            `Tx: https://basescan.org/tx/${hash}`
          );
        }
      }
    }).catch(e => {
      console.error(
        `[BASE E${engineId}] PROFIT CONVERT ERROR | ` +
        `Token=${token.symbol} | Hash=${hash} | ${errorMessage(e)}`
      );
    });
  } catch (e) {
    console.error(
      `[BASE E${engineId}] PROFIT CONVERT ERROR | ${errorMessage(e)}`
    );
  } finally {
    converting.delete(key);
  }
}

export async function checkProfitConversion() {
  if (!networkVerified || clientsClosed || convertChecking) return;
  convertChecking = true;

  try {
    for (const engineId of [1, 2]) {
      const signer = getEngineAccount(engineId).address;
      const amounts = await Promise.all(CONVERT_TOKENS.map(token =>
        httpPublicClient.readContract({
          address: ARB_CONTRACT_Address, abi: ARB_ABI,
          functionName: 'engineProfit', args: [signer, token.address]
        }).catch(() => null)
      ));

      CONVERT_TOKENS.forEach((token, i) => {
        if (amounts[i] !== null && amounts[i] >= token.threshold) {
          void convertEngineProfit(engineId, token, amounts[i]);
        }
      });
    }
  } finally {
    convertChecking = false;
  }
}

const convertTimer =
  setInterval(() => void checkProfitConversion(), 30000);
convertTimer.unref?.();

// ===================== SHUTDOWN =====================

export async function closeBaseHttpPools() {
  if (clientsClosed) return;
  clientsClosed = true;
  networkVerified = false;

  clearInterval(gasTimer);
  clearInterval(sequencerWarmTimer);
  clearInterval(convertTimer);

  resultJobs.clear();
  lastHead = null;

  if (confirmationUnwatch) {
    try { confirmationUnwatch(); } catch {}
    confirmationUnwatch = null;
  }
  confirmationMonitorStarted = false;

  await Promise.allSettled([alchemyPool.close(), sequencerPool.close()]);
  console.log('[BASE MAINNET] Clients closed');
}

console.log('========================================');
console.log('[BASE MAINNET CLIENT] LOADED');
console.log('Network:', NETWORK);
console.log('Contract:', ARB_CONTRACT_Address);
console.log('Engine 1:', account1.address);
console.log('Engine 2:', account2.address);
console.log('Submission:', BASE_SUBMIT_ROUTE);
console.log('Bid: poolKey per leg, strongest leg factor');
console.log('Missed target: onRetryNeeded MISSED_BLOCK once per hash');
console.log('Success log: ProfitChecked -> onFinalNeeded SUCCESS');
console.log('Profit low revert: PROFIT_BELOW_MIN* -> onFinalNeeded PROFIT_LOW');
console.log('Revert reason extraction: debug_traceTransaction + eth_call fallback');
console.log('Success receipt, no ProfitChecked log: onFinalNeeded UNKNOWN');
console.log('Other revert: onFinalNeeded REVERTED');
console.log('Nonce persist: synchronous atomic');
console.log('Private keys: AES-256-GCM in .env, decrypted once at load');
console.log('Profit→ETH conversion: Telegram alert on success');
console.log('========================================');