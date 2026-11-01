// The "push" edge function: delivers a booking alert to the phones of the person it's for.
//   POST {"id": "<notification id>"}  called by the database (pg_net) when an alert row appears
//   POST {"init": true}               returns the public key devices subscribe with (made on first use)
// It works only from what the database already holds: it claims an alert that hasn't been pushed yet, encrypts it for
// each of that person's devices, sends it to their push service, and forgets devices whose subscription has ended.
// Deploy: supabase functions deploy push   (JWT check on: callers use the project's anon key or a signed-in user)
import { newVapidKeys, sendPush } from './webpush.mjs';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const SUBJECT = 'mailto:ixv@nwluster.com';
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rest(path: string, init: RequestInit & { prefer?: string } = {}) {
  const headers: Record<string, string> = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };
  if (init.prefer) headers.Prefer = init.prefer;
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers }).then(async (r) => {
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    const t = await r.text(); return t ? JSON.parse(t) : null;
  });
}

type Keys = { publicKey: string; privateJwk: JsonWebKey };
let cached: Keys | null = null;
async function keys(): Promise<Keys> {
  if (cached) return cached;
  const read = async () => {
    const rows = await rest(`app_settings?select=key,value&key=in.(vapid_public,vapid_private_jwk)`);
    const m = Object.fromEntries((rows ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
    return m.vapid_public && m.vapid_private_jwk ? { publicKey: m.vapid_public, privateJwk: JSON.parse(m.vapid_private_jwk) } : null;
  };
  let k = await read();
  if (!k) {   // first use: make Luster's sending keys; if two calls race, the first one stored wins and both read it back
    const fresh = await newVapidKeys();
    await rest('app_settings?on_conflict=key', { method: 'POST', prefer: 'resolution=ignore-duplicates', body: JSON.stringify([
      { key: 'vapid_private_jwk', value: JSON.stringify(fresh.privateJwk) }, { key: 'vapid_public', value: fresh.publicKey }]) });
    k = await read();
  }
  if (!k) throw new Error('push keys missing');
  return (cached = k);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  let body: { id?: string; init?: boolean } = {};
  try { body = await req.json(); } catch { /* empty body */ }
  try {
    const k = await keys();
    if (body.init) return json({ publicKey: k.publicKey });
    if (!body.id || !UUID.test(body.id)) return json({ error: 'id' }, 400);
    // claim it: only an alert from the last hour that nobody has pushed yet
    const since = new Date(Date.now() - 3600_000).toISOString();
    const claimed = await rest(`notifications?id=eq.${body.id}&pushed_at=is.null&created_at=gte.${encodeURIComponent(since)}`,
      { method: 'PATCH', prefer: 'return=representation', body: JSON.stringify({ pushed_at: new Date().toISOString() }) });
    const n = claimed?.[0]; if (!n) return json({ skipped: true });
    const subs = await rest(`push_subscriptions?select=endpoint,p256dh,auth&user_id=eq.${n.user_id}`) ?? [];
    const message = { title: n.title, body: n.body, tag: n.appointment_id || n.id, appt: n.appointment_id, kind: n.kind };
    const results: string[] = [];
    for (const s of subs) {
      let status = 0;
      try { status = await sendPush(s, message, k, SUBJECT); } catch (e) { results.push(`error ${String(e).slice(0, 80)}`); continue; }
      results.push(String(status));
      const where = `push_subscriptions?endpoint=eq.${encodeURIComponent(s.endpoint)}`;
      if (status === 404 || status === 410) await rest(where, { method: 'DELETE' });
      else if (status >= 200 && status < 300) await rest(where, { method: 'PATCH', body: JSON.stringify({ last_ok_at: new Date().toISOString() }) });
    }
    await rest(`notifications?id=eq.${n.id}`, { method: 'PATCH', body: JSON.stringify({ push_result: (results.join(' ') || 'no devices').slice(0, 200) }) });
    return json({ sent: results });
  } catch (e) {
    return json({ error: String(e).slice(0, 300) }, 500);
  }
});
