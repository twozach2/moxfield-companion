CREATE TABLE `deck_cards` (
	`id` text PRIMARY KEY NOT NULL,
	`revision_id` text NOT NULL,
	`board` text NOT NULL,
	`quantity` integer NOT NULL,
	`oracle_id` text,
	`printing_id` text,
	`raw_name` text NOT NULL,
	`canonical_name` text,
	`set_code` text,
	`collector_number` text,
	`finish` text DEFAULT 'unknown' NOT NULL,
	`language` text,
	`source_card_id` text,
	`tags_json` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`revision_id`) REFERENCES `deck_revisions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "deck_cards_quantity_positive" CHECK("deck_cards"."quantity" > 0)
);
--> statement-breakpoint
CREATE INDEX `deck_cards_revision_idx` ON `deck_cards` (`revision_id`);--> statement-breakpoint
CREATE INDEX `deck_cards_oracle_revision_idx` ON `deck_cards` (`oracle_id`,`revision_id`);--> statement-breakpoint
CREATE INDEX `deck_cards_printing_idx` ON `deck_cards` (`printing_id`);--> statement-breakpoint
CREATE TABLE `deck_metadata` (
	`deck_id` text PRIMARY KEY NOT NULL,
	`family_id` text,
	`labels_json` text DEFAULT '[]' NOT NULL,
	`target_bracket` integer,
	`build_status` text DEFAULT 'unknown' NOT NULL,
	`budget_cents` integer,
	`notes` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `deck_observations` (
	`id` text PRIMARY KEY NOT NULL,
	`deck_id` text NOT NULL,
	`revision_id` text,
	`observed_at` text NOT NULL,
	`source` text NOT NULL,
	`warnings_json` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`revision_id`) REFERENCES `deck_revisions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `deck_observations_deck_observed_idx` ON `deck_observations` (`deck_id`,`observed_at`);--> statement-breakpoint
CREATE TABLE `deck_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`deck_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`functional_hash` text NOT NULL,
	`printing_hash` text NOT NULL,
	`source_updated_at` text,
	`observed_at` text NOT NULL,
	`normalization_version` text NOT NULL,
	`raw_ref` text,
	`completeness` text DEFAULT 'complete' NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deck_revisions_content_uq` ON `deck_revisions` (`deck_id`,`content_hash`,`normalization_version`);--> statement-breakpoint
CREATE INDEX `deck_revisions_deck_observed_idx` ON `deck_revisions` (`deck_id`,`observed_at`);--> statement-breakpoint
CREATE INDEX `deck_revisions_functional_idx` ON `deck_revisions` (`functional_hash`);--> statement-breakpoint
CREATE TABLE `decks` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`external_id` text NOT NULL,
	`name` text NOT NULL,
	`visibility` text NOT NULL,
	`format` text,
	`source_url` text,
	`status` text DEFAULT 'active' NOT NULL,
	`current_revision_id` text,
	`last_seen_at` text,
	`last_success_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `decks_source_external_uq` ON `decks` (`source`,`external_id`);--> statement-breakpoint
CREATE INDEX `decks_format_status_idx` ON `decks` (`format`,`status`);--> statement-breakpoint
CREATE TABLE `library_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL
);
