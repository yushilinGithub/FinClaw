/**
 * Technical indicator computations.
 *
 * All functions accept arrays oldest-first and return the most recent value.
 * Pure functions — no side effects, no external dependencies.
 */

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Compute EMA series using standard multiplier k = 2/(period+1).
 * Seeded with SMA of the first `period` values.
 * Returns array same length as input; entries before index period-1 are null.
 */
function emaArray(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;

  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  out[period - 1] = seed / period;

  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + (out[i - 1] as number) * (1 - k);
  }
  return out;
}

function smaLast(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const slice = values.slice(values.length - period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// ── SMA ───────────────────────────────────────────────────────────────────────

/**
 * Simple Moving Average — most recent value.
 * @param closes - Closing prices, **oldest first**
 */
export function computeSMA(closes: number[], period: number): number | null {
  const v = smaLast(closes, period);
  return v !== null ? parseFloat(v.toFixed(4)) : null;
}

// ── EMA ───────────────────────────────────────────────────────────────────────

/**
 * Exponential Moving Average — most recent value.
 * @param closes - Closing prices, **oldest first**
 */
export function computeEMA(closes: number[], period: number): number | null {
  const arr = emaArray(closes, period);
  const v = arr[arr.length - 1];
  return v !== null ? parseFloat(v.toFixed(4)) : null;
}

// ── RSI ───────────────────────────────────────────────────────────────────────

/**
 * RSI using Wilder's smoothing (matches stockstats / TradingView default).
 * @param closes - Closing prices, **oldest first**
 * @param period - Lookback period (default 14)
 * @returns RSI 0–100, or null if fewer than period+1 bars
 */
export function computeRSI(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) return null;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return parseFloat((100 - 100 / (1 + rs)).toFixed(2));
}

// ── MACD ──────────────────────────────────────────────────────────────────────

export interface MACDResult {
  macd: number;   // EMA(fast) − EMA(slow)
  signal: number; // EMA(signalPeriod) of MACD line
  hist: number;   // MACD − Signal
}

/**
 * MACD with standard parameters (12, 26, 9).
 * @param closes - Closing prices, **oldest first**
 * @returns Most recent MACD/Signal/Histogram, or null if insufficient data
 */
export function computeMACD(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): MACDResult | null {
  if (closes.length < slow + signalPeriod - 1) return null;

  const ema12 = emaArray(closes, fast);
  const ema26 = emaArray(closes, slow);

  const macdLine: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    const e12 = ema12[i];
    const e26 = ema26[i];
    if (e12 !== null && e26 !== null) macdLine.push(e12 - e26);
  }

  if (macdLine.length < signalPeriod) return null;

  const signalArr = emaArray(macdLine, signalPeriod);
  const latestMacd = macdLine[macdLine.length - 1];
  const latestSignal = signalArr[signalArr.length - 1];
  if (latestSignal === null) return null;

  return {
    macd: parseFloat(latestMacd.toFixed(4)),
    signal: parseFloat(latestSignal.toFixed(4)),
    hist: parseFloat((latestMacd - latestSignal).toFixed(4)),
  };
}

// ── Bollinger Bands ───────────────────────────────────────────────────────────

export interface BollingerResult {
  middle: number; // SMA(20)
  upper: number;  // middle + 2 * std
  lower: number;  // middle − 2 * std
  bandwidth: number; // (upper - lower) / middle — normalised width
}

/**
 * Bollinger Bands (20, 2σ) — population std dev, matching stockstats default.
 * @param closes - Closing prices, **oldest first**
 */
export function computeBollinger(closes: number[], period = 20, stdMult = 2): BollingerResult | null {
  if (closes.length < period) return null;

  const slice = closes.slice(closes.length - period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period; // population std
  const std = Math.sqrt(variance);

  const upper = mean + stdMult * std;
  const lower = mean - stdMult * std;

  return {
    middle: parseFloat(mean.toFixed(4)),
    upper: parseFloat(upper.toFixed(4)),
    lower: parseFloat(lower.toFixed(4)),
    bandwidth: parseFloat(((upper - lower) / mean).toFixed(4)),
  };
}

// ── ATR ───────────────────────────────────────────────────────────────────────

/**
 * Average True Range using Wilder's smoothing (matches stockstats default).
 * @param highs  - High prices, **oldest first**
 * @param lows   - Low prices, **oldest first**
 * @param closes - Closing prices, **oldest first**
 * @param period - Lookback period (default 14)
 * @returns Most recent ATR value, or null if insufficient data
 */
export function computeATR(
  highs: number[],
  lows: number[],
  closes: number[],
  period = 14,
): number | null {
  const n = closes.length;
  if (n < period + 1 || highs.length !== n || lows.length !== n) return null;

  // True Range series (needs previous close, so starts at index 1)
  const tr: number[] = [];
  for (let i = 1; i < n; i++) {
    const hl = highs[i] - lows[i];
    const hc = Math.abs(highs[i] - closes[i - 1]);
    const lc = Math.abs(lows[i] - closes[i - 1]);
    tr.push(Math.max(hl, hc, lc));
  }

  if (tr.length < period) return null;

  // Seed with simple average of first `period` TR values
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;

  // Wilder's smoothing for the rest
  for (let i = period; i < tr.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
  }

  return parseFloat(atr.toFixed(4));
}

// ── Volume ratio ──────────────────────────────────────────────────────────────

/**
 * Current volume relative to 20-day average: (current / avg20) − 1.
 * Positive = above-average volume, negative = below-average.
 * @param volumes - Daily volumes, **oldest first**
 */
export function computeVolumeRatio(volumes: number[], period = 20): number | null {
  if (volumes.length < period + 1) return null;

  const recent = volumes.slice(volumes.length - period - 1, volumes.length - 1);
  const avg = recent.reduce((a, b) => a + b, 0) / period;
  if (avg === 0) return null;

  const current = volumes[volumes.length - 1];
  return parseFloat(((current / avg) - 1).toFixed(4));
}

// ── Convenience: compute all indicators at once ───────────────────────────────

export interface OHLCVArrays {
  closes: number[];  // oldest first
  highs: number[];
  lows: number[];
  volumes: number[];
}

export interface IndicatorSnapshot {
  sma_50?: number;
  sma_200?: number;
  ema_10?: number;
  rsi_14?: number;
  macd?: MACDResult;
  bollinger?: BollingerResult;
  atr_14?: number;
  volume_ratio_20?: number;
}

/**
 * Compute all indicators from OHLCV arrays in one call.
 * Any indicator that lacks sufficient data is omitted from the result.
 */
export function computeAllIndicators(data: OHLCVArrays): IndicatorSnapshot {
  const { closes, highs, lows, volumes } = data;
  const result: IndicatorSnapshot = {};

  const sma50 = computeSMA(closes, 50);
  if (sma50 !== null) result.sma_50 = sma50;

  const sma200 = computeSMA(closes, 200);
  if (sma200 !== null) result.sma_200 = sma200;

  const ema10 = computeEMA(closes, 10);
  if (ema10 !== null) result.ema_10 = ema10;

  const rsi = computeRSI(closes);
  if (rsi !== null) result.rsi_14 = rsi;

  const macd = computeMACD(closes);
  if (macd !== null) result.macd = macd;

  const boll = computeBollinger(closes);
  if (boll !== null) result.bollinger = boll;

  const atr = computeATR(highs, lows, closes);
  if (atr !== null) result.atr_14 = atr;

  const volRatio = computeVolumeRatio(volumes);
  if (volRatio !== null) result.volume_ratio_20 = volRatio;

  return result;
}
