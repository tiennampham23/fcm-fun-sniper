#!/usr/bin/env node

import "dotenv/config";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
} from "@solana/web3.js";

const BASE_URL =
  "https://frontend-api-v3.pump.fun/coins-v2/user-created-coins/BBpPd5PAeu2n7cNgn9jpWpRwf3Xcq3MeToDzYMwinKVN";
const JUPITER_ORDER_URL = "https://ultra-api.jup.ag/order";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const LIMIT = 10;
const INTERVAL = 30;
const SEARCH = "messi";

const TG_TOKEN = "8853416756:AAH-O61FRCww3dPxzfuqUAn8_WAYD1Crb1Y";
const TG_CHAT = "-5266599038";

const RPC = process.env.RPC;
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const SWAP_AMOUNT_SOL = Number(process.env.SWAP_AMOUNT ?? "0.1");
const SWAP_RETRIES = Number(process.env.SWAP_RETRIES ?? "5");
const SWAP_RETRY_DELAY = Number(process.env.SWAP_RETRY_DELAY ?? "2");
const LAMPORTS_PER_SOL = 1_000_000_000;
const SWAP_AMOUNT_LAMPORTS = String(
  Math.round(SWAP_AMOUNT_SOL * LAMPORTS_PER_SOL),
);

if (!RPC || !PRIVATE_KEY) {
  console.error("Missing RPC or PRIVATE_KEY in .env");
  process.exit(1);
}

if (!Number.isFinite(SWAP_AMOUNT_SOL) || SWAP_AMOUNT_SOL <= 0) {
  console.error("Invalid SWAP_AMOUNT in .env — must be a positive number (SOL)");
  process.exit(1);
}

if (!Number.isInteger(SWAP_RETRIES) || SWAP_RETRIES < 1) {
  console.error("Invalid SWAP_RETRIES in .env — must be a positive integer");
  process.exit(1);
}

if (!Number.isFinite(SWAP_RETRY_DELAY) || SWAP_RETRY_DELAY < 0) {
  console.error("Invalid SWAP_RETRY_DELAY in .env — must be a non-negative number");
  process.exit(1);
}

const connection = new Connection(RPC, "confirmed");
const keypair = loadKeypair(PRIVATE_KEY);

const sleep = (seconds) =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function loadKeypair(privateKey) {
  try {
    const parsed = JSON.parse(privateKey);
    if (Array.isArray(parsed)) {
      return Keypair.fromSecretKey(Uint8Array.from(parsed));
    }
  } catch {
    // not JSON — treat as base58
  }

  return Keypair.fromSecretKey(bs58.decode(privateKey));
}

function extractCoins(response) {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.coins)) return response.coins;
  if (Array.isArray(response?.data)) return response.data;
  return [];
}

async function sendTelegram(message) {
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      chat_id: TG_CHAT,
      parse_mode: "Markdown",
      text: message,
    }),
  });
}

async function hasTokenBalance(mint) {
  const accounts = await connection.getParsedTokenAccountsByOwner(
    keypair.publicKey,
    { mint: new PublicKey(mint) },
  );

  return accounts.value.some(
    (account) =>
      (account.account.data.parsed.info.tokenAmount.uiAmount ?? 0) > 0,
  );
}

async function requestSwap(outputMint) {
  const params = new URLSearchParams({
    inputMint: SOL_MINT,
    outputMint,
    amount: SWAP_AMOUNT_LAMPORTS,
    taker: keypair.publicKey.toBase58(),
    swapMode: "ExactIn",
  });

  const res = await fetch(`${JUPITER_ORDER_URL}?${params}`);
  const body = await res.json();

  if (!res.ok) {
    throw new Error(
      `Jupiter order error (${res.status}): ${body.message ?? body.error ?? JSON.stringify(body)}`,
    );
  }

  const transaction = body.transaction;
  if (!transaction) {
    throw new Error("Jupiter order response missing transaction");
  }

  return transaction;
}

async function submitSwapTx(swapTxBase64) {
  const tx = VersionedTransaction.deserialize(
    Buffer.from(swapTxBase64, "base64"),
  );
  tx.sign([keypair]);

  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  await connection.confirmTransaction(signature, "confirmed");
  return signature;
}

async function executeSwapWithRetry(mint) {
  for (let attempt = 1; attempt <= SWAP_RETRIES; attempt++) {
    if (await hasTokenBalance(mint)) {
      console.log("  Token balance detected — buy succeeded.");
      return null;
    }

    try {
      if (attempt > 1) {
        console.log(`  Swap retry ${attempt}/${SWAP_RETRIES}...`);
      }

      console.log(
        `  Requesting Jupiter swap: ${SWAP_AMOUNT_SOL} SOL → ${mint}...`,
      );
      const swapTx = await requestSwap(mint);

      console.log("  Submitting swap transaction to RPC...");
      const signature = await submitSwapTx(swapTx);
      console.log(`  Swap confirmed: https://solscan.io/tx/${signature}`);

      return signature;
    } catch (err) {
      console.error(
        `  Swap attempt ${attempt}/${SWAP_RETRIES} failed: ${err.message}`,
      );

      if (await hasTokenBalance(mint)) {
        console.log("  Token balance detected after failure — buy succeeded.");
        return null;
      }

      if (attempt === SWAP_RETRIES) {
        throw err;
      }

      console.log(`  Retrying swap in ${SWAP_RETRY_DELAY}s...`);
      await sleep(SWAP_RETRY_DELAY);
    }
  }
}

async function main() {
  console.log(
    `Starting poll every ${INTERVAL}s — scanning all coins for '${SEARCH}' in name...`,
  );
  console.log(`Wallet: ${keypair.publicKey.toBase58()}`);
  console.log("Press Ctrl+C to stop.");
  console.log("");

  let attempt = 0;

  while (true) {
    attempt += 1;
    const timestamp = new Date()
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    let offset = 0;
    let page = 1;
    const matches = [];

    console.log(`[${timestamp}] Attempt #${attempt} — scanning all pages...`);

    while (true) {
      const url = `${BASE_URL}?limit=${LIMIT}&offset=${offset}`;

      let response;
      try {
        const res = await fetch(url);
        response = await res.json();
      } catch {
        console.log(
          `  Page ${page} (offset=${offset}) — fetch failed, skipping...`,
        );
        break;
      }

      if (attempt === 1 && page === 1) {
        const raw = JSON.stringify(response);
        console.log(
          `  [DEBUG] Raw response (first 300 chars): ${raw.slice(0, 300)}`,
        );
      }

      const coins = extractCoins(response);
      const count = coins.length;

      for (const coin of coins) {
        const name = coin?.name ?? "";
        const mint = coin?.mint ?? "";
        if (!name) continue;

        if (name.toLowerCase().includes(SEARCH.toLowerCase())) {
          matches.push({ name, mint });
        }
      }

      console.log(`  Page ${page} (offset=${offset}) — ${count} coins scanned`);

      if (count < LIMIT) break;

      offset += LIMIT;
      page += 1;
    }

    if (matches.length > 0) {
      console.log("");
      console.log(`FOUND '${SEARCH}'!`);
      console.log("");

      const { name, mint } = matches[0];

      console.log(`Name:             ${name}`);
      console.log(`Contract Address: ${mint}`);
      console.log(`Link:             https://gmgn.ai/sol/token/${mint}`);
      console.log("---");

      let signature = null;
      const alreadyOwned = await hasTokenBalance(mint);

      try {
        if (alreadyOwned) {
          console.log("  Already holding this token — skipping buy.");
        } else {
          signature = await executeSwapWithRetry(mint);
        }
      } catch (err) {
        console.error(`  Swap failed: ${err.message}`);
        process.exit(1);
      }

      const tgLines = [
        `🚨 *${name}*`,
        "",
        `\`${mint}\``,
        "",
        `[View on GMGN](https://gmgn.ai/sol/token/${mint})`,
      ];

      if (signature) {
        tgLines.push("", `[Swap tx](https://solscan.io/tx/${signature})`);
      } else if (alreadyOwned) {
        tgLines.push("", "_Already holding — buy skipped_");
      } else if (await hasTokenBalance(mint)) {
        tgLines.push("", "_Buy succeeded_");
      }

      const tgMessage = tgLines.join("\n");

      await sendTelegram(tgMessage);
      console.log("  Telegram notification sent!");

      process.exit(0);
    }

    console.log(`  Not found — retrying in ${INTERVAL}s...`);
    console.log("");
    await sleep(INTERVAL);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
