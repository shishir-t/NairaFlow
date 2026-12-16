import { and, asc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { client } from "./drizzle-client";
import { genId } from "./db";
import { transactions, wallets } from "./schema";
import type { Transaction, TransactionType } from "./types";

// Every balance change goes through here: one SQL transaction per money
// movement, with the affected wallet rows locked and only those rows written.

export type Tx = Parameters<Parameters<typeof client.transaction>[0]>[0];

/** A user-facing failure (e.g. insufficient balance). Rolls the transaction back. */
export class LedgerError extends Error {}

const REPLAY_WINDOW_MS = 3_000;

/** Runs `fn` in a SQL transaction, turning a LedgerError into `{ error }`. */
export async function runLedger<T>(
  fn: (tx: Tx) => Promise<T>
): Promise<{ data: T; error?: undefined } | { error: string }> {
  try {
    return { data: await client.transaction(fn) };
  } catch (err) {
    if (err instanceof LedgerError) return { error: err.message };
    throw err;
  }
}

/**
 * Locks the given users' wallets until the transaction ends. Rows are locked
 * in a fixed order so two opposite transfers (A→B and B→A) can't deadlock.
 */
export async function lockWallets(tx: Tx, userIds: string[]) {
  const rows = await tx
    .select()
    .from(wallets)
    .where(inArray(wallets.userId, userIds))
    .orderBy(asc(wallets.userId))
    .for("update");
  if (rows.length !== new Set(userIds).size) throw new LedgerError("Wallet not found");
}

export async function debitWallet(tx: Tx, userId: string, amountNgn: number) {
  const rows = await tx
    .update(wallets)
    .set({ balanceNgn: sql`${wallets.balanceNgn} - ${amountNgn}` })
    .where(and(eq(wallets.userId, userId), gte(wallets.balanceNgn, amountNgn)))
    .returning({ userId: wallets.userId });
  if (rows.length === 0) throw new LedgerError("Insufficient balance");
}

export async function creditWallet(tx: Tx, userId: string, amountNgn: number) {
  const rows = await tx
    .update(wallets)
    .set({ balanceNgn: sql`${wallets.balanceNgn} + ${amountNgn}` })
    .where(eq(wallets.userId, userId))
    .returning({ userId: wallets.userId });
  if (rows.length === 0) throw new LedgerError("Wallet not found");
}

export async function recordTransaction(tx: Tx, txn: Omit<Transaction, "id" | "createdAt">) {
  await tx
    .insert(transactions)
    .values({ ...txn, id: genId("txn"), createdAt: new Date().toISOString() });
}

/**
 * Server-side defense in depth against double-submits: rejects a transaction
 * if the same user just created one of the same type and amount within the
 * last few seconds. Call it after `lockWallets`, so simultaneous requests from
 * one user are checked one at a time.
 */
export async function assertNotDuplicate(
  tx: Tx,
  userId: string,
  type: TransactionType,
  amountNgn: number
) {
  const since = new Date(Date.now() - REPLAY_WINDOW_MS).toISOString();
  const rows = await tx
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.type, type),
        eq(transactions.amountNgn, amountNgn),
        gt(transactions.createdAt, since)
      )
    )
    .limit(1);
  if (rows.length > 0) {
    throw new LedgerError("Duplicate request detected. Please wait a moment before trying again.");
  }
}

type Party = { id: string; fullName: string; phone: string };

/** Moves money between two wallets; the fee is charged to the sender on top. */
export async function transferP2p(
  tx: Tx,
  {
    sender,
    recipient,
    amountNgn,
    feeNgn,
    note,
  }: { sender: Party; recipient: Party; amountNgn: number; feeNgn: number; note?: string }
) {
  await lockWallets(tx, [sender.id, recipient.id]);
  await assertNotDuplicate(tx, sender.id, "p2p_send", amountNgn);
  await debitWallet(tx, sender.id, amountNgn + feeNgn);
  await creditWallet(tx, recipient.id, amountNgn);
  await recordTransaction(tx, {
    userId: sender.id,
    type: "p2p_send",
    amountNgn,
    feeNgn,
    counterpartyName: recipient.fullName,
    counterpartyPhone: recipient.phone,
    note,
    status: "completed",
  });
  await recordTransaction(tx, {
    userId: recipient.id,
    type: "p2p_receive",
    amountNgn,
    counterpartyName: sender.fullName,
    counterpartyPhone: sender.phone,
    note,
    status: "completed",
  });
}

/**
 * Completes a pending Paystack funding and credits the wallet. Claiming the
 * pending row and crediting happen together, so a webhook Paystack delivers
 * twice only credits once. Returns false if there was nothing pending.
 */
export async function settlePaystackFunding(tx: Tx, reference: string, paidNgn: number) {
  // Balances are whole naira; Paystack reports kobo.
  const amountNgn = Math.floor(paidNgn);
  const [txn] = await tx
    .update(transactions)
    .set({
      status: "completed",
      amountNgn,
      note: `Confirmed via Paystack webhook (ref: ${reference})`,
    })
    .where(and(eq(transactions.paystackReference, reference), eq(transactions.status, "pending")))
    .returning({ userId: transactions.userId });
  if (!txn) return false;
  await creditWallet(tx, txn.userId, amountNgn);
  return true;
}
