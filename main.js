
// ============================================================
// main.js
// BASE — JOINT MODULE STARTER
// MAINNET + FORK — STRICT NETWORK ISOLATION
//
// RUN:
// node main.js
//
// NETWORK SELECTION — .env ONLY
//
// ACTIVE_BUILDER=FORK
//   -> clientsBaseFork.js
//   -> buildSwapTxBaseFork.js
//   -> CHAIN ID 31337
//
// ACTIVE_BUILDER=MAINNET
//   -> clientsBase.js
//   -> buildSwapTxBase.js
//   -> CHAIN ID 8453
//
// ARCHITECTURE:
// arbiterBase.js controls network and builder selection.
// Only the selected client is dynamically loaded.
// Only the selected builder is used by the arbiter.
// Both engines start only after startup verification.
//
// MAINNET STARTUP:
// 1. Load .env.
// 2. Load arbiter.
// 3. Select network.
// 4. Load selected client only.
// 5. Verify RPC network.
// 6. Await signer warm-up.
// 7. Await nonce preloading.
// 8. Verify initial gas cache.
// 9. Check balances and contract authorization.
// 10. Load engines.
// 11. Start arbiter.
// 12. Start dashboard.
// 13. Start Engine 1.
// 14. Start Engine 2.
//
// SAFETY:
// No automatic FORK fallback.
// No simultaneous MAINNET/FORK client loading.
// No engine starts before startup verification.
// Startup failures abort trading.
// Graceful shutdown.
//
// ============================================================

import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { formatEther } from 'viem';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================
// 1. LOAD ENVIRONMENT FIRST
// ============================================================

dotenv.config({
  path: join(__dirname, '.env')
});

const requiredEnv = name => {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(
      `[MAIN] Missing environment variable: ${name}`
    );
  }

  return value;
};

const configuredBuilder =
  requiredEnv('ACTIVE_BUILDER').toUpperCase();

if (!['MAINNET', 'FORK'].includes(configuredBuilder)) {
  throw new Error(
    `[MAIN] Invalid ACTIVE_BUILDER: ${configuredBuilder}. ` +
    'Allowed values: MAINNET or FORK.'
  );
}

console.log('========================================');
console.log('[MAIN] ENVIRONMENT LOADED');
console.log('[MAIN] Requested Builder:', configuredBuilder);
console.log('========================================');

// ============================================================
// 2. LOAD ARBITER AFTER .ENV
// ============================================================

const arbiterModule = await import('./arbiterBase.js');

const {
  ACTIVE_BUILDER,
  IS_FORK,
  NETWORK,
  CHAIN_ID,
  buildSwap,
  startArbiterBase
} = arbiterModule;

if (ACTIVE_BUILDER !== configuredBuilder) {
  throw new Error(
    `[MAIN] Arbiter/environment mismatch. ` +
    `ENV=${configuredBuilder} ARBITER=${ACTIVE_BUILDER}`
  );
}

if (typeof buildSwap !== 'function') {
  throw new Error(
    `[MAIN] Selected ${ACTIVE_BUILDER} builder is not a function`
  );
}

if (typeof startArbiterBase !== 'function') {
  throw new Error(
    '[MAIN] startArbiterBase is unavailable'
  );
}

const EXPECTED_CHAIN_ID = IS_FORK ? 31337 : 8453;

if (CHAIN_ID !== EXPECTED_CHAIN_ID) {
  throw new Error(
    `[MAIN] Arbiter chain mismatch. ` +
    `Expected ${EXPECTED_CHAIN_ID}, received ${CHAIN_ID}`
  );
}

console.log('========================================');
console.log('[MAIN] NETWORK CONFIGURATION');
console.log('Active Builder:', ACTIVE_BUILDER);
console.log('Network:', NETWORK);
console.log('Expected Chain ID:', CHAIN_ID);
console.log('========================================');

// ============================================================
// 3. LOAD SELECTED CLIENT ONLY
// ============================================================

const clientPath = IS_FORK
  ? './clientsBaseFork.js'
  : './clientsBase.js';

console.log(
  `[MAIN] Loading selected client: ${clientPath}`
);

const client = await import(clientPath);

const {
  account1,
  account2,
  httpPublicClient,
  wsPublicClient,
  ARB_ABI,
  ARB_CONTRACT_Address,
  signerWarmupPromise,
  closeBaseHttpPools
} = client;

if (!account1 || !account2) {
  throw new Error(
    '[MAIN] Selected client did not export both engine accounts'
  );
}

if (!httpPublicClient || !wsPublicClient) {
  throw new Error(
    '[MAIN] Selected client is missing required RPC clients'
  );
}

if (!ARB_CONTRACT_Address || !ARB_ABI) {
  throw new Error(
    '[MAIN] Selected client is missing contract configuration'
  );
}

if (
  account1.address.toLowerCase() ===
  account2.address.toLowerCase()
) {
  throw new Error(
    '[MAIN] Engine 1 and Engine 2 must use different accounts'
  );
}

if (typeof signerWarmupPromise?.then !== 'function') {
  throw new Error(
    '[MAIN] Selected client does not export signerWarmupPromise'
  );
}

// ============================================================
// 4. DASHBOARD SERVER
// ============================================================

const dashboard = await import('./baseserver.js');

const {
  startBaseServer,
  recordSwapLogs,
  emitSwapLogSeparately,
  broadcastUpdates,
  getSwapStats,
  getRecentSwapLogs,
  app,
  server,
  wss
} = dashboard;

if (typeof startBaseServer !== 'function') {
  throw new Error(
    '[MAIN] Dashboard startBaseServer is unavailable'
  );
}

// ============================================================
// 5. NETWORK IDENTITY VERIFICATION
// ============================================================

async function verifyNetwork() {

  console.log(
    '[MAIN] Checking selected RPC network...'
  );

  const checks = [
    {
      name: 'HTTP RPC',
      client: httpPublicClient
    },
    {
      name: 'WSS RPC',
      client: wsPublicClient
    }
  ];

  // Verify all selected MAINNET endpoints.
  // clientsBase.js also verifies the selected sequencer.

  if (!IS_FORK && typeof client.verifyBaseClientNetwork === 'function') {
    await client.verifyBaseClientNetwork();
  }

  const results = await Promise.all(
    checks.map(async ({ name, client: rpc }) => {

      const actualChainId = await rpc.getChainId();

      console.log(
        `[MAIN] ${name} Chain ID: ${actualChainId}`
      );

      if (actualChainId !== CHAIN_ID) {
        throw new Error(
          `[MAIN] ${name} NETWORK MISMATCH. ` +
          `Expected ${CHAIN_ID}, received ${actualChainId}. ` +
          'Startup aborted.'
        );
      }

      return actualChainId;
    })
  );

  console.log(
    '[MAIN] Selected network verification: PASSED'
  );

  return results;
}

// ============================================================
// 6. STARTUP BALANCE AND NONCE CHECKS
// ============================================================

async function checkInitialWallets() {

  console.log(
    '[MAIN] Checking balances and pending nonces...'
  );

  const [
    block,
    bal1,
    bal2,
    nonce1,
    nonce2
  ] = await Promise.all([

    httpPublicClient.getBlockNumber(),

    httpPublicClient.getBalance({
      address: account1.address
    }),

    httpPublicClient.getBalance({
      address: account2.address
    }),

    httpPublicClient.getTransactionCount({
      address: account1.address,
      blockTag: 'pending'
    }),

    httpPublicClient.getTransactionCount({
      address: account2.address,
      blockTag: 'pending'
    })

  ]);

  console.log('========================================');
  console.log('[MAIN] INITIAL NETWORK STATUS');
  console.log('Network:', NETWORK);
  console.log('Chain ID:', CHAIN_ID);
  console.log('Block:', block.toString());

  console.log(
    'Engine1:',
    account1.address,
    formatEther(bal1),
    'ETH | Pending nonce:',
    nonce1
  );

  console.log(
    'Engine2:',
    account2.address,
    formatEther(bal2),
    'ETH | Pending nonce:',
    nonce2
  );

  if (bal1 === 0n || bal2 === 0n) {

    const message = IS_FORK
      ? '[WARNING] One engine has 0 fork ETH. Fund it before trading.'
      : '[WARNING] One engine has 0 MAINNET ETH. Fund it before trading.';

    console.warn(message);
  }

  console.log('========================================');

  return {
    block,
    bal1,
    bal2,
    nonce1,
    nonce2
  };
}

// ============================================================
// 7. CONTRACT AUTHORIZATION
// ============================================================

async function verifyExecutors() {

  console.log(
    '[MAIN] Checking executor authorization...'
  );

  const hasAuthFn = ARB_ABI.some(
    i =>
      i?.type === 'function' &&
      i?.name === 'authorizedExecutors'
  );

  if (!hasAuthFn) {
    console.warn(
      '[MAIN] authorizedExecutors is absent from ABI. ' +
      'Automatic authorization verification unavailable.'
    );

    return false;
  }

  let auth1;
  let auth2;

  try {

    [auth1, auth2] = await Promise.all([

      httpPublicClient.readContract({
        address: ARB_CONTRACT_Address,
        abi: ARB_ABI,
        functionName: 'authorizedExecutors',
        args: [account1.address]
      }),

      httpPublicClient.readContract({
        address: ARB_CONTRACT_Address,
        abi: ARB_ABI,
        functionName: 'authorizedExecutors',
        args: [account2.address]
      })

    ]);

  } catch (error) {

    throw new Error(
      '[MAIN] Executor authorization verification failed. ' +
      'Startup blocked: ' +
      (error?.shortMessage || error?.message)
    );
  }

  console.log(
    '[MAIN] Engine1 authorized:',
    auth1
  );

  console.log(
    '[MAIN] Engine2 authorized:',
    auth2
  );

  if (!auth1 || !auth2) {
    throw new Error(
      '[MAIN] One or both engine accounts are not authorized. ' +
      'Trading startup blocked.'
    );
  }

  console.log(
    '[MAIN] Executor authorization: PASSED'
  );

  return true;
}

// ============================================================
// 8. SELECTED ENGINE MODULES
// Loaded only after network and signer preparation.
// ============================================================

let startEngine1;
let startEngine2;

async function loadEngines() {

  console.log(
    '[MAIN] Loading arbitrage engines...'
  );

  const [
    engine1Module,
    engine2Module
  ] = await Promise.all([

    import('./arbitrageEngineBase1.js'),

    import('./arbitrageEngineBase2.js')

  ]);

  startEngine1 = engine1Module.startEngine1;
  startEngine2 = engine2Module.startEngine2;

  if (typeof startEngine1 !== 'function') {
    throw new Error(
      '[MAIN] Engine1 start function unavailable'
    );
  }

  if (typeof startEngine2 !== 'function') {
    throw new Error(
      '[MAIN] Engine2 start function unavailable'
    );
  }

  console.log(
    '[MAIN] Both engine modules loaded.'
  );
}

// ============================================================
// 9. STARTUP STATE
// ============================================================

let startupComplete = false;
let engine1Started = false;
let engine2Started = false;
let arbiterStarted = false;
let dashboardStarted = false;

// ============================================================
// 10. MAIN START SEQUENCE
// ============================================================

async function main() {

  console.log('========================================');
  console.log(
    `BASE ${ACTIVE_BUILDER} JOINT START - main.js`
  );

  console.log('Active Builder:', ACTIVE_BUILDER);
  console.log('Network:', NETWORK);
  console.log('Chain ID:', CHAIN_ID);
  console.log('Contract:', ARB_CONTRACT_Address);

  console.log('========================================');

  // ----------------------------------------------------------
  // STEP 1: NETWORK VERIFICATION
  // ----------------------------------------------------------

  await verifyNetwork();

  console.log(
    '[MAIN] STEP 1 COMPLETE: NETWORK VERIFIED'
  );

  // ----------------------------------------------------------
  // STEP 2: SIGNER WARM-UP
  // ----------------------------------------------------------

  console.log(
    '[MAIN] Waiting for signer and client preparation...'
  );

  await signerWarmupPromise;

  console.log(
    '[MAIN] STEP 2 COMPLETE: SIGNERS READY'
  );

  // ----------------------------------------------------------
  // STEP 3: VERIFY NETWORK AGAIN
  // Ensure RPC identity remains correct after warm-up.
  // ----------------------------------------------------------

  await verifyNetwork();

  console.log(
    '[MAIN] STEP 3 COMPLETE: NETWORK RECHECKED'
  );

  // ----------------------------------------------------------
  // STEP 4: CHECK GAS CACHE
  // MAINNET requires a valid initial fee quote.
  // ----------------------------------------------------------

  if (!IS_FORK) {

    if (typeof client.getCachedFees !== 'function') {
      throw new Error(
        '[MAIN] MAINNET client missing getCachedFees export'
      );
    }

    const fees = client.getCachedFees();

    if (
      !fees ||
      fees.updatedAt <= 0 ||
      fees.maxFeePerGas <= 0n ||
      fees.maxPriorityFeePerGas < 0n
    ) {
      throw new Error(
        '[MAIN] MAINNET gas cache unavailable. ' +
        'Trading startup blocked.'
      );
    }

    console.log(
      '[MAIN] Gas cache ready | ' +
      `Block=${fees.blockNumber ?? 'N/A'} | ` +
      `Age=${Date.now() - fees.updatedAt}ms | ` +
      `MaxFee=${fees.maxFeePerGas}`
    );

  }

  // ----------------------------------------------------------
  // STEP 5: WALLET BALANCES AND NONCES
  // ----------------------------------------------------------

  const walletStatus = await checkInitialWallets();

  console.log(
    '[MAIN] STEP 5 COMPLETE: WALLET CHECKS'
  );

  // ----------------------------------------------------------
  // STEP 6: EXECUTOR AUTHORIZATION
  // ----------------------------------------------------------

  await verifyExecutors();

  console.log(
    '[MAIN] STEP 6 COMPLETE: EXECUTORS VERIFIED'
  );

  // ----------------------------------------------------------
  // STEP 7: LOAD ENGINE MODULES
  // ----------------------------------------------------------

  await loadEngines();

  console.log(
    '[MAIN] STEP 7 COMPLETE: ENGINE MODULES LOADED'
  );

  // ----------------------------------------------------------
  // STEP 8: START ARBITER
  // ----------------------------------------------------------

  console.log(
    '[MAIN] Starting Base Arbiter...'
  );

  await startArbiterBase();

  arbiterStarted = true;

  console.log(
    '[MAIN] STEP 8 COMPLETE: ARBITER ONLINE'
  );

  // ----------------------------------------------------------
  // STEP 9: START DASHBOARD
  // ----------------------------------------------------------

  startBaseServer();

  dashboardStarted = true;

  console.log(
    '[MAIN] STEP 9 COMPLETE: DASHBOARD STARTED'
  );

  // ----------------------------------------------------------
  // STEP 10: START ENGINE 1
  // ----------------------------------------------------------

  console.log(
    '[MAIN] Starting Engine 1...'
  );

  await startEngine1();

  engine1Started = true;

  console.log(
    '[MAIN] STEP 10 COMPLETE: ENGINE 1 ONLINE'
  );

  // ----------------------------------------------------------
  // STEP 11: START ENGINE 2
  // ----------------------------------------------------------

  console.log(
    '[MAIN] Starting Engine 2...'
  );

  await startEngine2();

  engine2Started = true;

  console.log(
    '[MAIN] STEP 11 COMPLETE: ENGINE 2 ONLINE'
  );

  // ----------------------------------------------------------
  // STEP 12: FINAL STATUS
  // ----------------------------------------------------------

  startupComplete = true;

  console.log('========================================');
  console.log('[MAIN] ALL SYSTEMS ONLINE');
  console.log('========================================');

  console.log('Active Builder:', ACTIVE_BUILDER);
  console.log('Network:', NETWORK);
  console.log('Chain ID:', CHAIN_ID);
  console.log('Contract:', ARB_CONTRACT_Address);

  console.log('Network Verification: PASSED');
  console.log('Signer Warm-Up: COMPLETE');

  console.log(
    'Engine 1 Pending Nonce:',
    walletStatus.nonce1
  );

  console.log(
    'Engine 2 Pending Nonce:',
    walletStatus.nonce2
  );

  console.log('Arbiter:', arbiterStarted ? 'ONLINE' : 'OFFLINE');

  console.log(
    'Dashboard:',
    `http://localhost:${process.env.BASE_DASHBOARD_PORT || 3002}`
  );

  console.log(
    'Engine 1:',
    engine1Started ? 'ONLINE' : 'OFFLINE'
  );

  console.log(
    'Engine 2:',
    engine2Started ? 'ONLINE' : 'OFFLINE'
  );

  console.log(
    'Submission:',
    IS_FORK
      ? 'LOCAL ANVIL FORK ONLY'
      : 'BASE MAINNET SEQUENCER'
  );

  console.log('Builder:', ACTIVE_BUILDER);
  console.log('RPC Chain ID:', CHAIN_ID);

  console.log('Press Ctrl+C to stop');
  console.log('========================================');
}

// ============================================================
// 11. GRACEFUL SHUTDOWN
// ============================================================

let shuttingDown = false;

async function shutdown(exitCode = 0) {

  if (shuttingDown) return;

  shuttingDown = true;

  console.log('\n[MAIN] Stopping main.js...');

  console.log(
    '[MAIN] Startup complete:',
    startupComplete
  );

  console.log(
    '[MAIN] Engine1 started:',
    engine1Started
  );

  console.log(
    '[MAIN] Engine2 started:',
    engine2Started
  );

  // Stop accepting new dashboard connections.

  try {

    if (server?.listening) {
      await new Promise(resolve => {
        server.close(() => resolve());
      });
    }

  } catch (error) {

    console.warn(
      '[MAIN] HTTP server shutdown warning:',
      error?.message
    );

  }

  // Close WebSocket dashboard connections.

  try {

    if (wss) {
      await new Promise(resolve => {
        wss.close(() => resolve());
      });
    }

  } catch (error) {

    console.warn(
      '[MAIN] WebSocket shutdown warning:',
      error?.message
    );

  }

  // Close the selected client's HTTP pools.

  try {

    if (typeof closeBaseHttpPools === 'function') {
      await closeBaseHttpPools();
    }

  } catch (error) {

    console.warn(
      '[MAIN] HTTP pool shutdown warning:',
      error?.message
    );

  }

  console.log(
    '[MAIN] Shutdown complete'
  );

  process.exitCode = exitCode;
}

// ============================================================
// 12. PROCESS SIGNAL HANDLERS
// ============================================================

process.once('SIGINT', () => {
  void shutdown(0);
});

process.once('SIGTERM', () => {
  void shutdown(0);
});

// ============================================================
// 13. PROCESS ERROR HANDLERS
// ============================================================

process.on('unhandledRejection', error => {

  console.error(
    '[UNHANDLED REJECTION]',
    error?.shortMessage || error?.message || error
  );

  // An unhandled rejection must not leave the trading
  // process running in an unknown state.

  void shutdown(1);

});

process.on('uncaughtException', error => {

  console.error(
    '[UNCAUGHT EXCEPTION]',
    error?.shortMessage || error?.message || error
  );

  void shutdown(1);

});

// ============================================================
// 14. START APPLICATION
// ============================================================

main().catch(async error => {

  console.error(
    '[MAIN] STARTUP FAILED:',
    error?.shortMessage || error?.message || error
  );

  console.error(
    '[MAIN] Startup aborted. Engines must not be considered online.'
  );

  await shutdown(1);

});
