# Running cabletv-platform anywhere

One codebase, one handler (`lib/app.js`). It picks its storage automatically:
- **Upstash Redis** if `KV_REST_API_URL` + `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`) are set. Use this on Vercel or any host without a permanent disk.
- **Files** otherwise (`env/customers.json`, `env/staff.json`, or the folder in `DATA_DIR`). Use this locally or on a host with a persistent disk.

**Admin login** is username `admin`, password `mypassword` (temporary). It is built into the code, so it works even if `env/admin.env` is missing; `env/admin.env` or host variables override it. It works on every host with no extra setup, and on Vercel it is bundled with the function (`vercel.json`). To override it on a host, set `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_RECOVERY_CODE` as environment variables. Optional: `SESSION_SECRET` (random 32+ characters), `PORT`, `DATA_DIR`.
**Before real use:** change the password in `env/admin.env`, keep the GitHub repo private, and set `SESSION_SECRET`. `customers.json`, `staff.json` and `session.secret` are created at run time and are blocked by `.gitignore`.

## 1. Your computer
Run `npm start` (or double-click `start.bat` / `start.sh`), open http://localhost:3000.

## 2. Vercel
0. **Repo layout:** `api/`, `public/`, `vercel.json` and `package.json` must be at the **top level of the GitHub repo**. If they sit inside a subfolder (for example `cabletv-platform/`), Vercel shows 404 "file does not exist". Fix it either by moving the files up, or in Vercel: Project > Settings > General > **Root Directory** = that subfolder, then redeploy.
1. Import the GitHub repo, Framework Preset **Other**, empty build command (`vercel.json` sets the `public` output folder).
2. Storage tab > Marketplace > **Upstash Redis** > connect to the project (adds the Redis variables).
3. Environment Variables (optional): `SESSION_SECRET`. Admin sign-in already works with `env/admin.env`.
4. **Redeploy**. Without Redis, only admin sign-in works; accounts show "Storage is not connected".

## 3. Render, Railway, Fly.io, Heroku-style hosts, any VPS
Start command `npm start` (a `Procfile` is included), Node 18+. Accounts are stored in files, so add a persistent disk and set `DATA_DIR` to it (Render: paid disk; Railway: Volume; Fly: Volume; VPS: any folder). Or skip the disk and connect Upstash Redis instead.

## 4. Docker (any container host)
`docker build -t cabletv .` then `docker run -p 3000:3000 -e SESSION_SECRET=... -v cabletv-data:/data -e DATA_DIR=/data cabletv`

## Notes
- Sessions are signed cookies (8 hours). Logging out clears the cookie. Changing `SESSION_SECRET` signs everyone out.
- The dashboards' sample data and payments still live in each browser, as in v14. Only accounts are stored server-side.
