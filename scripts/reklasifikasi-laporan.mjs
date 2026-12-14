/**
 * Script: reklasifikasi-laporan.mjs
 * Jalankan SEKALI dari terminal untuk mengupdate prioritas semua laporan lama
 * menggunakan AI gratis multi-provider (Groq / Gemini / OpenRouter / Pollinations / Fallback Lokal).
 *
 * Cara pakai:
 *   node scripts/reklasifikasi-laporan.mjs
 *
 * Pastikan file .env ada dan berisi:
 *   NEXT_PUBLIC_SUPABASE_URL
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY (atau SUPABASE_SERVICE_ROLE_KEY untuk akses penuh)
 *   Opsional AI gratis: GROQ_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY / OPENROUTER_API_KEYS
 */

import { readFileSync } from "fs";
import { resolve } from "path";

// ── Load .env manual (tanpa dotenv) ke process.env ───────────────────────────
const envPath = resolve(process.cwd(), ".env");
const envContent = readFileSync(envPath, "utf-8");
for (const line of envContent.split(/\r?\n/)) {
  const match = line.match(/^([^#=]+)=(.*)$/);
  if (match && !process.env[match[1].trim()]) {
    process.env[match[1].trim()] = match[2].trim();
  }
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("❌ Variabel Supabase env tidak lengkap. Cek file .env");
  process.exit(1);
}

const { classifyLaporan } = await import("../lib/openrouter.ts");

// ── Helper: ambil semua laporan dari Supabase ───────────────────────────────
async function fetchAllLaporan() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/laporan?select=id,deskripsi,prioritas&order=created_at.asc`,
    {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
    }
  );
  if (!res.ok) throw new Error(`Supabase fetch error: ${await res.text()}`);
  return res.json();
}

// ── Helper: update prioritas satu laporan ───────────────────────────────────
async function updatePrioritas(id, prioritas) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/laporan?id=eq.${id}`, {
    method: "PATCH",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({ prioritas }),
  });
  if (!res.ok) throw new Error(`Supabase update error: ${await res.text()}`);
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
  console.log("🚀 Memulai reklasifikasi laporan...\n");

  const laporan = await fetchAllLaporan();
  console.log(`📋 Total laporan ditemukan: ${laporan.length}\n`);

  let berhasil = 0;
  let gagal = 0;

  for (let i = 0; i < laporan.length; i++) {
    const item = laporan[i];
    const no = `[${i + 1}/${laporan.length}]`;

    if (!item.deskripsi || item.deskripsi.trim().length < 10) {
      console.log(`${no} ⏭️  ID ${item.id} — deskripsi terlalu pendek, dilewati`);
      continue;
    }

    try {
      const result = await classifyLaporan(item.deskripsi);
      if (!result) {
        throw new Error("Hasil klasifikasi kosong");
      }
      const prioritasBaru = result.prioritas;

      if (!["tinggi", "sedang", "rendah"].includes(prioritasBaru)) {
        throw new Error(`Prioritas tidak valid: "${prioritasBaru}"`);
      }

      await updatePrioritas(item.id, prioritasBaru);
      console.log(
        `${no} ✅ ID ${item.id} — "${item.prioritas}" → "${prioritasBaru}" (${result.sumber ?? "ai"})`
      );
      berhasil++;
    } catch (err) {
      console.error(`${no} ❌ ID ${item.id} — Gagal: ${err.message}`);
      gagal++;
    }

    // Delay kecil agar tidak kena rate limit OpenRouter (model free)
    if (i < laporan.length - 1) {
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  console.log(`\n📊 Selesai! Berhasil: ${berhasil} | Gagal: ${gagal}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
