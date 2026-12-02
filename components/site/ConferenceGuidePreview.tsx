import Link from "next/link";

import { conferenceDates, conferenceGuidePath, upcomingConventionsId, upcomingYpaaConferences } from "@/lib/ypaa-conferences";

import styles from "./YpaaConferenceGuide.module.css";

export function ConferenceGuidePreview({ now, previousId }: { now: number; previousId?: string }) {
  const conferences = upcomingYpaaConferences(now)
    .filter((conference) => conference.northeast)
    .slice(0, 3);

  return (
    <section aria-labelledby="upcoming-conventions-heading" className={styles.preview} id={upcomingConventionsId}>
      {previousId && previousId !== upcomingConventionsId ? <span id={previousId} /> : null}
      <div className={styles.shell}>
        <div className={styles.previewHeader}>
          <h2 id="upcoming-conventions-heading">Upcoming YPAA Conventions</h2>
          <Link className={styles.button} href={conferenceGuidePath}>See the full conference guide</Link>
        </div>
        {conferences.length ? (
          <ul className={styles.previewList}>
            {conferences.map((conference) => (
              <li key={conference.title}>
                <strong>{conference.title}</strong>
                <span>{conferenceDates(conference)}</span>
                <span>{conference.location}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
