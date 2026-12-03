import { loadHeader } from "./header.js?v=14"
import {
  acceptPendingInvites,
  listAcceptedPartnersForMe,
  listMyInvites
} from "./partnerLinks.js?v=14"
import { fetchUserProfile, isProfileComplete } from "./profile.js?v=14"
import {
  fetchNotificationPrefs,
  saveNotificationPrefs,
  registerPushSubscription,
  unregisterPushSubscription,
  mergePrefs,
  listTimeZones,
  formatHourLabel,
  clampHour,
  clampFrequency,
  normalizeHours,
  DEFAULT_HOUR_PRESETS,
  MAX_FREQUENCY,
  OWNER_PARTNER_SCHEDULE_MAP
} from "./notificationPrefs.js?v=20"

const supabase = window.supabaseClient

function showMsg(text, isError = false) {
  const el = document.getElementById("notifMsg")
  if (!el) return
  el.textContent = text
  el.classList.remove("hidden")
  el.classList.toggle("settings-msg-error", isError)
  el.classList.toggle("settings-msg-success", !isError)
}

function hideMsg() {
  document.getElementById("notifMsg")?.classList.add("hidden")
}

function clampDays(n, fallback) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.min(7, Math.max(1, Math.round(v)))
}

function fillTimezoneSelect(selectEl, selected) {
  if (!selectEl) return
  const zones = listTimeZones()
  const preferred =
    selected ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC"
  selectEl.innerHTML = ""
  if (!zones.includes(preferred)) {
    const opt = document.createElement("option")
    opt.value = preferred
    opt.textContent = preferred
    opt.selected = true
    selectEl.appendChild(opt)
  }
  for (const z of zones) {
    const opt = document.createElement("option")
    opt.value = z
    opt.textContent = z
    if (z === preferred) opt.selected = true
    selectEl.appendChild(opt)
  }
}

function fillHourSelect(selectEl, selected) {
  if (!selectEl) return
  selectEl.innerHTML = ""
  for (let h = 0; h < 24; h++) {
    const opt = document.createElement("option")
    opt.value = String(h)
    opt.textContent = formatHourLabel(h)
    if (h === clampHour(selected, 20)) opt.selected = true
    selectEl.appendChild(opt)
  }
}

function renderHourSlots(row, hours) {
  const container = row.querySelector("[data-hours]")
  if (!container) return
  const list = Array.isArray(hours) && hours.length ? hours : [20]
  container.innerHTML = ""
  list.forEach((hour, index) => {
    const wrap = document.createElement("div")
    wrap.className = "notif-hour-slot"
    const label = document.createElement("label")
    label.textContent = list.length === 1 ? "Time" : `Time ${index + 1}`
    const select = document.createElement("select")
    select.dataset.hourIndex = String(index)
    fillHourSelect(select, hour)
    wrap.appendChild(label)
    wrap.appendChild(select)
    container.appendChild(wrap)
  })
}

function readHoursFromRow(row, frequency) {
  const selects = row.querySelectorAll("[data-hours] select")
  const hours = []
  selects.forEach((sel) => {
    hours.push(clampHour(sel.value, 20))
  })
  return normalizeHours(hours, frequency)
}

function syncRowConfigVisibility(row) {
  const config = row.querySelector(".notif-row-config")
  if (!config) return
  // Timing-only rows (owner partner days-before) are always visible.
  if (row.dataset.timingOnly === "1") {
    config.classList.remove("hidden")
    return
  }
  const on = row.querySelector(".notif-on-toggle")?.checked
  config.classList.toggle("hidden", !on)
}

function ensureScheduleDefaults(row) {
  const freqEl = row.querySelector("[data-key='frequency']")
  if (!freqEl) return
  let frequency = clampFrequency(freqEl.value, 1)
  freqEl.value = String(frequency)

  const existing = readHoursFromRow(row, frequency)
  // If increasing frequency, fill new slots with presets
  const hours = []
  for (let i = 0; i < frequency; i++) {
    hours.push(
      existing[i] != null
        ? existing[i]
        : DEFAULT_HOUR_PRESETS[i] ?? 20
    )
  }
  renderHourSlots(row, hours)
}

function applyPrefsToForm(prefs) {
  const merged = mergePrefs(prefs)
  fillTimezoneSelect(
    document.getElementById("notifTimezone"),
    merged.schedule.timezone
  )

  document.querySelectorAll("[data-pref]").forEach((row) => {
    const key = row.dataset.pref
    const cfg = merged[key] || {}
    const onToggle = row.querySelector(".notif-on-toggle")
    if (onToggle) onToggle.checked = Boolean(cfg.on)

    const daysEl = row.querySelector("[data-key='days_before']")
    if (daysEl) {
      daysEl.value = clampDays(cfg.days_before, Number(daysEl.value) || 2)
    }

    if (row.dataset.hasSchedule === "1") {
      const frequency = clampFrequency(cfg.frequency, 1)
      const freqEl = row.querySelector("[data-key='frequency']")
      if (freqEl) freqEl.value = String(frequency)
      renderHourSlots(row, normalizeHours(cfg.hours, frequency))
    }

    syncRowConfigVisibility(row)
  })
}

function readPrefsFromForm(base) {
  const prefs = mergePrefs(base)
  prefs.schedule = {
    timezone:
      document.getElementById("notifTimezone")?.value ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      "UTC"
  }

  document.querySelectorAll("[data-pref]").forEach((row) => {
    const key = row.dataset.pref
    const next = { ...(prefs[key] || {}) }
    delete next.morning
    delete next.evening
    delete next.hour1

    const onToggle = row.querySelector(".notif-on-toggle")
    // Timing-only owner rows have no on/off — partner Receive gates delivery.
    next.on = onToggle ? Boolean(onToggle.checked) : true

    const daysEl = row.querySelector("[data-key='days_before']")
    if (daysEl) {
      next.days_before = clampDays(daysEl.value, next.days_before || 2)
    }

    if (row.dataset.hasSchedule === "1") {
      const frequency = clampFrequency(
        row.querySelector("[data-key='frequency']")?.value,
        1
      )
      next.frequency = frequency
      next.hours =
        next.on || row.dataset.timingOnly === "1"
          ? readHoursFromRow(row, frequency)
          : normalizeHours(next.hours, frequency)
    } else {
      delete next.frequency
      delete next.hours
    }

    // Partner saving Receive = their choices are the live settings.
    if (key.startsWith("receive_partner_")) {
      next.customized = true
      next.updated_by = "partner"
      next.updated_at = new Date().toISOString()
    }

    prefs[key] = next
  })
  return prefs
}

function formatUpdatedBy(cfg) {
  if (cfg?.updated_by === "partner") {
    return "Last changed by partner — these are the current settings"
  }
  if (cfg?.updated_by === "owner") {
    return "Last changed by you — partner can still override"
  }
  return "Using your defaults until partner changes them"
}

function setPartnerRowMeta(row, receiveCfg) {
  const statusEl = row.querySelector("[data-partner-status]")
  const byEl = row.querySelector("[data-updated-by]")
  const on = Boolean(receiveCfg?.on)
  if (statusEl) {
    statusEl.textContent = on ? "Receiving: On" : "Receiving: Off"
    statusEl.classList.toggle("is-on", on)
    statusEl.classList.toggle("is-off", !on)
  }
  if (byEl) {
    byEl.textContent = formatUpdatedBy(receiveCfg)
  }
}

async function applyOwnerScheduleDefaultsForPartner(supabase, ownerId, prefs) {
  if (!ownerId) return prefs
  const { data, error } = await supabase.rpc("get_owner_partner_alert_timing", {
    p_owner_id: ownerId
  })
  if (error || !data || typeof data !== "object") {
    if (error) console.error("get_owner_partner_alert_timing:", error)
    return prefs
  }

  const next = mergePrefs(prefs)
  for (const receiveKey of Object.values(OWNER_PARTNER_SCHEDULE_MAP)) {
    const current = next[receiveKey] || {}
    if (current.customized || current.updated_by === "partner") continue
    const suggested = data[receiveKey]
    if (!suggested) continue
    const frequency = clampFrequency(suggested.frequency, 1)
    next[receiveKey] = {
      ...current,
      frequency,
      hours: normalizeHours(suggested.hours, frequency)
    }
  }
  return next
}

async function loadPartnerLiveSettingsOntoOwnerForm(supabase, partnerId, prefs) {
  if (!partnerId) return prefs
  const { data, error } = await supabase.rpc(
    "get_partner_receive_alert_settings",
    { p_partner_id: partnerId }
  )
  if (error || !data || typeof data !== "object") {
    if (error) console.error("get_partner_receive_alert_settings:", error)
    return prefs
  }

  const next = mergePrefs(prefs)
  document.querySelectorAll("#forPartnerSection [data-pref]").forEach((row) => {
    const ownerKey = row.dataset.pref
    const receiveKey = row.dataset.receiveKey
    const receiveCfg = data[receiveKey] || {}
    setPartnerRowMeta(row, receiveCfg)

    // Show partner's live schedule in the form (days_before stays owner's).
    if (row.dataset.hasSchedule === "1" && Array.isArray(receiveCfg.hours)) {
      const frequency = clampFrequency(receiveCfg.frequency, 1)
      const freqEl = row.querySelector("[data-key='frequency']")
      if (freqEl) freqEl.value = String(frequency)
      renderHourSlots(row, normalizeHours(receiveCfg.hours, frequency))
      if (next[ownerKey]) {
        next[ownerKey] = {
          ...next[ownerKey],
          frequency,
          hours: normalizeHours(receiveCfg.hours, frequency)
        }
      }
    }
  })
  return next
}

async function syncOwnerScheduleToPartners(supabase, prefs) {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session?.access_token) return

  const schedules = {}
  for (const ownerKey of Object.keys(OWNER_PARTNER_SCHEDULE_MAP)) {
    const cfg = prefs[ownerKey]
    if (!cfg) continue
    schedules[ownerKey] = {
      frequency: clampFrequency(cfg.frequency, 1),
      hours: normalizeHours(cfg.hours, clampFrequency(cfg.frequency, 1))
    }
  }

  const res = await fetch(
    `${window.SUPABASE_URL}/functions/v1/sync-partner-alert-schedule`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ schedules })
    }
  )
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}))
    throw new Error(payload.error || "Could not sync schedule to partner")
  }
}

function setDetailsVisible(on) {
  document.getElementById("notifDetails")?.classList.toggle("hidden", !on)
}

/** When an alert is toggled on, fill once/day at 20:00 (user can change after). */
function applyFreshScheduleDefaults(row) {
  if (row.dataset.hasSchedule !== "1") return
  const freqEl = row.querySelector("[data-key='frequency']")
  if (freqEl) freqEl.value = "1"
  renderHourSlots(row, [20])
}

function selectedTimezone() {
  return (
    document.getElementById("notifTimezone")?.value ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC"
  )
}

function wireRowInteractions() {
  document.querySelectorAll("[data-pref]").forEach((row) => {
    const onToggle = row.querySelector(".notif-on-toggle")
    onToggle?.addEventListener("change", () => {
      if (onToggle.checked && row.dataset.hasSchedule === "1") {
        applyFreshScheduleDefaults(row)
      }
      syncRowConfigVisibility(row)
    })

    const freqEl = row.querySelector("[data-key='frequency']")
    freqEl?.addEventListener("change", () => {
      const frequency = clampFrequency(freqEl.value, 1)
      if (frequency > MAX_FREQUENCY) freqEl.value = String(MAX_FREQUENCY)
      ensureScheduleDefaults(row)
    })
  })
}

async function flushDueNotifications(supabase) {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) return
    await fetch(`${window.SUPABASE_URL}/functions/v1/notify-scheduled`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": "application/json"
      }
    })
  } catch {
    // Non-fatal — 15-min cron still delivers
  }
}

async function initNotifications() {
  const { data: { session } } = await supabase.auth.getSession()
  const user = session?.user
  if (!user) {
    window.location.href = "index.html"
    return
  }

  await acceptPendingInvites(supabase, user)
  await loadHeader()

  const profile = await fetchUserProfile(supabase, user.id)
  const hasOwnData = isProfileComplete(profile)
  const partners = await listAcceptedPartnersForMe(supabase, user)
  const isPartner = partners.length > 0

  document.getElementById("selfSection")?.classList.toggle("hidden", !hasOwnData)
  document.getElementById("forPartnerSection")?.classList.toggle("hidden", !hasOwnData)
  document.getElementById("receiveSection")?.classList.toggle("hidden", !isPartner)

  let { enabled, prefs } = await fetchNotificationPrefs(supabase, user.id)

  if (isPartner && partners[0]?.owner_id) {
    prefs = await applyOwnerScheduleDefaultsForPartner(
      supabase,
      partners[0].owner_id,
      prefs
    )
  }

  applyPrefsToForm(prefs)

  let acceptedPartnerId = null
  if (hasOwnData) {
    const myInvites = await listMyInvites(supabase, user)
    const accepted = myInvites.find((i) => i.status === "accepted" && i.partner_id)
    acceptedPartnerId = accepted?.partner_id || null
    if (acceptedPartnerId) {
      prefs = await loadPartnerLiveSettingsOntoOwnerForm(
        supabase,
        acceptedPartnerId,
        prefs
      )
    } else {
      document.querySelectorAll("#forPartnerSection [data-pref]").forEach((row) => {
        setPartnerRowMeta(row, null)
        const byEl = row.querySelector("[data-updated-by]")
        if (byEl) {
          byEl.textContent = "No accepted partner yet — these are your defaults"
        }
      })
    }
  }

  wireRowInteractions()

  const master = document.getElementById("masterEnabled")
  if (master) master.checked = enabled
  setDetailsVisible(enabled)

  master?.addEventListener("change", async () => {
    hideMsg()
    const wantOn = master.checked

    if (wantOn) {
      try {
        prefs = readPrefsFromForm(prefs)
        await registerPushSubscription(supabase, selectedTimezone())
        enabled = true
        await saveNotificationPrefs(supabase, user.id, true, prefs)
        if (hasOwnData) await syncOwnerScheduleToPartners(supabase, prefs)
        setDetailsVisible(true)
        showMsg("Notifications enabled on this device.")
      } catch (err) {
        master.checked = false
        enabled = false
        setDetailsVisible(false)
        showMsg(err.message || "Could not enable notifications.", true)
      }
      return
    }

    try {
      await unregisterPushSubscription(supabase)
    } catch {
      // ignore
    }
    enabled = false
    prefs = readPrefsFromForm(prefs)
    await saveNotificationPrefs(supabase, user.id, false, prefs)
    setDetailsVisible(false)
    showMsg("Notifications turned off on this device.")
  })

  document.getElementById("saveNotifBtn")?.addEventListener("click", async () => {
    hideMsg()
    if (!master?.checked) {
      showMsg("Turn on “Enable notifications” first.", true)
      return
    }
    prefs = readPrefsFromForm(prefs)
    try {
      await registerPushSubscription(supabase, prefs.schedule.timezone)
      await saveNotificationPrefs(supabase, user.id, true, prefs)
      if (hasOwnData) {
        await syncOwnerScheduleToPartners(supabase, prefs)
        if (acceptedPartnerId) {
          prefs = await loadPartnerLiveSettingsOntoOwnerForm(
            supabase,
            acceptedPartnerId,
            prefs
          )
        }
      }
      await flushDueNotifications(supabase)
      showMsg("Notification settings saved.")
    } catch (err) {
      showMsg(err.message || "Could not save settings.", true)
    }
  })
}

initNotifications()
