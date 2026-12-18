CREATE TABLE `gauntlet_batch_leases` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`scenario_id` text NOT NULL,
	`slot_ids_json` text NOT NULL,
	`worker_id` text NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`claimed_at` text NOT NULL,
	`heartbeat_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`experiment_id`) REFERENCES `gauntlet_experiments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `gauntlet_batch_leases_state_idx` ON `gauntlet_batch_leases` (`state`,`expires_at`);--> statement-breakpoint
CREATE INDEX `gauntlet_batch_leases_worker_idx` ON `gauntlet_batch_leases` (`worker_id`);--> statement-breakpoint
CREATE TABLE `gauntlet_experiment_slots` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`scenario_id` text NOT NULL,
	`slot_index` integer NOT NULL,
	`seat_order_json` text NOT NULL,
	`focal_seat` integer NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`outcome` text,
	`focal_outcome` text,
	`winner_seat` integer,
	`turns` integer,
	`duration_ms` integer,
	`end_reason` text,
	`message` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`resolved_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `gauntlet_experiments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scenario_id`) REFERENCES `benchmark_scenarios`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gauntlet_experiment_slots_position_uq` ON `gauntlet_experiment_slots` (`experiment_id`,`scenario_id`,`slot_index`);--> statement-breakpoint
CREATE INDEX `gauntlet_experiment_slots_state_idx` ON `gauntlet_experiment_slots` (`state`);--> statement-breakpoint
CREATE INDEX `gauntlet_experiment_slots_experiment_idx` ON `gauntlet_experiment_slots` (`experiment_id`,`state`);--> statement-breakpoint
CREATE INDEX `gauntlet_experiment_slots_group_idx` ON `gauntlet_experiment_slots` (`experiment_id`,`scenario_id`,`seat_order_json`,`state`);--> statement-breakpoint
CREATE TABLE `gauntlet_experiments` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`pack_digest` text NOT NULL,
	`focal_deck_id` text,
	`focal_revision_id` text,
	`focal_functional_hash` text NOT NULL,
	`engine_build` text NOT NULL,
	`engine_home` text NOT NULL,
	`seat_policy` text NOT NULL,
	`time_limit_per_game_ms` integer,
	`rules_profile_json` text DEFAULT '{}' NOT NULL,
	`adapter_version` text NOT NULL,
	`experiment_key` text NOT NULL,
	`target_games_per_archetype` integer NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `benchmark_packs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`focal_deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`focal_revision_id`) REFERENCES `deck_revisions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gauntlet_experiments_key_uq` ON `gauntlet_experiments` (`experiment_key`);--> statement-breakpoint
CREATE INDEX `gauntlet_experiments_status_idx` ON `gauntlet_experiments` (`status`,`priority`);--> statement-breakpoint
CREATE INDEX `gauntlet_experiments_deck_idx` ON `gauntlet_experiments` (`focal_deck_id`);