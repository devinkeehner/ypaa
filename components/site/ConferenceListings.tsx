"use client";

import { useState } from "react";

import { conferenceDates, type YpaaConference } from "@/lib/ypaa-conferences";

import styles from "./YpaaConferenceGuide.module.css";

const monthFormat = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

export function ConferenceListings({ conferences }: { conferences: YpaaConference[] }) {
  const [search, setSearch] = useState("");
  const [country, setCountry] = useState("");
  const [month, setMonth] = useState("");
  const query = search.trim().toLowerCase();
  const countries = [...new Set(conferences.map((conference) => conference.country))].sort();
  const months = [...new Set(conferences.map((conference) => conference.startsOn.slice(0, 7)))];
  const results = conferences.filter((conference) =>
    (!country || conference.country === country) &&
    (!month || conference.startsOn.startsWith(month)) &&
    (!query || [conference.title, conference.name, conference.location, conference.venue].some((text) => text.toLowerCase().includes(query))),
  );

  if (!conferences.length) return <p>Check back for more conference dates.</p>;

  return (
    <>
      <div className={styles.filters}>
        <label>Search conferences<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <label>Country<select value={country} onChange={(event) => setCountry(event.target.value)}>
          <option value="">All countries</option>
          {countries.map((item) => <option key={item}>{item}</option>)}
        </select></label>
        <label>Start month<select value={month} onChange={(event) => setMonth(event.target.value)}>
          <option value="">All months</option>
          {months.map((item) => <option key={item} value={item}>{monthFormat.format(new Date(`${item}-01`))}</option>)}
        </select></label>
      </div>
      <p role="status">{results.length === 1 ? "1 listing" : `${results.length} listings`}</p>
      {results.length ? (
        <ul className={styles.conferenceList}>
          {results.map((conference) => (
            <li className={styles.conference} id={conference.id} key={conference.id}>
              <div className={styles.when}>
                <time dateTime={conference.startsOn}>{conferenceDates(conference)}</time>
                <span>{conference.location}</span>
              </div>
              <div className={styles.details}>
                <h3>{conference.title}</h3>
                <p>{conference.name}{conference.related ? " · Related A.A. event" : ""}</p>
                <details className={styles.more}>
                  <summary>Venue and host links<span className="sr-only"> for {conference.title}</span></summary>
                  <p>{conference.venue}</p>
                <ul aria-label={`Links for ${conference.title}`} className={styles.eventLinks}>
                  {conference.links.map(({ label, url }) => (
                    <li key={url}><a className={styles.hostLink} href={url}>{label}</a></li>
                  ))}
                </ul>
                </details>
              </div>
            </li>
          ))}
        </ul>
      ) : <p>No conferences match these filters.</p>}
    </>
  );
}
