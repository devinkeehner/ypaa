"use client";

import { useRef, useState } from "react";
import { useAuth, useForm } from "@payloadcms/ui";
import { canAccessArea } from "@/lib/crm-access";

export function ReleaseMobileProgram() {
  const { user } = useAuth();
  const { submit } = useForm();
  const running = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  if (!canAccessArea(user, "program", true)) return null;

  async function release() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setConfirming(false);
    setMessage("");
    try {
      const saved = await submit({ overrides: { released: true } });
      if (!saved?.res.ok) {
        setMessage("Check that the program was saved before sending the alert.");
        return;
      }
      const response = await fetch("/api/admin/program-release-alert", { method: "POST" });
      const result = await response.json();
      setMessage(response.ok
        ? `Program is live. Push providers accepted ${result.accepted}, rejected ${result.rejected}, and left ${result.unconfirmed} unconfirmed.`
        : result.error || "The release alert could not be sent.");
    } catch {
      setMessage("Check the saved program setting. The release alert result is unavailable.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <div style={{ marginBlock: "1rem" }}>
      {confirming ? (
        <>
          <p>Show the program now and send a one-time alert to attendees who asked to be notified?</p>
          <button type="button" className="btn btn--style-secondary" onClick={() => void release()}>Release and send alert</button>
          <button type="button" className="btn btn--style-secondary" onClick={() => setConfirming(false)}>Cancel</button>
        </>
      ) : (
        <button type="button" className="btn btn--style-secondary" disabled={busy} onClick={() => setConfirming(true)}>
          {busy ? "Releasing…" : "Release and notify"}
        </button>
      )}
      <p role="status">{message}</p>
    </div>
  );
}
