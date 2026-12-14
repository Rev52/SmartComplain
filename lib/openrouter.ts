export type Prioritas = "tinggi" | "sedang" | "rendah";

export interface KlasifikasiResult {
  kategori: string;
  ringkasan: string;
  prioritas: Prioritas;
  sumber?: string;
}

const ALLOWED_CATEGORIES = [
  "Jalan & Infrastruktur",
  "Penerangan Jalan",
  "Kebersihan",
  "Saluran Air",
  "Fasilitas Umum",
  "Keamanan & Ketertiban",
  "Lainnya",
] as const;

const GROQ_FREE_MODELS = [
  "llama-3.1-8b-instant",
  "llama-3.3-70b-versatile",
];

const GEMINI_FREE_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
];

const OPENROUTER_FREE_MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3.5-lightning:free",
  "z-ai/glm-5.3:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "openrouter/free",
];

const SYSTEM_PROMPT = `Kamu adalah sistem klasifikasi laporan pengaduan fasilitas publik Kota Surabaya.
Tugasmu adalah menganalisis deskripsi laporan dan mengembalikan JSON dengan format berikut:
{
  "kategori": "salah satu dari: Jalan & Infrastruktur | Penerangan Jalan | Kebersihan | Saluran Air | Fasilitas Umum | Keamanan & Ketertiban | Lainnya",
  "ringkasan": "ringkasan singkat 1 kalimat maksimal 20 kata",
  "prioritas": "salah satu dari: tinggi | sedang | rendah"
}

Aturan prioritas:
- tinggi: membahayakan keselamatan jiwa, jalan protokol berlubang parah/amblas, kecelakaan, banjir parah, tiang/pohon hampir roboh, kabel listrik putus, tutup gorong-gorong hilang, atau mengganggu akses utama warga
- sedang: mengganggu kenyamanan atau aktivitas warga tapi tidak membahayakan nyawa secara langsung (contoh: lampu jalan padam di perumahan, sampah menumpuk, saluran air mampet ringan)
- rendah: estetika atau gangguan minor (contoh: coretan grafiti, cat memudar/kusam, rumput taman kurang rapi)

Balas HANYA dengan JSON valid, tanpa penjelasan lain dan tanpa markdown.`;

function normalizePrioritas(raw: unknown): Prioritas {
  const val = String(raw || "").toLowerCase().trim();
  if (
    val.includes("tinggi") ||
    val === "high" ||
    val === "urgent" ||
    val === "darurat"
  ) {
    return "tinggi";
  }
  if (val.includes("rendah") || val === "low" || val === "minor") {
    return "rendah";
  }
  return "sedang";
}

function normalizeKategori(raw: unknown, deskripsi: string): string {
  const val = String(raw || "").trim();
  const exact = ALLOWED_CATEGORIES.find(
    (c) => c.toLowerCase() === val.toLowerCase()
  );
  if (exact) return exact;

  const combined = `${val} ${deskripsi}`.toLowerCase();
  if (/lampu|pju|penerangan|gelap|tiang lampu/.test(combined)) {
    return "Penerangan Jalan";
  }
  if (/saluran|got|drainase|selokan|banjir|genangan|gorong|mampet/.test(combined)) {
    return "Saluran Air";
  }
  if (/sampah|kotor|bau|limbah|kebersihan|tumpukan/.test(combined)) {
    return "Kebersihan";
  }
  if (/keamanan|rawan|kejahatan|kabel|listrik|preman|tawuran|rusuh|ketertiban/.test(combined)) {
    return "Keamanan & Ketertiban";
  }
  if (/taman|bangku|halte|kursi|toilet|rth|fasilitas|mainan/.test(combined)) {
    return "Fasilitas Umum";
  }
  if (
    /jalan|trotoar|aspal|jembatan|lubang|amblas|ambles|paving|infrastruktur/.test(
      combined
    )
  ) {
    return "Jalan & Infrastruktur";
  }
  return "Lainnya";
}

function trimWords(text: string, maxWords = 20): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const words = cleaned.split(" ");
  if (words.length <= maxWords) return cleaned;
  return `${words.slice(0, maxWords).join(" ")}...`;
}

function parseAiJson(
  text: string,
  deskripsi: string,
  sumber: string
): KlasifikasiResult | null {
  const cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const jsonMatch = cleanText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    const rawRingkasan =
      typeof parsed.ringkasan === "string" && parsed.ringkasan.trim()
        ? parsed.ringkasan
        : deskripsi;

    return {
      kategori: normalizeKategori(parsed.kategori, deskripsi),
      ringkasan: trimWords(rawRingkasan, 20),
      prioritas: normalizePrioritas(parsed.prioritas),
      sumber,
    };
  } catch {
    return null;
  }
}

function getOpenRouterKeys(): string[] {
  const multi = (process.env.OPENROUTER_API_KEYS || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  const single = (process.env.OPENROUTER_API_KEY || "").trim();
  if (single && !multi.includes(single)) {
    multi.unshift(single);
  }
  return multi;
}

interface OpenAICompatibleOptions {
  provider: string;
  endpoint: string;
  apiKey?: string;
  model: string;
  extraHeaders?: Record<string, string>;
  useJsonFormat?: boolean;
  timeoutMs?: number;
}

async function callOpenAICompatible(
  opts: OpenAICompatibleOptions,
  deskripsi: string
): Promise<{ result: KlasifikasiResult | null; stopKeyRotation: boolean }> {
  const makeRequest = async (withJsonFormat: boolean) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...opts.extraHeaders,
    };
    if (opts.apiKey) {
      headers.Authorization = `Bearer ${opts.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: opts.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `Klasifikasikan laporan ini:\n\n"${deskripsi}"` },
      ],
      temperature: 0.1,
      max_tokens: 800,
    };
    if (withJsonFormat) {
      body.response_format = { type: "json_object" };
    }

    return fetch(opts.endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12000),
      headers,
      body: JSON.stringify(body),
    });
  };

  try {
    let response = await makeRequest(Boolean(opts.useJsonFormat));

    // Beberapa model gratis tidak mendukung response_format: json_object
    if (response.status === 400 && opts.useJsonFormat) {
      response = await makeRequest(false);
    }

    if (!response.ok) {
      const errBody = await response.text();
      console.error(
        `[${opts.provider}] Model ${opts.model} HTTP ${response.status}:`,
        errBody
      );
      const isUpstreamRateLimit =
        errBody.includes("upstream") ||
        errBody.includes("temporarily rate-limited");
      const stopKeyRotation =
        response.status === 401 ||
        response.status === 402 ||
        (response.status === 429 && !isUpstreamRateLimit);
      return { result: null, stopKeyRotation };
    }

    const data = await response.json();
    const rawContent: string = data.choices?.[0]?.message?.content ?? "";
    const rawReasoning: string = data.choices?.[0]?.message?.reasoning ?? "";
    const text = (rawContent || rawReasoning).trim();

    const parsed = parseAiJson(text, deskripsi, `${opts.provider}:${opts.model}`);
    if (!parsed) {
      console.error(
        `[${opts.provider}] Model ${opts.model} tidak menghasilkan JSON valid:`,
        text
      );
    }
    return { result: parsed, stopKeyRotation: false };
  } catch (err) {
    console.error(`[${opts.provider}] Model ${opts.model} network error:`, err);
    return { result: null, stopKeyRotation: false };
  }
}

async function tryGroq(deskripsi: string): Promise<KlasifikasiResult | null> {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  if (!apiKey) return null;

  for (const model of GROQ_FREE_MODELS) {
    console.log(`[Groq] Mencoba model gratis: ${model}`);
    const { result, stopKeyRotation } = await callOpenAICompatible(
      {
        provider: "groq",
        endpoint: "https://api.groq.com/openai/v1/chat/completions",
        apiKey,
        model,
        useJsonFormat: true,
        timeoutMs: 10000,
      },
      deskripsi
    );
    if (result) return result;
    if (stopKeyRotation) break;
  }
  return null;
}

async function tryGemini(deskripsi: string): Promise<KlasifikasiResult | null> {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return null;

  for (const model of GEMINI_FREE_MODELS) {
    console.log(`[Gemini] Mencoba model gratis: ${model}`);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [
            {
              role: "user",
              parts: [{ text: `Klasifikasikan laporan ini:\n\n"${deskripsi}"` }],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 400,
            responseMimeType: "application/json",
          },
        }),
      });

      if (!response.ok) {
        const errBody = await response.text();
        console.error(`[Gemini] Model ${model} HTTP ${response.status}:`, errBody);
        if ([400, 401, 403, 429].includes(response.status)) break;
        continue;
      }

      const data = await response.json();
      const text: string =
        data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      const parsed = parseAiJson(text, deskripsi, `gemini:${model}`);
      if (parsed) return parsed;
    } catch (err) {
      console.error(`[Gemini] Model ${model} error:`, err);
    }
  }
  return null;
}

async function tryOpenRouter(
  deskripsi: string
): Promise<KlasifikasiResult | null> {
  const keys = getOpenRouterKeys();
  if (keys.length === 0) return null;

  for (let i = 0; i < keys.length; i++) {
    const apiKey = keys[i];
    for (const model of OPENROUTER_FREE_MODELS) {
      console.log(`[OpenRouter] Key #${i + 1} mencoba model gratis: ${model}`);
      const { result, stopKeyRotation } = await callOpenAICompatible(
        {
          provider: "openrouter",
          endpoint: "https://openrouter.ai/api/v1/chat/completions",
          apiKey,
          model,
          extraHeaders: {
            "HTTP-Referer": "https://smartcomplain.vercel.app",
            "X-Title": "SmartComplain",
          },
          useJsonFormat: true,
          timeoutMs: 12000,
        },
        deskripsi
      );
      if (result) return result;
      if (stopKeyRotation) {
        console.warn(
          `[OpenRouter] Key #${i + 1} mencapai batas kuota atau tidak valid, beralih ke cadangan...`
        );
        break;
      }
    }
  }
  return null;
}

async function tryPollinations(
  deskripsi: string
): Promise<KlasifikasiResult | null> {
  const apiKey = (process.env.POLLINATIONS_API_KEY || "").trim() || undefined;
  console.log("[Pollinations] Mencoba AI gratis fallback...");
  const { result } = await callOpenAICompatible(
    {
      provider: "pollinations",
      endpoint: "https://text.pollinations.ai/openai",
      apiKey,
      model: "openai",
      useJsonFormat: false,
      timeoutMs: 12000,
    },
    deskripsi
  );
  return result;
}

export function classifyLocally(deskripsi: string): KlasifikasiResult {
  const lower = deskripsi.toLowerCase();

  const highRiskPattern =
    /membahayakan|keselamatan|nyawa|kecelakaan|korban|meninggal|kabel listrik|tegangan tinggi|terputus|menjuntai|tersengat|kebakaran|meledak|amblas|ambles|roboh|ambruk|banjir parah|banjir besar|tenggelam|jembatan putus|gorong-gorong hilang|lubang besar|berlubang parah|jalan protokol|akses utama|rawan kecelakaan|gas bocor|pohon tumbang/;

  const lowRiskPattern =
    /coretan|grafiti|spidol|cat memudar|cat kusam|agak kusam|kurang rapi|rumput|estetika|sedikit rusak|daun kering|poster liar|spanduk/;

  let prioritas: Prioritas = "sedang";
  if (highRiskPattern.test(lower)) {
    prioritas = "tinggi";
  } else if (lowRiskPattern.test(lower)) {
    prioritas = "rendah";
  }

  return {
    kategori: normalizeKategori("", deskripsi),
    ringkasan: trimWords(deskripsi, 18),
    prioritas,
    sumber: "lokal-fallback",
  };
}

export async function classifyLaporan(
  deskripsi: string
): Promise<KlasifikasiResult | null> {
  // Urutan prioritas provider AI gratis untuk efisiensi kuota dan akurasi:
  // 1. Groq (jika GROQ_API_KEY tersedia - kuota gratis 14.400 req/hari)
  // 2. Google Gemini (jika GEMINI_API_KEY tersedia - kuota gratis harian)
  // 3. OpenRouter free models (mendukung multi-key via OPENROUTER_API_KEYS)
  // 4. Pollinations AI (gratis tanpa API key sebagai cadangan otomatis)
  // 5. Klasifikasi lokal berbasis aturan (cadangan terakhir agar tidak gagal)
  const providers = [tryGroq, tryGemini, tryOpenRouter, tryPollinations];

  for (const runProvider of providers) {
    const result = await runProvider(deskripsi);
    if (result) return result;
  }

  console.warn(
    "[AI Classify] Semua provider AI eksternal gagal/habis kuota, menggunakan fallback lokal."
  );
  return classifyLocally(deskripsi);
}
