CREATE TABLE `benchmark_packs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`digest` text NOT NULL,
	`scenario_count` integer DEFAULT 0 NOT NULL,
	`seat_policy` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `benchmark_packs_digest_uq` ON `benchmark_packs` (`digest`);--> statement-breakpoint
CREATE TABLE `benchmark_scenarios` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`slug` text NOT NULL,
	`archetype` text NOT NULL,
	`opponent_deck_ids_json` text NOT NULL,
	`opponents_json` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `benchmark_packs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `benchmark_scenarios_pack_slug_uq` ON `benchmark_scenarios` (`pack_id`,`slug`);--> statement-breakpoint
CREATE INDEX `benchmark_scenarios_pack_idx` ON `benchmark_scenarios` (`pack_id`);--> statement-breakpoint
CREATE INDEX `benchmark_scenarios_archetype_idx` ON `benchmark_scenarios` (`archetype`);--> statement-breakpoint
CREATE TABLE `gauntlet_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`scenario_id` text NOT NULL,
	`batch_index` integer NOT NULL,
	`status` text NOT NULL,
	`requested_games` integer NOT NULL,
	`completed_games` integer DEFAULT 0 NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`error_code` text,
	`message` text,
	FOREIGN KEY (`run_id`) REFERENCES `gauntlet_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scenario_id`) REFERENCES `benchmark_scenarios`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gauntlet_batches_position_uq` ON `gauntlet_batches` (`run_id`,`scenario_id`,`batch_index`);--> statement-breakpoint
CREATE INDEX `gauntlet_batches_run_idx` ON `gauntlet_batches` (`run_id`);--> statement-breakpoint
CREATE TABLE `gauntlet_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`focal_deck_id` text,
	`focal_revision_id` text,
	`focal_functional_hash` text,
	`requested_games_per_archetype` integer NOT NULL,
	`config_digest` text NOT NULL,
	`engine_build` text NOT NULL,
	`engine_home` text NOT NULL,
	`rules_profile_json` text DEFAULT '{}' NOT NULL,
	`seat_policy` text NOT NULL,
	`time_limit_per_game_ms` integer,
	`status` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`error_code` text,
	`message` text,
	FOREIGN KEY (`pack_id`) REFERENCES `benchmark_packs`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`focal_deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`focal_revision_id`) REFERENCES `deck_revisions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `gauntlet_runs_pack_idx` ON `gauntlet_runs` (`pack_id`);--> statement-breakpoint
CREATE INDEX `gauntlet_runs_status_idx` ON `gauntlet_runs` (`status`);--> statement-breakpoint
CREATE TABLE `gauntlet_trials` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`scenario_id` text NOT NULL,
	`trial_index` integer NOT NULL,
	`seats_json` text NOT NULL,
	`outcome` text NOT NULL,
	`focal_outcome` text,
	`winner_seat` integer,
	`turns` integer,
	`duration_ms` integer,
	`started_at` text NOT NULL,
	`finished_at` text,
	`message` text,
	FOREIGN KEY (`run_id`) REFERENCES `gauntlet_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scenario_id`) REFERENCES `benchmark_scenarios`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `gauntlet_trials_position_uq` ON `gauntlet_trials` (`run_id`,`scenario_id`,`trial_index`);--> statement-breakpoint
CREATE INDEX `gauntlet_trials_run_idx` ON `gauntlet_trials` (`run_id`);--> statement-breakpoint
CREATE INDEX `gauntlet_trials_scenario_idx` ON `gauntlet_trials` (`scenario_id`);--> statement-breakpoint
CREATE INDEX `gauntlet_trials_outcome_idx` ON `gauntlet_trials` (`outcome`);