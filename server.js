import "dotenv/config";
import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs/promises";
import OpenAI from "openai";
import { Client as NotionClient } from "@notionhq/client";

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const NOTION_TOKEN = process.env.NOTION_TOKEN || "";
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID || "";
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";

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
        .filter((c) => c.type === "output_text")
        .map((c) => c.text)
        .join("");
      if (text) return text;
    }
  }
  return "";
}

function stripJsonFence(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```\w*\n/, "").replace(/```$/, "").trim();
  }
  return trimmed;
}

async function ensureUploadsDir() {
  await fs.mkdir(uploadsDir, { recursive: true });
}

async function getDatabaseInfo(databaseId) {
  const db = await notion.databases.retrieve({ database_id: databaseId });
  const entries = Object.entries(db.properties || {});
  const titleEntry = entries.find(([, value]) => value.type === "title");
  if (!titleEntry) {
    throw new Error("No title property found in the Notion database.");
  }
  const typeEntry = entries.find(
    ([name, value]) => name === "Type" && value.type === "select"
  );
  return {
    titleKey: titleEntry[0],
    hasTypeSelect: Boolean(typeEntry)
  };
}

async function createNotionPage({ title, groups }) {
  const { titleKey, hasTypeSelect } = await getDatabaseInfo(NOTION_DATABASE_ID);

  const children = [];

  groups.forEach((group, index) => {
    const showGroupHeading = groups.length > 1;
    if (showGroupHeading) {
      const label = group.title || `Entry ${index + 1}`;
      children.push({
        object: "block",
        type: "heading_2",
        heading_2: { rich_text: [{ type: "text", text: { content: label } }] }
      });
    }

    if (group.summaryBullets.length) {
      children.push({
        object: "block",
        type: showGroupHeading ? "heading_3" : "heading_2",
        heading_3: showGroupHeading
          ? { rich_text: [{ type: "text", text: { content: "Summary" } }] }
          : undefined,
        heading_2: showGroupHeading
          ? undefined
          : { rich_text: [{ type: "text", text: { content: "Summary" } }] }
      });
      for (const bullet of group.summaryBullets) {
        children.push({
          object: "block",
          type: "bulleted_list_item",
          bulleted_list_item: { rich_text: [{ type: "text", text: { content: bullet } }] }
        });
      }
    }

    if (group.actionPoints.length) {
      children.push({
        object: "block",
        type: showGroupHeading ? "heading_3" : "heading_2",
        heading_3: showGroupHeading
          ? { rich_text: [{ type: "text", text: { content: "Action Points" } }] }
          : undefined,
        heading_2: showGroupHeading
          ? undefined
          : { rich_text: [{ type: "text", text: { content: "Action Points" } }] }
      });
      for (const bullet of group.actionPoints) {
        children.push({
          object: "block",
          type: "bulleted_list_item",
          bulleted_list_item: { rich_text: [{ type: "text", text: { content: bullet } }] }
        });
      }
    }

    if (group.transcription) {
      children.push({
        object: "block",
        type: showGroupHeading ? "heading_3" : "heading_2",
        heading_3: showGroupHeading
          ? { rich_text: [{ type: "text", text: { content: "Original Text" } }] }
          : undefined,
        heading_2: showGroupHeading
          ? undefined
          : { rich_text: [{ type: "text", text: { content: "Original Text" } }] }
      });
      children.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: [{ type: "text", text: { content: group.transcription } }] }
      });
    }

    for (const imageUrl of group.imageUrls || []) {
      if (!imageUrl) continue;
      children.push({
        object: "block",
        type: "image",
        image: { type: "external", external: { url: imageUrl } }
      });
    }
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

      const dataUrl = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;

      const response = await openai.responses.create({
        model: "gpt-4o-mini",
        input: [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: "You are an assistant that reads a handwritten journal image and outputs JSON with keys: title, summary_bullets, action_points, transcription. Use short bullet items, preserve meaning, and do not include markdown or extra text."
              },
              {
                type: "input_image",
                image_url: dataUrl
              }
            ]
          }
        ]
      });

      const rawText = stripJsonFence(getOutputText(response));
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        return res.status(500).json({
          error: "Failed to parse model output as JSON.",
          raw: rawText
        });
      }

      const title = parsed.title || `Journal Entry ${new Date().toLocaleDateString()}`;
      const summaryBullets = Array.isArray(parsed.summary_bullets) ? parsed.summary_bullets : [];
      const actionPoints = Array.isArray(parsed.action_points) ? parsed.action_points : [];
      const transcription = parsed.transcription || "";

      const imageUrl = baseUrl ? `${baseUrl}/uploads/${filename}` : "";

      entries.push({
        title,
        summaryBullets,
        actionPoints,
        transcription,
        imageUrl
      });
    }

    const combinedText = entries
      .map((entry, index) => `Image ${index + 1}:\n${entry.transcription}`)
      .join("\n\n---\n\n");

    const decisionResponse = await openai.responses.create({
      model: "gpt-4o-mini",
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text:
                "You are grouping handwritten journal transcriptions. Default to ONE group that merges all text unless there is a clear logical break (new date, new title, or obviously separate entry). Output strict JSON with key groups: array of {title, summary_bullets, action_points, transcription, image_indices}. image_indices are 1-based indices of images included in that group. Keep bullets short."
            },
            {
              type: "input_text",
              text: combinedText
            }
          ]
        }
      ]
    });

    const decisionRaw = stripJsonFence(getOutputText(decisionResponse));
    let grouped;
    try {
      grouped = JSON.parse(decisionRaw);
    } catch (err) {
      grouped = null;
    }

    const fallbackTitle =
      entries[0]?.title || `Journal Entry ${new Date().toLocaleDateString()}`;

    let groups = [];
    if (grouped?.groups?.length) {
      groups = grouped.groups.map((group) => {
        const indices = Array.isArray(group.image_indices) ? group.image_indices : [];
        const imageUrls = indices
          .map((i) => entries[i - 1]?.imageUrl)
          .filter(Boolean);
        return {
          title: group.title || fallbackTitle,
          summaryBullets: Array.isArray(group.summary_bullets) ? group.summary_bullets : [],
          actionPoints: Array.isArray(group.action_points) ? group.action_points : [],
          transcription: group.transcription || "",
          imageUrls
        };
      });
    }

    if (!groups.length) {
      const mergedText = entries.map((entry) => entry.transcription).join("\n\n");
      const mergedSummary = entries.flatMap((entry) => entry.summaryBullets);
      const mergedActions = entries.flatMap((entry) => entry.actionPoints);
      groups = [
        {
          title: fallbackTitle,
          summaryBullets: mergedSummary,
          actionPoints: mergedActions,
          transcription: mergedText,
          imageUrls: entries.map((entry) => entry.imageUrl).filter(Boolean)
        }
      ];
    }

    const pageTitle = groups[0]?.title || fallbackTitle;

    const page = await createNotionPage({
      title: pageTitle,
      groups
    });

    return res.json({
      ok: true,
      page_id: page.id,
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
