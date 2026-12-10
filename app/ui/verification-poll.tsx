import { clientEntry, ref } from "remix/component"

import type { Handle } from "remix/component"
import { CONSOLE_PATH } from "./paths.ts"

export const VerificationPoll = clientEntry(import.meta.url, function VerificationPoll(_handle: Handle) {
  let mounted = false

  return () => (
    <p
      class="auth-alt"
      role="status"
      aria-live="polite"
      mix={ref((node) => {
        if (mounted) return
        mounted = true

        let checking = false
        let stopped = false
        let timer = 0
        const stop = () => {
          stopped = true
          window.clearInterval(timer)
        }
        const check = async () => {
          if (checking || stopped || document.visibilityState === "hidden") return
          checking = true
          try {
            const response = await fetch("/api/controller/verification-status", {
              cache: "no-store",
              headers: { Accept: "application/json" },
            })
            if (response.status === 401) {
              node.textContent = "Your sign-in has expired. Sign in again to continue."
              stop()
              return
            }
            if (!response.ok) throw new Error(`Verification status returned ${response.status}`)
            const result = (await response.json()) as { verified?: unknown }
            if (result.verified === true) {
              node.textContent = "Email verified — opening your Console…"
              stop()
              window.location.assign(CONSOLE_PATH)
              return
            }
            node.textContent = "Waiting for email verification. This page will continue automatically."
          } catch {
            node.textContent = "We couldn't check your verification just now. We'll try again shortly."
          } finally {
            checking = false
          }
        }
        timer = window.setInterval(() => void check(), 5_000)
        void check()

        const onVisibilityChange = () => {
          if (document.visibilityState === "visible") void check()
        }
        document.addEventListener("visibilitychange", onVisibilityChange)
        window.addEventListener(
          "pagehide",
          () => {
            stop()
            document.removeEventListener("visibilitychange", onVisibilityChange)
          },
          { once: true },
        )
      })}
    >
      {"Checking for email verification…"}
    </p>
  )
})
