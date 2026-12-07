// Asistente de "Mis Horas": entiende pedidos en lenguaje natural (voz o texto) y consulta / cambia
// la agenda de la persona que está logueada. Corre con el login de esa persona: la seguridad por fila
// (RLS) de Supabase garantiza que solo ve y toca sus propios turnos.
// Secreto necesario en Supabase → Edge Functions → Secrets: ANTHROPIC_API_KEY
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const hhmm = (t: string) => String(t).slice(0, 5);
const toMin = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const span = (a: string, b: string) => { const s = toMin(a); let e = toMin(b); if (e <= s) e += 1440; return [s, e]; };
const dur = (a: string, b: string) => { const [s, e] = span(a, b); return e - s; };
const fmtDur = (m: number) => `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
const diaDe = (iso: string) => DIAS[new Date(iso + "T12:00:00").getDay()];
const okFecha = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const okHora = (s: unknown) => typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

const tools: Anthropic.Tool[] = [
  {
    name: "ver_agenda",
    description: "Lista los turnos cargados entre dos fechas (inclusive), con su id. Usala para responder qué tiene un día o una semana, y antes de mover o borrar un turno para conocer su id.",
    input_schema: {
      type: "object",
      properties: {
        desde: { type: "string", description: "Fecha AAAA-MM-DD" },
        hasta: { type: "string", description: "Fecha AAAA-MM-DD" },
      },
      required: ["desde", "hasta"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "ver_disponibilidad",
    description: "Dice si un día está libre en una franja horaria y, si no, qué turnos se superponen. Para un día entero usá 00:00 a 23:59.",
    input_schema: {
      type: "object",
      properties: {
        fecha: { type: "string", description: "AAAA-MM-DD" },
        desde: { type: "string", description: "HH:MM 24 h" },
        hasta: { type: "string", description: "HH:MM 24 h" },
      },
      required: ["fecha", "desde", "hasta"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "agendar_turno",
    description: "Agenda un turno nuevo. Si se superpone con otro turno no lo crea y devuelve el conflicto; en ese caso preguntá antes de reintentar con forzar=true.",
    input_schema: {
      type: "object",
      properties: {
        fecha: { type: "string", description: "AAAA-MM-DD" },
        entrada: { type: "string", description: "HH:MM 24 h" },
        salida: { type: "string", description: "HH:MM 24 h (si es menor que la entrada, termina al día siguiente)" },
        tipo: { type: "string", description: "Uno de los tipos de la persona (ver la lista en las instrucciones)" },
        nota: { type: ["string", "null"], description: "Texto corto opcional, por ejemplo \"turno médico\" o \"reemplazo de Marta\"" },
        forzar: { type: "boolean", description: "true solo si la persona confirmó que quiere superponerlo" },
      },
      required: ["fecha", "entrada", "salida", "tipo", "nota", "forzar"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "modificar_turno",
    description: "Cambia un turno existente (moverlo de día, cambiar horario o tipo). Pasá solo los campos que cambian; los demás como null.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string" },
        fecha: { type: ["string", "null"] },
        entrada: { type: ["string", "null"] },
        salida: { type: ["string", "null"] },
        tipo: { type: ["string", "null"], description: "Uno de los tipos de la persona" },
      },
      required: ["id", "fecha", "entrada", "salida", "tipo"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "eliminar_turno",
    description: "Borra un turno por id. Solo cuando la persona pidió borrarlo de forma clara.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "resumen_mes",
    description: "Horas y plata ganada de un mes, separadas por cada tipo que se cobra, con el valor por hora de ese mes.",
    input_schema: {
      type: "object",
      properties: { mes: { type: "string", description: "AAAA-MM" } },
      required: ["mes"],
      additionalProperties: false,
    },
    strict: true,
  },
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ respuesta: "Falta configurar la clave del asistente (ANTHROPIC_API_KEY en Supabase).", cambios: false });

  const auth = req.headers.get("Authorization") ?? "";
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: u } = await db.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!u?.user) return json({ error: "Sesión vencida. Volvé a entrar." }, 401);

  let body: { historial?: { rol: string; texto: string }[]; hoy?: string; hora?: string };
  try { body = await req.json(); } catch { return json({ error: "Pedido inválido" }, 400); }
  const hoy = okFecha(body.hoy) ? body.hoy! : new Date().toISOString().slice(0, 10);
  const hora = okHora(body.hora) ? body.hora! : "";
  const historial = (body.historial ?? []).slice(-12).filter((m) => m && typeof m.texto === "string" && m.texto.trim());
  if (!historial.length || historial[historial.length - 1].rol !== "usuario") return json({ error: "Falta la pregunta" }, 400);

  let cambios = false;

  // Los tipos de evento los define la persona en la app (nombre, color y si se cobra)
  const { data: catRows } = await db.from("categories").select("key,name,paid").order("sort");
  const cats = catRows?.length ? catRows : [
    { key: "trabajo", name: "Trabajo", paid: true }, { key: "reemplazo", name: "Reemplazo", paid: true },
    { key: "medico", name: "Médico", paid: false }, { key: "personal", name: "Personal", paid: false },
  ];
  const norm = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const catKey = (t: unknown): string | null => {
    if (typeof t !== "string" || !t.trim()) return null;
    const c = cats.find((c) => c.key === t) ?? cats.find((c) => norm(c.name) === norm(t));
    return c ? c.key : null;
  };
  const catName = (k: string) => cats.find((c) => c.key === k)?.name ?? k;
  // si la nota nombra un tipo (por ejemplo "reemplazo de Marta"), ese es el tipo
  const catFromText = (t: string) => {
    const n = norm(t); let best: string | null = null, len = 0;
    for (const c of cats) { const cn = norm(c.name); if (cn.length > 2 && n.includes(cn) && cn.length > len) { best = c.key; len = cn.length; } }
    return best;
  };

  async function solapes(fecha: string, desde: string, hasta: string, excluir?: string) {
    const prev = new Date(fecha + "T12:00:00"); prev.setDate(prev.getDate() - 1);
    const { data, error } = await db.from("shifts").select("id,day,start_time,end_time,cat,note")
      .gte("day", prev.toISOString().slice(0, 10)).lte("day", fecha);
    if (error) throw error;
    const [s, e] = span(desde, hasta);
    return (data ?? []).filter((t) => t.id !== excluir).filter((t) => {
      let [ts, te] = span(hhmm(t.start_time), hhmm(t.end_time));
      if (t.day !== fecha) { ts -= 1440; te -= 1440; }
      return ts < e && s < te;
    }).map((t) => ({ id: t.id, fecha: t.day, entrada: hhmm(t.start_time), salida: hhmm(t.end_time), tipo: catName(t.cat), nota: t.note || undefined }));
  }

  async function rateFor(ym: string) {
    // El valor por hora es de cada mes: no se arrastra del mes anterior
    const { data } = await db.from("rates").select("rate").eq("ym", ym).maybeSingle();
    return data ? Number(data.rate) : 0;
  }

  async function run(name: string, input: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "ver_agenda": {
        if (!okFecha(input.desde) || !okFecha(input.hasta)) return { error: "Fechas inválidas, usá AAAA-MM-DD" };
        const { data, error } = await db.from("shifts").select("id,day,start_time,end_time,cat,note")
          .gte("day", input.desde).lte("day", input.hasta).order("day").order("start_time");
        if (error) throw error;
        return {
          turnos: (data ?? []).map((t) => ({
            id: t.id, fecha: t.day, dia: diaDe(t.day), entrada: hhmm(t.start_time), salida: hhmm(t.end_time),
            tipo: catName(t.cat), nota: t.note || undefined, duracion: fmtDur(dur(hhmm(t.start_time), hhmm(t.end_time))),
          })),
        };
      }
      case "ver_disponibilidad": {
        const { fecha, desde, hasta } = input as Record<string, string>;
        if (!okFecha(fecha) || !okHora(desde) || !okHora(hasta)) return { error: "Datos inválidos" };
        const c = await solapes(fecha, desde, hasta);
        return { fecha, dia: diaDe(fecha), libre: c.length === 0, ocupado_por: c };
      }
      case "agendar_turno": {
        const { fecha, entrada, salida, tipo } = input as Record<string, string>;
        if (!okFecha(fecha) || !okHora(entrada) || !okHora(salida)) return { error: "Datos inválidos" };
        if (!input.forzar) {
          const c = await solapes(fecha, entrada, salida);
          if (c.length) return { creado: false, motivo: "Se superpone con otro turno", conflictos: c };
        }
        let nota = typeof input.nota === "string" ? input.nota.trim().slice(0, 200) : "";
        let cat = catKey(tipo) ?? (cats.some((c) => c.key === "trabajo") ? "trabajo" : cats[0].key);
        if (!nota && cat === "trabajo") nota = "Hospi";  // trabajo sin texto = hospital
        cat = catFromText(nota) ?? cat;
        const { data, error } = await db.from("shifts")
          .insert({ day: fecha, start_time: entrada, end_time: salida, cat, note: nota || null })
          .select("id").single();
        if (error) throw error;
        cambios = true;
        return { creado: true, id: data.id, fecha, dia: diaDe(fecha), entrada, salida, tipo: catName(cat), nota: nota || undefined };
      }
      case "modificar_turno": {
        const { id } = input as Record<string, string>;
        const { data: cur, error: e1 } = await db.from("shifts").select("*").eq("id", id).maybeSingle();
        if (e1) throw e1;
        if (!cur) return { error: "No encontré ese turno" };
        const n = {
          day: okFecha(input.fecha) ? input.fecha as string : cur.day,
          start_time: okHora(input.entrada) ? input.entrada as string : hhmm(cur.start_time),
          end_time: okHora(input.salida) ? input.salida as string : hhmm(cur.end_time),
          cat: catKey(input.tipo) ?? cur.cat,
        };
        const c = await solapes(n.day, n.start_time, n.end_time, id);
        const { error } = await db.from("shifts").update(n).eq("id", id);
        if (error) throw error;
        cambios = true;
        return {
          modificado: true,
          antes: { fecha: cur.day, entrada: hhmm(cur.start_time), salida: hhmm(cur.end_time), tipo: catName(cur.cat) },
          ahora: { fecha: n.day, dia: diaDe(n.day), entrada: n.start_time, salida: n.end_time, tipo: catName(n.cat) },
          aviso: c.length ? { superpone_con: c } : undefined,
        };
      }
      case "eliminar_turno": {
        const { data, error } = await db.from("shifts").delete().eq("id", input.id as string).select("day,start_time,end_time");
        if (error) throw error;
        if (!data?.length) return { error: "No encontré ese turno" };
        cambios = true;
        return { eliminado: true, fecha: data[0].day, entrada: hhmm(data[0].start_time), salida: hhmm(data[0].end_time) };
      }
      case "resumen_mes": {
        const mes = String(input.mes);
        if (!/^\d{4}-\d{2}$/.test(mes)) return { error: "Mes inválido, usá AAAA-MM" };
        const [y, m] = mes.split("-").map(Number);
        const fin = new Date(y, m, 0).getDate();
        const { data, error } = await db.from("shifts").select("start_time,end_time,cat")
          .gte("day", `${mes}-01`).lte("day", `${mes}-${String(fin).padStart(2, "0")}`);
        if (error) throw error;
        const pagos = cats.filter((c) => c.paid), by: Record<string, number> = {};
        let total = 0;
        for (const s of data ?? []) {
          if (!pagos.some((c) => c.key === s.cat)) continue;
          const d = dur(hhmm(s.start_time), hhmm(s.end_time)); by[s.cat] = (by[s.cat] ?? 0) + d; total += d;
        }
        const rate = await rateFor(mes);
        const plata = (min: number) => Math.round(min / 60 * rate * 100) / 100;
        return {
          mes, valor_hora: rate, total_horas: fmtDur(total), ganado_total: plata(total),
          por_tipo: pagos.map((c) => ({ tipo: c.name, horas: fmtDur(by[c.key] ?? 0), ganado: plata(by[c.key] ?? 0) })),
          aviso: rate ? undefined : "Falta cargar el valor por hora de ese mes: no se puede calcular lo ganado.",
        };
      }
    }
    return { error: "Herramienta desconocida" };
  }

  const system = `Sos el asistente de "Mis Horas", la agenda de turnos de trabajo de una señora mayor en Argentina.
Hablale de vos, cálido y muy claro, en frases cortas: tus respuestas se leen en voz alta.
Nunca uses listas con viñetas, markdown, emojis ni ids. Decí los días como "el jueves 10" y las horas como "de 8 a 16" o "de 8 y media a 17".
Los tipos de evento que usa son: ${cats.map((c) => `${c.name} (${c.paid ? "se cobra" : "no suma horas ni plata"})`).join(", ")}. En la herramienta pasá el tipo con ese mismo nombre. Si no dice el tipo y es trabajo, usá el primero que se cobra; si es claramente algo personal o médico, usá el tipo que corresponda y poné en la nota qué es.
Hoy es ${diaDe(hoy)} ${hoy}${hora ? `, son las ${hora}` : ""}. Interpretá "mañana", "el viernes", "la semana que viene" a partir de hoy; un día de la semana sin más datos es el próximo.
"A la mañana" es 06:00 a 12:00, "a la tarde" 12:00 a 20:00, "a la noche" 20:00 a 23:59.
Usá las herramientas para todo dato de la agenda; nunca inventes turnos.
Para mover o borrar, primero buscá el turno con ver_agenda. Si hay más de uno que podría ser, preguntá cuál.
Después de agendar, mover o borrar, confirmá en una frase lo que quedó hecho.
Si falta un dato imprescindible (como el horario de un turno nuevo), preguntalo en una sola pregunta corta.`;

  const client = new Anthropic({ apiKey });
  const messages: Anthropic.Beta.BetaMessageParam[] = historial.map((m) => ({
    role: m.rol === "usuario" ? "user" : "assistant",
    content: m.texto.slice(0, 2000),
  }));
  // La API exige que el primer mensaje sea del usuario.
  while (messages.length && messages[0].role !== "user") messages.shift();

  try {
    for (let i = 0; i < 8; i++) {
      const res = await client.beta.messages.create({
        model: "claude-opus-5-5",
        max_tokens: 4000,
        output_config: { effort: "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system,
        tools,
        messages,
      });
      if (res.stop_reason === "refusal") return json({ respuesta: "Perdón, eso no lo puedo hacer. ¿Probamos de otra forma?", cambios });
      messages.push({ role: "assistant", content: res.content });
      if (res.stop_reason !== "tool_use") {
        const texto = res.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join(" ").trim();
        return json({ respuesta: texto || "Listo.", cambios });
      }
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const b of res.content) {
        if (b.type !== "tool_use") continue;
        try {
          results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await run(b.name, b.input as Record<string, unknown>)) });
        } catch (e) {
          results.push({ type: "tool_result", tool_use_id: b.id, content: `Error: ${(e as Error).message}`, is_error: true });
        }
      }
      messages.push({ role: "user", content: results });
    }
    return json({ respuesta: "Me enredé un poco. ¿Me lo decís de nuevo, más corto?", cambios });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ respuesta: "La clave del asistente no es válida. Avisale a quien te instaló la app.", cambios });
    if (e instanceof Anthropic.RateLimitError) return json({ respuesta: "Estoy con muchos pedidos. Probá de nuevo en un minuto.", cambios });
    console.error(e);
    return json({ respuesta: "No pude responder ahora. Probá de nuevo en un ratito.", cambios });
  }
});
