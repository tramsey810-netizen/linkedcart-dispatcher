# LinkedCart Dispatch Engine

Standalone microservice that automatically assigns pending orders to the nearest available online driver.

**How it works:**
1. Polls Supabase every 5 seconds for unassigned orders
2. Fetches all online, approved drivers without an active delivery
3. Calculates Haversine distance from each store to each driver
4. Assigns the nearest driver — locks them so the next cycle won't double-assign

---

## Deploy to Railway (5 minutes)

### 1. Push to GitHub

```bash
cd linkedcart-dispatcher
git init
git add .
git commit -m "Initial dispatcher service"
# Create a new repo on github.com, then:
git remote add origin https://github.com/YOUR_ORG/linkedcart-dispatcher.git
git push -u origin main
```

### 2. Create a Railway service

1. Go to [railway.app](https://railway.app) → your LinkedCart project
2. Click **+ New** → **GitHub Repo** → select `linkedcart-dispatcher`
3. Railway auto-detects Node.js and uses `Procfile` (`node dispatcher.js`)

### 3. Set environment variables

In Railway → your new service → **Variables**, add:

| Variable | Value |
|---|---|
| `SUPABASE_URL` | `https://pmzimdyljkuhhscteevv.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | *(from Supabase → Project Settings → API → service_role)* |
| `DISPATCH_INTERVAL_MS` | `5000` *(optional, default 5 s)* |
| `RESEND_API_KEY` | *(optional — enables customer email on driver assign)* |

### 4. Deploy

Click **Deploy** (or push any commit — Railway redeploys automatically).

Watch the logs: you should see:

```
═══════════════════════════════════════════════
  LinkedCart Dispatch Engine
  Supabase : https://pmzimdyljkuhhscteevv.supabase.co
  Interval : 5000ms
  Email    : disabled (no RESEND_API_KEY)
═══════════════════════════════════════════════
[dispatch] No unassigned orders. Watching…
```

---

## Supabase schema requirements

Before the dispatcher can run, your `drivers` and `stores` tables need a few columns. Run the included migration in **Supabase → SQL Editor**:

```
migration_dispatch.sql   ← found in /home/claude/linkedcart-brand/
```

Key columns added:

| Table | Column | Purpose |
|---|---|---|
| `drivers` | `latitude`, `longitude` | Driver's current GPS position |
| `drivers` | `is_online` | Whether driver is accepting orders |
| `drivers` | `driver_status` | `pending` / `approved` / `rejected` |
| `drivers` | `current_order_id` | Lock — cleared on delivery/cancel |
| `stores` | `latitude`, `longitude` | Store's GPS position |

---

## Local development

```bash
cp .env.example .env
# Fill in real values in .env
node dispatcher.js
```

No `npm install` needed — the dispatcher has zero external dependencies.

---

## Architecture

```
Railway (this service)
  └─ dispatcher.js — polling loop
       ├─ fetchUnassignedOrders()  → Supabase REST (service role key)
       ├─ fetchAvailableDrivers()  → Supabase REST
       ├─ haversineKm()            → nearest driver calc
       ├─ assign()                 → PATCH order + PATCH driver
       └─ emailOrderAccepted()     → Resend (optional)
```

The service role key bypasses Supabase RLS, so the dispatcher can read and update any row without being blocked by customer-scoped policies.
