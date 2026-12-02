import type { Metadata } from "next";
import Link from "next/link";

import { ConferenceListings } from "@/components/site/ConferenceListings";
import { SiteFrame } from "@/components/site/SiteFrame";
import styles from "@/components/site/YpaaConferenceGuide.module.css";
import { conferenceGuidePath, upcomingConventionsId, upcomingYpaaConferences } from "@/lib/ypaa-conferences";

const title = "YPAA Conference Guide | NECYPAA XXXVI";
const description = "Find upcoming Young People in Alcoholics Anonymous conferences, with dates, locations, and links to the host committees.";
const url = `https://www.necypaact.com${conferenceGuidePath}`;
const shareImage = {
  url: "https://www.necypaact.com/images/ypaa-conference-guide-hartford.jpg?v=2",
  width: 1200,
  height: 630,
  alt: "YPAA Conference Guide · NECYPAA XXXVI. The convention’s floating Hartford hotel and illustrated mascots above a wide orange road with a soft violet vortex behind them.",
};

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: url },
  openGraph: { title, description, url, type: "website", siteName: "NECYPAA XXXVI", images: [shareImage] },
  twitter: { card: "summary_large_image", title, description, images: [shareImage] },
};

export default function YpaaConferenceGuidePage() {
  const conferences = upcomingYpaaConferences(Date.now());
  const facebookUrl = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`;

  return (
    <SiteFrame mainId="conference-guide-main">
      <main className={styles.guide} id="conference-guide-main">
        <header className={styles.hero}>
          <div className={styles.shell}>
            <Link className={styles.back} href={`/#${upcomingConventionsId}`}>NECYPAA home</Link>
            <h1>YPAA Conference Guide</h1>
            <p>Find upcoming Young People in Alcoholics Anonymous conferences and get registration and hotel details from each host committee.</p>
            <a className={styles.button} href={facebookUrl}>Share on Facebook</a>
          </div>
        </header>

        <section aria-labelledby="conference-list-heading" className={`${styles.shell} ${styles.listSection}`}>
          <h2 id="conference-list-heading">Upcoming conferences</h2>
          <ConferenceListings conferences={conferences} />
          <p className={styles.note}>Check the host website for the latest registration, hotel, and schedule information. Listings were adapted from the <a className={styles.hostLink} href="https://ypaa-conference-guide.ryan-bausch-0354.chatgpt.site/">YPAA Conference Guide</a> dated December 1, 2026.</p>
        </section>
      </main>
    </SiteFrame>
  );
}
