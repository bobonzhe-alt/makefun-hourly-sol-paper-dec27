// Aggressive hourly paper-trading bot for the bars-replay/v1 protocol.
// Idea: start diversified immediately (the final window is only 72 bars),
// then concentrate into the few assets whose price sits cheap versus a
// medium-term typical-price anchor while their slower trend is not broken.
// Position sizes are volatility-scaled, gross exposure follows the broad
// market trend / volatility / equity drawdown, and a no-trade band keeps
// turnover (and therefore fees + slippage + impact) in check.
// Deterministic: no network, no clock, no randomness, no file or env reads.

type Sym = {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[];
  emaFast: number;
  emaAnchor: number;
  emaSlow: number;
  atrPct: number;
  lastClose: number;
  lastSeq: number;
  depthUsd: number; // effective constant-product depth in USDC
  rangePct: number;
  peak: number;
  lastTradeSeq: number;
  scoreEma: number;
  prevTarget: number;
};

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

let symbols: Sym[] = [];
let bySymbol = new Map<string, Sym>();
let quoteScale = 6;
let warmup = 0;
let maxWeight = 0.242;
let maxOrders = 16;
let minNotionalUsd = 1;
let peakEquity = 0;
let ordersSent = 0;
let orderCounter = 0;

function onHello(msg: any): void {
  quoteScale = Number(msg?.capital?.quote_scale ?? 6);
  warmup = Number(msg?.warmup_bars ?? 0) || 0;
  const capBps = Number(msg?.caps?.max_weight_bps ?? 2500);
  maxWeight = Math.min(0.242, Math.max(0.05, capBps / 10000 - 0.008));
  maxOrders = Math.max(1, Math.min(16, Number(msg?.caps?.max_orders_per_bar ?? 16) || 16));
  minNotionalUsd = Math.max(0, Number(msg?.fees?.min_notional_quote_units ?? 1000000) / 10 ** quoteScale);
  symbols = [];
  bySymbol = new Map();
  for (const s of msg?.symbols ?? []) {
    const sym: Sym = {
      symbol: String(s.symbol),
      priceScale: Number(s.price_scale ?? 0),
      qtyScale: Number(s.qty_scale ?? 0),
      closes: [],
      emaFast: 0,
      emaAnchor: 0,
      emaSlow: 0,
      atrPct: 0,
      lastClose: 0,
      lastSeq: -1,
      depthUsd: 0,
      rangePct: 0.01,
      peak: 0,
      lastTradeSeq: -99,
      scoreEma: 0,
      prevTarget: -1,
    };
    symbols.push(sym);
    bySymbol.set(sym.symbol, sym);
  }
}

function updateBar(sym: Sym, bar: any, seq: number): void {
  const scale = 10 ** sym.priceScale;
  const c = Number(bar?.c) / scale;
  const h = Number(bar?.h) / scale;
  const l = Number(bar?.l) / scale;
  if (!Number.isFinite(c) || c <= 0) return;
  const typical =
    Number.isFinite(h) && Number.isFinite(l) && h > 0 && l > 0
      ? (h + l + c) / 3
      : c;
  sym.closes.push(c);
  if (sym.closes.length > 96) sym.closes.shift();
  const n = sym.closes.length;
  // Early on, let the EMAs behave like plain averages so a cold start with
  // no warmup still forms usable anchors within a handful of bars.
  const aFast = Math.max(2 / 9, 1 / n);
  const aAnchor = Math.max(2 / 17, 1 / n);
  const aSlow = Math.max(2 / 37, 1 / n);
  if (n === 1) {
    sym.emaFast = typical;
    sym.emaAnchor = typical;
    sym.emaSlow = typical;
  } else {
    sym.emaFast += aFast * (typical - sym.emaFast);
    sym.emaAnchor += aAnchor * (typical - sym.emaAnchor);
    sym.emaSlow += aSlow * (typical - sym.emaSlow);
  }
  if (Number.isFinite(h) && Number.isFinite(l) && h >= l) {
    sym.rangePct = (h - l) / c;
    sym.atrPct = sym.atrPct === 0 ? sym.rangePct : sym.atrPct + 0.12 * (sym.rangePct - sym.atrPct);
  }
  // Effective depth: impact of spending `a` is roughly a * sum(1 / D_i).
  const depths: number[] = Array.isArray(bar?.c_depth) ? bar.c_depth : [];
  let inv = 0;
  for (const d of depths) {
    const usd = Number(d) / 10 ** quoteScale;
    if (Number.isFinite(usd) && usd > 0) inv += 1 / usd;
  }
  if (inv > 0) sym.depthUsd = 1 / inv;
  sym.lastClose = c;
  sym.lastSeq = seq;
}

function volOf(sym: Sym): number {
  const cs = sym.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, cs.length - 24); i < cs.length; i++) {
    if (cs[i] > 0 && cs[i - 1] > 0) rets.push(Math.log(cs[i] / cs[i - 1]));
  }
  let v = 0.008;
  if (rets.length >= 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    v = Math.sqrt(varr);
  }
  // The intrabar range is a second, faster volatility witness.
  v = Math.max(v, sym.atrPct * 0.42);
  return clamp(v, 0.0025, 0.05);
}

function retOver(sym: Sym, bars: number): number | null {
  const cs = sym.closes;
  if (cs.length <= bars) return null;
  const old = cs[cs.length - 1 - bars];
  if (!(old > 0) || !(sym.lastClose > 0)) return null;
  return Math.log(sym.lastClose / old);
}

type Scored = {
  sym: Sym;
  score: number;
  vol: number;
  trendSlow: number;
  trendFast: number;
  dev: number;
  curWeight: number;
  curUsd: number;
  qtyUnits: bigint;
  unreal: number;
  stale: boolean;
};

function decide(msg: any): any[] {
  const seq = Number(msg?.seq ?? 0);
  const bars: any[] = Array.isArray(msg?.bars) ? msg.bars : [];
  for (const bar of bars) {
    const sym = bySymbol.get(String(bar?.symbol));
    if (sym) updateBar(sym, bar, seq);
  }
  if (seq < warmup) return [];

  const account = msg?.account ?? {};
  const cashUsd = Number(account.cash_quote_units ?? 0) / 10 ** quoteScale;
  let equityUsd = Number(account.equity_quote_units ?? 0) / 10 ** quoteScale;
  const posBySymbol = new Map<string, any>();
  for (const p of account.positions ?? []) posBySymbol.set(String(p.symbol), p);
  if (!(equityUsd > 0)) equityUsd = cashUsd;
  if (!(equityUsd > 0)) return [];
  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

  const scored: Scored[] = [];
  for (const sym of symbols) {
    const pos = posBySymbol.get(sym.symbol);
    let qtyUnits = 0n;
    let curUsd = 0;
    let unreal = 0;
    if (pos) {
      try { qtyUnits = BigInt(String(pos.qty ?? "0")); } catch { qtyUnits = 0n; }
      const qtyReal = Number(qtyUnits) / 10 ** sym.qtyScale;
      curUsd = qtyReal * sym.lastClose;
      const costUsd = Number(pos.cost_quote_units ?? 0) / 10 ** quoteScale;
      if (costUsd > 0 && curUsd > 0) unreal = curUsd / costUsd - 1;
    }
    if (curUsd > 1 && sym.lastClose > 0) {
      sym.peak = Math.max(sym.peak, sym.lastClose);
    } else if (curUsd <= 1) {
      sym.peak = 0;
    }
    const vol = volOf(sym);
    const dev = sym.emaAnchor > 0 && sym.lastClose > 0
      ? Math.log(sym.lastClose / sym.emaAnchor)
      : 0;
    const zDev = clamp(dev / (vol * 2.8), -3, 3);
    const r6 = retOver(sym, 6);
    const r18 = retOver(sym, 18);
    const trendSlowRaw = r18 ?? (r6 !== null ? r6 * 1.6 : 0);
    const trendSlow = clamp(trendSlowRaw / (vol * Math.sqrt(18)), -2, 2);
    const emaTrend = sym.emaSlow > 0 && sym.emaFast > 0
      ? clamp(Math.log(sym.emaFast / sym.emaSlow) / (vol * 3), -2, 2)
      : 0;
    // Mean-reversion buys dips, but the slow trend must dominate: a plain
    // dip-buyer fights every strong move for 72 bars. The score is also
    // smoothed, because hourly score noise otherwise churns the book and
    // fees/impact eat more than the signal earns.
    let rawScore = -0.42 * zDev + 0.68 * trendSlow +
      clamp(trendSlowRaw * 6, -0.6, 0.6) + 0.34 * emaTrend;
    if (sym.closes.length < 3) rawScore = 0;
    sym.scoreEma = sym.closes.length <= 3
      ? rawScore
      : sym.scoreEma + 0.2 * (rawScore - sym.scoreEma);
    const score = sym.scoreEma;
    scored.push({
      sym, score, vol, trendSlow: trendSlowRaw, trendFast: r6 ?? 0, dev,
      curWeight: curUsd / equityUsd, curUsd, qtyUnits, unreal,
      stale: sym.lastSeq < seq - 1 || sym.lastClose <= 0,
    });
  }

  const live = scored.filter((s) => !s.stale);
  if (!live.length) return [];
  const maxHist = Math.max(...live.map((s) => s.sym.closes.length));

  // --- Gross exposure from the broad market -------------------------------
  const mktTrend = median(live.map((s) => s.trendSlow)) +
    0.5 * median(live.map((s) => s.trendFast));
  const mktVol = median(live.map((s) => s.vol));
  const breadth = live.filter((s) => s.sym.emaFast >= s.sym.emaSlow).length / live.length;
  let gross = 0.99;
  // Cash is the only hedge available (no shorts), so a clearly negative
  // broad trend must cut exposure hard; that is also how a down final
  // window is beaten versus buy-and-hold.
  if (mktTrend < 0) gross = Math.max(0.26, gross + mktTrend * 11);
  if (breadth < 0.3) gross = Math.min(gross, 0.62);
  else if (breadth < 0.45) gross = Math.min(gross, 0.82);
  if (mktVol > 0.025) gross *= clamp(1 - (mktVol - 0.025) * 9, 0.6, 1);
  // Equity drawdown guard: de-risk well before the 25% guardrail.
  if (drawdown > 0.18) gross *= 0.3;
  else if (drawdown > 0.13) gross *= 0.5;
  else if (drawdown > 0.08) gross *= 0.72;
  gross = clamp(gross, 0.12, 0.99);

  // --- Target weights ------------------------------------------------------
  // Cold start: hold everything briefly, then concentrate as the signal
  // forms. With warmup history we can concentrate from the first order.
  const k = maxHist <= 6 ? live.length : Math.min(5, live.length);
  // Incumbency bonus: swapping a holding must be clearly worth the
  // round-trip cost, not just a coin-flip score difference.
  const ranked = [...live].sort((a, b) => {
    const adj = (s: Scored) => s.score + (s.curWeight > 0.03 ? 0.16 : 0);
    return adj(b) - adj(a) || (a.sym.symbol < b.sym.symbol ? -1 : 1);
  });
  const picked = ranked.slice(0, k);
  const target = new Map<string, number>();

  if (maxHist <= 1) {
    // No signal yet: near-equal, tilted a little toward deeper pools and
    // calmer first bars.
    let tot = 0;
    const raw = picked.map((s) => {
      const liq = s.sym.depthUsd > 0 ? clamp(Math.sqrt(s.sym.depthUsd / 1e6), 0.7, 1.4) : 1;
      const calm = clamp(0.012 / Math.max(0.004, s.sym.rangePct), 0.75, 1.25);
      const w = liq * calm;
      tot += w;
      return w;
    });
    picked.forEach((s, i) => target.set(s.sym.symbol, (gross * raw[i]) / tot));
  } else {
    const best = picked[0].score;
    let tot = 0;
    const raw = picked.map((s) => {
      // Volatility tilt flips with the regime: in a rising market the
      // high-beta names are how buy-and-hold is beaten, so lean into
      // them; in a falling market lean defensive instead.
      const volTilt = mktTrend > 0
        ? clamp(Math.pow(s.vol / 0.01, 0.35), 0.65, 1.6)
        : clamp(Math.pow(0.01 / s.vol, 0.35), 0.6, 1.5);
      const w = Math.exp((s.score - best) / 0.85) * volTilt;
      tot += w;
      return w;
    });
    picked.forEach((s, i) => target.set(s.sym.symbol, (gross * raw[i]) / tot));
    // Cap each name, redistribute the excess, drop dust targets.
    for (let iter = 0; iter < 4; iter++) {
      let excess = 0;
      let room = 0;
      for (const s of picked) {
        const w = target.get(s.sym.symbol) ?? 0;
        if (w > maxWeight) { excess += w - maxWeight; target.set(s.sym.symbol, maxWeight); }
        else room += maxWeight - w;
      }
      if (excess <= 1e-9 || room <= 1e-9) break;
      for (const s of picked) {
        const w = target.get(s.sym.symbol) ?? 0;
        if (w < maxWeight) target.set(s.sym.symbol, w + (excess * (maxWeight - w)) / room);
      }
    }
    for (const s of picked) {
      if ((target.get(s.sym.symbol) ?? 0) < 0.045) target.set(s.sym.symbol, 0);
    }
  }

  // Smooth targets across bars: the desired book moves slowly even when
  // one hourly bar is noisy. First sight of a symbol takes its target as-is.
  if (maxHist > 1) {
    for (const s of scored) {
      const want = target.get(s.sym.symbol) ?? 0;
      const prev = s.sym.prevTarget;
      target.set(s.sym.symbol, prev < 0 ? want : 0.7 * prev + 0.3 * want);
    }
  }
  for (const s of scored) s.sym.prevTarget = target.get(s.sym.symbol) ?? 0;

  // Per-position stops / profit protection, volatility-scaled.
  for (const s of scored) {
    if (s.curUsd <= 1) continue;
    let w = target.get(s.sym.symbol) ?? 0;
    const stop1 = Math.max(0.06, 4 * s.vol);
    const stop2 = Math.max(0.10, 6.5 * s.vol);
    const dipInUptrend = s.dev < -0.02 && s.trendSlow > 0.01;
    if (s.unreal < -stop2 && !dipInUptrend) w = 0;
    else if (s.unreal < -stop1 && s.trendSlow < 0) w *= 0.35;
    if (s.sym.peak > 0 && s.unreal > 0.01) {
      const offPeak = 1 - s.sym.lastClose / s.sym.peak;
      if (offPeak > Math.max(0.085, 5.5 * s.vol)) w *= 0.5;
    }
    target.set(s.sym.symbol, w);
  }

  // --- Turn targets into orders -------------------------------------------
  // Sell proceeds do not fund buys in the same reply, so buys are sized
  // strictly from cash on hand; rotations complete over two bars.
  let band = 0.05;
  if (seq >= 24 && ordersSent < 12) band = 0.018; // keep the trade count healthy
  const curGross = scored.reduce((a, s) => a + s.curWeight, 0);
  const deRisking = gross < curGross - 0.08;
  // Normal rotation only every fourth bar; exits and hard de-risking may
  // still act on any bar. This was the single biggest cost saver in tests.
  const rotationBar = maxHist <= 1 || seq % 4 === 0 || deRisking ||
    gross > curGross + 0.12;

  type Intent = { s: Scored; delta: number };
  const sells: Intent[] = [];
  const buys: Intent[] = [];
  for (const s of scored) {
    if (s.stale) continue;
    const want = target.get(s.sym.symbol) ?? 0;
    const delta = want - s.curWeight;
    const cooled = seq - s.sym.lastTradeSeq < 8;
    const relBand = Math.max(band, 0.22 * Math.max(want, s.curWeight));
    if (delta < -relBand || (want < 0.01 && s.curWeight > 0.02)) {
      if (cooled && want >= 0.01 && delta > -0.09) continue;
      if (!rotationBar && want >= 0.01) continue;
      sells.push({ s, delta });
    } else if (delta > relBand) {
      if (!rotationBar) continue;
      if (cooled && delta < 0.09 && maxHist > 1) continue;
      if (deRisking && s.score < 0.4) continue;
      buys.push({ s, delta });
    }
  }
  sells.sort((a, b) => a.delta - b.delta);
  buys.sort((a, b) => b.delta * (1 + Math.max(0, b.s.score)) - a.delta * (1 + Math.max(0, a.s.score)));

  const orders: any[] = [];
  const minTradeUsd = Math.max(minNotionalUsd * 5, equityUsd * 0.003);
  let turnover = 0;
  const turnoverCap = maxHist <= 1 ? 1.05 : 0.16;

  for (const { s, delta } of sells) {
    if (orders.length >= maxOrders || turnover > turnoverCap) break;
    const want = target.get(s.sym.symbol) ?? 0;
    let sellUsd = want < 0.015 ? s.curUsd : Math.min(s.curUsd, -delta * equityUsd);
    // Leave no dust behind on a near-full exit.
    if (s.curUsd - sellUsd < Math.max(30, equityUsd * 0.004)) sellUsd = s.curUsd;
    if (sellUsd < minTradeUsd && sellUsd < s.curUsd) continue;
    if (s.qtyUnits <= 0n) continue;
    let qty: bigint;
    if (sellUsd >= s.curUsd * 0.999) qty = s.qtyUnits;
    else qty = (s.qtyUnits * BigInt(Math.floor((sellUsd / s.curUsd) * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({
      side: "sell",
      client_id: `s${seq}-${orderCounter++}`,
      symbol: s.sym.symbol,
      qty: qty.toString(),
      max_slippage_bps: 400,
    });
    s.sym.lastTradeSeq = seq;
    turnover += sellUsd / equityUsd;
    ordersSent++;
  }

  let cashLeft = cashUsd * 0.995;
  for (const { s, delta } of buys) {
    if (orders.length >= maxOrders || turnover > turnoverCap) break;
    let buyUsd = delta * equityUsd;
    // Respect the per-asset weight cap with a little headroom for the
    // next bar's open gap, and keep estimated impact under ~35 bps.
    buyUsd = Math.min(buyUsd, Math.max(0, (maxWeight + 0.004 - s.curWeight) * equityUsd));
    if (s.sym.depthUsd > 0) buyUsd = Math.min(buyUsd, s.sym.depthUsd * 0.0035);
    buyUsd = Math.min(buyUsd, cashLeft);
    if (buyUsd < Math.max(minTradeUsd, minNotionalUsd)) continue;
    const units = BigInt(Math.floor(buyUsd * 10 ** quoteScale));
    if (units <= 0n) continue;
    orders.push({
      side: "buy",
      client_id: `b${seq}-${orderCounter++}`,
      symbol: s.sym.symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: 400,
    });
    s.sym.lastTradeSeq = seq;
    cashLeft -= buyUsd;
    turnover += buyUsd / equityUsd;
    ordersSent++;
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.type === "hello") {
      onHello(msg);
    } else if (msg?.type === "batch") {
      let orders: any[] = [];
      try { orders = decide(msg); } catch { orders = []; }
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    }
    // "done" needs no reply; positions are flattened by the harness.
  }
});
