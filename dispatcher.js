/**
 * LinkedCart — Order Dispatch Engine
 *
 * Standalone Railway service. Polls Supabase every DISPATCH_INTERVAL_MS
 * for unassigned pending orders, finds the nearest online driver using
 * Haversine distance, and assigns the order atomically.
 *
 * Required env vars (set in Railway → Variables):
 *   SUPABASE_URL              — https://pmzimdyljkuhhscteevv.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY — your service role key (bypasses RLS)
 *
 * Optional env vars:
 *   DISPATCH_INTERVAL_MS — poll interval in ms (default: 5000)
 *   RESEND_API_KEY       — if set, emails are sent on dispatch events
 *   EMAIL_FROM           — sender address for Resend emails
 */

'use strict';

const SUPABASE_URL             = process.env.SUPABASE_URL             || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const RESEND_API_KEY           = process.env.RESEND_API_KEY            || '';
const EMAIL_FROM               = process.env.EMAIL_FROM                || 'LinkedCart <noreply@linkedcart.com>';
const POLL_MS                  = parseInt(process.env.DISPATCH_INTERVAL_MS || '5000', 10);

// ─── Startup guard ────────────────────────────────────────────────────────────

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[dispatch] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.');
  process.exit(1);
}

const SB = {
  'Content-Type':  'application/json',
  'apikey':        SUPABASE_SERVICE_ROLE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'Prefer':        'return=representation',
};

// ─── Haversine ────────────────────────────────────────────────────────────────

function km(lat1, lon1, lat2, lon2) {
  const R    = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a    =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ─── Supabase helpers ─────────────────────────────────────────────────────────

async function sbGet(path) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, { headers: SB });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}: ${await res.text()}`);
  return res.json();
}

async function sbPatch(path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    method:  'PATCH',
    headers: SB,
    body:    JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PATCH ${path} → ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

// ─── Data fetchers ────────────────────────────────────────────────────────────

async function fetchUnassignedOrders() {
  // Joins stores for coordinates (stores table uses lat/lng columns);
  // filters orders with no driver yet
  return sbGet(
    '/orders?select=id,status,store_id,total,customer_id,' +
    'stores(id,name,lat,lng)' +
    '&driver_id=is.null&status=in.(pending,accepted)&order=created_at.asc'
  );
}

async function fetchAvailableDrivers() {
  // Drivers are stored in profiles with role='driver'.
  // GPS coordinates come from driver_locations (most recent ping).
  // We also need: is_online, driver_status, current_order_id from profiles.
  const drivers = await sbGet(
    '/profiles?select=id,full_name,email,is_online,driver_status,current_order_id,' +
    'driver_locations(lat,lng,updated_at)' +
    '&role=eq.driver&is_online=eq.true&driver_status=eq.approved&current_order_id=is.null' +
    '&driver_locations.order=updated_at.desc&driver_locations.limit=1'
  );
  // Flatten the most recent driver_location into top-level lat/lng
  return drivers
    .filter(d => !d.current_order_id)
    .map(d => {
      const loc = Array.isArray(d.driver_locations) ? d.driver_locations[0] : d.driver_locations;
      return { ...d, lat: loc?.lat ?? null, lng: loc?.lng ?? null };
    });
}

// ─── Assignment ───────────────────────────────────────────────────────────────

async function assign(orderId, driverId) {
  // Update order atomically: set driver + advance status
  await sbPatch(`/orders?id=eq.${orderId}`, {
    driver_id: driverId,
    status:    'accepted',
  });
  // Lock the driver so the next cycle won't double-assign
  // Drivers live in the profiles table (role='driver')
  await sbPatch(`/profiles?id=eq.${driverId}`, {
    current_order_id: orderId,
  }).catch(err => console.warn('[dispatch] driver lock warning:', err.message));
}

// ─── Email (optional, Resend) ─────────────────────────────────────────────────

const EMAIL_CSS = `
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#060c0b;font-family:Arial,sans-serif;color:#f0f4f3}
  .w{max-width:560px;margin:0 auto;padding:32px 16px 48px}
  .logo{font-size:20px;font-weight:800;color:#f0f4f3;margin-bottom:28px}
  .logo span{color:#f0d020}
  .card{background:#0f1a18;border:1px solid rgba(0,96,80,.18);border-radius:14px;padding:28px}
  .title{font-size:20px;font-weight:800;margin-bottom:8px}
  .sub{font-size:14px;color:rgba(220,235,232,.55);line-height:1.6;margin-bottom:20px}
  .row{display:flex;justify-content:space-between;padding:8px 0;font-size:13px;border-bottom:1px solid rgba(0,96,80,.07)}
  .row:last-child{border-bottom:none}
  .k{color:rgba(220,235,232,.5)} .v{font-weight:600}
  .gold{color:#f0d020} .green{color:#22c55e}
  .foot{margin-top:28px;font-size:12px;color:rgba(220,235,232,.3);text-align:center}
`;

function emailHtml(body) {
  return `<!DOCTYPE html><html><head><style>${EMAIL_CSS}</style></head><body>
  <div class="w">
    <div class="logo">Linked<span>Cart</span></div>
    ${body}
    <div class="foot">© ${new Date().getFullYear()} LinkedCart Inc.</div>
  </div></body></html>`;
}

async function sendEmail(to, subject, htmlBody) {
  if (!RESEND_API_KEY || !to) return;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
      body:    JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html: htmlBody }),
    });
    const d = await res.json();
    if (!res.ok) console.warn('[email] send failed:', d);
    else console.log(`[email] ✓ "${subject}" → ${to}`);
  } catch (e) {
    console.warn('[email] error:', e.message);
  }
}

async function emailOrderAccepted(order, driver) {
  if (!order.customer_email) return;
  const shortId = order.id.slice(-8).toUpperCase();
  const store   = order.stores?.name || 'the store';
  await sendEmail(
    order.customer_email,
    `🚗 Driver assigned — order #${shortId} is being prepared`,
    emailHtml(`
      <div class="card">
        <div class="title">Driver assigned!</div>
        <div class="sub">Your order from <strong>${store}</strong> has been accepted and is being prepared.</div>
        <div class="row"><span class="k">Order</span><span class="v">#${shortId}</span></div>
        <div class="row"><span class="k">Driver</span><span class="v">${driver.full_name || 'Your driver'}</span></div>
        <div class="row"><span class="k">Total</span><span class="v gold">$${parseFloat(order.total || 0).toFixed(2)}</span></div>
        <div class="row" style="margin-top:16px"><span class="k">We'll notify you when it's on the way.</span></div>
      </div>`)
  );
}

// ─── Dispatch cycle ───────────────────────────────────────────────────────────

let cycleCount = 0;

async function dispatchCycle() {
  cycleCount++;
  let orders, drivers;
  try {
    [orders, drivers] = await Promise.all([fetchUnassignedOrders(), fetchAvailableDrivers()]);
  } catch (err) {
    console.error('[dispatch] fetch error:', err.message);
    return;
  }

  if (!orders.length) {
    if (cycleCount % 12 === 0) console.log('[dispatch] No unassigned orders. Watching…');
    return;
  }

  if (!drivers.length) {
    console.log(`[dispatch] ${orders.length} order(s) waiting — no online drivers available.`);
    return;
  }

  console.log(`[dispatch] cycle #${cycleCount} — ${orders.length} order(s), ${drivers.length} driver(s) available.`);

  const usedDriverIds = new Set();

  for (const order of orders) {
    const store = order.stores;
    if (!store?.lat || !store?.lng) {
      console.warn(`[dispatch] Order ${order.id} skipped — store "${store?.name}" has no coordinates.`);
      continue;
    }

    let nearest = null, nearestDist = Infinity;
    for (const d of drivers) {
      if (usedDriverIds.has(d.id) || d.lat == null || d.lng == null) continue;
      const dist = km(+store.lat, +store.lng, +d.lat, +d.lng);
      if (dist < nearestDist) { nearestDist = dist; nearest = d; }
    }

    if (!nearest) {
      console.log(`[dispatch] Order ${order.id} — no driver with GPS coordinates online.`);
      continue;
    }

    try {
      await assign(order.id, nearest.id);
      usedDriverIds.add(nearest.id);
      console.log(`[dispatch] ✓ Order ${order.id} → Driver ${nearest.full_name || nearest.id} (${nearestDist.toFixed(1)} km).`);
      // Fire email notification asynchronously
      emailOrderAccepted(order, nearest).catch(() => {});
    } catch (err) {
      console.error(`[dispatch] assign error (order ${order.id}):`, err.message);
    }
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('═══════════════════════════════════════════════');
  console.log('  LinkedCart Dispatch Engine');
  console.log(`  Supabase : ${SUPABASE_URL}`);
  console.log(`  Interval : ${POLL_MS}ms`);
  console.log(`  Email    : ${RESEND_API_KEY ? 'enabled' : 'disabled (no RESEND_API_KEY)'}`);
  console.log('═══════════════════════════════════════════════');

  await dispatchCycle();
  setInterval(dispatchCycle, POLL_MS);
}

main().catch(err => { console.error('[dispatch] fatal:', err); process.exit(1); });
