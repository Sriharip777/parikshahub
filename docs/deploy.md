# Deploying ParikshaHub (Railway + Vercel) and using it

```
        Browser
           │
   ┌───────▼────────┐  /api/*  rewrite   ┌──────────────────────── Railway project ───────────────────────┐
   │ Vercel          │ ─────────────────▶ │  platform (this repo's Dockerfile, deploy/platform.ts)        │
   │ console (React) │                    │   one public port → 17 processes: 6 services, portal,         │
   └────────────────┘                    │   5 workers, 5 simulators; restarts any that dies             │
                                          │        │            │              │                         │
                                          │   Postgres      Redis       RabbitMQ (docker image)           │
                                          │   (6 databases created on first start)                        │
                                          └───────────────────────────────────────────────────────────────┘
```

Why this shape: Vercel only serves static sites and short serverless functions, so it hosts the console. The platform needs a broker, long-running workers and Postgres, so it runs on Railway. Locally every process is its own container (`docker-compose.yml`); in the cloud they share one container to keep the deployment to four Railway services. The same code runs in both; [`deploy/platform.ts`](../deploy/platform.ts) only starts the processes, restarts them when they exit, and routes the public port.

The cloud image is tested locally with `docker compose --profile cloud up platform` (port 8088). Its demo seeding runs every scenario except 12 (which stops containers): 16 of 17 passed; the one failure was a bug in the scenario-8 test (it tried to close a shift that had no sheet waiting), since fixed in the test.

---

## 0. What you need

- A GitHub account (the repository must be public for the submission anyway).
- A Railway account on the **Hobby plan** (the platform needs about 1.5-2 GB of memory; the free trial is too small).
- Your Vercel account.
- About 30 minutes.

## 1. Put the code on GitHub

In the project folder (PowerShell):

```powershell
git init
git add .
git commit -m "ParikshaHub"
```

Create an empty public repository on github.com (no README), then:

```powershell
git remote add origin https://github.com/<you>/parikshahub.git
git branch -M main
git push -u origin main
```

`.gitignore` already keeps `node_modules`, build output and local tools out. No secrets are in the repository: every secret below is set in Railway.

## 2. Railway: four services

Open railway.com → **New Project**.

### 2.1 Postgres
**Deploy PostgreSQL** (or **+ New → Database → PostgreSQL**). Nothing to configure. The platform creates its six databases (`application`, `allocation`, `scanning`, `scoring`, `results`, `notify`) on first start.

### 2.2 Redis
**+ New → Database → Redis**. Nothing to configure.

### 2.3 RabbitMQ
**+ New → Docker Image** → `rabbitmq:3.13-management-alpine`. Rename the service to **`rabbitmq`** (Settings → name; the variables below refer to this name).

Variables (service → Variables → Raw editor):

```
RABBITMQ_DEFAULT_USER=ph
RABBITMQ_DEFAULT_PASS=${{secret(24, "abcdefghijklmnopqrstuvwxyz0123456789")}}
RAILWAY_RUN_UID=0
```

Railway turns the `secret(...)` call into a random 24-character password when you save, so nobody has to type or copy it; the platform service below reads it by reference. Check that no variable name starts with a space (an easy slip in the raw editor): a name such as ` RABBITMQ_DEFAULT_PASS` is silently ignored, RabbitMQ then starts without the password and every client gets `invalid credentials`.

Add a volume (right-click the service → Attach volume) mounted at `/var/lib/rabbitmq`, so queued messages survive a restart. (`RAILWAY_RUN_UID=0` lets RabbitMQ write to the volume.)

### 2.4 platform (this repository)
**+ New → GitHub Repo** → pick your repository. Rename the service to **`platform`**. Railway reads [`railway.json`](../railway.json): it builds the `Dockerfile` (which compiles every process to JavaScript with `deploy/build.mjs`) and starts `node dist/deploy/platform.js`, health check `/healthz`. If you set a Custom Start Command in Settings, use the same command.

Variables (Raw editor; `${{...}}` are Railway references, type them exactly):

```
DATABASE_BASE_URL=${{Postgres.DATABASE_URL}}
REDIS_URL=${{Redis.REDIS_URL}}
RABBIT_URL=amqp://ph:${{rabbitmq.RABBITMQ_DEFAULT_PASS}}@${{rabbitmq.RAILWAY_PRIVATE_DOMAIN}}:5672
RABBIT_API_URL=http://ph:${{rabbitmq.RABBITMQ_DEFAULT_PASS}}@${{rabbitmq.RAILWAY_PRIVATE_DOMAIN}}:15672
PUBLIC_BASE_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
ADMIN_TOKEN=<long random string>
AUTH_SECRET=<another long random string>
GATEWAY_SECRET=<random>
VENDOR_SECRET=<random>
HUB_TOKEN=<random>
DEMO_SIZE=1000
```

Optional: your own demo passwords (otherwise the defaults below are used):

```
DEMO_USERS={"board":{"password":"<p1>","role":"board","sub":"board"},"helpdesk":{"password":"<p2>","role":"helpdesk","sub":"helpdesk"},"dept01":{"password":"<p3>","role":"department","sub":"D01"}}
```

Then:
- **Volume**: attach one mounted at `/data` (admit-card PDFs, sheet images and photos are stored there).
- **Networking → Generate Domain**. Note it, e.g. `platform-production-1234.up.railway.app`.
- **Settings → Resources**: memory at least 2 GB.
- **Deploy**.

### 2.5 Check it

- `https://<platform domain>/healthz` → `{"ok":true,"service":"parikshahub","processes":17}`.
- **Logs**: the first start runs the scenarios to create demo data (about 3-5 minutes; you will see `PASS` lines and two deliberate `CHAOS: crashing worker now` lines). It ends with `demo seeding finished`. This happens once (a Redis flag); redeploys keep the data.

## 3. Vercel: the console

1. In [`vercel.json`](../vercel.json) replace both `BACKEND_HOST` with your platform domain (no `https://`, no trailing slash), commit and push:
   ```powershell
   git commit -am "Point console at Railway backend"
   git push
   ```
2. vercel.com → **Add New → Project** → import the same GitHub repository (team "Srihari's projects").
3. Framework preset **Other**; leave Root Directory as the repository root; Vercel reads `vercel.json` (install `npm ci`, build `npx vite build --config web/vite.config.ts`, output `web/dist`). **Deploy**.
4. You get `https://<project>.vercel.app`. Every push to `main` redeploys both Vercel and Railway.

## 4. Using the deployed system

### Console (Vercel URL)
- **Board login** (top right): `board` / `board-demo` (or your `DEMO_USERS` password). Needed for the payment demo (it sets simulator faults and reads operator data).
- **Payment under gateway failure** tab: Apply faults → New applicant → Pay ₹500 → Pay ×5 → +1 hour. The six invariant checks turn green.
- **Candidate portal** tab: sign in as a candidate. Example from the demo data (seed 42): Application ID `df0732ac-08cc-497f-8cdd-bf34126e3dbf`, date of birth `2002-03-16`. Shows the admit card (download the PDF, QR status) and the result with both revisions and the reasons the marks changed.

### Logins for each role

| Role | Login | What it can do |
|---|---|---|
| Board | `board` / `board-demo` | every operator endpoint, simulators |
| Helpdesk | `helpdesk` / `helpdesk-demo` | `GET /portal/helpdesk/candidates/{id}` |
| Department D01 | `dept01` / `dept-demo` | `GET /results/departments/D01/selections`, `/feed` |
| Candidate | application id + date of birth | own admit card and result only |

### API base paths (Railway domain)

| Path prefix | Goes to |
|---|---|
| `/portal/...` | candidate portal, logins (`/portal/auth/login`), helpdesk |
| `/verify/card/{id}` | public QR check (the link printed in admit-card QR codes) |
| `/app/...` `/allocation/...` `/scanning/...` `/scoring/...` `/results/...` `/notify/...` | the services; operator endpoints need the board token or `x-admin-token` |
| `/gw/...` `/sms/...` `/wa/...` `/hub/...` `/dept/...` | simulators (board login required) |

Example (PowerShell):

```powershell
$api = "https://<platform domain>"
$t = (Invoke-RestMethod -Method Post -ContentType 'application/json' -Body '{"username":"board","password":"board-demo"}' "$api/portal/auth/login").token
Invoke-RestMethod -Headers @{Authorization="Bearer $t"} "$api/results/admin/revisions"
```

### Running scenarios against the cloud
The demo seeding already ran them once. To run one again, open the platform service's shell in Railway (or `railway ssh`) and run:

```
node dist/scenarios/runner.js 13 --size 300
```

(Inside the container the service URLs, Redis and RabbitMQ settings are already in the environment.)

## 5. Cost and limits

- Railway Hobby: $5/month base including $5 of usage; this deployment uses roughly 1.5-2 GB RAM + Postgres + Redis + RabbitMQ, about **$15-25/month**. Delete the project after review to stop charges.
- Vercel: free (Hobby).
- In the cloud all processes share one container: killing a worker is done with the chaos switch (`POST /<service>/admin/chaos/crash`), and the supervisor restarts it. Per-container scaling and `docker compose kill` are shown locally.
- Object storage in the cloud is the `/data` volume (`OBJECT_STORE_DIR`), not S3; locally it is SeaweedFS over the S3 API.

## 6. If something goes wrong

| Symptom | Fix |
|---|---|
| `processes` restarting in logs with `ECONNREFUSED` to rabbitmq | check `RABBIT_URL` password and that the service is named `rabbitmq` |
| `PLAIN login refused: user 'ph' - invalid credentials` | the broker started without the password: in the rabbitmq console, `tr '\0' '\n' < /proc/1/environ \| cut -d= -f1` lists the variable names; fix a misspelt or space-prefixed `RABBITMQ_DEFAULT_PASS`, then change `RABBITMQ_NODENAME` (for example `ph5@localhost`) so the broker starts fresh and creates the user again |
| `database not ready` repeating | check `DATABASE_BASE_URL=${{Postgres.DATABASE_URL}}` |
| out of memory / container restarts | raise memory to 2-3 GB, or set `DEMO_SIZE=500` |
| console shows `Login failed` | the Vercel rewrite host in `vercel.json` is wrong, or the platform is still starting |
| demo data missing | logs should show `demo seeding finished`; to rerun, delete the Redis keys `ph:demo-seeded:v2` and `ph:world` and redeploy |
