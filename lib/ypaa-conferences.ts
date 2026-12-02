import { isHomepageEntryExpired } from "@/puck/homepage-dates";

import listings from "./ypaa-conference-listings.json";

export const conferenceGuidePath = "/ypaa-conference-guide";
export const upcomingConventionsId = "upcoming-conventions";

export function isUpcomingConferencesLabel(label: string) {
  return /^upcoming (?:ypaa(?: conventions?| conferences?)?|conventions?|conferences?)$/i.test(label.trim());
}

export type YpaaConference = {
  id: string;
  title: string;
  name: string;
  location: string;
  venue: string;
  links: { label: string; url: string }[];
  startsOn: string;
  endsOn: string;
  country: string;
  northeast?: boolean;
  related?: boolean;
};

const conferences: YpaaConference[] = listings;
const dateRange = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
});

export function upcomingYpaaConferences(now: number) {
  return conferences.filter((conference) => !isHomepageEntryExpired(conference.endsOn, undefined, now));
}

export function conferenceDates(conference: YpaaConference) {
  // Browser and server ICU versions can use different spacing around the range dash.
  return dateRange.formatRange(new Date(conference.startsOn), new Date(conference.endsOn)).replace(/\s*–\s*/g, " – ");
}
