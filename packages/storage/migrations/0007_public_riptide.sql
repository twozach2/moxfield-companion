CREATE TABLE `combo_aliases` (
	`id` text PRIMARY KEY NOT NULL,
	`variant_id` text,
	FOREIGN KEY (`variant_id`) REFERENCES `combo_records`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `combo_aliases_variant_idx` ON `combo_aliases` (`variant_id`);--> statement-breakpoint
CREATE TABLE `combo_cards` (
	`id` text PRIMARY KEY NOT NULL,
	`variant_id` text NOT NULL,
	`oracle_id` text,
	`card_name` text NOT NULL,
	`quantity` integer DEFAULT 1 NOT NULL,
	`zone_locations_json` text DEFAULT '[]' NOT NULL,
	`must_be_commander` integer DEFAULT false NOT NULL,
	`used_face` integer,
	`card_states_json` text DEFAULT '[]' NOT NULL,
	`card_index` integer NOT NULL,
	FOREIGN KEY (`variant_id`) REFERENCES `combo_records`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `combo_cards_oracle_idx` ON `combo_cards` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `combo_cards_variant_idx` ON `combo_cards` (`variant_id`);--> statement-breakpoint
CREATE TABLE `combo_datasets` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`version` text NOT NULL,
	`dataset_timestamp` text NOT NULL,
	`digest` text NOT NULL,
	`variant_count` integer DEFAULT 0 NOT NULL,
	`alias_count` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`source_url` text NOT NULL,
	`imported_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `combo_datasets_source_version_digest_uq` ON `combo_datasets` (`source`,`version`,`digest`);--> statement-breakpoint
CREATE INDEX `combo_datasets_status_idx` ON `combo_datasets` (`status`);--> statement-breakpoint
CREATE TABLE `combo_external_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`deck_id` text NOT NULL,
	`functional_hash` text NOT NULL,
	`catalog_version_id` text NOT NULL,
	`provider_version` text NOT NULL,
	`response_json` text NOT NULL,
	`request_json` text NOT NULL,
	`fetched_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `combo_external_reports_deck_idx` ON `combo_external_reports` (`deck_id`);--> statement-breakpoint
CREATE INDEX `combo_external_reports_hash_idx` ON `combo_external_reports` (`functional_hash`);--> statement-breakpoint
CREATE TABLE `combo_records` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_id` text NOT NULL,
	`combo_id` text NOT NULL,
	`status` text NOT NULL,
	`identity` text,
	`mana_needed` text,
	`mana_value_needed` integer,
	`easy_prerequisites` text,
	`notable_prerequisites` text,
	`description` text,
	`notes` text,
	`popularity` integer,
	`salt` text,
	`salt_vote_count` integer,
	`spoiler` integer DEFAULT false NOT NULL,
	`bracket_tag` text,
	`commander_legal` integer,
	`source_url` text NOT NULL,
	`produces_json` text DEFAULT '[]' NOT NULL,
	`requires_json` text DEFAULT '[]' NOT NULL,
	`of_json` text DEFAULT '[]' NOT NULL,
	`includes_json` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`dataset_id`) REFERENCES `combo_datasets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `combo_records_combo_idx` ON `combo_records` (`combo_id`);--> statement-breakpoint
CREATE INDEX `combo_records_dataset_idx` ON `combo_records` (`dataset_id`);