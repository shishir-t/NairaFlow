import { desc } from "drizzle-orm";
import { client } from "./drizzle-client";
import { users, wallets, transactions, agents, cards } from "./schema";
import type { DB, User, Wallet, Transaction, Agent, Card } from "./types";

/**
 * Reads the whole DB, assembled from five table queries against Postgres.
 *
 * This is a read-only snapshot for rendering and lookups. There is
 * deliberately no matching "write it all back" function: that would overwrite
 * concurrent changes. Balance changes go through src/lib/ledger.ts.
 */
export async function readDb(): Promise<DB> {
  const [userRows, walletRows, transactionRows, agentRows, cardRows] = await Promise.all([
    client.select().from(users),
    client.select().from(wallets),
    client.select().from(transactions).orderBy(desc(transactions.createdAt)),
    client.select().from(agents),
    client.select().from(cards),
  ]);

  return {
    users: userRows as User[],
    wallets: walletRows as Wallet[],
    transactions: transactionRows as Transaction[],
    agents: agentRows as Agent[],
    cards: cardRows as Card[],
  };
}

export function genId(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
