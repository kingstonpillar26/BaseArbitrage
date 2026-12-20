// ============================================================
// main.js
// BASE - JOINT MODULE STARTER
// Run: node main.js
//
// Setting start from arbiterBase.js:
// ACTIVE_BUILDER = 'FORK'    -> clientsBaseFork.js + buildSwapTxBaseFork.js
// ACTIVE_BUILDER = 'MAINNET' -> clientsBase.js     + buildSwapTxBase.js
//
// Fork running never touch mainnet.
// Mainnet running never touch fork.
//
// Files:
// arbiterBase.js           - setting, listens Engine1 + Engine2, submits
// clientsBaseFork.js       - fork clients, wallets, contract
// clientsBase.js           - mainnet clients, wallets, contract
// buildSwapTxBaseFork.js   - build + submit fork tx
// buildSwapTxBase.js       - build + submit mainnet tx
// arbitrageEngineBase1.js  - Engine1 Direct + Triangular
// arbitrageEngineBase2.js  - Engine2 USDC/USDT
// baseserver.js            - dashboard server, serves index3.html
// index3.html              - frontend, served by baseserver.js
// abi.json                 - contract ABI
// .env                     - keys, contract
// ============================================================
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { formatEther } from 'viem';
const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });
// ------------------------------------------------------------
// 1. ARBITER SETTING FIRST - main follow arbiter
// ------------------------------------------------------------
import {
  ACTIVE_BUILDER,
  IS_FORK,
  startArbiterBase,
  adaptOpp,
  handleBaseTrade
} from './arbiterBase.js';
// ------------------------------------------------------------
// 2. SELECTED CLIENT ONLY - dynamic import, isolation
// ------------------------------------------------------------
const client = IS_FORK
  ? await import('./clientsBaseFork.js')
  : await import('./clientsBase.js');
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
// ------------------------------------------------------------
// 3. SELECTED BUILDER ONLY - verify file loads, arbiter uses it
// ------------------------------------------------------------
const builder = IS_FORK
  ? await import('./buildSwapTxBaseFork.js')
  : await import('./buildSwapTxBase.js');
const buildSwap = IS_FORK
  ? builder.buildSwapTxBaseFork
  : builder.buildSwapTxBase;
if (typeof buildSwap !== 'function') {
  throw new Error(`[MAIN] Selected ${ACTIVE_BUILDER} builder is not a function`);
}
// ------------------------------------------------------------
// 4. DASHBOARD SERVER - serves index3.html
// ------------------------------------------------------------
import {
  startBaseServer,
  recordSwapLogs,
  emitSwapLogSeparately,
  broadcastUpdates,
  getSwapStats,
  getRecentSwapLogs,
  app,
  server,
  wss
} from './baseserver.js';
// ------------------------------------------------------------
// 5. ENGINES LAST - they emit executeTrade to arbiter
// ------------------------------------------------------------
import {
  startEngine1,
  arbitrageEngineEvents as engine1Events,
  cachedWethPrice,
  getPoolSnapshot1
} from './arbitrageEngineBase1.js';
import {
  startEngine2,
  arbitrageEngineEvents as engine2Events,
  cachedUsdtInUsdc,
  getPoolSnapshot2
} from './arbitrageEngineBase2.js';
// ============================================================
// MAIN START SEQUENCE
// ============================================================
async function main() {
  console.log('========================================');
  console.log(`🚀 BASE ${ACTIVE_BUILDER} JOINT START - main.js`);
  console.log('Active Builder:', ACTIVE_BUILDER);
  console.log('Chain ID:', IS_FORK ? 31337 : 8453);
  console.log('Contract:', ARB_CONTRACT_Address);
  console.log('========================================');
  // ----------------------------------------------------------
  // STEP 1: Signer warm-up finish before engines, 1ms target
  // ----------------------------------------------------------
  await signerWarmupPromise;
  // ----------------------------------------------------------
  // STEP 2: Check wallets funded for gas
  // ----------------------------------------------------------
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
  if (bal1 === 0n || bal2 === 0n) {
    console.warn(IS_FORK
      ? '⚠️ One engine has 0 fork ETH. Fund address with anvil_setBalance.'
      : '⚠️ One engine has 0 mainnet ETH. Fund address before trades.');
  }
  // ----------------------------------------------------------
  // STEP 3: Check authorizedExecutors if ABI contains it
  // ----------------------------------------------------------
  const hasAuthFn = ARB_ABI.some(
    i => i?.type === 'function' && i?.name === 'authorizedExecutors'
  );
  if (hasAuthFn) {
    try {
      const [auth1, auth2] = await Promise.all([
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
      console.log('Engine1 authorized:', auth1);
      console.log('Engine2 authorized:', auth2);
      if (!auth1 || !auth2) {
        console.warn(IS_FORK
          ? '⚠️ Engine not authorized on fork. Impersonate owner and authorize before trades.'
          : '⚠️ Engine not authorized on mainnet. Authorize before trades.');
      }
    } catch (e) {
      console.warn('⚠️ authorizedExecutors check failed:', e?.shortMessage || e?.message);
    }
  }
  // ----------------------------------------------------------
  // STEP 4: Arbiter FIRST, so no executeTrade is missed
  // ----------------------------------------------------------
  await startArbiterBase();
  // ----------------------------------------------------------
  // STEP 5: Dashboard server, serves index3.html
  // ----------------------------------------------------------
  startBaseServer();
  // ----------------------------------------------------------
  // STEP 6: Engine1, then Engine2
  // ----------------------------------------------------------
  await startEngine1();
  console.log('🟢 Engine1 started');
  await startEngine2();
  console.log('🟢 Engine2 started');
  console.log('========================================');
  console.log('🟢 ALL ONLINE');
  console.log('Active Builder:', ACTIVE_BUILDER);
  console.log('Arbiter: ONLINE');
  console.log('Dashboard: http://localhost:' + (process.env.BASE_DASHBOARD_PORT || 3002));
  console.log('Engine1: ONLINE');
  console.log('Engine2: ONLINE');
  console.log('Submission:', IS_FORK ? 'LOCAL ANVIL FORK ONLY' : 'BASE MAINNET SEQUENCER');
  console.log('Press Ctrl+C to stop');
  console.log('========================================');
}
main().catch(error => {
  console.error('❌ main.js failed:', error?.shortMessage || error?.message || error);
  process.exit(1);
});
process.on('SIGINT', async () => {
  console.log('\n🛑 Stopping main.js...');
  try { server.close(); } catch {}
  try { wss.close(); } catch {}
  try { await closeBaseHttpPools(); } catch {}
  process.exit(0);
});
process.on('unhandledRejection', error => {
  console.error('[UNHANDLED REJECTION]', error?.shortMessage || error?.message || error);
});
process.on('uncaughtException', error => {
  console.error('[UNCAUGHT EXCEPTION]', error?.shortMessage || error?.message || error);
});