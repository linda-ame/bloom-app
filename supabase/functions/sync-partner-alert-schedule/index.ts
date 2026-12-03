import {
  corsHeaders,
  jsonResponse,
  requireUser,
  mergeDefaultPrefs
} from "../_shared/push.ts"

const OWNER_TO_RECEIVE: Record<string, string> = {
  partner_fertile_window: "receive_partner_fertile_window",
  partner_safe_after_fertile: "receive_partner_safe_after_fertile",
  partner_period_expected: "receive_partner_period_expected"
}

function clampHour(n: unknown, fallback = 20) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.min(23, Math.max(0, Math.round(v)))
}

function clampFrequency(n: unknown, fallback = 1) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.min(3, Math.max(1, Math.round(v)))
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  const auth = await requireUser(req)
  if (!auth) return jsonResponse({ error: "Unauthorized" }, 401)
  const { admin, user } = auth

  let body: {
    schedules?: Record<string, { frequency?: number; hours?: number[] }>
  } = {}
  try {
    body = await req.json()
  } catch {
    // ignore
  }

  const schedules = body.schedules || {}

  const { data: links, error: linksError } = await admin
    .from("partner_links")
    .select("partner_id")
    .eq("owner_id", user.id)
    .eq("status", "accepted")

  if (linksError) return jsonResponse({ error: linksError.message }, 500)

  const now = new Date().toISOString()
  let updated = 0

  for (const link of links || []) {
    const partnerId = link.partner_id as string | null
    if (!partnerId) continue

    const { data: row } = await admin
      .from("notification_prefs")
      .select("enabled, prefs")
      .eq("user_id", partnerId)
      .maybeSingle()

    const prefs = mergeDefaultPrefs(
      (row?.prefs || {}) as Record<string, Record<string, unknown>>
    )

    let changed = false
    for (const [ownerKey, receiveKey] of Object.entries(OWNER_TO_RECEIVE)) {
      const src = schedules[ownerKey]
      if (!src) continue
      const frequency = clampFrequency(src.frequency, 1)
      const hours = (Array.isArray(src.hours) ? src.hours : [20]).map((h) =>
        clampHour(h, 20)
      )
      const prev = { ...(prefs[receiveKey] || {}) }
      prefs[receiveKey] = {
        ...prev,
        // Keep partner's on/off — they choose what to receive
        on: Boolean(prev.on),
        frequency,
        hours: hours.slice(0, frequency),
        updated_by: "owner",
        updated_at: now,
        customized: false
      }
      changed = true
    }

    if (!changed) continue

    const { error } = await admin.from("notification_prefs").upsert(
      [
        {
          user_id: partnerId,
          enabled: Boolean(row?.enabled),
          prefs,
          updated_at: now
        }
      ],
      { onConflict: "user_id" }
    )
    if (!error) updated++
  }

  return jsonResponse({ ok: true, updated })
})
