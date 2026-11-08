/**
 * Copy shared by server pages (for structured data) and client components (for display), kept
 * in a plain module so both sides read the same text.
 */

export const FAQS = [
  { q: "What markets does it cover?", a: "Binance USD-M BTCUSDT perpetual today, from the exchange's public trade and order-book streams. More markets are planned for Pro." },
  { q: "Does it place trades or need my exchange keys?", a: "No. It is analytics only: it never asks for exchange API keys and never places orders." },
  { q: "Where does the data come from and how exact is it?", a: "Every executed trade is stored with exact 1e-8 arithmetic. Gaps are recovered by trade ID after a reconnect. The order book is kept from a snapshot plus the diff stream (1,000 levels a side) and recorded every two seconds." },
  { q: "Is the liquidity map an estimate?", a: "No. It shows resting limit orders that were actually in the book. We deliberately do not show estimated liquidation heatmaps, which are model guesses." },
  { q: "How are the signals detected?", a: "On closed bars, with explicit rules (for example, absorption needs a new 10-bar extreme, 2.5× row volume, 60% one-sided and a 40% rejection). Each signal stores the numbers that triggered it. You can backtest all of them in Research." },
  { q: "What does the beta cost?", a: "Nothing. Sign in with Google and use the full terminal. Pricing for Pro will be announced to the newsletter before it applies." },
];
