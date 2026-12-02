#!/usr/bin/env node
/**
 * video-mcp — Gemini Omni Flash video generation + editing as MCP tools for Claude.
 *
 * Tools
 *   generate_video     text (and optional reference images) -> new video
 *   edit_video         edit a previous take, an uploaded clip (<=10s), or a prior interaction
 *   get_video_status   check / wait for a running job
 *   list_videos        list saved takes
 *
 * Video jobs take minutes, so generate/edit start a background job and wait up to
 * ~50s for it. If it isn't done yet they return "running" and Claude calls
 * get_video_status. This keeps every MCP call well under the client timeout.
 *
 * Every result is saved as take-NNN_<slug>.mp4 next to index.json, so you can say
 * "go back to take 2" and Claude can edit from that exact take.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

// ---- Setup ----------------------------------------------------------------

// Anchor paths to this script, NOT process.cwd(). Claude Desktop on Windows starts
// servers with C:\Windows\system32 as the working directory (that caused the EPERM
// crash with the image server).
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("Missing GEMINI_API_KEY environment variable.");
  process.exit(1);
}

const MODEL = process.env.VIDEO_MODEL ?? "gemini-omni-1.1-flash";
const OUT_DIR = process.env.VIDEO_MCP_OUTPUT_DIR
  ? path.resolve(process.env.VIDEO_MCP_OUTPUT_DIR)
  : path.resolve(__dirname, "..", "generated-videos");
fs.mkdirSync(OUT_DIR, { recursive: true });
const INDEX_PATH = path.join(OUT_DIR, "index.json");

const MAX_WAIT_SECONDS = 55; // never block an MCP call longer than this
const FILE_POLL_MS = 3000;
const FILE_TIMEOUT_MS = 5 * 60 * 1000;

// The Interactions API surface is newer than most typings, so the client is untyped on purpose.
const ai: any = new GoogleGenAI({ apiKey });

// ---- Take index (persisted so edits can chain across restarts) --------------

type Entry = {
  take: number;
  job_id: string;
  kind: "generate" | "edit";
  status: "running" | "done" | "error";
  prompt: string;
  params: Record<string, unknown>;
  parent_take?: number;
  source_video?: string;
  interaction_id?: string;
  file?: string;
  error?: string;
  created: string;
  finished?: string;
};

function loadIndex(): Entry[] {
  try {
    return JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")) as Entry[];
  } catch {
    return [];
  }
}

const entries: Entry[] = loadIndex();
for (const e of entries) {
  if (e.status === "running") {
    e.status = "error";
    e.error = "Server restarted while this job was running. Run it again.";
  }
}

function saveIndex(): void {
  fs.writeFileSync(INDEX_PATH, JSON.stringify(entries, null, 2));
}
saveIndex();

const jobs = new Map<string, Promise<void>>();

function nextTake(): number {
  return entries.reduce((m, e) => Math.max(m, e.take), 0) + 1;
}

// ---- Helpers ----------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || "video";
}

function imageMime(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  throw new Error(`Unsupported image type "${ext}" for ${file} (use png, jpg or webp).`);
}

function videoMime(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  throw new Error(`Unsupported video type "${ext}" for ${file} (use mp4, mov or webm).`);
}

function findVideo(node: any, depth = 0): any | null {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (node.type === "video" && (node.data || node.uri)) return node;
  const kids = Array.isArray(node) ? node : Object.values(node);
  for (const k of kids) {
    const f = findVideo(k, depth + 1);
    if (f) return f;
  }
  return null;
}

async function waitForActive(name: string): Promise<any> {
  const start = Date.now();
  for (;;) {
    const f = await ai.files.get({ name });
    const state = String(f?.state ?? "").toUpperCase();
    if (!state || state.includes("ACTIVE")) return f;
    if (state.includes("FAILED")) throw new Error(`Google could not process file ${name}.`);
    if (Date.now() - start > FILE_TIMEOUT_MS) throw new Error(`Timed out waiting for file ${name}.`);
    await sleep(FILE_POLL_MS);
  }
}

async function saveVideoNode(node: any, dest: string): Promise<void> {
  if (node.data) {
    fs.writeFileSync(dest, Buffer.from(node.data, "base64"));
  } else {
    const uri: string = node.uri;
    const id = uri.split("?")[0].split("/").pop()!.replace(/:download$/, "");
    const name = `files/${id}`;
    await waitForActive(name);
    try {
      await ai.files.download({ file: name, downloadPath: dest });
    } catch (e: any) {
      console.error("files.download failed, falling back to a direct HTTP download:", e?.message ?? e);
      const url = uri.includes("alt=media") ? uri : uri + (uri.includes("?") ? "&" : "?") + "alt=media";
      // Safety: only ever send the API key to Google's own API host.
      if (new URL(url).hostname !== "generativelanguage.googleapis.com") {
        throw new Error("Refusing to download from an unexpected host.");
      }
      const res = await fetch(url, { headers: { "x-goog-api-key": apiKey as string } });
      if (!res.ok) throw new Error(`Video download failed: HTTP ${res.status}`);
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    }
  }
  const size = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
  if (size < 1024) throw new Error(`Downloaded video looks empty (${size} bytes).`);
}

function responseFormat(aspect?: string, resolution?: string): any {
  const rf: any = { type: "video", delivery: "uri" };
  if (aspect) rf.aspect_ratio = aspect;
  if (resolution) rf.resolution = resolution;
  return rf;
}

async function callOmni(body: any): Promise<{ id?: string; node: any }> {
  if (!ai.interactions?.create) {
    throw new Error(
      "This version of @google/genai has no Interactions API. Run `npm install @google/genai@latest` then `npm run build`."
    );
  }
  const interaction = await ai.interactions.create(body);
  const ov = interaction?.output_video;
  const node = ov && (ov.data || ov.uri) ? ov : findVideo(interaction);
  if (!node) {
    throw new Error("The model returned no video. Response: " + JSON.stringify(interaction)?.slice(0, 800));
  }
  return { id: interaction?.id, node };
}

function startJob(entry: Entry, work: () => Promise<void>): Promise<void> {
  const p = (async () => {
    try {
      await work();
      entry.status = "done";
    } catch (e: any) {
      entry.status = "error";
      entry.error = String(e?.message ?? e);
      console.error(`[take ${entry.take}] failed:`, entry.error);
    } finally {
      entry.finished = new Date().toISOString();
      saveIndex();
    }
  })();
  jobs.set(entry.job_id, p);
  return p;
}

async function waitFor(p: Promise<void> | undefined, seconds: number): Promise<void> {
  if (!p) return;
  await Promise.race([p, sleep(Math.max(0, Math.min(seconds, MAX_WAIT_SECONDS)) * 1000)]);
}

function summarize(e: Entry): string {
  const lines: string[] = [`Take ${e.take} (${e.kind}): ${e.status.toUpperCase()}`];
  if (e.status === "running") {
    lines.push(`Still generating. Call get_video_status with take=${e.take} in a minute.`);
  }
  if (e.status === "done") {
    lines.push(`File: ${e.file}`);
    if (e.interaction_id) lines.push(`Interaction ID: ${e.interaction_id}`);
  }
  if (e.status === "error") lines.push(`Error: ${e.error}`);
  if (e.parent_take) lines.push(`Edited from take ${e.parent_take}`);
  if (e.source_video) lines.push(`Source clip: ${e.source_video}`);
  lines.push(`Prompt: ${e.prompt}`);
  return lines.join("\n");
}

function newEntry(kind: Entry["kind"], prompt: string, params: Record<string, unknown>): Entry {
  const e: Entry = {
    take: nextTake(),
    job_id: randomUUID(),
    kind,
    status: "running",
    prompt,
    params,
    created: new Date().toISOString(),
  };
  entries.push(e);
  saveIndex();
  return e;
}

function destFor(e: Entry): string {
  const name = `take-${String(e.take).padStart(3, "0")}_${slug(e.prompt)}.mp4`;
  return path.join(OUT_DIR, name);
}

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

// ---- Server -----------------------------------------------------------------

const server = new McpServer({ name: "gemini-video-mcp", version: "1.0.0" });

const aspectSchema = z.enum(["9:16", "16:9"]);
const resolutionSchema = z.enum(["360p", "720p", "1080p", "4k"]);
const waitSchema = z
  .number()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .default(50)
  .describe("Seconds to wait for the result before returning 'running' (max 55).");

server.tool(
  "generate_video",
  "Generate a new video with Gemini Omni Flash from a text prompt, optionally starting from an image (first_frame), " +
    "morphing between two images (first_frame + last_frame), or using subject references (reference_images). " +
    "Costs money per second of video (about $0.10/s at 720p). " +
    "Put any on-screen text in quotes in the prompt. With first_frame + last_frame, describe the transition between them " +
    "(e.g. 'A smooth cinematic transition from a wide shot of the product on a table to a close-up of its label'). " +
    "If the job isn't finished in time it returns 'running'; then call get_video_status.",
  {
    prompt: z.string().describe("What the video should show. Keep it concrete and visual."),
    aspect_ratio: aspectSchema.default("9:16").describe("9:16 for phones (default), 16:9 for landscape."),
    resolution: resolutionSchema.default("720p").describe("360p is cheapest; 1080p/4k are upscaled."),
    first_frame: z
      .string()
      .optional()
      .describe("Absolute path to an image the video should START on (png/jpg/webp). Describe the motion in the prompt."),
    last_frame: z
      .string()
      .optional()
      .describe("Absolute path to an image the video should END on. Requires first_frame. The prompt should describe the transition."),
    reference_images: z
      .array(z.string())
      .optional()
      .describe("Absolute paths to png/jpg/webp images used as subject/style references. Not combinable with first_frame/last_frame."),
    wait_seconds: waitSchema,
  },
  async ({ prompt, aspect_ratio, resolution, first_frame, last_frame, reference_images, wait_seconds }) => {
    try {
      if (last_frame && !first_frame) return fail("last_frame needs first_frame as well.");
      if ((first_frame || last_frame) && reference_images?.length) {
        return fail("Use either first_frame/last_frame or reference_images, not both.");
      }
      // Order matters to the model: first frame, then last frame, then any references, then the text.
      const imageFiles = [first_frame, last_frame, ...(reference_images ?? [])].filter((p): p is string => !!p);
      const parts: any[] = [];
      for (const img of imageFiles) {
        const p = path.resolve(img);
        if (!fs.existsSync(p)) return fail(`Image not found: ${p}`);
        parts.push({ type: "image", data: fs.readFileSync(p).toString("base64"), mime_type: imageMime(p) });
      }
      const input: any = parts.length ? [...parts, { type: "text", text: prompt }] : prompt;

      const entry = newEntry("generate", prompt, { aspect_ratio, resolution, first_frame, last_frame, reference_images });
      const done = startJob(entry, async () => {
        const { id, node } = await callOmni({
          model: MODEL,
          input,
          response_format: responseFormat(aspect_ratio, resolution),
        });
        entry.interaction_id = id;
        const dest = destFor(entry);
        await saveVideoNode(node, dest);
        entry.file = dest;
      });
      await waitFor(done, wait_seconds);
      return ok(summarize(entry));
    } catch (e: any) {
      return fail(`generate_video failed: ${e?.message ?? e}`);
    }
  }
);

server.tool(
  "edit_video",
  "Edit a video with Gemini Omni Flash. Give EXACTLY ONE source: source_take (a take number from this server — " +
    "best for follow-up edits), video_path (an absolute path to your own clip, 10 seconds or less, mp4/mov/webm), " +
    "or previous_interaction_id. Make ONE change per call, keep the prompt short, and end with " +
    "'Keep everything else the same.' Put exact on-screen text in quotes.",
  {
    prompt: z.string().describe("One short sentence naming the change, e.g. 'Change the label to read \"10 17 27\". Keep everything else the same.'"),
    source_take: z.number().int().optional().describe("Take number to edit from (must be finished)."),
    video_path: z.string().optional().describe("Absolute path to a local clip (<=10s) to upload and edit."),
    previous_interaction_id: z.string().optional().describe("Interaction ID from an earlier result."),
    aspect_ratio: aspectSchema.optional(),
    resolution: resolutionSchema.optional(),
    wait_seconds: waitSchema,
  },
  async ({ prompt, source_take, video_path, previous_interaction_id, aspect_ratio, resolution, wait_seconds }) => {
    try {
      const given = [source_take, video_path, previous_interaction_id].filter((v) => v !== undefined);
      if (given.length !== 1) {
        return fail("Provide exactly one of source_take, video_path, or previous_interaction_id.");
      }

      const parent: Entry | undefined =
        source_take !== undefined ? entries.find((e) => e.take === source_take) : undefined;
      if (source_take !== undefined) {
        if (!parent) return fail(`No take ${source_take}. Use list_videos to see takes.`);
        if (parent.status !== "done" || !parent.interaction_id) {
          return fail(`Take ${source_take} isn't a finished take with an interaction ID (status: ${parent.status}).`);
        }
      }
      const chainId: string | undefined = parent?.interaction_id ?? previous_interaction_id;

      const localVideo: string | undefined = video_path !== undefined ? path.resolve(video_path) : undefined;
      if (localVideo !== undefined) {
        if (!fs.existsSync(localVideo)) return fail(`Video not found: ${localVideo}`);
        videoMime(localVideo); // validates the extension early
      }

      const entry = newEntry("edit", prompt, { aspect_ratio, resolution, source_take, video_path, previous_interaction_id });
      entry.parent_take = parent?.take;
      entry.source_video = localVideo;

      const done = startJob(entry, async () => {
        let body: any;
        if (localVideo) {
          const uploaded = await ai.files.upload({ file: localVideo, config: { mimeType: videoMime(localVideo) } });
          const ready = await waitForActive(uploaded.name);
          body = {
            model: MODEL,
            input: [
              { type: "video", uri: ready.uri ?? uploaded.uri },
              { type: "text", text: prompt },
            ],
          };
        } else {
          body = { model: MODEL, input: prompt, previous_interaction_id: chainId };
        }
        const rf = aspect_ratio || resolution ? responseFormat(aspect_ratio, resolution) : { type: "video", delivery: "uri" };
        body.response_format = rf;

        const { id, node } = await callOmni(body);
        entry.interaction_id = id;
        const dest = destFor(entry);
        await saveVideoNode(node, dest);
        entry.file = dest;
      });
      await waitFor(done, wait_seconds);
      return ok(summarize(entry));
    } catch (e: any) {
      return fail(`edit_video failed: ${e?.message ?? e}`);
    }
  }
);

server.tool(
  "get_video_status",
  "Check a video job by take number (or job_id). Waits up to wait_seconds if it is still running.",
  {
    take: z.number().int().optional(),
    job_id: z.string().optional(),
    wait_seconds: waitSchema,
  },
  async ({ take, job_id, wait_seconds }) => {
    const entry = entries.find((e) => (take !== undefined ? e.take === take : e.job_id === job_id));
    if (!entry) return fail("No matching take. Use list_videos.");
    if (entry.status === "running") await waitFor(jobs.get(entry.job_id), wait_seconds);
    return ok(summarize(entry));
  }
);

server.tool(
  "list_videos",
  "List recent takes (newest last) with their status, file paths and prompts.",
  { limit: z.number().int().min(1).max(50).default(10) },
  async ({ limit }) => {
    if (!entries.length) return ok(`No takes yet. Output folder: ${OUT_DIR}`);
    const recent = entries.slice(-limit);
    return ok(`Output folder: ${OUT_DIR}\n\n` + recent.map(summarize).join("\n\n---\n\n"));
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`video-mcp ready. Model: ${MODEL}. Output: ${OUT_DIR}`);
