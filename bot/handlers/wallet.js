/**
 * 👛 Wallet: balance, recharge (bKash/Nagad, Binance Pay, crypto) and paying an
 * order from the balance. The wallet itself is ipdokan.com's (services/wallet.js).
 */
const Order = require("../../models/Order");
const strings = require("../config/strings");
const keyboards = require("../keyboards");
const wallet = require("../../services/wallet");
const site = require("../../services/siteOrders");
const { payLink, OrderError } = require("../../services/orderService");

const INPUT_TTL_MS = 15 * 60 * 1000;
// telegramId -> { method, until } while the customer types their own amount
const waitingForAmount = new Map();
const clearWalletInput = (telegramId) => waitingForAmount.delete(telegramId);

const HTML = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

/** Edits the tapped message, or sends a new one when it can't be edited. */
async function show(ctx, text, keyboard) {
  const extra = { ...HTML, ...keyboard };
  if (!ctx.callbackQuery) return ctx.reply(text, extra);
  try {
    return await ctx.editMessageText(text, extra);
  } catch (err) {
    if (/message is not modified/i.test(err.message)) return undefined;
    return ctx.reply(text, extra);
  }
}

/** Methods the website offers for recharging right now. */
function topupMethods(data) {
  const enabled = [...(data.methods?.BDT || []), ...(data.methods?.USD || [])];
  return Object.entries(wallet.TOPUP_METHODS)
    .filter(([id]) => enabled.includes(id))
    .map(([id, m]) => ({ id, ...m }));
}

async function showWallet(ctx) {
  clearWalletInput(ctx.from.id);
  const r = site.isConfigured() ? await wallet.getWallet(ctx.from.id) : { ok: false, error: "not configured" };
  if (!r.ok) {
    console.error("[Wallet] load:", r.status, r.error);
    return show(ctx, strings.loadError("your wallet"), keyboards.retryKeyboard("wallet_open"));
  }
  return show(ctx, strings.walletHome(r.data), keyboards.walletKeyboard(topupMethods(r.data).length > 0));
}

async function showAmounts(ctx, method) {
  clearWalletInput(ctx.from.id);
  const r = await wallet.getWallet(ctx.from.id);
  const m = r.ok ? topupMethods(r.data).find((x) => x.id === method) : null;
  if (!m) return show(ctx, strings.walletMethodUnavailable, keyboards.retryKeyboard("wallet_recharge"));
  const min = r.data.minTopup[m.currency];
  const max = r.data.maxTopup[m.currency];
  const bonusFrom = r.data.bonus?.percent > 0 ? r.data.bonus.threshold[m.currency] : Infinity;
  const amounts = m.presets.filter((a) => a >= min && a <= max);
  return show(
    ctx,
    strings.walletChooseAmount(m.label, m.currency, r.data),
    keyboards.walletAmountsKeyboard(method, m.currency, amounts, bonusFrom),
  );
}

async function startRecharge(ctx, method, amount) {
  const m = wallet.TOPUP_METHODS[method];
  const r = await wallet.startTopup({ from: ctx.from, method, amount });
  if (!r.ok) {
    console.error(`[Wallet] recharge ${method} ${amount}:`, r.status, r.error);
    // 4xx messages are written for the customer ("The minimum recharge is …")
    const reason = r.status >= 400 && r.status < 500 && r.data?.error ? r.data.error : "Please try again in a moment.";
    return show(ctx, strings.walletStartError(reason), keyboards.retryKeyboard(`wallet_m_${method}`));
  }
  return show(ctx, strings.walletPay(m.label, amount, m.currency, method), keyboards.walletPayKeyboard(r.url, amount, m.currency, method));
}

function registerWalletHandlers(bot) {
  bot.hears(strings.walletButton, showWallet);
  bot.command("wallet", showWallet);
  bot.action("wallet_open", async (ctx) => {
    await ctx.answerCbQuery();
    return showWallet(ctx);
  });

  bot.action("wallet_recharge", async (ctx) => {
    await ctx.answerCbQuery();
    clearWalletInput(ctx.from.id);
    const r = await wallet.getWallet(ctx.from.id);
    if (!r.ok) return show(ctx, strings.loadError("the recharge methods"), keyboards.retryKeyboard("wallet_recharge"));
    return show(ctx, strings.walletChooseMethod(r.data), keyboards.walletMethodsKeyboard(topupMethods(r.data)));
  });

  bot.action(/^wallet_m_(zinipay|binance|cryptomus)$/, async (ctx) => {
    await ctx.answerCbQuery();
    return showAmounts(ctx, ctx.match[1]);
  });

  bot.action(/^wallet_a_(zinipay|binance|cryptomus)_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery("Preparing your payment...");
    clearWalletInput(ctx.from.id);
    return startRecharge(ctx, ctx.match[1], Number(ctx.match[2]));
  });

  // "Other amount": the next number they type is the amount
  bot.action(/^wallet_c_(zinipay|binance|cryptomus)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const method = ctx.match[1];
    require("./tickets").clearTicketInput(ctx.from.id);
    waitingForAmount.set(ctx.from.id, { method, until: Date.now() + INPUT_TTL_MS });
    return show(ctx, strings.walletTypeAmount(wallet.TOPUP_METHODS[method].currency), keyboards.navKeyboard(`wallet_m_${method}`));
  });

  // Pay an order from the wallet: wpay_<orderId>
  bot.action(/^wpay_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery("Paying from your wallet...");
    const order = await Order.findOne({ orderId: ctx.match[1], telegramId: ctx.from.id });
    if (!order) return show(ctx, "😕 <b>This order could not be found.</b>", keyboards.navKeyboard());
    try {
      // Loaded here: the webhook module itself needs the bot
      const result = await require("../../server/routes/webhook").payOrderFromWallet(order);
      if (result.status === "INSUFFICIENT") {
        return show(ctx, strings.walletInsufficient(order, result.error), keyboards.walletInsufficientKeyboard(order.orderId, payLink(order.orderId)));
      }
      if (result.status === "REFUNDED") return undefined; // that message is sent by the refund itself
      if (result.status === "FAILED") throw new OrderError("gateway", result.error);
      return await show(ctx, strings.walletOrderPaid(order, result.status), keyboards.walletDoneKeyboard());
    } catch (err) {
      // A second tap while the first one pays (or after it paid): the first tap's message stays
      const now = err instanceof OrderError ? await Order.findById(order._id) : null;
      if (now?.paymentGateway === "wallet" && now.status !== "cancelled") return undefined;
      if (!(err instanceof OrderError)) console.error("[Wallet pay]", err.message);
      const reason = err instanceof OrderError ? err.message : "Please try again in a moment.";
      return show(ctx, strings.walletPayError(reason), keyboards.checkoutRetryKeyboard(order.orderId, payLink(order.orderId)));
    }
  });
}

/** Catches the typed amount. Register before the ticket text handler. */
function registerWalletTextHandler(bot) {
  bot.on("text", async (ctx, next) => {
    const state = waitingForAmount.get(ctx.from.id);
    const text = ctx.message.text.trim();
    if (!state || text.startsWith("/")) return next();
    if (state.until < Date.now()) {
      clearWalletInput(ctx.from.id);
      return next();
    }
    const { currency } = wallet.TOPUP_METHODS[state.method];
    const amount = parseAmount(text, currency);
    if (amount == null) {
      return ctx.reply(strings.walletAmountInvalid(currency), { ...HTML, ...keyboards.navKeyboard(`wallet_m_${state.method}`) });
    }
    clearWalletInput(ctx.from.id);
    return startRecharge(ctx, state.method, amount);
  });
}

/** "1,500", "৳ 1500", "$12.50" -> number; null when it isn't a plain amount. */
function parseAmount(text, currency) {
  const s = text.replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d)).replace(/[\s,$৳]|bdt|usdt?|tk|taka/gi, "");
  if (!(currency === "BDT" ? /^\d{1,7}$/ : /^\d{1,7}(\.\d{1,2})?$/).test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

module.exports = { registerWalletHandlers, registerWalletTextHandler, clearWalletInput, parseAmount };
