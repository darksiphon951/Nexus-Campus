# Free Website + Multiplayer Hosting Guide

This folder contains the zero-dependency Node.js WebSocket server (`server.js`) for **Nexus Campus (HSTU Online)**.

---

## 1. Local Test on Your PC (2 Windows)

1. Open PowerShell in `g:\Nexus Campus` and start the server:
   ```powershell
   node server/server.js
   ```
   It runs on `ws://0.0.0.0:8765`.
2. In Godot, press **F5** (or run two instances via `Debug -> Customize Run Instances... -> Enable Multiple Instances`).
3. Enter different names (e.g. `Rafiq` and `Mitu`) and click **Join Campus Online**.
4. Move around with `WASD` and press **Enter** to chat in English!

---

## 2. Host Multiplayer Server Free (Render.com)

1. Push the `server/` folder (containing `server.js` and `package.json`) to a GitHub repository.
2. Go to **https://render.com** → Sign up free → **New +** → **Web Service**.
3. Connect your repo, set:
   - **Root Directory:** `server`
   - **Build Command:** *(leave empty — zero dependencies!)*
   - **Start Command:** `node server.js`
   - **Instance Type:** **Free**
4. Deploy and copy your `https://your-service.onrender.com` URL.
5. Change `https://` to `wss://` (for example: `wss://your-service.onrender.com`) and put it inside `data/network_config.json` under `"server_url"`.

*(Note: Render's free tier sleeps after 15 min of zero visitors and wakes up ~20–30 sec when the first student connects. For 24/7 no-sleep free hosting, Oracle Cloud Always Free VM works too.)*

---

## 3. Export & Publish the Website Free (Cloudflare Pages or itch.io)

1. Edit `data/network_config.json` with your live `wss://...` server URL (and set `"allow_custom_url": false` before public release if you want to hide the Server box).
2. In Godot **Project → Export…**, select the **`Web`** preset (already pre-configured as Single-Threaded Web) → click **Export Project…** → save to `build/web/index.html`.
3. Zip `build/web/` for **itch.io** (HTML5 game, check *"This file will be played in the browser"*), **or** drag-and-drop the `build/web/` folder into **Cloudflare Pages** (https://pages.cloudflare.com) — completely free with unlimited static bandwidth!
