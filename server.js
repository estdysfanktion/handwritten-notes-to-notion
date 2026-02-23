import "dotenv/config";
import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs/promises";
import sharp from "sharp";
import OpenAI from "openai";
import { Client as NotionClient } from "@notionhq/client";

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const NOTION_TOKEN = process.env.NOTION_TOKEN || "";
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID || "";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";
const OCR_MODEL = process.env.OCR_MODEL || "gpt-4o";
const ANALYSIS_MODEL = process.env.ANALYSIS_MODEL || "gpt-4o-mini";

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const notion = new NotionClient({ auth: NOTION_TOKEN });

const uploadsDir = path.resolve("uploads");

app.set("trust proxy", true);
app.use(express.static("public"));
app.use("/uploads", express.static("uploads"));

function getOutputText(response) {
  if (response?.output_text) return response.output_text;
  const output = response?.output || [];
  for (const item of output) {
    if (item.type === "message" && Array.isArray(item.content)) {
      const text = item.content
        .filter((contentPart) => contentPart.type === "output_text")
        .map((contentPart) => contentPart.text)
        .join("");
      if (text) return text;
    }
  }
  return "";
}

function stripJsonFence(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```\w*\n/, "").replace(/```$/, "").trim();
  }
  return trimmed;
}

function parseJsonFromModel(text) {
  const cleaned = stripJsonFence(text);

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function normalizeBulletArray(value, maxItems = 12) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeIndices(value, upperBound) {
  if (!Array.isArray(value)) return [];
  const set = new Set();
  for (const raw of value) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) continue;
    if (parsed < 1 || parsed > upperBound) continue;
    set.add(parsed);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function chunkTextForNotion(text, maxLen = 1800) {
  const normalized = String(text || "").trim();
  if (!normalized) return [];

  const chunks = [];
  let remaining = normalized;

  while (remaining.length > maxLen) {
    let splitIndex = remaining.lastIndexOf("\n", maxLen);
    if (splitIndex < Math.floor(maxLen * 0.45)) {
      splitIndex = remaining.lastIndexOf(" ", maxLen);
    }
    if (splitIndex < 1) {
      splitIndex = maxLen;
    }

    chunks.push(remaining.slice(0, splitIndex).trim());
    remaining = remaining.slice(splitIndex).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

function headingBlock(content, level = 2) {
  const key = level === 3 ? "heading_3" : "heading_2";
  return {
    object: "block",
    type: key,
    [key]: {
      rich_text: [{ type: "text", text: { content } }]
    }
  };
}

function bulletBlock(content) {
  return {
    object: "block",
    type: "bulleted_list_item",
    bulleted_list_item: {
      rich_text: [{ type: "text", text: { content } }]
    }
  };
}

function paragraphBlock(content) {
  return {
    object: "block",
    type: "paragraph",
    paragraph: {
      rich_text: [{ type: "text", text: { content } }]
    }
  };
}

function toDataUrl(buffer, mimeType) {
  return `data:${mimeType};base64,${buffer.toString("base64")}`;
}

async function ensureUploadsDir() {
  await fs.mkdir(uploadsDir, { recursive: true });
}

async function preprocessImageForOcr(file) {
  try {
    const metadata = await sharp(file.buffer, { failOn: "none" }).metadata();

    let pipeline = sharp(file.buffer, { failOn: "none" })
      .rotate()
      .grayscale()
      .normalise()
      .sharpen();

    if ((metadata.width || 0) > 3000 || (metadata.height || 0) > 3000) {
      pipeline = pipeline.resize({
        width: 3000,
        height: 3000,
        fit: "inside",
        withoutEnlargement: true
      });
    }

    const processedBuffer = await pipeline
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4", mozjpeg: true })
      .toBuffer();

    return { buffer: processedBuffer, mimeType: "image/jpeg" };
  } catch {
    return { buffer: file.buffer, mimeType: file.mimetype || "image/jpeg" };
  }
}

async function getDatabaseInfo(databaseId) {
  const db = await notion.databases.retrieve({ database_id: databaseId });
  const entries = Object.entries(db.properties || {});
  const titleEntry = entries.find(([, value]) => value.type === "title");

  if (!titleEntry) {
    throw new Error("No title property found in the Notion database.");
  }

  const typeEntry = entries.find(([name, value]) => name === "Type" && value.type === "select");

  return {
    titleKey: titleEntry[0],
    hasTypeSelect: Boolean(typeEntry)
  };
}

async function extractTranscriptionFromImage(file) {
  const preprocessed = await preprocessImageForOcr(file);
  const imageDataUrl = toDataUrl(preprocessed.buffer, preprocessed.mimeType);

  const response = await openai.responses.create({
    model: OCR_MODEL,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text:
              "Read this handwritten journal page and return strict JSON only with keys: title, transcription, uncertain_spans. Preserve line breaks in transcription. Do not summarize or rewrite text. uncertain_spans should contain short excerpts that are unclear; use an empty array if everything is clear."
          },
          {
            type: "input_image",
            image_url: imageDataUrl
          }
        ]
      }
    ]
  });

  const rawText = getOutputText(response);
  const parsed = parseJsonFromModel(rawText);

  if (!parsed) {
    return {
      title: "",
      transcription: String(rawText || "").trim(),
      uncertainSpans: []
    };
  }

  return {
    title: String(parsed.title || "").trim(),
    transcription: String(parsed.transcription || "").trim(),
    uncertainSpans: normalizeBulletArray(parsed.uncertain_spans, 20)
  };
}

async function summarizeAndGroupEntries(entries) {
  const mergedTranscription = entries
    .map((entry, index) => `Image ${index + 1}:\n${entry.transcription || "(No text detected)"}`)
    .join("\n\n---\n\n");

  const response = await openai.responses.create({
    model: ANALYSIS_MODEL,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text:
              "You are grouping journal transcriptions from multiple images. Default to ONE group that merges all images unless there is a clear break (new date, new title, or clearly separate entry). Return strict JSON only with key groups: array of objects with keys title, summary_bullets, action_points, transcription, image_indices. image_indices are 1-based integers referencing image order."
          },
          {
            type: "input_text",
            text: mergedTranscription
          }
        ]
      }
    ]
  });

  const parsed = parseJsonFromModel(getOutputText(response));

  if (!parsed?.groups || !Array.isArray(parsed.groups) || !parsed.groups.length) {
    return null;
  }

  const fallbackTitle = entries[0]?.title || `Journal Entry ${new Date().toLocaleDateString()}`;

  const groups = parsed.groups
    .map((rawGroup) => {
      const indices = normalizeIndices(rawGroup.image_indices, entries.length);
      const resolvedIndices = indices.length
        ? indices
        : Array.from({ length: entries.length }, (_, index) => index + 1);
      const sourceEntries = resolvedIndices.map((index) => entries[index - 1]).filter(Boolean);

      const transcription = String(rawGroup.transcription || "").trim() ||
        sourceEntries.map((entry) => entry.transcription).filter(Boolean).join("\n\n");

      const uncertainSpans = sourceEntries.flatMap((entry) => entry.uncertainSpans || []);

      return {
        title: String(rawGroup.title || "").trim() || fallbackTitle,
        summaryBullets: normalizeBulletArray(rawGroup.summary_bullets),
        actionPoints: normalizeBulletArray(rawGroup.action_points),
        transcription,
        imageUrls: sourceEntries.map((entry) => entry.imageUrl).filter(Boolean),
        uncertainSpans: Array.from(new Set(uncertainSpans)).slice(0, 12)
      };
    })
    .filter((group) => group.summaryBullets.length || group.actionPoints.length || group.transcription);

  return groups.length ? groups : null;
}

async function summarizeAsSingleGroup(entries) {
  const mergedTranscription = entries.map((entry) => entry.transcription).filter(Boolean).join("\n\n");

  const response = await openai.responses.create({
    model: ANALYSIS_MODEL,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text:
              "Summarize this journal text. Return strict JSON only with keys: title, summary_bullets, action_points. Keep bullets concise and practical."
          },
          {
            type: "input_text",
            text: mergedTranscription || "No transcription extracted"
          }
        ]
      }
    ]
  });

  const parsed = parseJsonFromModel(getOutputText(response));
  const fallbackTitle = entries[0]?.title || `Journal Entry ${new Date().toLocaleDateString()}`;

  return [
    {
      title: String(parsed?.title || "").trim() || fallbackTitle,
      summaryBullets: normalizeBulletArray(parsed?.summary_bullets),
      actionPoints: normalizeBulletArray(parsed?.action_points),
      transcription: mergedTranscription,
      imageUrls: entries.map((entry) => entry.imageUrl).filter(Boolean),
      uncertainSpans: Array.from(new Set(entries.flatMap((entry) => entry.uncertainSpans || []))).slice(0, 12)
    }
  ];
}

async function createNotionPage({ title, groups }) {
  const { titleKey, hasTypeSelect } = await getDatabaseInfo(NOTION_DATABASE_ID);

  const children = [];

  groups.forEach((group, index) => {
    const showGroupHeading = groups.length > 1;
    const sectionTitle = group.title || `Entry ${index + 1}`;

    if (showGroupHeading) {
      children.push(headingBlock(sectionTitle, 2));
    }

    const subHeadingLevel = showGroupHeading ? 3 : 2;

    if (group.summaryBullets.length) {
      children.push(headingBlock("Summary", subHeadingLevel));
      group.summaryBullets.forEach((bullet) => children.push(bulletBlock(bullet)));
    }

    if (group.actionPoints.length) {
      children.push(headingBlock("Action Points", subHeadingLevel));
      group.actionPoints.forEach((bullet) => children.push(bulletBlock(bullet)));
    }

    if (group.uncertainSpans?.length) {
      children.push(headingBlock("Review Needed", subHeadingLevel));
      group.uncertainSpans.forEach((span) => children.push(bulletBlock(span)));
    }

    if (group.transcription) {
      children.push(headingBlock("Original Text", subHeadingLevel));
      chunkTextForNotion(group.transcription).forEach((chunk) => children.push(paragraphBlock(chunk)));
    }

    group.imageUrls.forEach((imageUrl) => {
      children.push({
        object: "block",
        type: "image",
        image: { type: "external", external: { url: imageUrl } }
      });
    });
  });

  const properties = {
    [titleKey]: {
      title: [{ type: "text", text: { content: title } }]
    }
  };

  if (hasTypeSelect) {
    properties.Type = {
      select: { name: "Journal" }
    };
  }

  return notion.pages.create({
    parent: { database_id: NOTION_DATABASE_ID },
    properties,
    children
  });
}

app.get("/health", async (req, res) => {
  try {
    if (!NOTION_TOKEN || !NOTION_DATABASE_ID) {
      return res.status(400).json({
        ok: false,
        error: "Missing NOTION_TOKEN or NOTION_DATABASE_ID env vars."
      });
    }

    const db = await notion.databases.retrieve({ database_id: NOTION_DATABASE_ID });

    return res.json({
      ok: true,
      database_id: db.id,
      title: db.title?.[0]?.plain_text || "Untitled"
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: error?.message || "Unexpected error"
    });
  }
});

function getPublicBaseUrl(req) {
  if (PUBLIC_BASE_URL) {
    return PUBLIC_BASE_URL.replace(/\/$/, "");
  }

  const forwardedProto = req.headers["x-forwarded-proto"];
  const forwardedHost = req.headers["x-forwarded-host"];
  const proto = forwardedProto ? forwardedProto.split(",")[0] : req.protocol;
  const host = forwardedHost ? forwardedHost.split(",")[0] : req.headers.host;

  if (!host) return "";
  if (host.includes("localhost") || host.includes("127.0.0.1")) return "";

  return `${proto}://${host}`;
}

app.post("/upload", upload.array("journal", 10), async (req, res) => {
  try {
    if (!OPENAI_API_KEY || !NOTION_TOKEN || !NOTION_DATABASE_ID) {
      return res.status(400).json({
        error: "Missing OPENAI_API_KEY, NOTION_TOKEN, or NOTION_DATABASE_ID env vars."
      });
    }

    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ error: "No images uploaded." });
    }

    await ensureUploadsDir();

    const baseUrl = getPublicBaseUrl(req);
    const entries = [];

    for (const file of files) {
      const ext = file.mimetype.split("/")[1] || "jpg";
      const filename = `journal-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
      const filepath = path.join(uploadsDir, filename);
      await fs.writeFile(filepath, file.buffer);

      const imageUrl = baseUrl ? `${baseUrl}/uploads/${filename}` : "";
      const extracted = await extractTranscriptionFromImage(file);

      entries.push({
        title: extracted.title || `Journal Entry ${new Date().toLocaleDateString()}`,
        transcription: extracted.transcription,
        uncertainSpans: extracted.uncertainSpans,
        imageUrl
      });
    }

    let groups = await summarizeAndGroupEntries(entries);
    if (!groups) {
      groups = await summarizeAsSingleGroup(entries);
    }

    const pageTitle = groups[0]?.title || `Journal Entry ${new Date().toLocaleDateString()}`;
    const page = await createNotionPage({ title: pageTitle, groups });

    return res.json({
      ok: true,
      page_id: page.id,
      groups_count: groups.length,
      image_urls: entries.map((entry) => entry.imageUrl || null)
    });
  } catch (error) {
    return res.status(500).json({
      error: error?.message || "Unexpected error"
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
