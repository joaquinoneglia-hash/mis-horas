// Avisos al celular: 1 hora antes de cada evento y a la hora de empezar.
// La llama una tarea programada (pg_cron) cada minuto, con un token propio.
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const AR = 3 * 3600e3; // Argentina = UTC-3 (sin horario de verano)
const hhmm = (t: string) => { const [h, m] = t.split(":").map(Number); return m ? `${h}.${String(m).padStart(2, "0")}` : `${h}`; };

Deno.serve(async (req) => {
  const { data: cfg } = await sb.from("push_config").select("k,v");
  const C = Object.fromEntries((cfg ?? []).map((r) => [r.k, r.v]));
  if (!C.cron_token || req.headers.get("x-cron-token") !== C.cron_token) return new Response("no", { status: 401 });
  webpush.setVapidDetails("mailto:avisos@mis-horas.app", C.vapid_pub, C.vapid_priv);

  const now = Date.now(), loc = new Date(now - AR);
  const today = loc.toISOString().slice(0, 10), tomorrow = new Date(now - AR + 864e5).toISOString().slice(0, 10);
  const { data: shifts } = await sb.from("shifts").select("id,user_id,day,start_time,end_time,cat,note").in("day", [today, tomorrow]);
  const out: string[] = [];
  const names: Record<string, Record<string, string>> = {};

  for (const s of shifts ?? []) {
    const [y, mo, d] = s.day.split("-").map(Number), [h, mi] = s.start_time.split(":").map(Number);
    const start = Date.UTC(y, mo - 1, d, h, mi) + AR, left = (start - now) / 60e3;
    let kind = "";
    if (left <= 60 && left > 4) kind = "antes";
    else if (left <= 0.5 && left > -10) kind = "ahora";
    if (!kind) continue;
    // marca como enviado (si ya estaba, no se repite)
    const { data: ins } = await sb.from("push_sent").upsert({ shift_id: s.id, kind }, { onConflict: "shift_id,kind", ignoreDuplicates: true }).select("shift_id");
    if (!ins || !ins.length) continue;

    if (!names[s.user_id]) {
      const { data: cats } = await sb.from("categories").select("key,name").eq("user_id", s.user_id);
      names[s.user_id] = Object.fromEntries((cats ?? []).map((c) => [c.key, c.name]));
    }
    const what = s.note || names[s.user_id][s.cat] || "Evento";
    const range = `de ${hhmm(s.start_time)} a ${hhmm(s.end_time)}`;
    const m = Math.round(left);
    const title = kind === "ahora" ? `Ahora: ${what}` : m >= 55 ? `En 1 hora: ${what}` : `En ${m} minutos: ${what}`;
    const payload = JSON.stringify({ title, body: `Hoy ${range}`, tag: `${s.id}-${kind}` });

    const { data: subs } = await sb.from("push_subs").select("id,endpoint,p256dh,auth").eq("user_id", s.user_id);
    for (const sub of subs ?? []) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 900, urgency: "high" });
        out.push(`${kind} ${s.id}`);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("id", sub.id); // celular que ya no existe
        else console.error("push", code, (e as Error).message);
      }
    }
  }
  // tareas: un aviso a la hora y el minuto que tienen
  const { data: tks, error: tkErr } = await sb.from("tasks").select("id,user_id,day,at,title").in("day", [today, tomorrow]).eq("done", false).eq("notified", false);
  if (tkErr) console.error("tasks", tkErr.message);
  for (const t of tks ?? []) {
    const [y, mo, d] = t.day.split("-").map(Number), [h, mi] = t.at.split(":").map(Number);
    const left = (Date.UTC(y, mo - 1, d, h, mi) + AR - now) / 60e3;
    if (!(left <= 0.5 && left > -15)) continue;
    const { data: upd } = await sb.from("tasks").update({ notified: true }).eq("id", t.id).eq("notified", false).select("id");
    if (!upd || !upd.length) continue;
    const payload = JSON.stringify({ title: `Tarea: ${t.title || "Recordatorio"}`, body: `Ahora, ${hhmm(t.at)} h. Abrí Mis Horas para marcarla como hecha.`, tag: `tk-${t.id}` });
    const { data: subs } = await sb.from("push_subs").select("id,endpoint,p256dh,auth").eq("user_id", t.user_id);
    for (const sub of subs ?? []) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 900, urgency: "high" });
        out.push(`tarea ${t.id}`);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("id", sub.id);
        else console.error("push", code, (e as Error).message);
      }
    }
  }
  return new Response(JSON.stringify({ sent: out }), { headers: { "Content-Type": "application/json" } });
});
