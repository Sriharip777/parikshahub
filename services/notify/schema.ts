import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { outbox, inbox } from '../../packages/core/schema';

/** Contact details, from applicant.registered. */
export const contacts = pgTable('contacts', {
  applicantId: uuid('applicant_id').primaryKey(),
  phone: text('phone').notNull(),
});

/**
 * One row per (candidate, notification, channel). The unique index is
 * invariant #9's "never twice on the same channel" written as a constraint.
 * The row id is sent to the vendor as the client reference, so a resend
 * after a crash is deduplicated by the vendor too.
 *
 * status: WAITING (not yet allowed to send) -> PENDING -> SENT -> DELIVERED
 *         SENT with no receipt in time -> UNCONFIRMED (and a row on the other
 *         channel is created) ; FAILED after too many vendor errors
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    candidateId: uuid('candidate_id').notNull(),
    notificationKey: text('notification_key').notNull(),
    channel: text('channel').notNull(), // SMS | WHATSAPP
    recipient: text('recipient').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull(),
    notBefore: timestamp('not_before', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    vendorMessageId: text('vendor_message_id'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    isFallback: boolean('is_fallback').notNull().default(false),
  },
  (t) => [
    uniqueIndex('notifications_once_per_channel').on(t.candidateId, t.notificationKey, t.channel),
    index('notifications_send_idx').on(t.channel, t.status, t.notBefore),
    index('notifications_key_idx').on(t.notificationKey, t.status),
  ],
);

/** Result-day campaigns: who to tell about which revision, from when. */
export const campaigns = pgTable('campaigns', {
  revision: integer('revision').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  total: integer('total').notNull(),
  smsShare: integer('sms_share_permille').notNull(),
});

export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    revision: integer('revision').notNull(),
    applicantId: uuid('applicant_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.revision, t.applicantId] })],
);
