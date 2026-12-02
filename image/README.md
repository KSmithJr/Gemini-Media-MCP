# gemini-image-mcp

A local [MCP](https://modelcontextprotocol.io) server that gives Claude three tools backed by Google's Gemini "Nano Banana" image models:

| Tool | What it does |
|---|---|
| `generate_image` | Text to a new image. |
| `edit_image` | Edit or combine one or more images, for example swap the material on a wall in a photo using a reference image, keeping fixtures, lighting and layout. |
| `analyze_image` | Ask Gemini to describe or check an image against criteria. Useful in automated batch checks; for a single result Claude can usually just look at the image itself. |

Generated and edited images are saved to a `generated-images/` folder next to the server (or the folder set by `NANO_BANANA_OUTPUT_DIR`) and are also returned inline so Claude can review them immediately.

## Setup

```bash
npm install
npm run build
```

Set a Gemini API key with billing enabled on its Google Cloud project (see `.env.example`). The key is passed to the server through your MCP client's config as an environment variable; the server does not read `.env` itself.

Register the server in your MCP client (Claude Desktop shown). Use the absolute path to `build/index.js`:

```json
{
  "mcpServers": {
    "gemini-image": {
      "command": "node",
      "args": ["/absolute/path/to/image/build/index.js"],
      "env": { "GEMINI_API_KEY": "your-key-here" }
    }
  }
}
```

Fully quit and reopen the client after editing its config.

## Example prompt

> Use edit_image to change the shower wall tile in /path/to/bathroom.jpg to match the tile in /path/to/tile-reference.jpg. Keep the fixtures, lighting and layout unchanged. Then tell me what you think of the result.

## Notes

- `DEFAULT_MODEL` in `src/index.ts` is `gemini-3.1-flash-image` (Nano Banana 2). Switch to `gemini-3-pro-image` for higher fidelity.
- Every call costs money once billing is enabled. Watch usage if you batch.
- Output paths are anchored to the script's own location, not the working directory, because some MCP clients launch servers from a system directory that is not writable (this caused an `EPERM` crash on Windows).
- Never commit a real API key.
