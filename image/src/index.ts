#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// ---- Setup ----------------------------------------------------------------

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("Missing GEMINI_API_KEY environment variable.");
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey });

// Model to use. gemini-3.1-flash-image ("Nano Banana 2") is Google's
// recommended default: strong quality/cost/speed balance and good at
// multi-image reference blending (photo + tile sample), which is exactly
// what edit_image below needs. Swap to "gemini-3-pro-image" if a specific
// job needs the higher-fidelity/pro model instead.
const DEFAULT_MODEL = "gemini-3.1-flash-image";

// Where generated/edited images get saved on disk, in addition to being
// returned inline to Claude.
//
// Important: this is deliberately anchored to this script's own location,
// not process.cwd(). Claude Desktop spawns MCP servers with an unpredictable
// working directory (on Windows this has been observed to be C:\Windows\system32,
// which isn't writable and causes an EPERM error on startup). Anchoring to
// the script file itself makes this reliable regardless of how it's launched.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_DIR = process.env.NANO_BANANA_OUTPUT_DIR ?? path.join(__dirname, "..", "generated-images");
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function mimeTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      throw new Error(`Unsupported image extension: ${ext}`);
  }
}

function readImageAsBase64(filePath: string): { data: string; mimeType: string } {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Image file not found: ${resolved}`);
  }
  const bytes = fs.readFileSync(resolved);
  return { data: bytes.toString("base64"), mimeType: mimeTypeFromPath(resolved) };
}

function saveGeneratedImage(base64Data: string, label: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${label}-${timestamp}.png`;
  const outPath = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(outPath, Buffer.from(base64Data, "base64"));
  return outPath;
}

// @google/genai v2's Interaction has a `steps` array (renamed from v1's
// `outputs`), each discriminated by `type`. Model-generated content lives in
// the "model_output" step(s), itself a `content` array of ~18 content kinds
// (text, image, audio, function calls, etc.) discriminated by their own
// `type` field. Pull out the first item of the kind we asked for.
function modelOutputContent(steps: unknown): unknown[] {
  if (!Array.isArray(steps)) return [];
  const content: unknown[] = [];
  for (const step of steps) {
    if (step && typeof step === "object" && (step as any).type === "model_output" && Array.isArray((step as any).content)) {
      content.push(...(step as any).content);
    }
  }
  return content;
}

function extractOutputImage(steps: unknown): { data: string } | undefined {
  for (const item of modelOutputContent(steps)) {
    if (item && typeof item === "object" && (item as any).type === "image" && typeof (item as any).data === "string") {
      return { data: (item as any).data };
    }
  }
  return undefined;
}

function extractOutputText(steps: unknown): string | undefined {
  const texts: string[] = [];
  for (const item of modelOutputContent(steps)) {
    if (item && typeof item === "object" && (item as any).type === "text" && typeof (item as any).text === "string") {
      texts.push((item as any).text);
    }
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

// ---- Server -----------------------------------------------------------------

const server = new McpServer({
  name: "gemini-image-mcp",
  version: "1.0.0",
});

// --- Tool: generate_image ---------------------------------------------------
// Pure text-to-image generation, no starting photo.

server.registerTool(
  "generate_image",
  {
    title: "Generate image",
    description:
      "Generate a new image from a text prompt using Gemini's Nano Banana image model. " +
      "Use this when there is no existing photo to edit - e.g. mood boards, concept art, " +
      "reference imagery. For editing a real photo, use edit_image instead.",
    inputSchema: {
      prompt: z.string().describe("Detailed description of the image to generate."),
      aspect_ratio: z
        .enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"])
        .optional()
        .describe("Output aspect ratio. Defaults to 1:1 if omitted."),
      label: z
        .string()
        .optional()
        .describe("Short label used in the saved filename, e.g. 'subway-tile-concept'."),
    },
  },
  async ({ prompt, aspect_ratio, label }) => {
    const interaction = await ai.interactions.create({
      model: DEFAULT_MODEL,
      input: prompt,
      response_modalities: ["image"],
      ...(aspect_ratio ? { generation_config: { image_config: { aspect_ratio } } } : {}),
    });

    const image = extractOutputImage(interaction.steps);
    if (!image) {
      return {
        content: [{ type: "text", text: "Gemini did not return an image. It may have declined the prompt." }],
        isError: true,
      };
    }

    const savedPath = saveGeneratedImage(image.data, label ?? "generated");

    return {
      content: [
        { type: "text", text: `Image generated and saved to ${savedPath}` },
        { type: "image", data: image.data, mimeType: "image/png" },
      ],
    };
  }
);

// --- Tool: edit_image --------------------------------------------------------
// Takes a flexible set of one or more images (room angles, tile/style
// references, or any mix) and edits/combines them per the prompt. No fixed
// "base" image - the prompt describes each image's role. This is the core
// tool for before/after visualizations such as swapping materials in a photo.

server.registerTool(
  "edit_image",
  {
    title: "Edit image",
    description:
      "Edit or combine one or more images using Gemini's Nano Banana image model. Accepts a " +
      "flexible set of input images - this could be a single bathroom photo, several angles of the " +
      "same room, a room photo plus tile reference photos, or any other mix. There's no fixed " +
      "'base' image; use the prompt to describe what each image is and what should happen, e.g. " +
      "'the first image shows the bathroom from the doorway, the second is a close-up of the shower " +
      "wall, the third is a photo of the tile sample - apply the tile from the third image to the " +
      "shower wall shown in the first two, keep fixtures, lighting, and layout unchanged.'",
    inputSchema: {
      image_paths: z
        .array(z.string())
        .min(1)
        .max(9)
        .describe(
          "Paths to all images involved in this edit, in the order you want to reference them " +
          "in the prompt (e.g. 'the first image... the second image...'). Can be multiple angles " +
          "of the same room, a room photo plus tile/style references, or any other combination."
        ),
      prompt: z
        .string()
        .describe(
          "Editing instructions. Describe what each input image is (by position - 'first image', " +
          "'second image', etc.) and be explicit about what should change vs. stay the same."
        ),
      aspect_ratio: z
        .enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"])
        .optional()
        .describe("Output aspect ratio. Defaults to matching the first input image."),
      label: z
        .string()
        .optional()
        .describe("Short label used in the saved filename, e.g. 'smith-bathroom-herringbone'."),
    },
  },
  async ({ image_paths, prompt, aspect_ratio, label }) => {
    const input: Array<Record<string, unknown>> = image_paths.map((p) => {
      const img = readImageAsBase64(p);
      return { type: "image", data: img.data, mime_type: img.mimeType };
    });

    input.push({ type: "text", text: prompt });

    const interaction = await ai.interactions.create({
      model: DEFAULT_MODEL,
      // The SDK's `input` overloads don't cleanly express "array of Content_2
      // items" vs. its unrelated `Step[]` shape (used for replaying prior
      // interaction steps) - both are plausible matches for a loosely-typed
      // object array, so TS picks the wrong one. Cast past it; these are
      // genuine ImageContent/TextContent items, verified against the live API.
      input: input as any,
      response_modalities: ["image"],
      ...(aspect_ratio ? { generation_config: { image_config: { aspect_ratio } } } : {}),
    });

    const image = extractOutputImage(interaction.steps);
    if (!image) {
      return {
        content: [{ type: "text", text: "Gemini did not return an image. It may have declined the prompt." }],
        isError: true,
      };
    }

    const savedPath = saveGeneratedImage(image.data, label ?? "edited");

    return {
      content: [
        { type: "text", text: `Edited image saved to ${savedPath}` },
        { type: "image", data: image.data, mimeType: "image/png" },
      ],
    };
  }
);

// --- Tool: analyze_image ------------------------------------------------------
// Sends an image to Gemini for a text description or critique against a
// question/criteria. Note: for one-off review right after a generate_image or
// edit_image call, Claude can usually just look at the returned image directly
// with its own vision - this tool is mainly useful when you want the server
// itself to run a pass/fail-style check as part of an unattended batch, rather
// than relying on Claude to review each result in the loop.

server.registerTool(
  "analyze_image",
  {
    title: "Analyze image",
    description:
      "Use Gemini to describe or critique an image against a question or set of criteria. " +
      "Useful for automated checks in a batch pipeline (e.g. 'does this match the reference tile " +
      "pattern?'). For a single result you're reviewing yourself in the moment, it's usually faster " +
      "to just look at the image directly instead of calling this.",
    inputSchema: {
      image_path: z.string().describe("Path to the image to analyze."),
      question: z
        .string()
        .optional()
        .describe(
          "What to check or describe, e.g. 'Does the tile pattern match the reference image? " +
          "Are the fixtures and lighting unchanged?' Defaults to a general description if omitted."
        ),
    },
  },
  async ({ image_path, question }) => {
    const image = readImageAsBase64(image_path);
    const prompt =
      question ??
      "Describe this image in detail, including composition, style, and any text visible in it.";

    const input: Array<Record<string, unknown>> = [
      { type: "image", data: image.data, mime_type: image.mimeType },
      { type: "text", text: prompt },
    ];

    const interaction = await ai.interactions.create({
      model: DEFAULT_MODEL,
      input: input as any,
      response_modalities: ["text"],
    });

    const text = extractOutputText(interaction.steps);
    if (!text) {
      return {
        content: [{ type: "text", text: "Gemini did not return a text response." }],
        isError: true,
      };
    }

    return {
      content: [{ type: "text", text }],
    };
  }
);

// ---- Start ------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("nano-banana-mcp server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error starting nano-banana-mcp:", err);
  process.exit(1);
});
