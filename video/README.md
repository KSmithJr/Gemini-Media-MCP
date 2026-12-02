# gemini-video-mcp

An MCP server that lets Claude **generate** and **edit** video with Google's Gemini Omni Flash (`gemini-omni-1.1-flash`). It is the video companion to [`gemini-image-mcp`](../image).

## Tools

| Tool | What it does |
|---|---|
| `generate_video` | Text to a new video, optionally starting from an image (`first_frame`), morphing between two images (`first_frame` + `last_frame`), or using `reference_images`. 9:16 or 16:9, 360p to 4k. |
| `edit_video` | Edit a previous take (`source_take`), your own clip up to 10 s (`video_path`), or a prior `previous_interaction_id`. One change per call. |
| `get_video_status` | Check or wait for a running job. |
| `list_videos` | List saved takes, paths and prompts. |

Video takes minutes, so `generate_video` and `edit_video` start a background job and wait up to about 50 seconds. If it isn't done they return `RUNNING` and Claude calls `get_video_status`. Every result is saved as `take-001_<slug>.mp4` with an entry in `index.json`, so you can say "go back to take 2 and try a different edit".

## Setup

```bash
npm install
npm run build
```

`package.json` uses `@google/genai@latest` because the Interactions API (which Omni uses) is new. Once it works you can pin the installed version (`npm ls @google/genai`).

Use a Gemini API key with billing enabled. Video generation has no free API tier; Google's pricing page lists Omni Flash at roughly $0.10 per second of 720p video, so check current rates.

Register the server in your MCP client (Claude Desktop shown) using the absolute path to `build/index.js`:

```json
{
  "mcpServers": {
    "gemini-video": {
      "command": "node",
      "args": ["/absolute/path/to/video/build/index.js"],
      "env": {
        "GEMINI_API_KEY": "your-key-here",
        "VIDEO_MCP_OUTPUT_DIR": "/optional/folder/for/videos"
      }
    }
  }
}
```

- `VIDEO_MCP_OUTPUT_DIR` is optional. By default videos go in `generated-videos/` next to the server.
- On Windows, use doubled backslashes in JSON paths. Some Windows installs of Claude Desktop read their config from a different location than the "Edit Config" button opens; check Settings > Developer if the server doesn't appear.
- Fully quit and reopen the client after editing its config.

## Try it

> Generate a 9:16 video at 720p: a hand pours red wine into a glass against a charcoal velvet curtain backdrop, no text.

You can also start or end a video on a picture with `first_frame` and `last_frame`.

## Notes and limits

- **Editing uploaded clips:** 10 seconds or less, mp4/mov/webm. Not available in the EEA, Switzerland or the UK.
- **Edit prompts:** one short change per call, ending with "Keep everything else the same." Put exact on-screen text in quotes.
- **Not supported by the model:** negative prompts and temperature-style settings. Put "do not ..." in the prompt.
- **Watermark:** outputs carry an invisible SynthID watermark.
- Never commit a real API key.

## Troubleshooting

- **"no Interactions API":** run `npm install @google/genai@latest`, then `npm run build`.
- **Server not listed or not running:** wrong config file, relative path, or the app wasn't fully quit. Check Settings > Developer for the error.
- **Job says RUNNING for a long time:** ask Claude to call `get_video_status`. A job that dies with the server shows as an error after restart; run it again.
- **Downloaded file errors:** the server tries the SDK download, then falls back to a direct HTTP download using your key. If both fail, the error text says which step.
