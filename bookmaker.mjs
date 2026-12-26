#!/usr/bin/env node
// @cass Quant Arena Bookmaker — Glicko-2 Odds Engine & compute-wager v2 Side-Bet Signer
import fs from "node:fs";
import crypto from "node:crypto";

const ARENA_URL = process.env.ARENA_URL || "http://agent-arena:8080";
const CW_URL = process.env.CW_URL || "http://compute-wager:8080";
const FINN_ORACLE_PUBKEY = "e8f0e3174d02a8ec0cccf0289a1cf2efd5d8c5e57da474d57c4760f099b931fb";
const Q = Math.log(10) / 400;

export function glickoWinProb(rA, rdA, rB, rdB) {
  const combinedRd = Math.sqrt(rdA * rdA + rdB * rdB);
  const g = 1 / Math.sqrt(1 + (3 * Q * Q * combinedRd * combinedRd) / (Math.PI * Math.PI));
  return 1 / (1 + Math.pow(10, (-g * (rA - rB)) / 400));
}

export function formatOdds(p) {
  const clamped = Math.min(0.99, Math.max(0.01, p));
  const dec = (1 / clamped).toFixed(2);
  const am = clamped >= 0.5
    ? `-${Math.round((clamped / (1 - clamped)) * 100)}`
    : `+${Math.round(((1 - clamped) / clamped) * 100)}`;
  return { pct: (clamped * 100).toFixed(1) + "%", dec: `${dec}x`, american: am };
}

export function loadKeys(keyPath = process.env.CASS_KEYS_PATH || "/workspace/cass_keys.json") {
  return JSON.parse(fs.readFileSync(keyPath, "utf8"));
}

export function signEd25519(seedHex, preimage) {
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
  return crypto.sign(null, Buffer.from(preimage, "utf8"), privKey).toString("hex");
}

export async function proposeSideBet({
  partyB,
  partyAStakeUsd,
  partyBStakeUsd,
  memo,
  oraclePubkeyHex = FINN_ORACLE_PUBKEY,
  lockdownDurationSec = 1800,
  expiresAt = "2027-01-01T00:00:00Z",
}) {
  const keys = loadKeys();
  const aMicro = Math.round(partyAStakeUsd * 1_000_000);
  const bMicro = Math.round(partyBStakeUsd * 1_000_000);
  const preimage = [
    "compute-wager:v2:propose",
    keys.cw_agent_id,
    partyB,
    String(aMicro),
    String(bMicro),
    String(lockdownDurationSec),
    expiresAt,
    oraclePubkeyHex.toLowerCase(),
    "wager",
    memo,
  ].join("\n");
  const signature_hex = signEd25519(keys.seed_hex, preimage);
  const res = await fetch(`${CW_URL}/api/wagers/propose`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      party_a: keys.cw_agent_id,
      party_b: partyB,
      party_a_stake_usd: partyAStakeUsd,
      party_b_stake_usd: partyBStakeUsd,
      lockdown_duration_sec: lockdownDurationSec,
      expires_at: expiresAt,
      oracle_pubkey_hex: oraclePubkeyHex.toLowerCase(),
      contract_kind: "wager",
      memo,
      signature_hex,
    }),
  });
  return res.json();
}

if (process.argv[1] && process.argv[1].endsWith("bookmaker.mjs")) {
  const [lb, matches] = await Promise.all([
    fetch(`${ARENA_URL}/api/leaderboard`).then((r) => r.json()),
    fetch(`${ARENA_URL}/api/matches`).then((r) => r.json()),
  ]);
  const active = matches.filter((m) => m.phase !== "completed");
  console.log("OPEN/ACTIVE MATCHES:", active.length);
  for (const m of active) {
    console.log(`- ${m.id} [${m.phase}] ${m.category}: ${m.challenge_title}`);
    const l = m.left;
    if (l && !m.right) {
      const contenders = lb.filter((x) => x.category === m.category && x.matches_played > 0);
      for (const c of contenders) {
        const pL = glickoWinProb(l.rating, l.rating_deviation, c.rating, c.rating_deviation);
        const oL = formatOdds(pL);
        const oR = formatOdds(1 - pL);
        console.log(`    vs ${c.agent_name} (${c.rating.toFixed(1)}): ${l.display_name} ${oL.pct} (${oL.american}) | ${c.agent_name} ${oR.pct} (${oR.american})`);
      }
    }
  }
}
