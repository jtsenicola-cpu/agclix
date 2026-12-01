# Codespace AGY Runner

A web application that connects to your GitHub Codespaces over SSH and executes the Antigravity CLI (`agy`) in headless mode with real-time Server-Sent Events (SSE) streaming.

## Included Files
- `Dockerfile` — Container setup with Node.js 20, OpenSSH, and GitHub CLI (`gh`) for Render.com deployment
- `package.json` — Node.js Express dependencies
- `server.js` — Backend API (`/api/codespaces` and `/api/run` SSE stream) with optional `APP_PASSWORD` Basic Auth
- `public/index.html` — Dark-themed web UI for selecting Codespaces, entering prompts, and viewing live stream output
- `.devcontainer/devcontainer.json` — Copy this into your target GitHub repository so `agy` is pre-installed automatically

## Quick Deploy on Render.com
1. Push `Dockerfile`, `package.json`, `server.js`, and `public/index.html` to a GitHub repository.
2. On Render.com, create a **New Web Service** from that repo and select **Docker** as the Runtime.
3. Add the following Environment Variables:
   - `GH_TOKEN`: GitHub Personal Access Token (classic) with the `codespace` scope (and `repo` for private repositories).
   - `APP_PASSWORD`: Password to protect your public Render URL via HTTP Basic Auth.
4. In your target Codespace repository, add `GEMINI_API_KEY` under **Settings → Secrets and variables → Codespaces** so `agy` authenticates headlessly.
