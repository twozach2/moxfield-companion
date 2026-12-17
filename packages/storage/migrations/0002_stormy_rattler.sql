CREATE TABLE `catalog_cards` (
	`oracle_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`mana_value` text,
	`color_identity_json` text DEFAULT '[]' NOT NULL,
	`type_line` text,
	`layout` text,
	`oracle_text` text,
	`faces_json` text DEFAULT '[]' NOT NULL,
	`commander_legality` text,
	`scryfall_game_changer` integer,
	`scryfall_game_changer_category` text,
	`released_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_cards_name_key_uq` ON `catalog_cards` (`name_key`);--> statement-breakpoint
CREATE TABLE `catalog_names` (
	`name_key` text PRIMARY KEY NOT NULL,
	`oracle_id` text NOT NULL,
	`kind` text NOT NULL,
	`printing_id` text,
	FOREIGN KEY (`oracle_id`) REFERENCES `catalog_cards`(`oracle_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `catalog_names_oracle_idx` ON `catalog_names` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `catalog_names_kind_idx` ON `catalog_names` (`kind`);--> statement-breakpoint
CREATE TABLE `catalog_printings` (
	`id` text PRIMARY KEY NOT NULL,
	`oracle_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`set_code` text NOT NULL,
	`collector_number` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`released_at` text,
	`digital` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`oracle_id`) REFERENCES `catalog_cards`(`oracle_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `catalog_printings_oracle_idx` ON `catalog_printings` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `catalog_printings_name_key_idx` ON `catalog_printings` (`name_key`);--> statement-breakpoint
CREATE INDEX `catalog_printings_set_collector_idx` ON `catalog_printings` (`set_code`,`collector_number`);--> statement-breakpoint
CREATE TABLE `catalog_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	`digest` text NOT NULL,
	`card_count` integer DEFAULT 0 NOT NULL,
	`name_count` integer DEFAULT 0 NOT NULL,
	`printing_count` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`imported_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_versions_source_kind_digest_uq` ON `catalog_versions` (`source`,`kind`,`digest`);--> statement-breakpoint
CREATE INDEX `catalog_versions_status_idx` ON `catalog_versions` (`status`);