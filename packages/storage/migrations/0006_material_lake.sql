DROP INDEX `catalog_cards_name_key_uq`;--> statement-breakpoint
CREATE INDEX `catalog_cards_name_key_idx` ON `catalog_cards` (`name_key`);