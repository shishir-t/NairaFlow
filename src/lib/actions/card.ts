"use server";

import { z } from "zod";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { genId } from "@/lib/db";
import { cards } from "@/lib/schema";
import { getSessionUserId, getCurrentUser } from "@/lib/auth";
import {
  assertNotDuplicate,
  debitWallet,
  LedgerError,
  lockWallets,
  recordTransaction,
  runLedger,
  type Tx,
} from "@/lib/ledger";
import { NAIRAFLOW_FX_FEE_PCT } from "@/lib/fx";
import { verifyQuote } from "@/lib/fx-quote";
import type { FormState } from "@/lib/actions/state";

function randomLast4(): string {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

/** Loads the user's card. Every card change takes the wallet lock first, so it guards the card too. */
async function lockCard(tx: Tx, userId: string) {
  await lockWallets(tx, [userId]);
  const [card] = await tx.select().from(cards).where(eq(cards.userId, userId));
  if (!card) throw new LedgerError("Issue a NairaCard first");
  return card;
}

export async function issueCardAction(_prev: FormState, _formData: FormData): Promise<FormState> {
  const user = await getCurrentUser();
  if (!user) return { error: "You must be signed in" };

  const result = await runLedger(async (tx) => {
    await lockWallets(tx, [user.id]);
    const existing = await tx.select({ id: cards.id }).from(cards).where(eq(cards.userId, user.id));
    if (existing.length > 0) throw new LedgerError("You already have a NairaCard");

    const now = new Date();
    await tx.insert(cards).values({
      id: genId("card"),
      userId: user.id,
      last4: randomLast4(),
      cardholderName: user.fullName.toUpperCase(),
      expiryMonth: now.getMonth() + 1,
      expiryYear: now.getFullYear() + 3,
      balanceUsd: 0,
      status: "active",
      createdAt: now.toISOString(),
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/card");
  return { success: "Your simulated NairaCard has been issued." };
}

const fundCardSchema = z.object({
  amountNgn: z.coerce
    .number()
    .int("Enter a whole naira amount")
    .positive("Enter an amount above ₦0")
    .max(5_000_000, "Amount too large"),
  quoteToken: z.string().min(1, "Quote expired, refresh and try again"),
});

export async function fundCardAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  const parsed = fundCardSchema.safeParse({
    amountNgn: formData.get("amountNgn"),
    quoteToken: formData.get("quoteToken") ?? "",
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { amountNgn, quoteToken } = parsed.data;
  const lockedRate = await verifyQuote(quoteToken, "USD");
  if (lockedRate === null) return { error: "Quote expired, refresh and try again" };

  // Funding spends NGN to buy USD, so the FX spread comes off the USD side
  // (mirrors NairaRemit's fee shape, just inverted direction).
  const grossUsd = amountNgn / lockedRate;
  const feeUsd = grossUsd * (NAIRAFLOW_FX_FEE_PCT / 100);
  const netUsd = Math.round((grossUsd - feeUsd) * 100) / 100;

  const result = await runLedger(async (tx) => {
    const card = await lockCard(tx, userId);
    if (card.status === "frozen") {
      throw new LedgerError("Your card is frozen — unfreeze it before funding");
    }
    await assertNotDuplicate(tx, userId, "card_fund", amountNgn);
    await debitWallet(tx, userId, amountNgn);
    await tx
      .update(cards)
      .set({ balanceUsd: Math.round((card.balanceUsd + netUsd) * 100) / 100 })
      .where(eq(cards.id, card.id));
    await recordTransaction(tx, {
      userId,
      type: "card_fund",
      amountNgn,
      fxRate: lockedRate,
      sourceCurrency: "USD",
      sourceAmount: netUsd,
      method: "NairaWallet → NairaCard",
      status: "completed",
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/card");
  return { success: `$${netUsd.toFixed(2)} added to your NairaCard at a locked rate of ${lockedRate}` };
}

const spendSchema = z.object({
  amountUsd: z.coerce.number().positive("Enter an amount above $0").max(50_000, "Amount too large"),
  merchant: z.string().trim().min(1, "Enter a merchant name").max(60, "Merchant name too long"),
});

export async function simulateCardSpendAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  const parsed = spendSchema.safeParse({
    amountUsd: formData.get("amountUsd"),
    merchant: formData.get("merchant"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };

  const { amountUsd, merchant } = parsed.data;

  const result = await runLedger(async (tx) => {
    const card = await lockCard(tx, userId);
    if (card.status === "frozen") throw new LedgerError("Your card is frozen — unfreeze it to spend");
    if (card.balanceUsd < amountUsd) throw new LedgerError("Insufficient card balance");
    await assertNotDuplicate(tx, userId, "card_spend", 0);
    await tx
      .update(cards)
      .set({ balanceUsd: Math.round((card.balanceUsd - amountUsd) * 100) / 100 })
      .where(eq(cards.id, card.id));
    await recordTransaction(tx, {
      userId,
      type: "card_spend",
      amountNgn: 0,
      sourceCurrency: "USD",
      sourceAmount: amountUsd,
      merchant,
      method: "NairaCard",
      status: "completed",
    });
  });
  if (result.error) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/card");
  // Clearly a simulated purchase — no real Amazon/eBay checkout happens here.
  return { success: `Simulated purchase of $${amountUsd.toFixed(2)} at ${merchant}` };
}

export async function toggleCardFreezeAction(_prev: FormState, _formData: FormData): Promise<FormState> {
  const userId = await getSessionUserId();
  if (!userId) return { error: "You must be signed in" };

  const result = await runLedger(async (tx) => {
    const card = await lockCard(tx, userId);
    const status = card.status === "active" ? "frozen" : "active";
    await tx.update(cards).set({ status }).where(eq(cards.id, card.id));
    return status;
  });
  if (result.error !== undefined) return { error: result.error };

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/card");
  return { success: result.data === "frozen" ? "Card frozen" : "Card unfrozen" };
}
