const mongoose = require("mongoose");

/**
 * A wallet recharge started from Telegram. The money itself lives in
 * ipdokan.com's wallet; this only remembers whom to message when it arrives.
 */
const walletTopupSchema = new mongoose.Schema(
  {
    topupId: { type: String, required: true, unique: true }, // id on ipdokan.com
    telegramId: { type: Number, required: true, index: true },
    method: { type: String, enum: ["zinipay", "binance", "cryptomus"], required: true },
    currency: { type: String, enum: ["BDT", "USD"], required: true },
    amount: { type: Number, required: true },
    binanceRef: { type: String, default: "", index: true },
    status: { type: String, enum: ["pending", "completed", "failed"], default: "pending", index: true },
  },
  { timestamps: true },
);

module.exports = mongoose.models.WalletTopup || mongoose.model("WalletTopup", walletTopupSchema);
