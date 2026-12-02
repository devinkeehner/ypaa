import { findRegistrationSource } from "./registration-sources";
import { normalizeSourceSlug, parseAffiliationMetadata, type Affiliation } from "./registration-affiliation";
import type Stripe from "stripe";
import type { Payload } from "payload";
import type { Attendee, BreakfastTicket, CheckoutOrder, RegistrationEntitlement } from "@/payload-types";

import {
  BREAKFASTS,
  BREAKFAST_PRICE_CENTS,
  orderSubtotalCents,
  POLICY_KEYS,
  REGISTRATION_PRICE_CENTS,
  type RegistrationOrder,
} from "@/lib/registration";
import { getStripe } from "@/lib/stripe-server";
import { sendStripeScholarshipPaidNotification } from "@/lib/scholarship-email";

export type RecordContext = {
  sourceKey: string;
  paymentSource: "stripe" | "cash";
  paymentStatus: "paid" | "recorded";
  dataOrigin: "live_checkout" | "stripe_webhook" | "stripe_backfill" | "cash_checkout";
  purchasedAt: string;
  stripeCheckoutSessionId?: string;
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  stripeCustomerId?: string;
  stripeCardId?: string;
  cardholderName?: string;
  cardBrand?: string;
  cardLast4?: string;
  cardFingerprint?: string;
  paymentSourceType?: string;
  checkoutLineItemSummary?: string;
  /** Original server-reported purchase shape for display only, before normalization discards details. */
  purchaseDisplayOrder?: unknown;
  scholarshipQuantity?: number;
  /** Explicit null means the payment did not verify the scholarship principal. */
  scholarshipPrincipalCents?: number | null;
  cashTransactionId?: string;
  rawMetadata?: Record<string, string>;
  breakfastUnitPriceCents?: number;
  subtotalCents?: number;
  processingFeeCents?: number;
  totalCents?: number;
  dedupeAttendeesByEmail?: boolean;
};

const bool = (value: string | undefined) => value === "true" || value === "1" || value === "yes";
const count = (value: string | undefined) => Math.max(0, Math.min(20, Math.floor(Number(value) || 0)));
const cents = (value: string | undefined) => Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));
const useful = (value: string | undefined, fallback = "") => value && !["none", "not applicable", "not_applicable"].includes(value.toLowerCase()) ? value : fallback;

async function findBySourceKey(payload: Payload, collection: "attendees" | "breakfast-tickets", sourceKey: string): Promise<Attendee | BreakfastTicket | undefined> {
  const result = await payload.find({ collection, overrideAccess: true, limit: 1, where: { sourceKey: { equals: sourceKey } } });
  return result.docs[0] as Attendee | BreakfastTicket | undefined;
}

async function findByStripeIdentifier(payload: Payload, collection: "checkout-orders" | "attendees", field: "stripeCheckoutSessionId" | "stripePaymentIntentId" | "stripeChargeId", value?: string): Promise<CheckoutOrder | undefined> {
  if (!value) return undefined;
  const result = await payload.find({ collection, overrideAccess: true, limit: 1, where: { [field]: { equals: value } } });
  return result.docs[0] as CheckoutOrder | undefined;
}

const relationshipID = (value: unknown): string | undefined => typeof value === "string" ? value : value && typeof value === "object" && "id" in value ? String(value.id) : undefined;

async function existingAttendee(payload: Payload, entitlementKey: string, sourceKey: string) {
  const seats = await payload.find({ collection: "registration-entitlements", overrideAccess: true, depth: 0, limit: 1, where: { sourceKey: { equals: entitlementKey } } });
  const registrationID = relationshipID(seats.docs[0]?.registration);
  if (registrationID) return payload.findByID({ collection: "attendees", id: registrationID, overrideAccess: true, depth: 0 });
  return await findBySourceKey(payload, "attendees", sourceKey) as Attendee | undefined;
}

async function findOrCreateContact(payload: Payload, person: { name: string; email: string; state?: string; homegroupCommittee?: string; homegroup?: string; committee?: string; fellowships?: Affiliation["fellowships"]; fellowshipOther?: string; tags: Array<"attendee" | "purchaser" | "scholarship_recipient" | "volunteer"> }) {
  const result = await payload.find({ collection: "contacts", overrideAccess: true, limit: 1, where: { and: [{ email: { equals: person.email.toLowerCase() } }, { displayName: { equals: person.name } }] } });
  if (result.docs[0]) {
    const existing = result.docs[0];
    const profile = { homegroup: person.homegroup, committee: person.committee, fellowships: person.fellowships, fellowshipOther: person.fellowshipOther };
    const missing = Object.fromEntries(Object.entries(profile).filter(([key, value]) => {
      const current = existing[key as keyof typeof existing];
      return (current == null || current === "" || Array.isArray(current) && !current.length) && (Array.isArray(value) ? value.length > 0 : Boolean(value));
    }));
    return Object.keys(missing).length ? payload.update({ collection: "contacts", id: existing.id, overrideAccess: true, data: missing }) : existing;
  }
  return payload.create({ collection: "contacts", overrideAccess: true, data: { contactKey: `contact:${crypto.randomUUID()}`, displayName: person.name, email: person.email.toLowerCase(), state: person.state, homegroupCommittee: person.homegroupCommittee, homegroup: person.homegroup, committee: person.committee, fellowships: person.fellowships, fellowshipOther: person.fellowshipOther, communicationConsent: "unknown", tags: person.tags } });
}

async function recordCheckoutOrder(payload: Payload, order: RegistrationOrder, context: RecordContext) {
  const existing = await payload.find({ collection: "checkout-orders", overrideAccess: true, limit: 1, where: { sourceKey: { equals: context.sourceKey } } });
  const matched = existing.docs[0]
    || await findByStripeIdentifier(payload, "checkout-orders", "stripeCheckoutSessionId", context.stripeCheckoutSessionId)
    || await findByStripeIdentifier(payload, "checkout-orders", "stripePaymentIntentId", context.stripePaymentIntentId)
    || await findByStripeIdentifier(payload, "checkout-orders", "stripeChargeId", context.stripeChargeId);
  const purchaserContact = matched?.purchaserContact ? await payload.findByID({ collection: "contacts", id: relationshipID(matched.purchaserContact)!, overrideAccess: true }) : await findOrCreateContact(payload, { name: order.purchaserName, email: order.purchaserEmail, tags: ["purchaser"] });
  const subtotalCents = Math.max(0, Math.floor(context.subtotalCents ?? orderSubtotalCents(order)));
  const processingFeeCents = Math.max(0, Math.floor(context.processingFeeCents ?? 0));
  const totalCents = Math.max(subtotalCents + processingFeeCents, Math.floor(context.totalCents ?? 0));
  const data = {
    sourceKey: context.sourceKey,
    registrationSource: order.registrationSource || undefined,
    purchaserName: order.purchaserName,
    purchaserEmail: order.purchaserEmail,
    purchaserContact: purchaserContact.id,
    subtotalCents,
    processingFeeCents,
    totalCents,
    paymentSource: context.paymentSource,
    paymentStatus: context.paymentStatus,
    dataOrigin: context.dataOrigin,
    purchasedAt: context.purchasedAt,
    stripeCheckoutSessionId: context.stripeCheckoutSessionId,
    stripePaymentIntentId: context.stripePaymentIntentId,
    stripeChargeId: context.stripeChargeId,
    stripeCustomerId: context.stripeCustomerId,
    stripeCardId: context.stripeCardId,
    cardholderName: context.cardholderName,
    cardBrand: context.cardBrand,
    cardLast4: context.cardLast4,
    cardFingerprint: context.cardFingerprint,
    paymentSourceType: context.paymentSourceType,
    checkoutLineItemSummary: context.checkoutLineItemSummary,
    order,
    rawMetadata: context.rawMetadata,
  } as const;
  if (matched) {
    const preserved = await payload.findByID({ collection: "checkout-orders", id: matched.id, overrideAccess: true, depth: 0 });
    const { stripeFeeCents, netDepositedCents } = preserved;
    // A reconciled Stripe gross balances against the settlement fields. A
    // later callback may reconstruct items using present-day prices.
    const hasReconciledStripeAmounts = data.paymentSource === "stripe" && preserved.paymentSource === "stripe" &&
      typeof stripeFeeCents === "number" && stripeFeeCents >= 0 &&
      typeof netDepositedCents === "number" && netDepositedCents >= 0 &&
      preserved.totalCents > 0 && preserved.totalCents === stripeFeeCents + netDepositedCents;
    // Stripe-only callbacks cannot reconstruct private dates. A later callback
    // must preserve the detailed report regardless of webhook arrival order.
    const previousOrder = preserved.order as RegistrationOrder | null;
    const updatedOrder = {
      ...order,
      registrationSource: preserved.registrationSource || order.registrationSource,
      attendee: { ...order.attendee, soberDate: order.attendee.soberDate || previousOrder?.attendee?.soberDate },
      scholarship: { ...order.scholarship, recipientSoberDate: order.scholarship.recipientSoberDate || previousOrder?.scholarship?.recipientSoberDate },
    };
    const checkoutOrder = await payload.update({ collection: "checkout-orders", id: matched.id, overrideAccess: true, data: {
      ...data, registrationSource: preserved.registrationSource || data.registrationSource,
      ...(hasReconciledStripeAmounts && {
        subtotalCents: preserved.subtotalCents,
        processingFeeCents: preserved.processingFeeCents,
        totalCents: preserved.totalCents,
      }),
      order: updatedOrder, sourceKey: preserved.sourceKey,
      purchaserName: preserved.purchaserName, purchaserEmail: preserved.purchaserEmail, purchaserContact: preserved.purchaserContact,
      paymentStatus: ["refunded", "disputed", "voided"].includes(preserved.paymentStatus) ? preserved.paymentStatus : context.paymentStatus,
    } });
    return { write: "updated" as const, orderId: String(checkoutOrder.id), sourceKey: checkoutOrder.sourceKey, purchaserContactId: relationshipID(checkoutOrder.purchaserContact) || String(purchaserContact.id), purchasedAt: preserved.purchasedAt, paymentStatus: checkoutOrder.paymentStatus };
  }
  const checkoutOrder = await payload.create({ collection: "checkout-orders", overrideAccess: true, data, context: { checkoutPurchaseDisplayOrder: context.purchaseDisplayOrder } });
  return { write: "created" as const, orderId: String(checkoutOrder.id), sourceKey: checkoutOrder.sourceKey, purchaserContactId: relationshipID(checkoutOrder.purchaserContact) || String(purchaserContact.id), purchasedAt: checkoutOrder.purchasedAt, paymentStatus: checkoutOrder.paymentStatus };
}

async function recordScholarshipContribution(
  payload: Payload,
  checkout: Awaited<ReturnType<typeof recordCheckoutOrder>>,
  amountCents: number,
  seatPriceCents: number,
  specificSeat?: RegistrationEntitlement,
) {
  if (!["paid", "recorded"].includes(checkout.paymentStatus) || !Number.isSafeInteger(amountCents) || amountCents <= 0) return;

  const options = { overrideAccess: true, depth: 0, limit: 1 } as const;
  const sourceKey = `${checkout.sourceKey}:contribution:1`;
  const findContribution = async () => (await payload.find({
    ...options, collection: "scholarship-contributions",
    where: { checkoutOrder: { equals: checkout.orderId } },
  })).docs[0];
  let contribution = await findContribution();
  if (!contribution && !specificSeat) {
    const legacySeats = await payload.find({
      ...options, collection: "registration-entitlements",
      where: { and: [
        { checkoutOrder: { equals: checkout.orderId } },
        { entitlementType: { equals: "general_scholarship" } },
      ] },
    });
    // A historical repair must reconcile any existing seats and their funding together.
    if (legacySeats.docs.length) return;
  }
  if (!contribution) {
    if (specificSeat && (specificSeat.status !== "assigned" || specificSeat.fundingContributions?.length)) return;
    const allocatedCents = specificSeat ? Math.min(amountCents, seatPriceCents) : 0;
    try {
      contribution = await payload.create({
        collection: "scholarship-contributions", overrideAccess: true, depth: 0,
        data: {
          sourceKey, checkoutOrder: checkout.orderId, contributorContact: checkout.purchaserContactId,
          contributionType: specificSeat ? "specific_person_scholarship" : "general_donation",
          status: "active", purchasedAt: checkout.purchasedAt, amountCents, seatPriceCents,
          allocatedCents, availableCents: amountCents - allocatedCents,
          specificRecipientContact: relationshipID(specificSeat?.attendeeContact),
          fundedEntitlements: specificSeat ? [specificSeat.id] : [],
        },
      });
    } catch (error) {
      // Webhook and authenticated reporting can deliver the same checkout concurrently.
      contribution = await findContribution();
      if (contribution?.sourceKey !== sourceKey) throw error;
    }
  }
  if (specificSeat?.status === "assigned" && !specificSeat.fundingContributions?.length &&
    contribution.status === "active" && contribution.fundedEntitlements?.some((seat) => relationshipID(seat) === specificSeat.id)) {
    await payload.update({ collection: "registration-entitlements", id: specificSeat.id, overrideAccess: true,
      data: { fundingContributions: [contribution.id] } });
  }
}

async function upsertEntitlement(payload: Payload, data: {
  sourceKey: string;
  checkoutOrder: string;
  purchaserContact: string;
  entitlementType: "registration" | "specific_scholarship" | "general_scholarship";
  status: "unassigned" | "assigned";
  attendeeContact?: string;
  registration?: string;
  assignedAt?: string;
  sourceMetadata?: Record<string, string>;
}) {
  const entitlementData = { fundingSource: "direct_checkout" as const, ...data };
  const existing = await payload.find({ collection: "registration-entitlements", overrideAccess: true, limit: 1, where: { sourceKey: { equals: data.sourceKey } } });
  if (existing.docs[0]) {
    const entitlement = await payload.update({ collection: "registration-entitlements", id: existing.docs[0].id, overrideAccess: true, data: { sourceMetadata: data.sourceMetadata } });
    return { entitlement, write: "updated" as const };
  }
  const entitlement = await payload.create({ collection: "registration-entitlements", overrideAccess: true, data: entitlementData });
  return { entitlement, write: "created" as const };
}

export async function recordRegistrationOrder(payload: Payload, order: RegistrationOrder, context: RecordContext) {
  if (order.registrationSource && !await findRegistrationSource(payload, order.registrationSource, false)) {
    throw new Error("Unknown registration source for this event.");
  }
  const result = { attendees: { created: 0, updated: 0 }, breakfastTickets: { created: 0, updated: 0 }, checkoutOrders: { created: 0, updated: 0 }, entitlements: { created: 0, updated: 0 } };
  const checkout = await recordCheckoutOrder(payload, order, context);
  result.checkoutOrders[checkout.write] += 1;
  context = { ...context, sourceKey: checkout.sourceKey };
  let attendeeId: string | undefined;
  let attendeeContactId: string | undefined;
  let specificScholarshipSeat: RegistrationEntitlement | undefined;
  if (order.selfRegistration) {
    const existing = await existingAttendee(payload, `${context.sourceKey}:entitlement:registration:1`, `${context.sourceKey}:registration:1`);
    const attendeeContact = existing?.contact ? await payload.findByID({ collection: "contacts", id: relationshipID(existing.contact)!, overrideAccess: true }) : await findOrCreateContact(payload, { name: order.attendee.name, email: order.attendee.email, state: order.attendee.state, homegroupCommittee: order.attendee.homegroupCommittee, homegroup: order.attendee.homegroup, committee: order.attendee.committee, fellowships: order.attendee.fellowships, fellowshipOther: order.attendee.fellowshipOther, tags: ["attendee", ...(order.attendee.willingToServe ? ["volunteer" as const] : [])] });
    attendeeContactId = String(attendeeContact.id);
    const sourceKey = `${context.sourceKey}:registration:1`;
    const data = {
      sourceKey,
      contact: attendeeContact.id,
      checkoutOrder: checkout.orderId,
      registrationSource: order.registrationSource || undefined,
      soberDate: order.attendee.soberDate || undefined,
      attendeeName: order.attendee.name,
      attendeeEmail: order.attendee.email,
      state: order.attendee.state,
      homegroupCommittee: order.attendee.homegroupCommittee,
      homegroup: order.attendee.homegroup, committee: order.attendee.committee, fellowships: order.attendee.fellowships, fellowshipOther: order.attendee.fellowshipOther,
      accommodations: order.attendee.accommodations,
      interpretationNeeded: order.attendee.interpretationNeeded,
      mobilityAccessibility: order.attendee.mobilityAccessibility,
      willingToServe: order.attendee.willingToServe,
      purchaserName: order.purchaserName,
      purchaserEmail: order.purchaserEmail,
      registrationPriceCents: REGISTRATION_PRICE_CENTS,
      attendanceStatus: "expected" as const,
      attendanceBasis: "self_registration" as const,
      paymentSource: context.paymentSource,
      paymentStatus: context.paymentStatus,
      dataOrigin: context.dataOrigin,
      purchasedAt: context.purchasedAt,
      stripeCheckoutSessionId: context.stripeCheckoutSessionId,
      stripePaymentIntentId: context.stripePaymentIntentId,
      stripeChargeId: context.stripeChargeId,
      stripeCustomerId: context.stripeCustomerId,
      cashTransaction: context.cashTransactionId,
      policyAcknowledgments: {
        ...order.policy,
        status: "signed" as const,
        signatureName: order.attendee.name,
        signedAt: context.purchasedAt,
      },
      rawMetadata: context.rawMetadata,
    } as const;
    const attendee = existing
      ? await payload.update({ collection: "attendees", id: existing.id, overrideAccess: true, data: { rawMetadata: context.rawMetadata, ...(!existing.soberDate && data.soberDate ? { soberDate: data.soberDate } : {}), ...(!existing.registrationSource && data.registrationSource ? { registrationSource: data.registrationSource } : {}) } }).then((value) => ({ ...value, _write: "updated" as const }))
      : await payload.create({ collection: "attendees", overrideAccess: true, data }).then((value) => ({ ...value, _write: "created" as const }));
    result.attendees[attendee._write] += 1;
    attendeeId = attendee.id;
    const entitlementResult = await upsertEntitlement(payload, {
      sourceKey: `${context.sourceKey}:entitlement:registration:1`,
      checkoutOrder: checkout.orderId,
      purchaserContact: checkout.purchaserContactId,
      entitlementType: "registration",
      status: "assigned",
      attendeeContact: String(attendeeContact.id),
      registration: String(attendee.id),
      assignedAt: context.purchasedAt,
      sourceMetadata: context.rawMetadata,
    });
    result.entitlements[entitlementResult.write] += 1;
    if (!existing?.entitlement) await payload.update({ collection: "attendees", id: attendee.id, overrideAccess: true, data: { checkoutOrder: checkout.orderId, entitlement: entitlementResult.entitlement.id } });
  }

  if (order.scholarship.enabled && order.scholarship.kind === "specific") {
    const existing = await existingAttendee(payload, `${context.sourceKey}:entitlement:specific-scholarship:1`, `${context.sourceKey}:scholarship:1`);
    const scholarshipContact = existing?.contact ? await payload.findByID({ collection: "contacts", id: relationshipID(existing.contact)!, overrideAccess: true }) : await findOrCreateContact(payload, { name: order.scholarship.recipientName, email: order.scholarship.recipientEmail, state: order.scholarship.recipientState, homegroupCommittee: order.scholarship.recipientHomegroupCommittee, homegroup: order.scholarship.recipientHomegroup, committee: order.scholarship.recipientCommittee, fellowships: order.scholarship.recipientFellowships, fellowshipOther: order.scholarship.recipientFellowshipOther, tags: ["attendee", "scholarship_recipient", ...(order.scholarship.recipientWillingToServe ? ["volunteer" as const] : [])] });
    attendeeContactId ??= String(scholarshipContact.id);
    const sourceKey = `${context.sourceKey}:scholarship:1`;
    const unsignedPolicy = Object.fromEntries(POLICY_KEYS.map((key) => [key, false])) as RegistrationOrder["policy"];
    const data = {
      sourceKey,
      contact: scholarshipContact.id,
      checkoutOrder: checkout.orderId,
      registrationSource: order.registrationSource || undefined,
      soberDate: order.scholarship.recipientSoberDate || undefined,
      attendeeName: order.scholarship.recipientName,
      attendeeEmail: order.scholarship.recipientEmail,
      state: order.scholarship.recipientState || "Unknown",
      homegroupCommittee: order.scholarship.recipientHomegroupCommittee,
      homegroup: order.scholarship.recipientHomegroup, committee: order.scholarship.recipientCommittee, fellowships: order.scholarship.recipientFellowships, fellowshipOther: order.scholarship.recipientFellowshipOther,
      accommodations: order.scholarship.recipientAccommodations,
      interpretationNeeded: order.scholarship.recipientInterpretationNeeded,
      mobilityAccessibility: order.scholarship.recipientMobilityAccessibility,
      willingToServe: order.scholarship.recipientWillingToServe,
      purchaserName: order.purchaserName,
      purchaserEmail: order.purchaserEmail,
      registrationPriceCents: REGISTRATION_PRICE_CENTS,
      attendanceStatus: "expected" as const,
      attendanceBasis: "scholarship_recipient" as const,
      paymentSource: context.paymentSource,
      paymentStatus: context.paymentStatus,
      dataOrigin: context.dataOrigin,
      purchasedAt: context.purchasedAt,
      stripeCheckoutSessionId: context.stripeCheckoutSessionId,
      stripePaymentIntentId: context.stripePaymentIntentId,
      stripeChargeId: context.stripeChargeId,
      stripeCustomerId: context.stripeCustomerId,
      cashTransaction: context.cashTransactionId,
      policyAcknowledgments: { ...unsignedPolicy, status: "pending" as const },
      rawMetadata: context.rawMetadata,
    } as const;
    const attendee = existing
      ? await payload.update({ collection: "attendees", id: existing.id, overrideAccess: true, data: { rawMetadata: context.rawMetadata, ...(!existing.soberDate && data.soberDate ? { soberDate: data.soberDate } : {}), ...(!existing.registrationSource && data.registrationSource ? { registrationSource: data.registrationSource } : {}) } }).then((value) => ({ ...value, _write: "updated" as const }))
      : await payload.create({ collection: "attendees", overrideAccess: true, data }).then((value) => ({ ...value, _write: "created" as const }));
    result.attendees[attendee._write] += 1;
    attendeeId ??= attendee.id;
    const entitlementResult = await upsertEntitlement(payload, {
      sourceKey: `${context.sourceKey}:entitlement:specific-scholarship:1`,
      checkoutOrder: checkout.orderId,
      purchaserContact: checkout.purchaserContactId,
      entitlementType: "specific_scholarship",
      status: "assigned",
      attendeeContact: String(scholarshipContact.id),
      registration: String(attendee.id),
      assignedAt: context.purchasedAt,
      sourceMetadata: context.rawMetadata,
    });
    result.entitlements[entitlementResult.write] += 1;
    specificScholarshipSeat = entitlementResult.entitlement;
    if (!existing?.entitlement) await payload.update({ collection: "attendees", id: attendee.id, overrideAccess: true, data: { checkoutOrder: checkout.orderId, entitlement: entitlementResult.entitlement.id } });
  }

  if (order.scholarship.enabled && context.dataOrigin !== "stripe_backfill") {
    const principal = context.scholarshipPrincipalCents === undefined ? order.scholarship.amountCents : context.scholarshipPrincipalCents;
    if (principal !== null) {
      const seatPrice = cents(context.rawMetadata?.necy_registration_price_cents) ||
        cents(context.rawMetadata?.scholarship_default_price_cents) || REGISTRATION_PRICE_CENTS;
      await recordScholarshipContribution(payload, checkout, principal, seatPrice, specificScholarshipSeat);
    }
  }

  for (const breakfast of BREAKFASTS) {
    for (let index = 0; index < order.breakfast[breakfast.id]; index += 1) {
      const sourceKey = `${context.sourceKey}:breakfast:${breakfast.id}:${index + 1}`;
      const data = {
        sourceKey,
        ticketCode: `BF-${breakfast.id}-${context.sourceKey}-${index + 1}`.toUpperCase(),
        breakfastDay: breakfast.id,
        status: "valid" as const,
        unitPriceCents: context.breakfastUnitPriceCents || BREAKFAST_PRICE_CENTS,
        purchaserName: order.purchaserName,
        purchaserEmail: order.purchaserEmail,
        attendee: attendeeId,
        holderContact: attendeeContactId,
        paymentSource: context.paymentSource,
        paymentStatus: context.paymentStatus,
        dataOrigin: context.dataOrigin,
        purchasedAt: context.purchasedAt,
        stripeCheckoutSessionId: context.stripeCheckoutSessionId,
        stripePaymentIntentId: context.stripePaymentIntentId,
        stripeChargeId: context.stripeChargeId,
        stripeCustomerId: context.stripeCustomerId,
        cashTransaction: context.cashTransactionId,
        rawMetadata: context.rawMetadata,
      } as const;
      const existing = await findBySourceKey(payload, "breakfast-tickets", sourceKey);
      if (existing) {
        await payload.update({ collection: "breakfast-tickets", id: existing.id, overrideAccess: true, data: { rawMetadata: context.rawMetadata } });
        result.breakfastTickets.updated += 1;
      } else {
        await payload.create({ collection: "breakfast-tickets", overrideAccess: true, data });
        result.breakfastTickets.created += 1;
      }
    }
  }
  if (context.paymentSource === "stripe" && context.paymentStatus === "paid" && context.dataOrigin !== "stripe_backfill" && order.scholarship.enabled && order.scholarship.kind === "general") {
    await sendStripeScholarshipPaidNotification(payload, {
      checkoutOrderId: String(checkout.orderId), reference: context.sourceKey,
      purchaserName: order.purchaserName, scholarshipAmountCents: order.scholarship.amountCents,
    });
  }
  return result;
}

function breakfastCountFromLegacyText(metadata: Record<string, string>, day: "friday" | "saturday" | "sunday") {
  const text = metadata.breakfast_tickets || "";
  const match = text.match(new RegExp(`${day}[^,]*?x(\\d+)`, "i"));
  if (match) return count(match[1]);
  return text.split(",").filter((ticket) => ticket.toLowerCase().includes(day)).length;
}

export function orderFromStripeMetadata(metadata: Record<string, string>, purchaser: { name: string; email: string }): RegistrationOrder {
  const explicitRegistration = count(metadata.necy_registration_qty_40) > 0
    || count(metadata.self_registration_quantity) > 0
    || metadata.registration_type === "self"
    || metadata.purchase_type === "self"
    || metadata.purchase_type === "self_plus_scholarship";
  const attendeeName = useful(metadata.attendee_name);
  const selfRegistration = explicitRegistration || (Boolean(attendeeName) && !bool(metadata.necy_has_scholarship));

  return {
    purchaserName: purchaser.name || attendeeName || "Stripe customer",
    purchaserEmail: purchaser.email || useful(metadata.attendee_email, "unknown@stripe-import.invalid"),
    registrationSource: normalizeSourceSlug(metadata.necy_registration_source),
    selfRegistration,
    attendee: {
      name: attendeeName || purchaser.name || "Stripe attendee",
      email: useful(metadata.attendee_email, purchaser.email || "unknown@stripe-import.invalid"),
      state: useful(metadata.attendee_state, "Unknown"),
      accommodations: useful(metadata.accommodations),
      interpretationNeeded: bool(metadata.interpretation_needed),
      mobilityAccessibility: bool(metadata.mobility_accessibility) || bool(metadata.handicap_accessibility),
      willingToServe: bool(metadata.willing_to_serve),
      homegroupCommittee: useful(metadata.homegroup_committee),
      ...parseAffiliationMetadata(metadata.attendee_affiliation),
    },
    policy: Object.fromEntries(POLICY_KEYS.map((key) => {
      const metadataKey = {
        readPolicy: "policy_read_and_understood",
        understandQuestions: "policy_questions_understood",
        acknowledgeBehavior: "policy_behavior_acknowledged",
        understandAdmission: "policy_admission_understood",
        understandReporting: "policy_reporting_understood",
        understandInvestigation: "policy_investigation_understood",
        signatureAgreement: "policy_signature_agreement",
      }[key];
      return [key, bool(metadata[metadataKey])];
    })) as RegistrationOrder["policy"],
    breakfast: {
      friday: count(metadata.necy_breakfast_friday_qty) || breakfastCountFromLegacyText(metadata, "friday"),
      saturday: count(metadata.necy_breakfast_saturday_qty) || breakfastCountFromLegacyText(metadata, "saturday"),
      sunday: count(metadata.necy_breakfast_sunday_qty) || breakfastCountFromLegacyText(metadata, "sunday"),
    },
    scholarship: {
      enabled: bool(metadata.necy_has_scholarship) || count(metadata.necy_scholarship_qty) > 0 || count(metadata.scholarship_quantity) > 0,
      kind: useful(metadata.scholarship_recipient_email) ? "specific" : "general",
      amountCents: REGISTRATION_PRICE_CENTS,
      recipientName: useful(metadata.scholarship_recipient_name),
      recipientEmail: useful(metadata.scholarship_recipient_email),
      recipientState: useful(metadata.scholarship_recipient_state, "Unknown"),
      recipientHomegroupCommittee: useful(metadata.scholarship_recipient_homegroup),
      recipientHomegroup: parseAffiliationMetadata(metadata.scholarship_affiliation).homegroup,
      recipientCommittee: parseAffiliationMetadata(metadata.scholarship_affiliation).committee,
      recipientFellowships: parseAffiliationMetadata(metadata.scholarship_affiliation).fellowships,
      recipientFellowshipOther: parseAffiliationMetadata(metadata.scholarship_affiliation).fellowshipOther,
      recipientAccommodations: useful(metadata.scholarship_recipient_accommodations),
      recipientInterpretationNeeded: bool(metadata.scholarship_recipient_interpretation),
      recipientMobilityAccessibility: bool(metadata.scholarship_recipient_mobility),
      recipientWillingToServe: bool(metadata.scholarship_recipient_willing_to_serve),
      attribution: useful(metadata.attribution_aa_entity),
    },
  };
}

export async function recordStripeSession(payload: Payload, session: Stripe.Checkout.Session, dataOrigin: "stripe_webhook" | "stripe_backfill") {
  if (session.payment_status !== "paid") return { recorded: false as const, reason: "not_paid" };
  const stripe = getStripe();
  const paymentIntent = typeof session.payment_intent === "string"
    ? await stripe.paymentIntents.retrieve(session.payment_intent, { expand: ["latest_charge"] })
    : session.payment_intent;
  const paymentIntentMetadata = paymentIntent ? paymentIntent.metadata : {};
  const metadata = { ...paymentIntentMetadata, ...(session.metadata || {}) };
  const purchaser = {
    name: session.customer_details?.name
      || useful(metadata.attendee_name)
      || [metadata.attendee_first_name, metadata.attendee_last_name].filter(Boolean).join(" ")
      || "Stripe customer",
    email: session.customer_details?.email || session.customer_email || useful(metadata.attendee_email, "unknown@stripe-import.invalid"),
  };
  const order = orderFromStripeMetadata(metadata, purchaser);
  let scholarshipPrincipalCents: number | null = null;
  if (dataOrigin === "stripe_webhook" && order.scholarship.enabled) {
    // Use the charged line, including partial contributions and excluding the checkout fee.
    let scholarshipCents = 0;
    for await (const line of stripe.checkout.sessions.listLineItems(session.id, { limit: 100 })) {
      if (/scholarship/i.test(line.description || "")) scholarshipCents += line.amount_total - (line.amount_tax || 0);
    }
    scholarshipPrincipalCents = scholarshipCents || null;
    if (scholarshipPrincipalCents !== null) order.scholarship.amountCents = scholarshipPrincipalCents;
  }
  const charge = paymentIntent ? paymentIntent.latest_charge : undefined;
  const chargeId = typeof charge === "string" ? charge : charge?.id;
  const card = typeof charge === "object" ? charge?.payment_method_details?.card : undefined;
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;

  await recordRegistrationOrder(payload, order, {
    sourceKey: `stripe:${session.id}`,
    paymentSource: "stripe",
    paymentStatus: "paid",
    dataOrigin,
    purchasedAt: new Date(session.created * 1000).toISOString(),
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: paymentIntent?.id,
    stripeChargeId: chargeId,
    stripeCustomerId: customerId,
    stripeCardId: typeof charge === "object" && typeof charge?.payment_method === "string" ? charge.payment_method : undefined,
    cardholderName: typeof charge === "object" ? charge?.billing_details?.name || purchaser.name : purchaser.name,
    cardBrand: card?.brand || undefined,
    cardLast4: card?.last4 || undefined,
    cardFingerprint: card?.fingerprint || undefined,
    paymentSourceType: paymentIntent?.payment_method_types?.join(", "),
    rawMetadata: metadata,
    scholarshipPrincipalCents,
    breakfastUnitPriceCents: cents(metadata.necy_breakfast_unit_price_cents)
      || cents(metadata.breakfast_ticket_price_cents)
      || (metadata.necy_schema_version ? BREAKFAST_PRICE_CENTS : 2000),
  });
  return { recorded: true as const };
}
