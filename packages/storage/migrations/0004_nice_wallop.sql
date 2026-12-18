ALTER TABLE `gauntlet_runs` ADD `experiment_key` text;--> statement-breakpoint
ALTER TABLE `gauntlet_runs` ADD `evidence_class` text;--> statement-breakpoint
ALTER TABLE `gauntlet_trials` ADD `focal_seat` integer;--> statement-breakpoint
ALTER TABLE `gauntlet_trials` ADD `schedule_version` text;--> statement-breakpoint
ALTER TABLE `gauntlet_trials` ADD `end_reason` text;--> statement-breakpoint
ALTER TABLE `gauntlet_trials` ADD `quality_flags` text;