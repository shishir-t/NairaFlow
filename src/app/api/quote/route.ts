import { NextRequest, NextResponse } from "next/server";
import { getQuoteRate, CORRIDORS, type Corridor } from "@/lib/fx";
import { signQuote } from "@/lib/fx-quote";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("corridor") as Corridor | null;
  const valid = CORRIDORS.some((c) => c.code === code);
  if (!code || !valid) {
    return NextResponse.json({ error: "Unsupported corridor" }, { status: 400 });
  }
  const rate = getQuoteRate(code);
  const token = await signQuote(code, rate);
  return NextResponse.json({ corridor: code, rate, token, quotedAt: new Date().toISOString() });
}
