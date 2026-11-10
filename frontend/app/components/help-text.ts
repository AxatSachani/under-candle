/**
 * Tooltip copy for the terminal: what each part shows and how it is read. One place, so the
 * tone stays consistent. Each entry is [title, body].
 */
export type Help = readonly [title: string, body: string];

export const HELP = {
  // ---- Header --------------------------------------------------------------------------
  symbol: ["Perpetual contract", "Binance USD-M perpetual swap. Every number on this screen comes from executed trades and the exchange order book; quantities are in the coin itself (BTC on BTCUSDT, ETH on ETHUSDT)."],
  change: ["Change", "Price change from the first to the last loaded bar."],
  footprint: ["Footprint", "Executed volume at every price inside each bar, split into aggressive sells (hitting the bid) and buys (lifting the ask). Read imbalances, stacked imbalances and the bar POC to see which side is in control at each level."],
  liquidity: ["Liquidity map", "Resting limit orders over time, with the traded price on top. Locate walls, see whether they hold, get absorbed or are pulled, and how price reacts when it reaches them."],
  interval: ["Bar interval", "Time per bar. Lower intervals for execution detail, higher intervals for structure and levels."],
  rows: ["Price rows", "Price aggregation per row. Wider rows condense the profile so imbalances and walls stand out; narrower rows show exact levels."],
  bars: ["Bars loaded", "Bars of history loaded into the chart."],
  replay: ["Replay", "Step through stored market data from any past moment at adjustable speed: chart, tape, book and signals exactly as they were."],
  live: ["Live stream", "Trades and order book stream in real time; the number is the delay from Binance to this screen. Click for feed health. If the connection drops it reconnects automatically and missed trades are recovered."],
  research: ["Research", "Signal statistics and backtests over the stored history."],

  // ---- Stats bar -----------------------------------------------------------------------
  highLow: ["High / low", "Range of the loaded bars."],
  currentBar: ["Current bar", "Volume, delta (aggressive buys minus sells) and trade count of the forming bar. A large delta with little price progress points to absorption."],
  loaded: ["Loaded bars", "Total volume and net delta across the loaded bars: who has been the aggressor over the visible window."],
  session: ["Session POC · VAH · VAL", "Point of control and 70% value area of today's (UTC) traded volume. The POC acts as a magnet in balance; acceptance outside VAH/VAL signals initiative activity."],
  lastPrint: ["Last print", "Most recent trade: aggressor side, price and size."],
  status: ["Data feed", "Real-time: chart data is current; the time is the last refresh (every 2 s). Delayed: refreshes are failing, retried automatically, and the last data stays on screen. Historical: replaying stored data."],

  // ---- Footprint cell modes ------------------------------------------------------------
  cluster: ["Bid × Ask", "Sell volume at the bid × buy volume at the ask per row. Bold numbers mark diagonal imbalances of 3:1 or more; three or more in a row form a stacked imbalance, often defended later as support or resistance."],
  hybrid: ["Profile", "Volume profile per bar with delta per row and the 70% value area shaded. Shows where each bar did most of its business and whether it was accepted or rejected."],

  // ---- Liquidity map controls ----------------------------------------------------------
  brightness: ["Brightness", "Upper cut-off of the colour scale. Higher brings more of the book to full colour; in Walls and Wall lines it lowers the minimum wall size."],
  filter: ["Filter", "Lower cut-off: hides resting size under the chosen share of full scale to remove noise."],
  swing: ["Swing length", "Bars on each side a swing high or low must exceed. More bars give fewer, more significant levels."],

  // ---- Layers --------------------------------------------------------------------------
  signals: ["Order-flow signals", "Exhaustion, trapped traders, liquidity sweeps and delta divergence, marked on the bar where they occur (above = bearish, below = bullish). Filter kinds in the Signals tab."],
  absorption: ["Absorption", "Bars where heavy aggressive volume failed to move price: passive orders absorbed it. Ring size is proportional to the absorbed volume. Absorbed levels often turn into support or resistance."],
  vwap: ["Session VWAP ±1σ / ±2σ", "Volume-weighted average price since 00:00 UTC with standard-deviation bands. The institutional fair-value reference: mean reversion inside the bands, trend when price holds outside them."],
  nakedPocs: ["Naked POCs", "Earlier sessions' points of control that price has not traded back through. Untested POCs tend to attract price."],
  priorSession: ["Prior day", "Yesterday's (the previous UTC session's) point of control (pPOC, gold) and value area high and low (pVAH, pVAL: the rows holding 70% of its volume around the POC), drawn across today. Price often reacts at them, and opening inside or outside yesterday's value says whether the market accepts it."],
  bigTrades: ["Big trades", "Aggressive orders (fills sharing a timestamp and side) of at least the chosen size. Liquidity map: bubbles at the average price. Footprint: the cell where the order traded is outlined, green for buyers, red for sellers. Shows where large participants hit the book."],
  book: ["Live book", "Current resting liquidity per row beside the price axis, updated twice a second."],
  profile: ["Session profile", "Volume at price since 00:00 UTC with POC and value area: where the session found acceptance."],

  // ---- Panes ---------------------------------------------------------------------------
  delta: ["Bar delta", "Aggressive buy minus sell volume per bar. Delta against the bar's direction warns of absorption or exhaustion."],
  volume: ["Volume", "Traded volume per bar, coloured by bar direction. Confirms breakouts and highlights climactic bars."],
  cvd: ["Session CVD", "Cumulative delta since 00:00 UTC. Divergence between CVD and price shows aggression that is not moving the market."],
  liq: ["Liquidations", "Positions closed by force, in dollars per candle: longs liquidated (forced sells) below the line, shorts liquidated (forced buys) above. Clusters mark where leverage was flushed out. Binance reports at most one liquidation per second, so these are a lower bound."],
  spot: ["Spot vs perp CVD", "Cumulative delta since 00:00 UTC on the perpetual (blue) and on Binance spot (pink), in the coin. Spot leading means real buying or selling; perp running ahead on its own means leverage, which often reverses. The gap is spot minus perp. Spot is recorded from when this feed started."],
  oi: ["Open interest change", "How much open interest (contracts outstanding, in the coin) rose or fell in each candle. Price up with rising open interest is new positions; with falling open interest it is shorts closing. The level is printed on the right."],
  liquidations: ["Liquidations", "Forced closes of leveraged positions, at their fill price: red diamonds are longs liquidated (the exchange sold), green ones shorts liquidated (it bought); size is the value. Binance reports at most one per market per second and keeps no history, so this is a lower bound and empty while the recorder was down."],
  pulledWalls: ["Pulled walls", "Large resting orders (at least 15× the typical row nearby and $1M; on BTC typically 30–50 BTC) that disappeared as price came toward them, without being traded: crossed blue squares were bids, amber ones asks; size is the value. Hover one for the evidence. Spoofing looks like this, but so does a trader changing their mind, so it is a reading, not a verdict. Only detected live, within the depth the recorded book keeps."],
  funding: ["Funding", "The perpetual's current funding rate (paid every 8 hours: positive means longs pay shorts) and the time to the next settlement. Basis is the mark price's premium over the spot index; open interest is the contracts outstanding."],
  depth: ["Book depth ±0.1%", "Resting bids and asks within 0.1% of price over time, with the imbalance. A thinning side shows where price can travel easily."],
  stats: ["Bar statistics", "Volume, delta, delta %, trades and signals per bar in a table under the chart. Values shrink to fit; hover a bar for exact numbers."],

  // ---- Sidebar -------------------------------------------------------------------------
  ladder: ["Depth ladder", "Resting bids and asks per row around the price, with session volume sold and bought at each level. Outlined rows are walls (at least 3× the average row)."],
  marketDepth: ["Market depth", "Cumulative resting size away from the mid price on both sides: the shape of the book right now."],
  tape: ["Time & sales", "Every executed trade with aggressor side. Large prints are highlighted, very large ones more strongly; fills of one order can be grouped. The meter shows the trade rate and who is aggressing; a size filter hides small orders."],
  signalsTab: ["Signals", "All order-flow signals in the loaded window. Click one to centre the chart on it; filter kinds here."],
  alertsTab: ["Alerts", "Price and signal alerts on this market. Right-click a price on the chart to create one."],

  // ---- Chart regions (canvas) ----------------------------------------------------------
  liveBook: ["Live book", "Current resting liquidity per row (bids blue, asks orange), updated twice a second."],
  sessionProfile: ["Session profile", "Volume at price since 00:00 UTC, split sells | buys, with POC and value area."],
  priceAxis: ["Price axis", "Drag vertically to zoom price. Double-click the chart to reset."],
  timeAxis: ["Time axis", "Drag horizontally to zoom time; the wheel zooms around the cursor."],
  statVolume: ["Volume", "Traded volume per bar. Shading scales with volume."],
  statDelta: ["Delta", "Aggressive buys minus sells per bar. Green = buyers, red = sellers; shading scales with size."],
  statDeltaPct: ["Delta %", "Delta as a share of the bar's volume: how one-sided the aggression was."],
  statTrades: ["Trades", "Number of trades in the bar. Many trades with little volume suggest retail flow; few trades with large volume, institutional."],
  statSignals: ["Signals", "Order-flow signals in the bar: A absorption, E exhaustion, T trapped traders, S sweep, D divergence."],
} as const satisfies Record<string, Help>;

/** What each signal kind detects, for the Signals tab filters. */
export const SIGNAL_HELP: Record<"absorption" | "exhaustion" | "trapped_traders" | "liquidity_sweep" | "delta_divergence", string> = {
  absorption: HELP.absorption[1],
  exhaustion: "Aggression fades at the bar's extreme: volume dries up at the high or low, so the move is running out of initiative.",
  trapped_traders: "Aggressive traders entered at an extreme and price reversed against them. Their exits can fuel the move away.",
  liquidity_sweep: "Price runs a prior high or low, takes the resting stops beyond it, and reverses back inside the range.",
  delta_divergence: "Price makes a new extreme without delta confirming it: the push lacks aggressive participation.",
};

/** Props for an element's tooltip. */
export const tip = ([title, body]: Help) => ({ "data-tip-title": title, "data-tip": body });
