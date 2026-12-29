/**
 * Customer wallet and Binance Pay, both kept by ipdokan.com (see
 * deploy/ipdokan-site/bot.routes.js). The bot never stores a balance and never
 * decides that money arrived: it asks the website, which owns the wallet
 * ledger and the read-only Binance key.
 */
const crypto = require("crypto");
const site = require("./siteOrders");
const WalletTopup = require("../models/WalletTopup");
const strings = require("../bot/config/strings");
const keyboards = require("../bot/keyboards");

/** Recharge methods and the currency each one is paid in (same as the website). */
const TOPUP_METHODS = {
  zinipay: { label: "💳 bKash / Nagad", currency: "BDT", presets: [100, 200, 500, 1000, 2000, 5000, 10000] },
  binance: { label: "🟡 Binance Pay", currency: "USD", presets: [2, 5, 10, 20, 40, 100] },
  cryptomus: { label: "🪙 Crypto (USDT)", currency: "USD", presets: [2, 5, 10, 20, 40, 100] },
};

const q = (telegramId) => `?telegramId=${encodeURIComponent(telegramId)}`;

/** Balance, limits, bonus, methods and last transactions. */
const getWallet = (telegramId) => site.call("get", `/wallet${q(telegramId)}`);

/** Charges the wallet for a website order. */
const payOrder = (siteOrderId, telegramId) => site.call("post", `/orders/${siteOrderId}/wallet`, { telegramId });

/** Starts Binance Pay for a website order. @returns {{ok, ref?, error?}} */
async function startBinanceOrder(siteOrderId, telegramId) {
  const r = await site.call("post", `/orders/${siteOrderId}/binance`, { telegramId });
  return r.ok ? { ok: true, ref: refFromUrl(r.data.url) } : r;
}

const binanceInfo = (ref, telegramId) => site.call("get", `/binance/${encodeURIComponent(ref)}${q(telegramId)}`);
const confirmBinance = (ref, telegramId, transactionId) =>
  site.call("post", `/binance/${encodeURIComponent(ref)}/confirm`, { telegramId, transactionId });

function refFromUrl(link) {
  try {
    return new URL(link).searchParams.get("ref") || "";
  } catch {
    return "";
  }
}

/** Signature for the bot's own Binance recharge page. */
function refToken(ref) {
  const secret = process.env.JWT_SECRET || process.env.BOT_TOKEN || "ipdokan-bot";
  return crypto.createHmac("sha256", secret).update(`topup:${ref}`).digest("hex").slice(0, 20);
}

function binanceTopupLink(ref) {
  const base = (process.env.APP_BASE_URL || "http://localhost:5001").replace(/\/$/, "");
  return `${base}/wallet/binance/${encodeURIComponent(ref)}?t=${refToken(ref)}`;
}

/**
 * Starts a recharge and remembers it, so the customer is messaged when it is paid.
 * @returns {Promise<{ok: boolean, url?: string, error?: string}>}
 */
async function startTopup({ from, method, amount }) {
  const { currency } = TOPUP_METHODS[method];
  const r = await site.call("post", "/wallet/topups", {
    telegramId: from.id,
    name: from.first_name || from.username || "",
    currency,
    amount,
    method,
  });
  if (!r.ok) return r;
  const binanceRef = method === "binance" ? refFromUrl(r.data.url) : "";
  await WalletTopup.create({ topupId: r.data.topupId, telegramId: from.id, method, currency, amount, binanceRef });
  return { ok: true, url: binanceRef ? binanceTopupLink(binanceRef) : r.data.url };
}

/**
 * Asks the website whether a recharge is paid and messages the customer once
 * when it is (or when it failed). Safe to call repeatedly.
 * @returns {Promise<"pending"|"completed"|"failed">}
 */
async function settleTopup(topup, telegram) {
  if (topup.status !== "pending") return topup.status;
  const r = await site.call("post", `/wallet/topups/${topup.topupId}/confirm`, { telegramId: topup.telegramId });
  const status = r.data?.transaction?.status;
  if (!r.ok || !["completed", "failed"].includes(status)) return "pending";

  // Claimed atomically: webhook page, poll and button can race, the message is sent once
  const claimed = await WalletTopup.findOneAndUpdate({ _id: topup._id, status: "pending" }, { $set: { status } });
  if (claimed) {
    const text =
      status === "completed"
        ? strings.walletRecharged(r.data.transaction, r.data.balanceUsd)
        : strings.walletRechargeFailed(r.data.transaction);
    await telegram
      .sendMessage(topup.telegramId, text, { parse_mode: "HTML", ...keyboards.walletDoneKeyboard() })
      .catch((err) => console.error(`[Wallet] Message to ${topup.telegramId} failed:`, err.message));
    console.log(`👛 [Wallet] Recharge ${topup.topupId} ${status} for ${topup.telegramId}`);
  }
  return status;
}

module.exports = {
  TOPUP_METHODS,
  getWallet,
  payOrder,
  startBinanceOrder,
  binanceInfo,
  confirmBinance,
  binanceTopupLink,
  refToken,
  startTopup,
  settleTopup,
};
