// Medusas · mensaje-rapido
// Recibe un mensaje desde el atajo de iOS (el "widget" de la pantalla de
// inicio), lo guarda en el chat y le avisa a la otra persona por push.
//
// No lleva ninguna llave escrita: todo sale de los secretos del proyecto.
//
//   MENSAJE_RAPIDO_TOKENS   obligatorio. Quién puede enviar y con qué clave:
//                           "Mayck:clave-larga-1,Jaime:clave-larga-2"
//   VAPID_PRIVATE_KEY       para el aviso push (la misma llave privada que
//                           usa la función "notify"). Sin ella el mensaje se
//                           guarda igual, solo que sin aviso.
//   VAPID_PUBLIC_KEY        opcional; por defecto la que ya usa la app.
//
// Hay que desplegarla con "Verify JWT" APAGADO: el atajo no tiene sesión de
// Supabase, así que quien autentica es la clave de MENSAJE_RAPIDO_TOKENS.
//
// Petición:  POST  { "token": "...", "texto": "..." }
//            Se acepta como JSON o como formulario, y los nombres de los
//            campos no distinguen mayúsculas (el teclado del iPhone pone
//            "Token" solo). Si algo no cuadra, la respuesta dice qué llegó.
// Respuesta: JSON  { ok, mensaje, avisos }   ("mensaje" es lo que muestra el atajo)

const VAPID_PUBLIC_DEFAULT = "BFs0JOyzbZuLCjxB-_3dIgPqtSlG0iOo37Cqn6CjkwDU7IDEPkJHOgrBEOtO6QFhHxicnRT9QrfRoIq87Ky79d8";
const VAPID_SUBJECT = "https://mayckths.github.io/Medusas/";
const MAX_CHARS = 1000;

const json = (status, data) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

// "Mayck:clave1,Jaime:clave2" → [{ name, token }]
export function parseTokens(raw) {
  return String(raw || "")
    .split(",")
    .map((pair) => {
      const i = pair.indexOf(":");
      return i === -1 ? null : { name: pair.slice(0, i).trim(), token: pair.slice(i + 1).trim() };
    })
    .filter((t) => t && t.name && t.token.length >= 16); // claves cortas no cuentan
}

// Lee los campos vengan como vengan: JSON, formulario o multipart. Devuelve
// { nombre-en-minúsculas: texto }. Nunca lanza.
export async function readFields(req) {
  const out = {};
  const put = (k, v) => {
    if (typeof v === "string" || typeof v === "number") out[String(k).trim().toLowerCase()] = String(v);
  };
  try {
    const type = (req.headers.get("content-type") || "").toLowerCase();
    if (type.includes("multipart/form-data")) {
      for (const [k, v] of (await req.formData()).entries()) put(k, typeof v === "string" ? v : "");
    } else {
      const raw = await req.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* no es JSON */ }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) for (const k of Object.keys(parsed)) put(k, parsed[k]);
      else if (raw.includes("=")) for (const [k, v] of new URLSearchParams(raw)) put(k, v);
    }
  } catch { /* cuerpo ilegible: se trata como vacío */ }
  return out;
}

const pick = (fields, names) => { for (const n of names) if (n in fields) return fields[n]; return ""; };
// Quita lo que se cuela al copiar y pegar: espacios, saltos, comillas, caracteres invisibles.
const tidy = (v) => String(v || "").replace(/[\u200B-\u200D\uFEFF\u00A0]/g, "").trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();

// Compara sin revelar por el tiempo cuánto acertó.
function sameSecret(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// deps: { env(name), fetch, sendPush(subscription, payload, vapid), wait(ms) }
export async function handle(req, deps) {
  if (req.method !== "POST") return json(405, { ok: false, mensaje: "Solo se aceptan envíos (POST)." });

  const tokens = parseTokens(deps.env("MENSAJE_RAPIDO_TOKENS"));
  if (!tokens.length) return json(500, { ok: false, mensaje: "Falta configurar MENSAJE_RAPIDO_TOKENS en Supabase." });

  const fields = await readFields(req);
  const given = tidy(pick(fields, ["token", "clave", "key"]));
  // Si se pegó "Mayck:clave" (como en el secreto), vale la parte de la clave.
  const candidates = [given];
  if (given.includes(":")) candidates.push(given.slice(given.indexOf(":") + 1).trim());
  let author = null;
  for (const t of tokens) for (const c of candidates) if (sameSecret(c, t.token)) author = t.name; // recorre todos: mismo tiempo
  if (!author) {
    await deps.wait(1000); // frena los intentos a ciegas
    // Dice qué llegó (nunca la clave) para poder arreglar el atajo.
    const names = Object.keys(fields);
    const mensaje = !names.length
      ? "No llegó ningún dato. En \"Obtener contenido de URL\": Método POST, Cuerpo de la solicitud JSON, con los campos token y texto."
      : !given
        ? `Falta el campo "token". Llegaron estos campos: ${names.join(", ")}.`
        : `Clave incorrecta (llegó una de ${given.length} caracteres). Cópiala de nuevo, completa y sin espacios.`;
    return json(401, { ok: false, mensaje });
  }

  const texto = String(pick(fields, ["texto", "text", "mensaje", "message"]) || "").trim();
  if (!texto) return json(400, { ok: false, mensaje: "El mensaje está vacío." });
  if (texto.length > MAX_CHARS) return json(400, { ok: false, mensaje: `El mensaje es muy largo (máximo ${MAX_CHARS} caracteres).` });

  const url = deps.env("SUPABASE_URL");
  const key = deps.env("SUPABASE_SERVICE_ROLE_KEY") || deps.env("SUPABASE_SECRET_KEY");
  if (!url || !key) return json(500, { ok: false, mensaje: "La función no tiene acceso a la base (faltan SUPABASE_URL o la llave de servicio)." });
  const db = (path, init = {}) =>
    deps.fetch(`${url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json", ...(init.headers || {}) },
    });

  // 1) Guardar el mensaje, igual que lo hace la app.
  let saved;
  try {
    saved = await db("chats", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify({ author, body: texto, read_by: [author] }),
    });
  } catch (e) {
    return json(502, { ok: false, mensaje: `No se pudo guardar el mensaje: ${e && e.message ? e.message : e}` });
  }
  if (!saved.ok) {
    let detail = "";
    try { detail = (await saved.json()).message || ""; } catch { /* sin detalle */ }
    return json(502, { ok: false, mensaje: `No se pudo guardar el mensaje${detail ? `: ${detail}` : ` (error ${saved.status})`}.` });
  }

  // 2) Avisar a la otra persona. Si esto falla, el mensaje ya quedó guardado.
  const privateKey = deps.env("VAPID_PRIVATE_KEY");
  if (!privateKey) return json(200, { ok: true, avisos: 0, mensaje: "Enviado ✓ (sin aviso: falta VAPID_PRIVATE_KEY en Supabase)" });

  let avisos = 0;
  try {
    const res = await db(`push_subscriptions?select=endpoint,p256dh,auth,name&name=neq.${encodeURIComponent(author)}`);
    const subs = res.ok ? await res.json() : [];
    const vapid = { subject: VAPID_SUBJECT, publicKey: deps.env("VAPID_PUBLIC_KEY") || VAPID_PUBLIC_DEFAULT, privateKey };
    const payload = JSON.stringify({ title: author, body: texto.length > 140 ? `${texto.slice(0, 139)}…` : texto, hash: "#/inicio" });
    await Promise.all(subs.map(async (s) => {
      try {
        await deps.sendPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, vapid);
        avisos++;
      } catch (e) {
        // 404 / 410: ese dispositivo ya no existe; se limpia su suscripción.
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          try { await db(`push_subscriptions?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: "DELETE" }); } catch { /* da igual */ }
        }
      }
    }));
  } catch { /* el aviso es opcional */ }

  return json(200, { ok: true, avisos, mensaje: avisos ? "Enviado ✓" : "Enviado ✓ (la otra persona no tiene avisos activos)" });
}

// Arranque en Supabase (Deno). En pruebas se importa solo handle().
if (typeof Deno !== "undefined") {
  Deno.serve(async (req) => {
    const webpush = (await import("npm:web-push@3.6.7")).default;
    return handle(req, {
      env: (name) => Deno.env.get(name) || "",
      fetch,
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      sendPush: (subscription, payload, vapid) =>
        webpush.sendNotification(subscription, payload, {
          vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
          TTL: 60 * 60 * 24,
        }),
    });
  });
}
