const CURRENCY_SYMBOLS = {
  usd: "$",
  eur: "€",
};

export function formatCurrency(amount, currency) {
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency.toUpperCase();
  return `${symbol}${amount.toFixed(2)}`;
}

export function formatDate(date) {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toISOString().slice(0, 10);
}

export function parseConfig(raw) {
  return JSON.parse(raw);
}
