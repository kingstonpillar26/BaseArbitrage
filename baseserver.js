// baseserver.js
// BASE DASHBOARD - ENGINE 1 + ENGINE 2
// FORK: NETWORK=fork CHAIN 31337 | MAINNET: CHAIN 8453
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import express from 'express';
import { exec } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';
import { cachedWethPrice, getPoolSnapshot1 } from './arbitrageEngineBase1.js';
import { cachedUsdtInUsdc, getPoolSnapshot2 } from './arbitrageEngineBase2.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '.env') });

// 1. CONFIG
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });
const PORT = Number(process.env.BASE_DASHBOARD_PORT || 3002);
const CHAIN = 'base';
const IS_FORK = process.env.NETWORK === 'fork';
const NETWORK = IS_FORK ? 'Base Fork' : 'Base Mainnet';
const CHAIN_ID = IS_FORK ? 31337 : 8453;

// 2. HELPERS
function safeJson(v) { return JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x); }
function broadcastToAll(payload) {
  const msg = safeJson(payload);
  wss.clients.forEach(c => { if (c.readyState === 1) { try { c.send(msg); } catch (e) { console.warn('[BASE WS]', e.message); } } });
}
function sendToClient(c, payload) { if (c.readyState === 1) { try { c.send(safeJson(payload)); } catch (e) { console.warn('[BASE WS]', e.message); } } }
function normalizeEngineId(id) {
  if (id === 1 || id === '1' || id === 'engine1') return 'engine1';
  if (id === 2 || id === '2' || id === 'engine2') return 'engine2';
  throw new Error(`[BASE] Invalid dashboard engine: ${id}`);
}

// 3. STATS
function createEmptyStats() {
  return { totalToday: 0, todayDate: new Date().toISOString().slice(0, 10), lastMinute: 0, logsLastBlock: 0, blocksWithLogs: 0, blocksWithLogsEver: 0, totalLogsEver: 0, startTime: Date.now(), lastSwapAt: null, lastSwapAtISO: null, perMinuteHistory: [], _minuteBucket: null, lastBlockNumber: 0, lastPools: [] };
}
let swapStats = { engine1: createEmptyStats(), engine2: createEmptyStats(), combined: createEmptyStats() };
let dailyHistory = [];
const MAX_RECENT_SWAP_LOGS = 200;
let recentSwapLogs = [];

function updateMinuteBucket(stat, now = Date.now()) {
  if (!stat._minuteBucket || now - stat._minuteBucket.time >= 60000) {
    if (stat._minuteBucket) {
      stat.perMinuteHistory.push({ time: stat._minuteBucket.time, count: stat._minuteBucket.count });
      if (stat.perMinuteHistory.length > 1440) stat.perMinuteHistory.shift();
    }
    stat._minuteBucket = { time: now, count: 0 };
  }
  stat.lastMinute = stat._minuteBucket.count;
}
function resetIfNewDay() {
  const today = new Date().toISOString().slice(0, 10);
  const combined = swapStats.combined;
  if (today === combined.todayDate) return false;
  dailyHistory.push({ date: combined.todayDate, engine1: swapStats.engine1.totalToday, engine2: swapStats.engine2.totalToday, combined: combined.totalToday, blocks1: swapStats.engine1.blocksWithLogs, blocks2: swapStats.engine2.blocksWithLogs });
  if (dailyHistory.length > 30) dailyHistory.shift();
  console.log(`[BASE DAILY RESET] ${combined.todayDate} -> E1:${swapStats.engine1.totalToday} E2:${swapStats.engine2.totalToday} Combined:${combined.totalToday}`);
  for (const key of ['engine1', 'engine2', 'combined']) {
    const s = swapStats[key];
    s.totalToday = 0; s.blocksWithLogs = 0; s.perMinuteHistory = []; s._minuteBucket = null; s.lastMinute = 0; s.logsLastBlock = 0; s.todayDate = today;
  }
  broadcastToAll({ type: 'DAILY_RESET', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, newDate: today, history: dailyHistory.slice(-7), swapStats: buildSafeStats() });
  return true;
}
export function recordSwapLogs(count, blockNumber, engineId = 'engine1', pools = []) {
  resetIfNewDay();
  const engine = normalizeEngineId(engineId);
  const n = Number(count);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('[BASE] Invalid swap log count');
  if (n === 0) return safeStats();
  const now = Date.now();
  const blockKey = blockNumber == null ? null : String(blockNumber);
  const normalizedPools = Array.isArray(pools) ? pools.filter(Boolean).map(String) : [];
  for (const id of [engine, 'combined']) {
    const stat = swapStats[id];
    updateMinuteBucket(stat, now);
    stat._minuteBucket.count += n;
    stat.lastMinute = stat._minuteBucket.count;
    stat.totalToday += n;
    stat.totalLogsEver += n;
    if (blockKey !== null) {
      if (String(stat.lastBlockNumber) !== blockKey) { stat.blocksWithLogs += 1; stat.blocksWithLogsEver += 1; stat.logsLastBlock = n; }
      else stat.logsLastBlock += n;
      stat.lastBlockNumber = blockKey;
    } else stat.logsLastBlock = n;
    stat.lastPools = [...new Set([...normalizedPools, ...stat.lastPools])].slice(0, 10);
    stat.lastSwapAt = now;
    stat.lastSwapAtISO = new Date(now).toISOString();
  }
  console.log(`[BASE ${engine.toUpperCase()}] SWAP Block=${blockNumber} Count=${n} Pools=${normalizedPools.length}`);
  broadcastToAll({ type: 'SWAP_STATS', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, ...safeStats() });
  return safeStats();
}
function cleanStat(stat) {
  const now = Date.now();
  updateMinuteBucket(stat, now);
  const uptimeMs = now - stat.startTime;
  const uptimeHours = uptimeMs / 3600000;
  return { totalToday: stat.totalToday, todayDate: stat.todayDate, lastMinute: stat.lastMinute, logsLastBlock: stat.logsLastBlock, blocksWithLogs: stat.blocksWithLogs, blocksWithLogsEver: stat.blocksWithLogsEver, totalLogsEver: stat.totalLogsEver, lastBlockNumber: stat.lastBlockNumber, lastPools: stat.lastPools, lastSwapAt: stat.lastSwapAt, lastSwapAtISO: stat.lastSwapAtISO, startTime: stat.startTime, uptimeMs, uptimeHours: Number(uptimeHours.toFixed(2)), perMinuteHistory: stat.perMinuteHistory.slice(-60), avgPerBlock: stat.blocksWithLogsEver ? (stat.totalLogsEver / stat.blocksWithLogsEver).toFixed(2) : 0, avgPerHour: uptimeHours ? (stat.totalLogsEver / uptimeHours).toFixed(0) : 0, avgPerDayEst: uptimeHours ? (stat.totalLogsEver / uptimeHours * 24).toFixed(0) : 0 };
}
function buildSafeStats() {
  return { chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, updatedAt: Date.now(), updatedAtISO: new Date().toISOString(), engine1: cleanStat(swapStats.engine1), engine2: cleanStat(swapStats.engine2), combined: cleanStat(swapStats.combined), history: dailyHistory.slice(-7) };
}
function safeStats() { resetIfNewDay(); return buildSafeStats(); }
export function getSwapStats(engineId = null) {
  resetIfNewDay();
  if (engineId == null) return buildSafeStats();
  return cleanStat(swapStats[normalizeEngineId(engineId)]);
}
export function emitSwapLogSeparately(engineId, data) {
  const engine = normalizeEngineId(engineId);
  const now = Date.now();
  const payload = { ...(data && typeof data === 'object' ? data : { value: data }), type: 'SWAP_LOG', engine: engine === 'engine1' ? 1 : 2, engineId: engine, chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, timestamp: now, timestampISO: new Date(now).toISOString() };
  const safePayload = JSON.parse(safeJson(payload));
  recentSwapLogs.push(safePayload);
  if (recentSwapLogs.length > MAX_RECENT_SWAP_LOGS) recentSwapLogs.splice(0, recentSwapLogs.length - MAX_RECENT_SWAP_LOGS);
  broadcastToAll(safePayload);
  return safePayload;
}
export function getRecentSwapLogs(limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  return recentSwapLogs.slice(-safeLimit).reverse();
}
function getAllPoolSnapshots() {
  const pools1 = getPoolSnapshot1() || [];
  const pools2 = getPoolSnapshot2() || [];
  return { pools1, pools2, pools: [...pools1, ...pools2] };
}

// 4. ROUTES - index3.html in same folder, public also supported
app.get('/', (req, res) => res.sendFile(join(__dirname, 'index3.html')));
app.use(express.static(join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get('/api/health', (req, res) => res.json({ status: 'online', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, timestamp: Date.now(), timestampISO: new Date().toISOString() }));
app.get('/api/snapshot', (req, res) => {
  try {
    resetIfNewDay();
    const s = getAllPoolSnapshots();
    const stats = safeStats();
    res.type('application/json').send(safeJson({ chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, timestamp: Date.now(), timestampISO: new Date().toISOString(), wethPrice: cachedWethPrice, usdtPrice: cachedUsdtInUsdc, wethPool: s.pools1[0] ?? null, usdtPool: s.pools2[0] ?? null, pools1: s.pools1, pools2: s.pools2, pools: s.pools, swapStats: stats, swapStats1: stats.engine1, swapStats2: stats.engine2, swapLogs: getRecentSwapLogs(50) }));
  } catch (e) { console.error('[BASE API] Snapshot error:', e.message); res.status(500).json({ error: 'Failed to create snapshot' }); }
});
app.get('/api/swap-stats', (req, res) => res.json(safeStats()));
app.get('/api/swap-stats/:engine', (req, res) => {
  try {
    if (req.params.engine === 'history') return res.json(dailyHistory.slice(-30));
    res.json(getSwapStats(req.params.engine));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/daily-history', (req, res) => { resetIfNewDay(); res.json(dailyHistory.slice(-30)); });
app.get('/api/swap-logs', (req, res) => {
  const logs = getRecentSwapLogs(Number(req.query.limit) || 50);
  res.type('application/json').send(safeJson({ chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, count: logs.length, logs }));
});

export function broadcastUpdates(engineId = null) {
  const s = getAllPoolSnapshots();
  const stats = safeStats();
  const timestamp = Date.now();
  if (engineId == null || normalizeEngineId(engineId) === 'engine1')
    broadcastToAll({ type: 'SNAPSHOT', engine: 1, engineId: 'engine1', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, timestamp, wethPrice: cachedWethPrice, usdtPrice: cachedUsdtInUsdc, data: s.pools1, swapStats: stats.engine1 });
  if (engineId == null || normalizeEngineId(engineId) === 'engine2')
    broadcastToAll({ type: 'SNAPSHOT', engine: 2, engineId: 'engine2', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, timestamp, wethPrice: cachedWethPrice, usdtPrice: cachedUsdtInUsdc, data: s.pools2, swapStats: stats.engine2 });
}

wss.on('connection', ws => {
  console.log('[BASE DASHBOARD] Client connected');
  try {
    const s = getAllPoolSnapshots();
    const stats = safeStats();
    sendToClient(ws, { type: 'SNAPSHOT', engine: 1, engineId: 'engine1', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, wethPrice: cachedWethPrice, usdtPrice: cachedUsdtInUsdc, data: s.pools1, swapStats: stats.engine1 });
    sendToClient(ws, { type: 'SNAPSHOT', engine: 2, engineId: 'engine2', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, wethPrice: cachedWethPrice, usdtPrice: cachedUsdtInUsdc, data: s.pools2, swapStats: stats.engine2 });
    sendToClient(ws, { type: 'SWAP_STATS', ...stats });
    sendToClient(ws, { type: 'SWAP_LOG_HISTORY', chain: CHAIN, network: NETWORK, chainId: CHAIN_ID, logs: getRecentSwapLogs(50) });
  } catch (e) { console.error('[BASE WS] Initial snapshot error:', e.message); }
  ws.on('close', () => console.log('[BASE DASHBOARD] Client disconnected'));
  ws.on('error', e => console.warn('[BASE WS] Client error:', e.message));
});

// 5. START - only when called
let serverStarted = false;
export function startBaseServer() {
  if (serverStarted) return server;
  serverStarted = true;
  server.listen(PORT, () => {
    const url = `http://localhost:${PORT}`;
    console.log('========================================');
    console.log('[BASE] DASHBOARD ONLINE');
    console.log('[BASE] Network:', NETWORK, '| Chain ID:', CHAIN_ID);
    console.log('[BASE] Dashboard:', url);
    console.log('[BASE] Engine1 + Engine2 Snapshot: ENABLED');
    console.log('[BASE] Swap Stats + Live Logs + WebSocket: ENABLED');
    console.log('========================================');
    if (process.env.NO_OPEN_BROWSER !== '1') {
      const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
      exec(cmd, e => { if (e) console.warn('[BASE] Browser auto-open unavailable:', e.message); });
    }
  });
  setInterval(() => resetIfNewDay(), 1000);
  setInterval(() => {
    const s1 = getSwapStats('engine1'), s2 = getSwapStats('engine2'), c = safeStats().combined;
    console.log(`[BASE SWAP E1] Today:${s1.totalToday} | LastBlock:${s1.logsLastBlock} | Block:${s1.lastBlockNumber} | Ever:${s1.totalLogsEver} | Date:${s1.todayDate}`);
    console.log(`[BASE SWAP E2] Today:${s2.totalToday} | LastBlock:${s2.logsLastBlock} | Block:${s2.lastBlockNumber} | Ever:${s2.totalLogsEver} | Date:${s2.todayDate}`);
    console.log(`[BASE SWAP COMBINED] Today:${c.totalToday} | Ever:${c.totalLogsEver} | Blocks:${c.blocksWithLogs}`);
  }, 60000);
  return server;
}

export { app, server, wss };

// 6. STANDALONE: node baseserver.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBaseServer();
}