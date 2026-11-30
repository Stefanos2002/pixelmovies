import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { syncGamesFromRawg } from "@/app/Game Collection/functions";

// Pulls new/historical games from RAWG into MongoDB.
// Triggered daily by Vercel Cron (see vercel.json), which sends
// "Authorization: Bearer <CRON_SECRET>" automatically.
export const dynamic = "force-dynamic";
export const maxDuration = 60; // seconds (Hobby max)

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Leave ~10s headroom under maxDuration for the final DB writes
  const result = await syncGamesFromRawg(50_000);
  revalidatePath("/games/page/[page]", "page");

  return NextResponse.json(result);
}
