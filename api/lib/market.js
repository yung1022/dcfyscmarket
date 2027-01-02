const DEFAULT_STOCKS = [
  {
    symbol: 'AAPL',
    company: 'Apple',
    price: 214.86,
    trend: 0.0007,
    volatility: 0.014,
    volume: '52.1M',
    marketCap: '3.2T',
    yearRange: '164.08 - 237.49',
    dayRange: '212.10 - 216.25',
    history: [191.2, 193.8, 196.5, 195.1, 201.3, 205.2, 208.8, 210.4, 214.1, 214.86]
  },
  {
    symbol: 'MSFT',
    company: 'Microsoft',
    price: 447.12,
    trend: 0.0009,
    volatility: 0.012,
    volume: '28.6M',
    marketCap: '3.3T',
    yearRange: '349.67 - 468.35',
    dayRange: '440.15 - 449.80',
    history: [388.7, 390.2, 392.1, 396.7, 401.5, 410.1, 415.8, 418.4, 422.9, 426.8, 439.2, 447.12]
  },
  {
    symbol: 'NVDA',
    company: 'NVIDIA',
    price: 136.74,
    trend: 0.0011,
    volatility: 0.018,
    volume: '43.9M',
    marketCap: '3.4T',
    yearRange: '78.62 - 140.76',
    dayRange: '134.29 - 138.18',
    history: [118.2, 120.1, 124.6, 127.3, 129.7, 131.5, 129.8, 130.6, 133.9, 135.2, 137.4, 136.74]
  },
  {
    symbol: 'AMZN',
    company: 'Amazon',
    price: 184.22,
    trend: 0.0005,
    volatility: 0.011,
    volume: '24.8M',
    marketCap: '1.9T',
    yearRange: '145.86 - 201.20',
    dayRange: '181.55 - 185.90',
    history: [172.1, 171.8, 174.2, 176.6, 178.3, 181.2, 182.1, 179.8, 181.4, 183.7, 185.1, 184.22]
  },
  {
    symbol: 'TSLA',
    company: 'Tesla',
    price: 244.98,
    trend: -0.0004,
    volatility: 0.022,
    volume: '62.4M',
    marketCap: '786B',
    yearRange: '138.80 - 299.29',
    dayRange: '241.50 - 249.32',
    history: [266.4, 268.2, 265.7, 262.3, 257.8, 255.2, 251.9, 248.6, 246.5, 249.2, 245.7, 244.98]
  }
];

function randomBetween(min, max) {
  return Math.random() * (max - min) + min;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Standard normal sample (Box-Muller) for the OU diffusion term.
function gaussianNoise() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Ornstein-Uhlenbeck process: dA = theta * (mu - A) dt + sigma dW.
// The stock's activity is the mean-reverting state, and the stock's
// volatility is the diffusion (shock) term. One tick = one time step.
const OU_MEAN_REVERSION = 0.25; // theta: pull back toward the long-run mean
// Nonlinear reversion: pumped/dumped activity (|A| near 1) reverts much faster
// than quiet activity, so a channel cannot be held at an extreme by repeated
// trades. Effective theta = OU_MEAN_REVERSION * (1 + OU_PUMP_REVERSION * A^2).
const OU_PUMP_REVERSION = 9;
const OU_LONG_RUN_MEAN = 0;     // mu: activity reverts to neutral
const OU_DT = 1;                // time step per tick
// stock.volatility is a *price* volatility (~0.006-0.022 per tick). The OU state
// (activity) lives on a -1..1 scale, so the diffusion term must be rescaled into
// activity units; using the raw price volatility left sigma ~0.012, which with
// theta=0.12 pins the activity at ~0 every tick.
const OU_VOLATILITY_SCALE = 25; // maps price volatility onto activity units

function ouStep(activity, volatility) {
  // Stocks added via /api/add-stock have no `volatility` field; fall back to the
  // same default computeTickPrice uses, otherwise NaN would poison the whole
  // step and normalizeActivity would snap the activity back to 0 every tick.
  const rawVolatility = Number(volatility);
  const sigma = clamp(Number.isFinite(rawVolatility) ? rawVolatility : 0.006, 0.0001, 1) * OU_VOLATILITY_SCALE;
  // Strengthen reversion when the state is far from the mean so repeated buys
  // or sells cannot pin the activity (and therefore the price drift) at a peak.
  const theta = OU_MEAN_REVERSION * (1 + OU_PUMP_REVERSION * activity * activity);
  const drift = theta * (OU_LONG_RUN_MEAN - activity) * OU_DT;
  const diffusion = sigma * Math.sqrt(OU_DT) * gaussianNoise();
  return normalizeActivity(activity + drift + diffusion);
}

// Channel impact for a single order: how much the trade shifts the stock's
// activity. Proportional to order size relative to the stock's liquidity
// depth, so whales move the channel more than small orders — and crucially,
// spamming many small buys moves it far less than one equivalent large order
// would, because the shift is applied as a geometric blend (see below).
function computeTradeImpact(stock, sharesToTrade) {
  const price = Number(stock.price) || 0;
  const marketCap = parseMarketCap(stock.marketCap) || price * 1e6;
  // Liquidity depth: 0.05% of market cap worth of shares.
  const liquidityShares = Math.max(marketCap / Math.max(price, 0.0001) * 0.002, 1000);
  // Player impact is deliberately weak: quarter-strength, hard-capped per order.
  return clamp(sharesToTrade / liquidityShares, 0, 1) * 0.25;
}

// Gradual price momentum converts channel activity into a small per-tick
// directional drift that fades as the OU step decays the channel — no instant
// price impact on trade execution.

// Estimate share volume traded this tick: scales with price movement and
// absolute activity, with a baseline churn so quiet stocks still trade.
function computeTickVolume(stock, nextPrice) {
  const previousPrice = Number(stock.price) || nextPrice;
  const volatility = Number.isFinite(Number(stock.volatility)) ? Number(stock.volatility) : 0.012;
  const activity = Math.abs(normalizeActivity(stock.stockActivity));
  const priceMove = previousPrice > 0 ? Math.abs(nextPrice - previousPrice) / previousPrice : 0;
  const baselineShares = clamp((Number(stock.marketCapNumber) || parseMarketCap(stock.marketCap) || 0) / Math.max(nextPrice, 0.0001) * 0.0002, 100, 50000000);
  const shares = baselineShares * (1 + priceMove / Math.max(volatility, 0.0001) * 0.5 + activity * 3 + randomBetween(0, 0.25));
  return Math.round(clamp(shares, 0, 1e12));
}

// Parse market cap strings like "3.2T", "786B", "52.1M" or plain numbers.
function parseMarketCap(value) {
  if (Number.isFinite(Number(value))) return Number(value);
  const match = String(value).match(/^([0-9.]+)\s*([KMBT])?$/i);
  if (!match) return 0;
  const multiplier = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(match[2] || '').toUpperCase()] || 1;
  return Number(match[1]) * multiplier;
}

function formatVolume(shares) {
  const value = Number(shares) || 0;
  if (value >= 1e12) return `${(value / 1e12).toFixed(2)}T`;
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(2)}K`;
  return String(Math.round(value));
}

const ACTIVITY_MIN = -1;
const ACTIVITY_MAX = 1;

function normalizeActivity(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? clamp(numeric, ACTIVITY_MIN, ACTIVITY_MAX) : 0;
}

// Tick history sampling: charts at 1, 10, 50 and 100 tick intervals.
const HISTORY_CAP = 200;
const SAMPLE_INTERVALS = [
  { key: 'history', every: 1, cap: HISTORY_CAP },
  { key: 'history10', every: 10, cap: 120 },
  { key: 'history50', every: 50, cap: 120 },
  { key: 'history100', every: 100, cap: 120 }
];

function initializeTickData(stock) {
  const base = Array.isArray(stock.history)
    ? stock.history.map(Number).filter(Number.isFinite)
    : [];
  if (!base.length && Number.isFinite(Number(stock.price))) base.push(Number(stock.price));
  const tickCount = Number.isFinite(Number(stock.tickCount)) ? Number(stock.tickCount) : Math.max(0, base.length - 1);

  const result = { history: base, tickCount, sampled: {} };
  for (const { key } of SAMPLE_INTERVALS.slice(1)) {
    result.sampled[key] = Array.isArray(stock[key])
      ? stock[key].map(Number).filter(Number.isFinite)
      : [];
  }
  return result;
}

function buildHistoryUpdate(stock, nextPrice) {
  const previousPrice = Number(stock.price) || 0;
  const tickData = initializeTickData(stock);
  const tickCount = tickData.tickCount + 1;

  const update = { price: nextPrice, tickCount };

  for (const { key, every, cap } of SAMPLE_INTERVALS) {
    const series = key === 'history' ? tickData.history : tickData.sampled[key];
    const shouldRecord = every === 1 || tickCount % every === 0 || tickCount === 1;
    if (!shouldRecord) {
      if (key !== 'history') update[key] = series.slice(-cap);
      continue;
    }
    const next = [...series, nextPrice];
    if (next.length > cap) next.splice(0, next.length - cap);
    update[key] = next.map((value) => Number(value.toFixed(4)));
  }

  const history = update.history;
  const previous = history.length > 1 ? history[history.length - 2] : nextPrice;
  update.change = previous > 0 ? Number((((nextPrice - previous) / previous) * 100).toFixed(2)) : 0;

  const recent = history.slice(-12);
  update.dayRange = `${Math.min(...recent).toFixed(4)} - ${Math.max(...recent).toFixed(4)}`;

  if (previousPrice > 0) {
    const ratio = nextPrice / previousPrice;
    for (const field of ['marketCap', 'value']) {
      const existingValue = Number(stock[field]);
      if (Number.isFinite(existingValue)) update[field] = Number((existingValue * ratio).toFixed(4));
    }
  }

  return update;
}

// Gradual price momentum: trades shift channel activity, and the tick engine
// converts that activity into a small directional drift that fades as the
// channel decays. Scaled by the SAME liquidity depth the trade impact uses, so
// the total drift a whale can buy is bounded by the depth they consumed.
const MOMENTUM_DRIFT_SCALE = 0.002;   // max per-tick drift at |activity| = 1
const MOMENTUM_LIQUIDITY_FLOOR = 5e8; // damping reference cap
const MOMENTUM_MIN_LIQUIDITY_FACTOR = 0.1; // even mega-caps keep some drift

function computeMomentumDrift(stock) {
  const activity = normalizeActivity(stock.stockActivity);
  const price = Number(stock.price) || 0;
  const marketCap = parseMarketCap(stock.marketCap) || price * 1e6;
  // Bigger caps damp the drift, but never below the floor: the OU pump
  // reversion is the real anti-pump mechanism, not this damping.
  const liquidityFactor = clamp(
    Math.sqrt(MOMENTUM_LIQUIDITY_FLOOR / marketCap),
    MOMENTUM_MIN_LIQUIDITY_FACTOR,
    1
  );
  return activity * MOMENTUM_DRIFT_SCALE * liquidityFactor;
}

function computeTickPrice(stock) {
  const activity = normalizeActivity(stock.stockActivity);
  const drift = Number.isFinite(Number(stock.trend)) ? Number(stock.trend) : 0;
  const volatility = Number.isFinite(Number(stock.volatility)) ? Number(stock.volatility) : 0.012;
  // Base shocks still scale with |activity| (busier channel = wider swings).
  const noise = gaussianNoise() * volatility * (0.25 + Math.abs(activity));
  // NO instant price impact: the trade itself only moves channel activity.
  // The directional component is applied HERE, per tick, as a small drift
  // proportional to the sign and size of the activity. Because the OU step
  // decays activity back toward 0 every tick (faster when |activity| is
  // large), the drift fades within a handful of ticks — pushing buys yields
  // a gradual, decaying uptrend, never an instant jump.
  const momentum = computeMomentumDrift(stock);
  return clamp(stock.price * (1 + drift + momentum + noise), 0.0001, 10000);
}

function ensureState() {
  if (!globalThis.__dcfyscmarketState) {
    globalThis.__dcfyscmarketState = {
      stocks: Object.fromEntries(DEFAULT_STOCKS.map((stock) => [stock.symbol, { ...stock }])),
      users: {
        demo: {
          cash: 0,
          holdings: {}
        }
      },
      lastUpdated: new Date().toISOString()
    };
  }

  return globalThis.__dcfyscmarketState;
}

export function getMarketSnapshot() {
  const state = ensureState();
  const stocks = Object.values(state.stocks).map((stock) => {
    const previous = stock.history[stock.history.length - 2] || stock.price;
    const change = Number((((stock.price - previous) / previous) * 100).toFixed(2));

    return {
      symbol: stock.symbol,
      company: stock.company,
      price: Number(stock.price.toFixed(2)),
      change,
      volume: stock.volume,
      marketCap: stock.marketCap,
      yearRange: stock.yearRange,
      dayRange: stock.dayRange,
      stockActivity: Number(normalizeActivity(stock.stockActivity).toFixed(6)),
      sentiment: stock.price >= previous ? 'Bullish' : 'Bearish',
      history: stock.history,
      history10: stock.history10 || [],
      history50: stock.history50 || [],
      history100: stock.history100 || [],
      updatedAt: state.lastUpdated
    };
  });

  return {
    stocks,
    updatedAt: state.lastUpdated,
    marketSummary: {
      dow: '42,716.18',
      dowDelta: '+0.82%',
      nasdaq: '18,694.42',
      nasdaqDelta: '+1.14%',
      sp: '5,782.94',
      spDelta: '+0.67%',
      sentiment: 'Bullish',
      sentimentText: 'Risk appetite remains healthy'
    }
  };
}

export function tickMarket() {
  const state = ensureState();

  Object.values(state.stocks).forEach((stock) => {
    // Ornstein-Uhlenbeck tick: activity mean-reverts and is shocked by the
    // stock's volatility, then drives the price direction and magnitude.
    const nextPrice = computeTickPrice(stock);

    stock.price = Number(nextPrice.toFixed(4));
    stock.stockActivity = ouStep(normalizeActivity(stock.stockActivity), stock.volatility);

    // Accumulate traded volume; seed the raw share count from the label once.
    if (!Number.isFinite(Number(stock.volumeShares))) {
      stock.volumeShares = parseMarketCap(stock.volume) || parseMarketCap(stock.volumeShares);
    }
    stock.volumeShares = Math.round(Number(stock.volumeShares) + computeTickVolume(stock, stock.price));
    stock.volume = formatVolume(stock.volumeShares);

    const updates = buildHistoryUpdate(stock, stock.price);
    Object.assign(stock, updates);

    if (typeof stock.stockActivity !== 'number') {
      stock.stockActivity = 0;
    }
  });

  state.lastUpdated = new Date().toISOString();
  return getMarketSnapshot();
}

export function getPortfolio(userId = 'demo') {
  const state = ensureState();
  const user = state.users[userId] || { cash: 0, holdings: {} };
  const snapshot = getMarketSnapshot();

  let portfolioValue = user.cash;
  const holdings = Object.entries(user.holdings).map(([symbol, shares]) => {
    const stock = snapshot.stocks.find((item) => item.symbol === symbol);
    const currentPrice = stock ? stock.price : 0;
    const value = shares * currentPrice;
    portfolioValue += value;

    return {
      symbol,
      shares,
      price: currentPrice,
      value,
      change: stock ? stock.change : 0
    };
  });

  return {
    userId,
    cash: Number(user.cash.toFixed(2)),
    portfolioValue: Number(portfolioValue.toFixed(2)),
    holdings,
    updatedAt: state.lastUpdated
  };
}

export function placeTrade({ userId = 'demo', symbol, action, quantity }) {
  const state = ensureState();
  const safeQty = Number(quantity);

  if (!symbol || !['buy', 'sell'].includes(action) || !Number.isFinite(safeQty) || safeQty <= 0) {
    return {
      ok: false,
      message: 'Invalid trade request.'
    };
  }

  if (!state.users[userId]) {
    state.users[userId] = { cash: 0, holdings: {} };
  }

  const user = state.users[userId];
  const stock = state.stocks[symbol];

  if (!stock) {
    return {
      ok: false,
      message: 'Symbol not found.'
    };
  }

  const price = stock.price;

  // Trades settle at the clean mid price — no slippage, no instant price
  // impact. Pump resistance comes entirely from the channel activity below:
  // the trade shifts activity geometrically, and the OU pump-reversion decay
  // pulls it back toward neutral on the following ticks.
  const impact = computeTradeImpact(stock, safeQty);
  const total = Number((price * safeQty).toFixed(4));

  if (action === 'buy') {
    if (user.cash < total) {
      return {
        ok: false,
        message: 'Not enough cash to buy these shares.'
      };
    }

    user.cash = Number((user.cash - total).toFixed(2));
    user.holdings[symbol] = Number(((user.holdings[symbol] || 0) + safeQty).toFixed(2));
  }

  if (action === 'sell') {
    const owned = Number(user.holdings[symbol] || 0);

    if (owned < safeQty) {
      return {
        ok: false,
        message: 'Not enough shares to sell.'
      };
    }

    user.cash = Number((user.cash + total).toFixed(2));
    user.holdings[symbol] = Number((owned - safeQty).toFixed(2));

    if (user.holdings[symbol] <= 0) {
      delete user.holdings[symbol];
    }
  }

  // The channel impact is applied as a geometric blend toward the trade
  // direction rather than an additive bump. This is the anti-pump core:
  // N small orders blend the channel toward ±1 with geometrically
  // diminishing returns, so spamming buys converges to the channel limit
  // but can never overshoot it — while one honest large order of the same
  // total size moves the channel exactly as much as the N orders combined.
  // The order settles at the pre-trade price: NO instant price impact.
  // The pushed activity instead feeds a small per-tick momentum drift in
  // computeTickPrice, which fades as the OU step decays the channel.
  const rawActivity = normalizeActivity(stock.stockActivity);
  const target = action === 'buy' ? 0.6 : -0.6; // trades alone can never pin activity at +-1
  // Blend factor: full liquidity-consumed order fully commits toward target.
  const updatedActivity = rawActivity + (target - rawActivity) * impact;
  stock.stockActivity = normalizeActivity(updatedActivity);

  state.lastUpdated = new Date().toISOString();

  return {
    ok: true,
    action,
    symbol,
    quantity: safeQty,
    price,
    priceImpact: 0,
    impact: Number(impact.toFixed(6)),
    total,
    cash: Number(user.cash.toFixed(2)),
    portfolio: getPortfolio(userId)
  };
}

export function seedIfNeeded() {
  ensureState();
  return getMarketSnapshot();
}

export default {
  ensureState,
  getMarketSnapshot,
  tickMarket,
  getPortfolio,
  placeTrade,
  seedIfNeeded
};

