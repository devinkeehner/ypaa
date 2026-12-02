import Link from "next/link";

import { conferenceDates, conferenceGuidePath, upcomingConventionsId, upcomingYpaaConferences } from "@/lib/ypaa-conferences";

import blocks from "@/puck/puck.module.css";
import styles from "./YpaaConferenceGuide.module.css";

export function ConferenceGuidePreview({ now, previousId }: { now: number; previousId?: string }) {
  const conferences = upcomingYpaaConferences(now)
    .filter((conference) => conference.northeast)
    .slice(0, 3);

  return (
    <section aria-labelledby="upcoming-conventions-heading" className={blocks.directory} id={upcomingConventionsId}>
      {previousId && previousId !== upcomingConventionsId ? <span id={previousId} /> : null}
      <div className={`${blocks.shell} ${blocks.twoCol}`}>
        <div>
          <p className={blocks.eyebrow}>Around the Northeast</p>
          <h2 id="upcoming-conventions-heading">Upcoming YPAA Conventions</h2>
          <Link className={blocks.button} href={conferenceGuidePath}>See the full conference guide</Link>
        </div>
        {conferences.length ? (
          <ul className={styles.previewList}>
            {conferences.map((conference) => (
              <li key={conference.title}>
                <div><Link href={`${conferenceGuidePath}#${conference.id}`}><strong>{conference.title}</strong></Link>
                <small>{conferenceDates(conference)}</small>
                <span>{conference.location}</span></div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
