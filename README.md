# Gemini media MCP servers

MCP servers that give Claude image and video generation and editing through Google Gemini.

Two small [Model Context Protocol](https://modelcontextprotocol.io) servers that give Claude (or any MCP client) image and video generation and editing through Google's Gemini models.

| Server | Tools | Models |
|---|---|---|
| [`image/`](image) | `generate_image`, `edit_image`, `analyze_image` | Gemini Nano Banana |
| [`video/`](video) | `generate_video`, `edit_video`, `get_video_status`, `list_videos` | Gemini Omni Flash |

The pattern: the MCP client (Claude) plans, writes prompts and reviews results; Gemini does the generation; the server is a thin, cost-aware bridge between them. A typical use is a visualization loop: provide a photo and a reference, generate, check the result against the brief, retry if it is off.

Each server has its own README with setup. You need a Gemini API key with billing enabled; every generation call costs money.

## License

MIT
