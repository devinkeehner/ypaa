"use client";

import { useRef, useState } from "react";
import { useAuth, useDocumentInfo, useFormModified } from "@payloadcms/ui";
import { canAccessArea } from "@/lib/crm-access";

export function GenerateMobileNarration() {
  const { collectionSlug, id } = useDocumentInfo();
  const { user } = useAuth();
  const modified = useFormModified();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  if (!canAccessArea(user, "program", true)) return null;
  const kind = collectionSlug === "program-sessions" ? "session" : "faq";

  async function generate() {
    if (!id || modified || running.current) return;
    running.current = true;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/admin/mobile-narration/${kind}/${encodeURIComponent(id)}`, { method: "POST" });
      const result = await response.json();
      setMessage(response.ok ? result.message : result.error ?? "Could not generate read-aloud audio.");
    } catch {
      setMessage("Could not check whether audio was generated. Try again.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <div style={{ marginBlock: "1rem" }}>
      <p>Save and publish this item first. Generating audio sends its saved public-facing text to ElevenLabs and may use credits.</p>
      {kind === "session" ? <p>You can prepare audio while the Mobile Program is hidden.</p> : null}
      <button type="button" className="btn btn--style-secondary" disabled={!id || modified || busy} onClick={() => void generate()}>
        {busy ? "Generating audio…" : "Generate read-aloud audio"}
      </button>
      <p role="status">{message}</p>
    </div>
  );
}
